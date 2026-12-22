import { PoolClient } from 'pg';
import { AuthUser, UserRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { publishOrderEvent } from '../../common/events';
import { invalidateRiderOffersCache } from '../../common/offersCache';
import { withTx } from '../../db/pool';
import { removeRiderActiveOrder } from '../riders/riders.service';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface TransitionRule {
  roles: readonly UserRole[];
  requiresPaid?: boolean;
}

/**
 * Single authoritative transition table for the entire application.
 * Every order status change must pass through this graph and `transitionOrder()`.
 */
export const TRANSITION_TABLE: Record<OrderStatus, Partial<Record<OrderStatus, TransitionRule>>> = {
  PLACED: {
    ACCEPTED: { roles: ['restaurant', 'admin'], requiresPaid: true },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  ACCEPTED: {
    READY: { roles: ['restaurant', 'admin'] },
    CANCELLED: { roles: ['customer', 'restaurant', 'admin'] },
  },
  READY: {
    PICKED_UP: { roles: ['rider', 'admin'] },
    CANCELLED: { roles: ['admin'] },
  },
  PICKED_UP: {
    DELIVERED: { roles: ['rider', 'admin'] },
  },
  DELIVERED: {},
  CANCELLED: {},
};

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: unknown;
  total: string | number;
  delivery_fee: string | number;
  surge_multiplier: string | number;
  delivery_lat: number;
  delivery_lng: number;
  status: OrderStatus;
  payment_status: 'unpaid' | 'paid' | 'refunded';
  payment_id: string | null;
  rider_id: string | null;
  batched_with: string | null;
  batch_id: string | null;
  dispatch_attempts: number;
  created_at: Date;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  promised_eta_at: Date | null;
  delay_reason: string | null;
  delay_evidence: unknown;
  version: number;
}

export interface TransitionOptions {
  reason?: string;
  actorLabel?: string;
  requireUnassigned?: boolean;
  onReadyCommitted?: (orderId: string) => Promise<void>;
}

const TIMESTAMP_COLUMN_BY_STATUS: Partial<Record<OrderStatus, string>> = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

function assertOwnershipForTransition(order: OrderRow, actor: AuthUser): void {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'You do not own this order');
  }
  if (actor.role === 'restaurant' && order.restaurant_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'Order belongs to a different restaurant');
  }
  if (actor.role === 'rider' && order.rider_id !== actor.id) {
    throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider can update this order');
  }
}

async function releaseOrderResourcesOnCancel(
  client: PoolClient,
  order: OrderRow
): Promise<string[]> {
  // Cancel any pending or accepted offer and release the rider slot once per live offer
  const cancelledOffers = await client.query<{ rider_id: string }>(
    `UPDATE offers
     SET status = 'cancelled', responded_at = now()
     WHERE order_id = $1 AND status IN ('pending', 'accepted')
     RETURNING rider_id`,
    [order.id]
  );

  const freedIds: string[] = [];
  for (const row of cancelledOffers.rows) {
    await client.query(
      `UPDATE riders
       SET reserved_slots = GREATEST(0, reserved_slots - 1)
       WHERE user_id = $1`,
      [row.rider_id]
    );
    freedIds.push(row.rider_id);
  }
  return freedIds;
}

async function releaseRiderSlotOnDelivered(client: PoolClient, order: OrderRow): Promise<void> {
  if (!order.rider_id) return;
  await client.query(
    `UPDATE riders
     SET reserved_slots = GREATEST(0, reserved_slots - 1)
     WHERE user_id = $1`,
    [order.rider_id]
  );
}

// Hook registry so Phase 5 dispatch can enqueue a BullMQ job right after READY commits
let onOrderReadyHook: ((orderId: string) => Promise<void>) | null = null;
let onRiderSlotFreedHook: ((riderId: string) => Promise<void>) | null = null;

export function registerDispatchHooks(hooks: {
  onOrderReady?: (orderId: string) => Promise<void>;
  onRiderSlotFreed?: (riderId: string) => Promise<void>;
}): void {
  if (hooks.onOrderReady) onOrderReadyHook = hooks.onOrderReady;
  if (hooks.onRiderSlotFreed) onRiderSlotFreedHook = hooks.onRiderSlotFreed;
}

