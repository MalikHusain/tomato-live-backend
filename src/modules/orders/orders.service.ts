import crypto from 'node:crypto';
import { AuthUser } from '../../common/auth';
import { AppError } from '../../common/errors';
import { pool, withTx } from '../../db/pool';
import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';
import { getSurgeMultiplierForPoint } from '../dispatch/surge.service';
import { OrderRow, OrderStatus } from './stateMachine';

export interface NormalizedOrderItem {
  name: string;
  price: number;
  quantity: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: NormalizedOrderItem[];
  total: number;
  delivery_lat?: number;
  delivery_lng?: number;
}

export interface SerializedOrder {
  id: string;
  customer_id: string;
  restaurant_id: string;
  items: NormalizedOrderItem[];
  total: number;
  delivery_fee: number;
  surge_multiplier: number;
  delivery_lat: number;
  delivery_lng: number;
  status: OrderStatus;
  payment_status: 'unpaid' | 'paid' | 'refunded';
  payment_id: string | null;
  rider_id: string | null;
  batched_with: string | null;
  batch_id: string | null;
  dispatch_attempts: number;
  created_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  promised_eta_at: string | null;
  delay_reason: string | null;
  eta_seconds: number | null;
  eta_at: string | null;
  eta_state: string | null;
  version: number;
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export function serializeOrder(
  row: OrderRow,
  eta: { eta_seconds: number | null; eta_at: string | null; eta_state?: string | null } = {
    eta_seconds: null,
    eta_at: null,
    eta_state: null,
  }
): SerializedOrder {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: Array.isArray(row.items) ? (row.items as NormalizedOrderItem[]) : [],
    total: Number(row.total),
    delivery_fee: Number(row.delivery_fee),
    surge_multiplier: Number(row.surge_multiplier),
    delivery_lat: row.delivery_lat,
    delivery_lng: row.delivery_lng,
    status: row.status,
    payment_status: row.payment_status,
    payment_id: row.payment_id,
    rider_id: row.rider_id,
    batched_with: row.batched_with,
    batch_id: row.batch_id ?? null,
    dispatch_attempts: row.dispatch_attempts,
    created_at: row.created_at.toISOString(),
    accepted_at: row.accepted_at ? row.accepted_at.toISOString() : null,
    ready_at: row.ready_at ? row.ready_at.toISOString() : null,
    assigned_at: row.assigned_at ? row.assigned_at.toISOString() : null,
    picked_up_at: row.picked_up_at ? row.picked_up_at.toISOString() : null,
    delivered_at: row.delivered_at ? row.delivered_at.toISOString() : null,
    cancelled_at: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    promised_eta_at: row.promised_eta_at ? row.promised_eta_at.toISOString() : null,
    delay_reason: row.delay_reason,
    eta_seconds: eta.eta_seconds,
    eta_at: eta.eta_at,
    eta_state: eta.eta_state ?? null,
    version: row.version,
  };
}

