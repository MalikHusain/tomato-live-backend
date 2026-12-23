import crypto from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { AppError } from '../../common/errors';
import { publishOrderEvent } from '../../common/events';
import { haversineKm } from '../../common/geoMath';
import { logger } from '../../common/logger';
import { recordDispatchAttempt, recordSweeperTick } from '../../common/metrics';
import {
  invalidateRiderOffersCache,
  readCachedRiderOffers,
  RiderPendingOfferItem,
  writeCachedRiderOffersIfUnchanged,
} from '../../common/offersCache';
import { config } from '../../config';
import { pool, withTx } from '../../db/pool';
import { createRedisClient, redis } from '../../db/redis';
import { OrderRow, registerDispatchHooks } from '../orders/stateMachine';
import { serializeOrder, SerializedOrder } from '../orders/orders.service';
import { findNearestRiders } from '../riders/geo';
import {
  addRiderActiveOrder,
  registerRiderPresenceHooks,
} from '../riders/riders.service';
import { findBatchCandidates } from './batching.service';
import { startSurgeWorker, stopSurgeWorker } from './surge.service';

const DISPATCH_QUEUE_NAME = 'tomato-dispatch';
const EXPIRY_QUEUE_NAME = 'tomato-offer-expiry';

interface DispatchJobData {
  orderId: string;
}

interface ExpiryJobData {
  offerId: string;
  orderId: string;
}

interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: 'pending' | 'accepted' | 'expired' | 'rejected' | 'cancelled';
  created_at: Date;
  expires_at: Date;
  responded_at: Date | null;
}

let dispatchQueue: Queue<DispatchJobData> | null = null;
let expiryQueue: Queue<ExpiryJobData> | null = null;
let dispatchWorker: Worker<DispatchJobData> | null = null;
let expiryWorker: Worker<ExpiryJobData> | null = null;
let readySweeperTimer: NodeJS.Timeout | null = null;
let expirySweeperTimer: NodeJS.Timeout | null = null;

function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(DISPATCH_QUEUE_NAME, {
      connection: createRedisClient('bull-dispatch-q'),
      prefix: config.BULLMQ_PREFIX,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: { count: 25, age: 3600 },
      },
      streams: { events: { maxLen: 100 } },
    });
  }
  return dispatchQueue;
}

function getExpiryQueue(): Queue<ExpiryJobData> {
  if (!expiryQueue) {
    expiryQueue = new Queue<ExpiryJobData>(EXPIRY_QUEUE_NAME, {
      connection: createRedisClient('bull-expiry-q'),
      prefix: config.BULLMQ_PREFIX,
      defaultJobOptions: {
        removeOnComplete: true,
        removeOnFail: { count: 25, age: 3600 },
      },
      streams: { events: { maxLen: 100 } },
    });
  }
  return expiryQueue;
}

export async function enqueueDispatch(
  orderId: string,
  delayMs = 0,
  retryTag?: string
): Promise<void> {
  const q = getDispatchQueue();
  // BullMQ forbids ':' in custom jobId, so use '-' delimiter
  const jobId = retryTag ? `dispatch-${orderId}-${retryTag}` : `dispatch-${orderId}`;
  await q.add(
    'dispatch',
    { orderId },
    {
      jobId,
      delay: delayMs,
      removeOnComplete: true,
      removeOnFail: { count: 25 },
    }
  );
}

/**
 * Schedules at most ONE pending delayed retry job per order in BullMQ (alternating
 * between `-retry-a` and `-retry-b` only if one is currently `active`), preventing
 * unbounded delayed-set growth under sustained load.
 */
export async function scheduleDispatchBackoffRetry(orderId: string, delayMs: number): Promise<void> {
  await redis
    .set(`dispatch:backoff:${orderId}`, '1', 'PX', Math.max(1500, delayMs + 500))
    .catch(() => {});

  if (!dispatchWorker) return;

  const q = getDispatchQueue();
  const idA = `dispatch-retry-a-${orderId}`;
  const idB = `dispatch-retry-b-${orderId}`;
  const [jobA, jobB] = await Promise.all([q.getJob(idA), q.getJob(idB)]);
  const [stateA, stateB] = await Promise.all([
    jobA ? jobA.getState().catch(() => 'unknown') : Promise.resolve(null),
    jobB ? jobB.getState().catch(() => 'unknown') : Promise.resolve(null),
  ]);

  // If a retry is already queued or delayed, do not add a second one
  if (
    stateA === 'delayed' ||
    stateA === 'waiting' ||
    stateA === 'prioritized' ||
    stateB === 'delayed' ||
    stateB === 'waiting' ||
    stateB === 'prioritized'
  ) {
    return;
  }

  const targetId = stateA === 'active' ? idB : idA;
  const targetJob = targetId === idA ? jobA : jobB;
  const targetState = targetId === idA ? stateA : stateB;
  if (targetJob && targetState !== 'active') {
    await targetJob.remove().catch(() => {});
  }

  await q.add(
    'dispatch',
    { orderId },
    {
      jobId: targetId,
      delay: Math.max(100, delayMs),
      removeOnComplete: true,
      removeOnFail: { count: 25 },
    }
  );
}

/**
 * Clears backoff cooldowns and promotes any delayed retry jobs immediately when
 * capacity frees (DELIVERED, rider online, offer expired/rejected).
 * Pass wakeTag for single-order events (exp/rej/off) so an active dispatch-<orderId>
 * job cannot cause BullMQ jobId deduplication to drop the follow-up attempt.
 */