export async function transitionOrderWithClient(
  client: PoolClient,
  orderId: string,
  toStatus: OrderStatus,
  actor: AuthUser,
  options: TransitionOptions = {}
): Promise<{ order: OrderRow; afterCommit: () => Promise<void> }> {
  // Lock the order row so concurrent transitions serialize cleanly
  const currentRes = await client.query<OrderRow>(
    'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
    [orderId]
  );
  const order = currentRes.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }

  if (options.requireUnassigned && order.rider_id !== null) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Order ${orderId} already has an assigned rider`,
      { order_id: orderId, rider_id: order.rider_id }
    );
  }

  const fromStatus = order.status;
  const allowedTargets = TRANSITION_TABLE[fromStatus];
  const rule = allowedTargets[toStatus];

  if (!rule) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Cannot transition order from ${fromStatus} to ${toStatus}`,
      { from_status: fromStatus, to_status: toStatus }
    );
  }

  if (!rule.roles.includes(actor.role)) {
    throw new AppError(
      403,
      'FORBIDDEN',
      `Role '${actor.role}' cannot transition order from ${fromStatus} to ${toStatus}`,
      { from_status: fromStatus, to_status: toStatus, role: actor.role }
    );
  }

  assertOwnershipForTransition(order, actor);

  if (rule.requiresPaid && order.payment_status !== 'paid') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order must be paid before it can be accepted',
      { order_id: orderId, payment_status: order.payment_status }
    );
  }

  // Rider cannot mark PICKED_UP if no rider is assigned yet
  if (toStatus === 'PICKED_UP' && !order.rider_id) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      'Order cannot be picked up before a rider is assigned',
      { from_status: fromStatus, to_status: toStatus }
    );
  }

  const tsCol = TIMESTAMP_COLUMN_BY_STATUS[toStatus];
  const setParts = ['status = $2', 'version = version + 1'];
  if (tsCol) {
    setParts.push(`${tsCol} = now()`);
  }

  if (toStatus === 'READY') {
    setParts.push(`dispatch_state = 'pending'`);
  } else if (toStatus === 'DELIVERED') {
    setParts.push(`dispatch_state = 'delivered'`);
  } else if (toStatus === 'CANCELLED') {
    setParts.push(`dispatch_state = 'cancelled'`);
    if (order.payment_status === 'paid') {
      setParts.push(`payment_status = 'refunded'`);
    }
  }

  // Optimistic status guard in WHERE as an explicit second layer behind FOR UPDATE
  const updateRes = await client.query<OrderRow>(
    `UPDATE orders
     SET ${setParts.join(', ')}
     WHERE id = $1 AND status = $3
     RETURNING *`,
    [orderId, toStatus, fromStatus]
  );

  const updated = updateRes.rows[0];
  if (!updated) {
    throw new AppError(
      409,
      'ILLEGAL_TRANSITION',
      `Concurrent status modification on order ${orderId}`
    );
  }

  const freedRiderIds: string[] = [];
  if (toStatus === 'CANCELLED') {
    const released = await releaseOrderResourcesOnCancel(client, order);
    freedRiderIds.push(...released);
  } else if (toStatus === 'DELIVERED') {
    await releaseRiderSlotOnDelivered(client, order);
    if (order.rider_id) freedRiderIds.push(order.rider_id);
  }

  await client.query(
    `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      orderId,
      `ORDER_${toStatus}`,
      fromStatus,
      toStatus,
      options.actorLabel ?? `${actor.role}:${actor.id}`,
      JSON.stringify(options.reason ? { reason: options.reason } : {}),
    ]
  );

  const afterCommit = async () => {
    // Publish realtime status event immediately after commit so readers see committed state
    await publishOrderEvent({
      type: 'status',
      order_id: updated.id,
      at: new Date().toISOString(),
      data: {
        status: updated.status,
        from_status: fromStatus,
        to_status: updated.status,
        rider_id: updated.rider_id,
        payment_status: updated.payment_status,
      },
    });

    if ((toStatus === 'DELIVERED' || toStatus === 'CANCELLED') && updated.rider_id) {
      await removeRiderActiveOrder(updated.rider_id, updated.id);
    }

    if (toStatus === 'CANCELLED' && freedRiderIds.length > 0) {
      await Promise.all(freedRiderIds.map((rid) => invalidateRiderOffersCache(rid)));
    }

    if (toStatus === 'READY') {
      if (options.onReadyCommitted) {
        await options.onReadyCommitted(updated.id);
      } else if (onOrderReadyHook) {
        await onOrderReadyHook(updated.id);
      }
    }

    if (onRiderSlotFreedHook) {
      for (const riderId of freedRiderIds) {
        void onRiderSlotFreedHook(riderId).catch(() => {});
      }
    }
  };

  return { order: updated, afterCommit };
}

export async function transitionOrder(
  orderId: string,
  toStatus: OrderStatus,
  actor: AuthUser,
  options: TransitionOptions = {}
): Promise<OrderRow> {
  const result = await withTx((client) =>
    transitionOrderWithClient(client, orderId, toStatus, actor, options)
  );
  await result.afterCommit();
  return result.order;
}