function hashCreatePayload(customerId: string, input: CreateOrderInput): string {
  const canonical = JSON.stringify({
    customer_id: customerId,
    restaurant_id: input.restaurant_id,
    items: input.items,
    total: input.total,
    delivery_lat: input.delivery_lat ?? null,
    delivery_lng: input.delivery_lng ?? null,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export async function createOrderIdempotent(
  customer: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: SerializedOrder; replayed: boolean }> {
  const requestHash = hashCreatePayload(customer.id, input);

  // Two attempts handle the rare case where a concurrent first request rolled back mid-flight
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await withTx<{
      order: SerializedOrder;
      replayed: boolean;
    } | null>(async (client) => {
      // Concurrency-safe claim: only one parallel request inserts this (customer_id, key) row
      const claimRes = await client.query<{ customer_id: string }>(
        `INSERT INTO idempotency_keys (customer_id, key, request_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (customer_id, key) DO NOTHING
         RETURNING customer_id`,
        [customer.id, idempotencyKey, requestHash]
      );

      if (claimRes.rowCount === 0) {
        // Lock the existing key row so parallel callers wait until the first transaction commits
        const existingRes = await client.query<{
          request_hash: string;
          order_id: string | null;
          response: SerializedOrder | null;
        }>(
          `SELECT request_hash, order_id, response
           FROM idempotency_keys
           WHERE customer_id = $1 AND key = $2
           FOR UPDATE`,
          [customer.id, idempotencyKey]
        );

        const existing = existingRes.rows[0];
        if (!existing) {
          // Concurrent owner rolled back before commit; retry loop will re-claim
          return null;
        }

        if (existing.request_hash !== requestHash) {
          throw new AppError(
            422,
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload'
          );
        }

        if (existing.response) {
          return { order: existing.response, replayed: true };
        }

        if (existing.order_id) {
          const orderRes = await client.query<OrderRow>(
            'SELECT * FROM orders WHERE id = $1',
            [existing.order_id]
          );
          if (orderRes.rows[0]) {
            return { order: serializeOrder(orderRes.rows[0]), replayed: true };
          }
        }

        throw new AppError(
          409,
          'IDEMPOTENCY_IN_PROGRESS',
          'Order creation for this Idempotency-Key is in progress'
        );
      }

      // Verify restaurant exists and load its coordinates for surge zone lookup
      const restRes = await client.query<{ id: string; lat: number; lng: number }>(
        `SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant'`,
        [input.restaurant_id]
      );
      if (restRes.rowCount === 0) {
        throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found', {
          restaurant_id: input.restaurant_id,
        });
      }
      const restRow = restRes.rows[0];

      // Resolve delivery coordinates (default to customer's registered coords)
      let deliveryLat = input.delivery_lat;
      let deliveryLng = input.delivery_lng;
      if (deliveryLat === undefined || deliveryLng === undefined) {
        const custRes = await client.query<{ lat: number; lng: number }>(
          'SELECT lat, lng FROM users WHERE id = $1',
          [customer.id]
        );
        if (!custRes.rows[0]) {
          throw new AppError(404, 'USER_NOT_FOUND', 'Customer account not found');
        }
        deliveryLat = deliveryLat ?? custRes.rows[0].lat;
        deliveryLng = deliveryLng ?? custRes.rows[0].lng;
      }

      const surgeMultiplier = await getSurgeMultiplierForPoint(restRow.lat, restRow.lng);
      const deliveryFee = roundMoney(25.0 * surgeMultiplier);
      const paymentId = `pay_${crypto.randomUUID()}`;

      const insertRes = await client.query<OrderRow>(
        `INSERT INTO orders (
           customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier,
           delivery_lat, delivery_lng, status, payment_status, payment_id
         )
         VALUES (
           $1, $2, $3::jsonb, $4, $5, $6,
           $7, $8, 'PLACED', 'unpaid', $9
         )
         RETURNING *`,
        [
          customer.id,
          input.restaurant_id,
          JSON.stringify(input.items),
          roundMoney(input.total),
          deliveryFee,
          surgeMultiplier,
          deliveryLat,
          deliveryLng,
          paymentId,
        ]
      );

      const created = insertRes.rows[0];
      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
         VALUES ($1, 'ORDER_PLACED', NULL, 'PLACED', $2, $3::jsonb)`,
        [
          created.id,
          `customer:${customer.id}`,
          JSON.stringify({ total: Number(created.total), item_count: input.items.length }),
        ]
      );

      const serialized = serializeOrder(created);
      await client.query(
        `UPDATE idempotency_keys
         SET order_id = $1, response = $2::jsonb
         WHERE customer_id = $3 AND key = $4`,
        [created.id, JSON.stringify(serialized), customer.id, idempotencyKey]
      );

      return { order: serialized, replayed: false };
    });

    if (outcome) {
      return outcome;
    }
  }

  throw new AppError(500, 'INTERNAL_ERROR', 'Failed to resolve idempotent order creation');
}

export interface OrderTimelineEvent {
  id: number;
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor: string;
  payload: unknown;
  at: string;
}

export interface RiderSummary {
  id: string;
  name: string;
  lat: number | null;
  lng: number | null;
  last_seen_at: string | null;
}

export type EtaCalculatorFn = (
  order: OrderRow
) => Promise<{ eta_seconds: number | null; eta_at: string | null; eta_state?: string | null }>;

let etaCalculator: EtaCalculatorFn | null = null;
export function registerEtaCalculator(fn: EtaCalculatorFn): void {
  etaCalculator = fn;
}

async function assertCanReadOrder(order: OrderRow, actor: AuthUser): Promise<void> {
  if (actor.role === 'admin') return;
  if (actor.role === 'customer' && order.customer_id === actor.id) return;
  if (actor.role === 'restaurant' && order.restaurant_id === actor.id) return;
  if (actor.role === 'rider') {
    if (order.rider_id === actor.id) return;
    const offerCheck = await pool.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND rider_id = $2 AND status = 'pending' LIMIT 1`,
      [order.id, actor.id]
    );
    if ((offerCheck.rowCount ?? 0) > 0) return;
  }

  throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
}

export async function getOrderDetails(orderId: string, actor: AuthUser) {
  const orderRes = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const row = orderRes.rows[0];
  if (!row) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }

  await assertCanReadOrder(row, actor);

  const [eventsRes, riderSummary, eta] = await Promise.all([
    pool.query<{
      id: string;
      type: string;
      from_status: string | null;
      to_status: string | null;
      actor: string;
      payload: unknown;
      at: Date;
    }>(
      `SELECT id, type, from_status, to_status, actor, payload, at
       FROM order_events
       WHERE order_id = $1
       ORDER BY at ASC, id ASC`,
      [orderId]
    ),
    row.rider_id ? fetchRiderSummary(row.rider_id) : Promise.resolve(null),
    etaCalculator ? etaCalculator(row) : Promise.resolve({ eta_seconds: null, eta_at: null }),
  ]);

  const serialized = serializeOrder(row, eta);
  return {
    ...serialized,
    rider: riderSummary,
    timeline: eventsRes.rows.map((e) => ({
      id: Number(e.id),
      type: e.type,
      from_status: e.from_status,
      to_status: e.to_status,
      actor: e.actor,
      payload: e.payload,
      at: e.at.toISOString(),
    })),
  };
}