export async function bypassDispatchBackoffAndWake(
  orderIds: string[],
  wakeTag?: string
): Promise<void> {
  if (orderIds.length === 0) return;

  const backoffKeys = orderIds.map((id) => `dispatch:backoff:${id}`);
  const hadBackoff = await redis.mget(backoffKeys).catch(() => [] as Array<string | null>);
  const backedOffIds = orderIds.filter((_, i) => Boolean(hadBackoff[i]));
  if (backedOffIds.length > 0) {
    await redis.del(...backedOffIds.map((id) => `dispatch:backoff:${id}`)).catch(() => {});
  }

  const q = getDispatchQueue();
  const backedOffSet = new Set(backedOffIds);

  await Promise.all(
    orderIds.map(async (orderId) => {
      try {
        if (backedOffSet.has(orderId)) {
          const [jobA, jobB] = await Promise.all([
            q.getJob(`dispatch-retry-a-${orderId}`),
            q.getJob(`dispatch-retry-b-${orderId}`),
          ]);
          for (const job of [jobA, jobB]) {
            if (!job) continue;
            const st = await job.getState().catch(() => 'unknown');
            if (st === 'delayed') {
              let promoted = false;
              try {
                await job.promote();
                promoted = true;
              } catch {
                promoted = false;
              }
              if (promoted) return;
            }
          }
        }
        // If wakeTag wasn't given but the primary dispatch-<orderId> job is currently active
        // (mid-scan before the slot freed), enqueue a single deduped '-wake' follow-up job.
        let effectiveTag = wakeTag;
        if (!effectiveTag) {
          const primaryJob = await q.getJob(`dispatch-${orderId}`).catch(() => undefined);
          const primaryState = primaryJob ? await primaryJob.getState().catch(() => null) : null;
          if (primaryState === 'active') {
            effectiveTag = 'wake';
          }
        }
        await enqueueDispatch(orderId, 0, effectiveTag);
      } catch (err) {
        logger.warn({ err, orderId }, 'Failed to bypass backoff and wake waiting order');
      }
    })
  );
}

export async function enqueueOfferExpiry(
  offerId: string,
  orderId: string,
  delayMs: number
): Promise<void> {
  const q = getExpiryQueue();
  await q.add(
    'expire-offer',
    { offerId, orderId },
    {
      jobId: `expire-${offerId}`,
      delay: Math.max(0, delayMs),
      removeOnComplete: true,
      removeOnFail: { count: 25 },
    }
  );
}

/**
 * Attempts to create exactly one pending offer for the nearest eligible online rider.
 * Uses strict lock order: order -> offer -> rider across all transactions to prevent deadlocks.
 */
export async function attemptDispatchForOrder(
  orderId: string,
  allowCooldownReset = true
): Promise<'offered' | 'not_ready' | 'already_has_live_offer' | 'no_candidates'> {
  recordDispatchAttempt();
  const orderRes = await pool.query<{
    id: string;
    status: string;
    rider_id: string | null;
    restaurant_id: string;
    surge_multiplier: number;
    dispatch_attempts: number;
    delivery_lat: number;
    delivery_lng: number;
    rest_lat: number;
    rest_lng: number;
    dispatch_exclude_after: Date | null;
    excluded_riders: string[] | null;
  }>(
    `SELECT o.id, o.status, o.rider_id, o.restaurant_id, o.surge_multiplier, o.dispatch_attempts,
            o.delivery_lat, o.delivery_lng, o.dispatch_exclude_after,
            u.lat AS rest_lat, u.lng AS rest_lng,
            ARRAY(
              SELECT DISTINCT f.rider_id
              FROM offers f
              WHERE f.order_id = o.id
                AND f.created_at >= COALESCE(o.dispatch_exclude_after, '-infinity'::timestamptz)
            ) AS excluded_riders
     FROM orders o
     JOIN users u ON u.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  const ord = orderRes.rows[0];
  if (!ord || ord.status !== 'READY' || ord.rider_id !== null) {
    return 'not_ready';
  }

  const excludeIds = ord.excluded_riders ?? [];
  const triedIds = new Set<string>(excludeIds);

  const highSurge = config.SURGE_ENABLED && Number(ord.surge_multiplier) >= 1.5;
  const radiusTiers = highSurge
    ? Array.from(
        new Set([
          Math.max(config.DISPATCH_RADIUS_KM, 8),
          Math.max(config.DISPATCH_RADIUS_KM, 10),
        ])
      )
    : Array.from(
        new Set([
          config.DISPATCH_RADIUS_KM,
          Math.max(config.DISPATCH_RADIUS_KM, 8),
          Math.max(config.DISPATCH_RADIUS_KM, 10),
        ])
      );

  const tryOfferCandidate = async (candidate: { riderId: string; distanceKm: number }) => {
    let txOutcome:
      | { outcome: 'offered'; offer: OfferRow }
      | { outcome: 'abort' }
      | { outcome: 'try_next' };

    try {
      txOutcome = await withTx(async (client) => {
        // Lock order FIRST (fixed lock order: order -> offer -> rider)
        const lockedOrderRes = await client.query<{ status: string; rider_id: string | null }>(
          `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
          [orderId]
        );
        const lockedOrder = lockedOrderRes.rows[0];
        if (!lockedOrder || lockedOrder.status !== 'READY' || lockedOrder.rider_id !== null) {
          return { outcome: 'abort' };
        }

        // Atomic capacity reservation on rider: DB prevents > capacity
        const reserveRes = await client.query<{ user_id: string }>(
          `UPDATE riders
           SET reserved_slots = reserved_slots + 1
           WHERE user_id = $1 AND is_online = true AND reserved_slots < capacity
           RETURNING user_id`,
          [candidate.riderId]
        );
        if ((reserveRes.rowCount ?? 0) === 0) {
          return { outcome: 'try_next' };
        }

        // Partial unique index idx_offers_one_live_per_order rejects >1 live offer (23505)
        const offerInsertRes = await client.query<OfferRow>(
          `INSERT INTO offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'pending', now() + make_interval(secs => $3))
           RETURNING *`,
          [orderId, candidate.riderId, config.OFFER_TTL_SECONDS]
        );
        const offer = offerInsertRes.rows[0];

        await client.query(
          `UPDATE orders
           SET dispatch_attempts = dispatch_attempts + 1, dispatch_state = 'offered'
           WHERE id = $1`,
          [orderId]
        );

        await client.query(
          `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
           VALUES ($1, 'OFFER_CREATED', 'READY', 'READY', 'system:dispatch', $2::jsonb)`,
          [
            orderId,
            JSON.stringify({
              offer_id: offer.id,
              rider_id: offer.rider_id,
              expires_at: offer.expires_at.toISOString(),
              distance_km: candidate.distanceKm,
            }),
          ]
        );

        return { outcome: 'offered', offer };
      });
    } catch (err: unknown) {
      const pgErr = err as { code?: string };
      // Partial unique index idx_offers_one_live_per_order guarantees at most 1 live offer
      if (pgErr.code === '23505') {
        return { status: 'abort' as const };
      }
      throw err;
    }

    if (txOutcome.outcome === 'abort') {
      return { status: 'abort' as const };
    }
    if (txOutcome.outcome === 'offered') {
      return { status: 'offered' as const, offer: txOutcome.offer };
    }
    return { status: 'try_next' as const };
  };

  const publishCreatedOffer = async (offer: OfferRow) => {
    const ttlMs = Math.max(200, offer.expires_at.getTime() - Date.now());
    await invalidateRiderOffersCache(offer.rider_id);
    await Promise.all([
      enqueueOfferExpiry(offer.id, orderId, ttlMs).catch((err) =>
        logger.warn(
          { err, offerId: offer.id },
          'Failed to schedule BullMQ expiry job; sweeper will handle'
        )
      ),
      publishOrderEvent({
        type: 'offer',
        order_id: orderId,
        at: new Date().toISOString(),
        data: {
          offer_id: offer.id,
          rider_id: offer.rider_id,
          expires_at: offer.expires_at.toISOString(),
        },
      }),
      redis
        .publish(
          `rider:events:${offer.rider_id}`,
          JSON.stringify({
            type: 'offer',
            offer_id: offer.id,
            order_id: orderId,
            expires_at: offer.expires_at.toISOString(),
          })
        )
        .catch(() => {}),
    ]);
  };

  // Bonus 3: Prefer conservative 2-order batch candidate before regular nearest search
  if (config.BATCHING_ENABLED) {
    const batchCandidates = await findBatchCandidates({
      orderId,
      restaurantId: ord.restaurant_id,
      restLat: ord.rest_lat,
      restLng: ord.rest_lng,
      deliveryLat: ord.delivery_lat,
      deliveryLng: ord.delivery_lng,
      excludeIds: triedIds,
    });
    for (const bc of batchCandidates) {
      triedIds.add(bc.riderId);
      const result = await tryOfferCandidate({ riderId: bc.riderId, distanceKm: bc.distanceKm });
      if (result.status === 'abort') {
        return 'already_has_live_offer';
      }
      if (result.status === 'offered') {
        await publishCreatedOffer(result.offer);
        return 'offered';
      }
    }
  }

  for (const radiusKm of radiusTiers) {
    // Query COUNT 50 first; if all 50 are at capacity, expand to COUNT 200 before next radius
    for (const fetchCount of [50, 200]) {
      const candidates = await findNearestRiders({
        lat: ord.rest_lat,
        lng: ord.rest_lng,
        radiusKm,
        count: fetchCount,
        excludeIds: Array.from(triedIds),
      });

      const freshCandidates = candidates.filter((c) => !triedIds.has(c.riderId));
      for (const c of freshCandidates) {
        triedIds.add(c.riderId);
      }

      if (freshCandidates.length > 0) {
        // Batch pre-filter riders with free capacity to avoid wasted rollbacks under burst load;
        // the atomic UPDATE ... WHERE reserved_slots < capacity inside withTx remains authoritative.
        const availRes = await pool.query<{ user_id: string; reserved_slots: number }>(
          `SELECT user_id, reserved_slots FROM riders
           WHERE user_id = ANY($1::uuid[]) AND is_online = true AND reserved_slots < capacity`,
          [freshCandidates.map((c) => c.riderId)]
        );
        const reservedByRider = new Map(availRes.rows.map((r) => [r.user_id, r.reserved_slots]));

        let orderedCandidates = freshCandidates.filter((c) => reservedByRider.has(c.riderId));
        if (highSurge && orderedCandidates.length > 1) {
          // Under high surge (>=1.5), among candidates within 15% of nearest free rider, prefer lowest load
          const nearestDist = orderedCandidates[0].distanceKm;
          const threshold = nearestDist * 1.15;
          const nearBand = orderedCandidates
            .filter((c) => c.distanceKm <= threshold)
            .sort(
              (a, b) =>
                (reservedByRider.get(a.riderId) ?? 0) - (reservedByRider.get(b.riderId) ?? 0) ||
                a.distanceKm - b.distanceKm
            );
          const restCandidates = orderedCandidates.filter((c) => c.distanceKm > threshold);
          orderedCandidates = [...nearBand, ...restCandidates];
        }

        for (const candidate of orderedCandidates) {
          const result = await tryOfferCandidate(candidate);
          if (result.status === 'abort') {
            return 'already_has_live_offer';
          }
          if (result.status === 'offered') {
            await publishCreatedOffer(result.offer);
            return 'offered';
          }
        }
      }

      // Only expand to COUNT 200 if the COUNT 50 query was saturated
      if (candidates.length < 50) break;
    }
  }

  // Exponential backoff prevents retry storms when all city riders are busy, while
  // capacity-freed / rider-online hooks still wake waiting orders immediately.
  const expDelayMs = Math.min(30_000, 3_000 * Math.pow(2, Math.min(4, ord.dispatch_attempts)));
  let nextDelayMs = expDelayMs;
  if (allowCooldownReset && excludeIds.length > 0) {
    const anyOnline = await findNearestRiders({
      lat: ord.rest_lat,
      lng: ord.rest_lng,
      radiusKm: radiusTiers[radiusTiers.length - 1],
      count: 1,
    });
    if (anyOnline.length > 0) {
      const lastRes = await pool.query<{ last_at: Date | null }>(
        `SELECT max(COALESCE(responded_at, expires_at)) AS last_at
         FROM offers
         WHERE order_id = $1
           AND created_at >= COALESCE($2::timestamptz, '-infinity'::timestamptz)`,
        [orderId, ord.dispatch_exclude_after]
      );
      const lastAt = lastRes.rows[0]?.last_at;
      const cooldownMs = config.DISPATCH_EXCLUSION_COOLDOWN_SECONDS * 1000;
      const elapsedMs = lastAt ? Date.now() - lastAt.getTime() : cooldownMs;

      if (elapsedMs >= cooldownMs) {
        await pool.query(`UPDATE orders SET dispatch_exclude_after = now() WHERE id = $1`, [
          orderId,
        ]);
        return attemptDispatchForOrder(orderId, false);
      }
      nextDelayMs = Math.max(100, cooldownMs - elapsedMs + 50);
    }
  }

  // No candidate available right now: increment attempts and schedule 1 deduped backoff retry
  await pool.query(
    `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, dispatch_state = 'pending' WHERE id = $1 AND status = 'READY' AND rider_id IS NULL`,
    [orderId]
  );

  await scheduleDispatchBackoffRetry(orderId, nextDelayMs).catch((err) =>
    logger.warn({ err, orderId }, 'Failed to schedule dispatch backoff retry')
  );

  return 'no_candidates';
}