async function fetchRiderSummary(riderId: string): Promise<RiderSummary | null> {
  const [userRes, redisHash] = await Promise.all([
    pool.query<{ id: string; name: string; lat: number; lng: number; last_seen_at: Date | null }>(
      `SELECT u.id, u.name, u.lat, u.lng, r.last_seen_at
       FROM users u
       LEFT JOIN riders r ON r.user_id = u.id
       WHERE u.id = $1`,
      [riderId]
    ),
    redis.hgetall(REDIS_KEYS.riderState(riderId)),
  ]);

  const user = userRes.rows[0];
  if (!user) return null;

  const lat = redisHash.lat !== undefined ? Number(redisHash.lat) : user.lat;
  const lng = redisHash.lng !== undefined ? Number(redisHash.lng) : user.lng;
  const ts = redisHash.ts !== undefined ? new Date(Number(redisHash.ts)).toISOString() : null;

  return {
    id: user.id,
    name: user.name,
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
    last_seen_at: ts ?? (user.last_seen_at ? user.last_seen_at.toISOString() : null),
  };
}

export async function listOrdersForActor(
  actor: AuthUser,
  filters: { status?: OrderStatus; limit: number; offset: number }
): Promise<SerializedOrder[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (actor.role === 'customer') {
    params.push(actor.id);
    conditions.push(`customer_id = $${params.length}`);
  } else if (actor.role === 'restaurant') {
    params.push(actor.id);
    conditions.push(`restaurant_id = $${params.length}`);
  } else if (actor.role === 'rider') {
    params.push(actor.id);
    conditions.push(`rider_id = $${params.length}`);
  }

  if (filters.status) {
    params.push(filters.status);
    conditions.push(`status = $${params.length}`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(filters.limit, filters.offset);

  const res = await pool.query<OrderRow>(
    `SELECT * FROM orders
     ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  return res.rows.map((r) => serializeOrder(r));
}