export async function expireOffer(offerId: string, knownOrderId?: string): Promise<boolean> {
  let orderId = knownOrderId;
  if (!orderId) {
    const lookup = await pool.query<{ order_id: string }>(
      `SELECT order_id FROM offers WHERE id = $1`,
      [offerId]
    );
    orderId = lookup.rows[0]?.order_id;
    if (!orderId) return false;
  }

  const res = await withTx<{
    expired: boolean;
    riderId?: string;
    shouldRedispatch?: boolean;
  }>(async (client) => {
    // Fixed lock order: order -> offer -> rider
    const orderRes = await client.query<{ status: string; rider_id: string | null }>(
      `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );
    const order = orderRes.rows[0];
    if (!order) return { expired: false };

    const offerRes = await client.query<OfferRow>(
      `SELECT * FROM offers
       WHERE id = $1 AND status = 'pending' AND expires_at <= now()
       FOR UPDATE SKIP LOCKED`,
      [offerId]
    );
    const offer = offerRes.rows[0];
    if (!offer) return { expired: false };

    await client.query(
      `UPDATE offers SET status = 'expired', responded_at = now() WHERE id = $1`,
      [offer.id]
    );

    await client.query(
      `UPDATE riders SET reserved_slots = GREATEST(0, reserved_slots - 1) WHERE user_id = $1`,
      [offer.rider_id]
    );

    const shouldRedispatch = order.status === 'READY' && order.rider_id === null;
    if (shouldRedispatch) {
      await client.query(`UPDATE orders SET dispatch_state = 'pending' WHERE id = $1`, [orderId]);
    }

    await client.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
       VALUES ($1, 'OFFER_EXPIRED', $2, $2, 'system:expiry', $3::jsonb)`,
      [
        orderId,
        order.status,
        JSON.stringify({ offer_id: offer.id, rider_id: offer.rider_id }),
      ]
    );

    return { expired: true, riderId: offer.rider_id, shouldRedispatch };
  });

  if (res.expired) {
    if (res.riderId) {
      await invalidateRiderOffersCache(res.riderId);
    }
    if (res.shouldRedispatch) {
      await bypassDispatchBackoffAndWake([orderId], `exp-${offerId}`);
    }
    await enqueueWaitingReadyOrders();
  }

  return res.expired;
}

export async function expireOffersForRider(riderId: string): Promise<number> {
  const pendingRes = await pool.query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'pending'`,
    [riderId]
  );

  let count = 0;
  for (const row of pendingRes.rows) {
    const res = await withTx<{ expired: boolean; shouldRedispatch: boolean }>(async (client) => {
      const orderRes = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [row.order_id]
      );
      const order = orderRes.rows[0];
      if (!order) return { expired: false, shouldRedispatch: false };

      const offerRes = await client.query<OfferRow>(
        `SELECT * FROM offers WHERE id = $1 AND status = 'pending' FOR UPDATE`,
        [row.id]
      );
      const offer = offerRes.rows[0];
      if (!offer) return { expired: false, shouldRedispatch: false };

      await client.query(
        `UPDATE offers SET status = 'expired', responded_at = now() WHERE id = $1`,
        [offer.id]
      );
      await client.query(
        `UPDATE riders SET reserved_slots = GREATEST(0, reserved_slots - 1) WHERE user_id = $1`,
        [riderId]
      );

      const shouldRedispatch = order.status === 'READY' && order.rider_id === null;
      if (shouldRedispatch) {
        await client.query(`UPDATE orders SET dispatch_state = 'pending' WHERE id = $1`, [
          row.order_id,
        ]);
      }

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
         VALUES ($1, 'OFFER_EXPIRED', $2, $2, 'system:rider_offline', $3::jsonb)`,
        [
          row.order_id,
          order.status,
          JSON.stringify({ offer_id: offer.id, rider_id: riderId, reason: 'rider_offline' }),
        ]
      );

      return { expired: true, shouldRedispatch };
    });

    if (res.expired) {
      count++;
      await invalidateRiderOffersCache(riderId);
      if (res.shouldRedispatch) {
        await bypassDispatchBackoffAndWake([row.order_id], `off-${row.id}`);
      }
    }
  }

  return count;
}

export async function sweepExpiredOffers(): Promise<number> {
  const t0 = performance.now();
  const expiredRes = await pool.query<{ id: string; order_id: string }>(
    `SELECT id, order_id
     FROM offers
     WHERE status = 'pending' AND expires_at <= now()
     ORDER BY expires_at ASC
     LIMIT 100`
  );

  let count = 0;
  for (const row of expiredRes.rows) {
    if (await expireOffer(row.id, row.order_id)) {
      count++;
    }
  }
  recordSweeperTick('expired_offers', performance.now() - t0, expiredRes.rows.length, count);
  return count;
}

export async function sweepUnassignedReadyOrders(
  minAgeMs = 0,
  respectBackoff = false,
  limit = 200
): Promise<number> {
  const t0 = performance.now();
  const safeLimit = Math.min(200, Math.max(1, limit));
  const readyRes = await pool.query<{ id: string }>(
    `SELECT o.id
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND ($1::int <= 0 OR o.dispatch_attempts > 0 OR o.ready_at <= now() - make_interval(secs => $1::float8 / 1000.0))
       AND NOT EXISTS (
         SELECT 1 FROM offers f
         WHERE f.order_id = o.id AND f.status IN ('pending', 'accepted')
       )
     ORDER BY o.ready_at ASC NULLS LAST
     LIMIT $2`,
    [minAgeMs, safeLimit]
  );

  let rows = readyRes.rows;
  if (respectBackoff && rows.length > 0) {
    const backoffVals = await redis
      .mget(rows.map((r) => `dispatch:backoff:${r.id}`))
      .catch(() => [] as Array<string | null>);
    rows = rows.filter((_, idx) => !backoffVals[idx]);
  }

  if (!respectBackoff) {
    await bypassDispatchBackoffAndWake(rows.map((r) => r.id));
  } else {
    await Promise.all(
      rows.map((row) =>
        enqueueDispatch(row.id).catch((err) =>
          logger.warn({ err, orderId: row.id }, 'Sweeper failed to enqueue dispatch')
        )
      )
    );
  }
  recordSweeperTick('unassigned_ready', performance.now() - t0, readyRes.rows.length, rows.length);
  return rows.length;
}

let waitingSweepTimer: NodeJS.Timeout | null = null;
let waitingSweepInFlight: Promise<number> | null = null;
let waitingSweepPendingAgain = false;
let waitingSlotsFreedCount = 0;

function scheduleWaitingReadySweep(): void {
  if (waitingSweepTimer) return;
  const coalesceMs = config.LOW_RESOURCE_MODE ? 100 : 50;
  waitingSweepTimer = setTimeout(() => {
    waitingSweepTimer = null;
    if (waitingSweepInFlight) {
      waitingSweepPendingAgain = true;
      return;
    }
    waitingSweepPendingAgain = false;
    // Scale wakeup batch to slots actually freed (avoids stampeding 50 orders when 1 slot frees)
    const freed = Math.max(1, waitingSlotsFreedCount);
    waitingSlotsFreedCount = 0;
    const limit = Math.min(20, Math.max(2, freed));
    waitingSweepInFlight = sweepUnassignedReadyOrders(100, false, limit)
      .catch(() => 0)
      .finally(() => {
        waitingSweepInFlight = null;
        if (waitingSweepPendingAgain) {
          waitingSweepPendingAgain = false;
          scheduleWaitingReadySweep();
        }
      });
  }, coalesceMs);
  waitingSweepTimer.unref();
}

export async function enqueueWaitingReadyOrders(): Promise<void> {
  // Coalesce burst slot-free events while bounding wakeup batch to freed capacity;
  // enqueueDispatch deduplicates per order so waiting orders cannot flood BullMQ.
  waitingSlotsFreedCount = Math.min(50, waitingSlotsFreedCount + 1);
  if (waitingSweepInFlight) {
    waitingSweepPendingAgain = true;
    return;
  }
  scheduleWaitingReadySweep();
}

export async function getDelayedDispatchJobsCount(): Promise<number> {
  return getDispatchQueue().getDelayedCount();
}

export async function listRiderPendingOffers(riderId: string): Promise<RiderPendingOfferItem[]> {
  const cachedRead = await readCachedRiderOffers(riderId);
  if (cachedRead.hit) {
    return cachedRead.offers;
  }

  const res = await pool.query<{
    offer_id: string;
    order_id: string;
    status: string;
    created_at: Date;
    expires_at: Date;
    restaurant_id: string;
    rest_lat: number;
    rest_lng: number;
    delivery_lat: number;
    delivery_lng: number;
    rider_lat: number;
    rider_lng: number;
  }>(
    `SELECT f.id AS offer_id, f.order_id, f.status, f.created_at, f.expires_at,
            o.restaurant_id, rest.lat AS rest_lat, rest.lng AS rest_lng,
            o.delivery_lat, o.delivery_lng,
            ru.lat AS rider_lat, ru.lng AS rider_lng
     FROM offers f
     JOIN orders o ON o.id = f.order_id
     JOIN users rest ON rest.id = o.restaurant_id
     JOIN users ru ON ru.id = f.rider_id
     WHERE f.rider_id = $1
       AND f.status = 'pending'
       AND f.expires_at > now()
     ORDER BY f.created_at ASC`,
    [riderId]
  );

  const items: RiderPendingOfferItem[] = res.rows.map((row) => {
    const rLat = cachedRead.cachedLat ?? row.rider_lat;
    const rLng = cachedRead.cachedLng ?? row.rider_lng;
    return {
      offer_id: row.offer_id,
      order_id: row.order_id,
      status: row.status,
      created_at: row.created_at.toISOString(),
      expires_at: row.expires_at.toISOString(),
      restaurant_id: row.restaurant_id,
      restaurant_lat: row.rest_lat,
      restaurant_lng: row.rest_lng,
      delivery_lat: row.delivery_lat,
      delivery_lng: row.delivery_lng,
      distance_km: Number(haversineKm(rLat, rLng, row.rest_lat, row.rest_lng).toFixed(3)),
    };
  });

  await writeCachedRiderOffersIfUnchanged(riderId, cachedRead.verBefore, items);
  return items;
}

export async function acceptOffer(
  riderId: string,
  offerId: string
): Promise<{
  ok: true;
  offer_id: string;
  order_id: string;
  status: 'accepted';
  order: SerializedOrder;
}> {
  const lookup = await pool.query<{ order_id: string; rider_id: string }>(
    `SELECT order_id, rider_id FROM offers WHERE id = $1`,
    [offerId]
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
  }
  if (found.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
  }

  let expiredPendingOffer = false;

  const txResult = await withTx<{
    order: OrderRow;
    idempotent: boolean;
  }>(async (client) => {
    // Fixed lock order: order -> offer -> rider
    const orderRes = await client.query<OrderRow>(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [found.order_id]
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${found.order_id} not found`);
    }

    const offerRes = await client.query<OfferRow & { not_expired: boolean }>(
      `SELECT *, (expires_at > now()) AS not_expired
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
    }
    if (offer.rider_id !== riderId) {
      throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
    }

    // Idempotent accept: already accepted by this rider
    if (offer.status === 'accepted') {
      return { order, idempotent: true };
    }

    // DB clock decides expiry: even if expiry worker hasn't run, a late accept cannot steal the order
    if (offer.status !== 'pending' || !offer.not_expired) {
      if (offer.status === 'pending' && !offer.not_expired) {
        expiredPendingOffer = true;
      }
      throw new AppError(409, 'OFFER_EXPIRED', 'Offer has expired or is no longer pending');
    }

    const assignRes = await client.query<OrderRow>(
      `UPDATE orders
       SET rider_id = $1, assigned_at = now(), dispatch_state = 'assigned', version = version + 1
       WHERE id = $2 AND rider_id IS NULL AND status = 'READY'
       RETURNING *`,
      [riderId, order.id]
    );

    if ((assignRes.rowCount ?? 0) === 0) {
      // Order was already cancelled or assigned elsewhere: clean up offer & release slot
      await client.query(
        `UPDATE offers SET status = 'cancelled', responded_at = now() WHERE id = $1`,
        [offer.id]
      );
      await client.query(
        `UPDATE riders SET reserved_slots = GREATEST(0, reserved_slots - 1) WHERE user_id = $1`,
        [riderId]
      );
      throw new AppError(
        409,
        'ILLEGAL_TRANSITION',
        'Order is no longer available for assignment'
      );
    }

    let updatedOrder = assignRes.rows[0];

    // If BATCHING_ENABLED and rider already holds another unbatched live order, link both symmetrically.
    // Locking `riders FOR UPDATE` serializes concurrent accepts on the same rider (order -> offer -> rider),
    // so the second accept always sees the first committed order cleanly, while SKIP LOCKED prevents deadlocks.
    if (config.BATCHING_ENABLED) {
      await client.query(`SELECT user_id FROM riders WHERE user_id = $1 FOR UPDATE`, [riderId]);
      const peerRes = await client.query<{ id: string; batch_id: string | null }>(
        `SELECT id, batch_id
         FROM orders
         WHERE rider_id = $1
           AND id <> $2
           AND status IN ('READY', 'PICKED_UP')
           AND batched_with IS NULL
         ORDER BY assigned_at ASC NULLS LAST
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [riderId, updatedOrder.id]
      );
      const peer = peerRes.rows[0];
      if (peer) {
        const batchId = peer.batch_id ?? crypto.randomUUID();
        const batchUpdate = await client.query<OrderRow>(
          `UPDATE orders SET batched_with = $1, batch_id = $2 WHERE id = $3 RETURNING *`,
          [peer.id, batchId, updatedOrder.id]
        );
        updatedOrder = batchUpdate.rows[0];
        await client.query(
          `UPDATE orders SET batched_with = $1, batch_id = $2 WHERE id = $3`,
          [updatedOrder.id, batchId, peer.id]
        );
      }
    }

    await client.query(
      `UPDATE offers SET status = 'accepted', responded_at = now() WHERE id = $1`,
      [offer.id]
    );

    await client.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
       VALUES ($1, 'RIDER_ASSIGNED', 'READY', 'READY', $2, $3::jsonb)`,
      [
        updatedOrder.id,
        `rider:${riderId}`,
        JSON.stringify({ offer_id: offer.id, rider_id: riderId }),
      ]
    );

    return { order: updatedOrder, idempotent: false };
  }).catch(async (err) => {
    if (expiredPendingOffer) {
      // Immediately expire and hand off to the next rider rather than waiting for the 2s sweeper
      await expireOffer(offerId, found.order_id).catch(() => {});
    }
    throw err;
  });

  if (!txResult.idempotent) {
    await Promise.all([
      invalidateRiderOffersCache(riderId),
      addRiderActiveOrder(riderId, txResult.order.id),
    ]);
    await publishOrderEvent({
      type: 'rider_assigned',
      order_id: txResult.order.id,
      at: new Date().toISOString(),
      data: {
        rider_id: riderId,
        offer_id: offerId,
        status: txResult.order.status,
      },
    });
  }

  return {
    ok: true,
    offer_id: offerId,
    order_id: txResult.order.id,
    status: 'accepted',
    order: serializeOrder(txResult.order),
  };
}

export async function rejectOffer(
  riderId: string,
  offerId: string
): Promise<{ ok: true; offer_id: string; order_id: string; status: 'rejected' }> {
  const lookup = await pool.query<{ order_id: string; rider_id: string }>(
    `SELECT order_id, rider_id FROM offers WHERE id = $1`,
    [offerId]
  );
  const found = lookup.rows[0];
  if (!found) {
    throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
  }
  if (found.rider_id !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
  }

  const res = await withTx<{ shouldRedispatch: boolean; alreadyRejected: boolean }>(
    async (client) => {
      const orderRes = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [found.order_id]
      );
      const order = orderRes.rows[0];
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${found.order_id} not found`);
      }

      const offerRes = await client.query<OfferRow>(
        `SELECT * FROM offers WHERE id = $1 FOR UPDATE`,
        [offerId]
      );
      const offer = offerRes.rows[0];
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
      }

      if (offer.status === 'rejected') {
        return { shouldRedispatch: false, alreadyRejected: true };
      }
      if (offer.status !== 'pending') {
        throw new AppError(409, 'OFFER_EXPIRED', `Cannot reject offer in status '${offer.status}'`);
      }

      await client.query(
        `UPDATE offers SET status = 'rejected', responded_at = now() WHERE id = $1`,
        [offer.id]
      );
      await client.query(
        `UPDATE riders SET reserved_slots = GREATEST(0, reserved_slots - 1) WHERE user_id = $1`,
        [riderId]
      );

      const shouldRedispatch = order.status === 'READY' && order.rider_id === null;
      if (shouldRedispatch) {
        await client.query(`UPDATE orders SET dispatch_state = 'pending' WHERE id = $1`, [
          found.order_id,
        ]);
      }

      await client.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
         VALUES ($1, 'OFFER_REJECTED', $2, $2, $3, $4::jsonb)`,
        [
          found.order_id,
          order.status,
          `rider:${riderId}`,
          JSON.stringify({ offer_id: offer.id, rider_id: riderId }),
        ]
      );

      return { shouldRedispatch, alreadyRejected: false };
    }
  );

  if (!res.alreadyRejected) {
    await invalidateRiderOffersCache(riderId);
  }
  if (res.shouldRedispatch) {
    await bypassDispatchBackoffAndWake([found.order_id], `rej-${offerId}`);
  }
  if (!res.alreadyRejected) {
    await enqueueWaitingReadyOrders();
  }

  return {
    ok: true,
    offer_id: offerId,
    order_id: found.order_id,
    status: 'rejected',
  };
}

export async function getDispatchQueueCounts(): Promise<{
  dispatch_waiting: number;
  dispatch_delayed: number;
  dispatch_active: number;
}> {
  const counts = await getDispatchQueue()
    .getJobCounts('waiting', 'delayed', 'active')
    .catch(() => ({ waiting: 0, delayed: 0, active: 0 }));
  return {
    dispatch_waiting: counts.waiting ?? 0,
    dispatch_delayed: counts.delayed ?? 0,
    dispatch_active: counts.active ?? 0,
  };
}

export async function getSystemInvariants() {
  const [
    multiLiveRes,
    multiAcceptedRes,
    overCapRes,
    slotMismatchRes,
    readyMissingOfferRes,
  ] = await Promise.all([
    pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM (
         SELECT order_id FROM offers WHERE status IN ('pending', 'accepted')
         GROUP BY order_id HAVING count(*) > 1
       ) t`
    ),
    pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM (
         SELECT order_id FROM offers WHERE status = 'accepted'
         GROUP BY order_id HAVING count(*) > 1
       ) t`
    ),
    pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM riders WHERE reserved_slots < 0 OR reserved_slots > capacity`
    ),
    pool.query<{ c: number }>(
      `SELECT count(*)::int AS c
       FROM riders r
       WHERE r.reserved_slots != (
         (SELECT count(*)::int FROM offers o WHERE o.rider_id = r.user_id AND o.status = 'pending')
         +
         (SELECT count(*)::int FROM orders ord WHERE ord.rider_id = r.user_id AND ord.status IN ('READY', 'PICKED_UP'))
       )`
    ),
    pool.query<{ c: number }>(
      `SELECT count(*)::int AS c
       FROM orders ord
       WHERE ord.status = 'READY'
         AND ord.rider_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM offers o
           WHERE o.order_id = ord.id AND o.rider_id = ord.rider_id AND o.status = 'accepted'
         )`
    ),
  ]);

  const counts = {
    orders_with_multiple_live_offers: multiLiveRes.rows[0].c,
    orders_with_multiple_accepted_offers: multiAcceptedRes.rows[0].c,
    riders_over_capacity: overCapRes.rows[0].c,
    riders_reserved_slots_mismatch: slotMismatchRes.rows[0].c,
    ready_orders_missing_accepted_offer: readyMissingOfferRes.rows[0].c,
  };

  const total_violations = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return {
    ok: total_violations === 0,
    total_violations,
    ...counts,
  };
}

export function registerAllDispatchHooks(): void {
  registerDispatchHooks({
    onOrderReady: async (orderId) => {
      await enqueueDispatch(orderId);
    },
    onRiderSlotFreed: async () => {
      await enqueueWaitingReadyOrders();
    },
  });

  registerRiderPresenceHooks({
    onRiderOnline: async () => {
      await enqueueWaitingReadyOrders();
    },
    expireOffersForRider: async (riderId) => {
      await expireOffersForRider(riderId);
    },
  });
}

export function startDispatchWorkers(): void {
  registerAllDispatchHooks();

  if (!dispatchWorker) {
    dispatchWorker = new Worker<DispatchJobData>(
      DISPATCH_QUEUE_NAME,
      async (job) => {
        await attemptDispatchForOrder(job.data.orderId);
      },
      {
        connection: createRedisClient('bull-dispatch-w'),
        prefix: config.BULLMQ_PREFIX,
        concurrency: config.DISPATCH_CONCURRENCY,
      }
    );
    dispatchWorker.on('failed', (job, err) => {
      logger.error({ err, jobId: job?.id }, 'Dispatch worker job failed');
    });
  }

  if (!expiryWorker) {
    expiryWorker = new Worker<ExpiryJobData>(
      EXPIRY_QUEUE_NAME,
      async (job) => {
        await expireOffer(job.data.offerId, job.data.orderId);
      },
      {
        connection: createRedisClient('bull-expiry-w'),
        prefix: config.BULLMQ_PREFIX,
        concurrency: config.DISPATCH_CONCURRENCY,
      }
    );
    expiryWorker.on('failed', (job, err) => {
      logger.error({ err, jobId: job?.id }, 'Expiry worker job failed');
    });
  }

  let readySweepInFlight = false;
  const readySweepIntervalMs = config.LOW_RESOURCE_MODE ? 5_000 : 3_000;
  if (!readySweeperTimer) {
    readySweeperTimer = setInterval(() => {
      if (readySweepInFlight) return;
      readySweepInFlight = true;
      void sweepUnassignedReadyOrders(0, true, 200)
        .catch((err) => logger.error({ err }, 'Error in ready-orders dispatch sweeper'))
        .finally(() => {
          readySweepInFlight = false;
        });
    }, readySweepIntervalMs);
    readySweeperTimer.unref();
  }

  let expirySweepInFlight = false;
  const expirySweepIntervalMs = config.LOW_RESOURCE_MODE ? 3_000 : 2_000;
  if (!expirySweeperTimer) {
    expirySweeperTimer = setInterval(() => {
      if (expirySweepInFlight) return;
      expirySweepInFlight = true;
      void sweepExpiredOffers()
        .catch((err) => logger.error({ err }, 'Error in expired-offers sweeper'))
        .finally(() => {
          expirySweepInFlight = false;
        });
    }, expirySweepIntervalMs);
    expirySweeperTimer.unref();
  }

  startSurgeWorker();
}

export async function resetDispatchQueuesForTests(): Promise<void> {
  const dq = getDispatchQueue();
  const eq = getExpiryQueue();
  await dq.obliterate({ force: true }).catch(() => {});
  await eq.obliterate({ force: true }).catch(() => {});
}

export async function closeDispatchQueues(): Promise<void> {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
  if (expiryQueue) {
    await expiryQueue.close();
    expiryQueue = null;
  }
}

export async function stopDispatchWorkers(): Promise<void> {
  await stopSurgeWorker();
  if (waitingSweepTimer) {
    clearTimeout(waitingSweepTimer);
    waitingSweepTimer = null;
  }
  waitingSweepPendingAgain = false;
  waitingSlotsFreedCount = 0;
  if (waitingSweepInFlight) {
    await waitingSweepInFlight.catch(() => 0);
  }
  if (readySweeperTimer) {
    clearInterval(readySweeperTimer);
    readySweeperTimer = null;
  }
  if (expirySweeperTimer) {
    clearInterval(expirySweeperTimer);
    expirySweeperTimer = null;
  }
  const workersToClose: Array<Promise<void>> = [];
  if (dispatchWorker) {
    const w = dispatchWorker;
    dispatchWorker = null;
    workersToClose.push(w.close());
  }
  if (expiryWorker) {
    const w = expiryWorker;
    expiryWorker = null;
    workersToClose.push(w.close());
  }
  if (workersToClose.length > 0) {
    await Promise.all(workersToClose);
  }
  await closeDispatchQueues();
}
