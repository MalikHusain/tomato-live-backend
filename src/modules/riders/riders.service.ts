import { AuthUser } from '../../common/auth';
import { AppError } from '../../common/errors';
import { ORDER_CHANNEL_PREFIX } from '../../common/events';
import { haversineKm } from '../../common/geoMath';
import { logger } from '../../common/logger';
import { recordSweeperTick } from '../../common/metrics';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { redis } from '../../db/redis';
import { REDIS_KEYS } from '../auth/auth.service';
import { findNearestRiders } from './geo';

const MAX_SPEED_KMH = 150;
const HISTORY_SAMPLE_MOD = 6;
let sampleCounter = 0;

export interface LocationPingInput {
  lat: number;
  lng: number;
  ts?: number;
  speed?: number;
  heading?: number;
}

export interface LocationPingResult {
  ok: true;
  status: 'accepted' | 'stale' | 'ignored_jump';
  ignored: boolean;
}

export interface RiderPresenceHooks {
  onRiderOnline?: (riderId: string) => Promise<void>;
  expireOffersForRider?: (riderId: string) => Promise<void>;
  onActiveOrderLocation?: (
    riderId: string,
    activeOrderIds: string[],
    coords: { lat: number; lng: number; speed: number; ts: number }
  ) => Promise<void>;
}

const hooks: RiderPresenceHooks = {};

export function registerRiderPresenceHooks(newHooks: RiderPresenceHooks): void {
  if (newHooks.onRiderOnline) hooks.onRiderOnline = newHooks.onRiderOnline;
  if (newHooks.expireOffersForRider) hooks.expireOffersForRider = newHooks.expireOffersForRider;
  if (newHooks.onActiveOrderLocation) hooks.onActiveOrderLocation = newHooks.onActiveOrderLocation;
}

export async function addRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  await redis.sadd(REDIS_KEYS.riderActiveOrders(riderId), orderId);
}

export async function removeRiderActiveOrder(riderId: string, orderId: string): Promise<void> {
  await redis.srem(REDIS_KEYS.riderActiveOrders(riderId), orderId);
}

export async function getRiderActiveOrders(riderId: string): Promise<string[]> {
  return redis.smembers(REDIS_KEYS.riderActiveOrders(riderId));
}

function normalizeTimestampMs(ts?: number): number {
  if (ts === undefined) return Date.now();
  // Support both Unix seconds and Unix milliseconds cleanly
  return ts < 1e12 ? Math.round(ts * 1000) : Math.round(ts);
}

/**
 * Hot-path location ingestion: steady-state pings touch ONLY Redis (1 read pipeline +
 * 1 write pipeline) with zero PostgreSQL queries. Postgres is updated only on offline->online transitions.
 */
export async function ingestRiderLocation(
  riderId: string,
  input: LocationPingInput
): Promise<LocationPingResult> {
  const pingTs = normalizeTimestampMs(input.ts);
  const stateKey = REDIS_KEYS.riderState(riderId);
  const activeKey = REDIS_KEYS.riderActiveOrders(riderId);

  const readPipe = redis.pipeline();
  readPipe.hgetall(stateKey);
  readPipe.smembers(activeKey);
  const readResults = await readPipe.exec();

  const prevState = (readResults?.[0]?.[1] as Record<string, string> | undefined) ?? {};
  const activeOrders = (readResults?.[1]?.[1] as string[] | undefined) ?? [];

  const prevTs = prevState.ts !== undefined ? Number(prevState.ts) : undefined;
  if (prevTs !== undefined && Number.isFinite(prevTs)) {
    const isStale = input.ts !== undefined ? pingTs <= prevTs : pingTs < prevTs;
    if (isStale) {
      return { ok: true, status: 'stale', ignored: true };
    }
  }

  let computedSpeed = input.speed;
  const isSeeded = prevState.seeded === '1';
  if (prevState.lat !== undefined && prevState.lng !== undefined) {
    const prevLat = Number(prevState.lat);
    const prevLng = Number(prevState.lng);
    if (Number.isFinite(prevLat) && Number.isFinite(prevLng)) {
      const distKm = haversineKm(prevLat, prevLng, input.lat, input.lng);
      const dtMs = prevTs !== undefined ? pingTs - prevTs : 5_000;
      const dtSec = dtMs / 1000;
      const effectiveSec = Math.max(dtSec, 1);
      const impliedKmh = distKm / (effectiveSec / 3600);

      // Skip jump check on a rider's first real ping after eval seeding, or if previous ping is >30s old.
      // Otherwise reject only large impossible teleports (>5 km AND >150 km/h).
      if (!isSeeded && dtMs <= 30_000 && distKm > 5 && impliedKmh > MAX_SPEED_KMH) {
        return { ok: true, status: 'ignored_jump', ignored: true };
      }
      if (computedSpeed === undefined && dtSec > 0.5) {
        computedSpeed = Number(Math.min(MAX_SPEED_KMH, impliedKmh).toFixed(2));
      }
    }
  }

  const speed = computedSpeed ?? Number(prevState.speed ?? 0);
  const heading = input.heading ?? Number(prevState.heading ?? 0);
  const wasOffline = prevState.online !== '1';
  const nowIso = new Date(pingTs).toISOString();

  // Single Redis write pipeline: GEO index + lastseen ZSET + rider state hash + sampled history + pub/sub
  const writePipe = redis.pipeline();
  writePipe.geoadd(REDIS_KEYS.ridersGeo, input.lng, input.lat, riderId);
  writePipe.zadd(REDIS_KEYS.ridersLastSeen, pingTs, riderId);
  writePipe.hset(stateKey, {
    lat: String(input.lat),
    lng: String(input.lng),
    ts: String(pingTs),
    speed: String(speed),
    heading: String(heading),
    online: '1',
    seeded: '0',
  });
  writePipe.expire(stateKey, 7200);

  const shouldRecordHistory =
    activeOrders.length > 0 || sampleCounter++ % HISTORY_SAMPLE_MOD === 0;
  if (shouldRecordHistory) {
    writePipe.rpush(
      REDIS_KEYS.ridersHistoryQueue,
      JSON.stringify({
        rider_id: riderId,
        lat: input.lat,
        lng: input.lng,
        at: nowIso,
      })
    );
    writePipe.ltrim(REDIS_KEYS.ridersHistoryQueue, -config.REDIS_HISTORY_MAXLEN, -1);
    writePipe.expire(REDIS_KEYS.ridersHistoryQueue, 3600);
  }

  for (const orderId of activeOrders) {
    writePipe.publish(
      `${ORDER_CHANNEL_PREFIX}${orderId}`,
      JSON.stringify({
        type: 'location',
        order_id: orderId,
        at: nowIso,
        data: {
          rider_id: riderId,
          lat: input.lat,
          lng: input.lng,
          speed,
          heading,
        },
      })
    );
  }

  await writePipe.exec();

  if (wasOffline) {
    // Only write to Postgres on the offline -> online transition
    await pool.query(
      `UPDATE riders SET is_online = true, last_seen_at = now() WHERE user_id = $1`,
      [riderId]
    );
    // Self-heal active_orders set in case Redis evicted/flushed keys mid-delivery
    if (activeOrders.length === 0) {
      const activeRes = await pool.query<{ id: string }>(
        `SELECT id FROM orders WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [riderId]
      );
      if (activeRes.rows.length > 0) {
        const healedIds = activeRes.rows.map((r) => r.id);
        activeOrders.push(...healedIds);
        await redis.sadd(activeKey, ...healedIds);
      }
    }
    if (hooks.onRiderOnline) {
      await hooks.onRiderOnline(riderId);
    }
  }

  if (activeOrders.length > 0 && hooks.onActiveOrderLocation) {
    await hooks.onActiveOrderLocation(riderId, activeOrders, {
      lat: input.lat,
      lng: input.lng,
      speed,
      ts: pingTs,
    });
  }

  return { ok: true, status: 'accepted', ignored: false };
}

interface HistoryEntry {
  rider_id: string;
  lat: number;
  lng: number;
  at: string;
}

/**
 * Drains queued rider location samples from Redis into PostgreSQL in a single multi-row INSERT.
 */
export async function flushLocationHistoryBatch(maxBatch = 1000): Promise<number> {
  const rawItems = await (
    redis as unknown as { lpop(key: string, count: number): Promise<string[] | null> }
  ).lpop(REDIS_KEYS.ridersHistoryQueue, maxBatch);

  if (!rawItems || rawItems.length === 0) return 0;

  const riderIds: string[] = [];
  const lats: number[] = [];
  const lngs: number[] = [];
  const ats: string[] = [];

  for (const raw of rawItems) {
    try {
      const parsed = JSON.parse(raw) as HistoryEntry;
      riderIds.push(parsed.rider_id);
      lats.push(parsed.lat);
      lngs.push(parsed.lng);
      ats.push(parsed.at);
    } catch {
      // Skip malformed entry
    }
  }

  if (riderIds.length === 0) return 0;

  await pool.query(
    `INSERT INTO rider_location_history (rider_id, lat, lng, at)
     SELECT * FROM unnest($1::uuid[], $2::float8[], $3::float8[], $4::timestamptz[])`,
    [riderIds, lats, lngs, ats]
  );

  return riderIds.length;
}

export async function pruneOldLocationHistory(): Promise<number> {
  const res = await pool.query(
    `DELETE FROM rider_location_history WHERE at < now() - interval '24 hours'`
  );
  return res.rowCount ?? 0;
}

/**
 * Sweeps riders whose last ping exceeded OFFLINE_AFTER_SECONDS.
 * Multi-instance safe: ZREM is atomic, so only the instance returning 1 processes that rider.
 */
export async function sweepOfflineRiders(nowMs: number = Date.now()): Promise<string[]> {
  const t0 = performance.now();
  const cutoffMs = nowMs - config.OFFLINE_AFTER_SECONDS * 1000;
  const markedOffline: string[] = [];
  let examined = 0;

  for (let round = 0; round < 5; round++) {
    const staleIds = await redis.zrangebyscore(
      REDIS_KEYS.ridersLastSeen,
      '-inf',
      cutoffMs,
      'LIMIT',
      0,
      500
    );
    examined += staleIds.length;
    if (staleIds.length === 0) break;

    // Claim each candidate atomically in one pipeline so multiple instances never double-process
    const claimPipe = redis.pipeline();
    for (const riderId of staleIds) {
      claimPipe.zrem(REDIS_KEYS.ridersLastSeen, riderId);
    }
    const claimResults = await claimPipe.exec();
    const claimedBatch: string[] = [];
    for (let i = 0; i < staleIds.length; i++) {
      if (claimResults?.[i]?.[1] === 1) {
        claimedBatch.push(staleIds[i]);
      }
    }
    if (claimedBatch.length === 0) break;

    const cleanupPipe = redis.pipeline();
    for (const riderId of claimedBatch) {
      cleanupPipe.zrem(REDIS_KEYS.ridersGeo, riderId);
      cleanupPipe.hset(REDIS_KEYS.riderState(riderId), 'online', '0');
    }
    await cleanupPipe.exec();

    await pool.query(`UPDATE riders SET is_online = false WHERE user_id = ANY($1::uuid[])`, [
      claimedBatch,
    ]);

    if (hooks.expireOffersForRider) {
      const withPendingRes = await pool.query<{ rider_id: string }>(
        `SELECT DISTINCT rider_id FROM offers WHERE rider_id = ANY($1::uuid[]) AND status = 'pending'`,
        [claimedBatch]
      );
      for (let i = 0; i < withPendingRes.rows.length; i += 10) {
        const chunk = withPendingRes.rows.slice(i, i + 10);
        await Promise.all(chunk.map((row) => hooks.expireOffersForRider!(row.rider_id)));
      }
    }

    // Never silently drop active deliveries; log an ops warning event instead
    const activeOrdersRes = await pool.query<{ id: string; status: string; rider_id: string }>(
      `SELECT id, status, rider_id FROM orders
       WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
      [claimedBatch]
    );
    if (activeOrdersRes.rows.length > 0) {
      for (const ord of activeOrdersRes.rows) {
        logger.warn(
          { riderId: ord.rider_id, activeOrderId: ord.id },
          'Rider went offline while holding active order'
        );
      }
      await pool.query(
        `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
         SELECT o_id, 'RIDER_OFFLINE_WARNING', st, st, 'system:presence_sweeper', pay::jsonb
         FROM unnest($1::uuid[], $2::text[], $3::text[]) AS t(o_id, st, pay)`,
        [
          activeOrdersRes.rows.map((o) => o.id),
          activeOrdersRes.rows.map((o) => o.status),
          activeOrdersRes.rows.map((o) => JSON.stringify({ rider_id: o.rider_id })),
        ]
      );
    }

    markedOffline.push(...claimedBatch);
    if (staleIds.length < 500) break;
  }

  // Self-heal after Redis flush/eviction: mark Postgres-stale riders offline and
  // rehydrate recently active online riders into Redis GEO/lastseen if Redis index emptied.
  if (markedOffline.length === 0) {
    const dbStaleRes = await pool.query<{ user_id: string }>(
      `UPDATE riders
       SET is_online = false
       WHERE is_online = true
         AND last_seen_at < now() - make_interval(secs => $1)
       RETURNING user_id`,
      [config.OFFLINE_AFTER_SECONDS]
    );
    if (dbStaleRes.rows.length > 0) {
      const dbStaleIds = dbStaleRes.rows.map((r) => r.user_id);
      const cleanupPipe = redis.pipeline();
      for (const id of dbStaleIds) {
        cleanupPipe.zrem(REDIS_KEYS.ridersLastSeen, id);
        cleanupPipe.zrem(REDIS_KEYS.ridersGeo, id);
        cleanupPipe.hset(REDIS_KEYS.riderState(id), 'online', '0');
      }
      await cleanupPipe.exec().catch(() => {});

      if (hooks.expireOffersForRider) {
        const withPendingRes = await pool.query<{ rider_id: string }>(
          `SELECT DISTINCT rider_id FROM offers WHERE rider_id = ANY($1::uuid[]) AND status = 'pending'`,
          [dbStaleIds]
        );
        for (const row of withPendingRes.rows) {
          await hooks.expireOffersForRider(row.rider_id);
        }
      }
      markedOffline.push(...dbStaleIds);
    }

    const [lastSeenCount, geoCount] = await Promise.all([
      redis.zcard(REDIS_KEYS.ridersLastSeen).catch(() => -1),
      redis.zcard(REDIS_KEYS.ridersGeo).catch(() => -1),
    ]);
    if (lastSeenCount === 0 && geoCount === 0) {
      const activeRidersRes = await pool.query<{
        user_id: string;
        last_seen_at: Date;
        lat: number | null;
        lng: number | null;
      }>(
        `SELECT r.user_id,
                r.last_seen_at,
                COALESCE(h.lat, u.lat) AS lat,
                COALESCE(h.lng, u.lng) AS lng
         FROM riders r
         JOIN users u ON u.id = r.user_id
         LEFT JOIN LATERAL (
           SELECT lat, lng
           FROM rider_location_history
           WHERE rider_id = r.user_id
           ORDER BY at DESC
           LIMIT 1
         ) h ON true
         WHERE r.is_online = true
           AND r.last_seen_at >= now() - make_interval(secs => $1)
         LIMIT 500`,
        [config.OFFLINE_AFTER_SECONDS]
      );
      if (activeRidersRes.rows.length > 0) {
        const activeIds = activeRidersRes.rows.map((r) => r.user_id);
        const liveOrdersRes = await pool.query<{ id: string; rider_id: string }>(
          `SELECT id, rider_id FROM orders WHERE rider_id = ANY($1::uuid[]) AND status IN ('READY', 'PICKED_UP')`,
          [activeIds]
        );
        const restorePipe = redis.pipeline();
        for (const r of activeRidersRes.rows) {
          const tsMs = r.last_seen_at.getTime();
          restorePipe.zadd(REDIS_KEYS.ridersLastSeen, tsMs, r.user_id);
          // Rehydrate GEO strictly from latest known Postgres/history coordinates; skip riders with no stored location
          if (r.lat !== null && r.lng !== null && Number.isFinite(r.lat) && Number.isFinite(r.lng)) {
            restorePipe.geoadd(REDIS_KEYS.ridersGeo, r.lng, r.lat, r.user_id);
            restorePipe.hset(REDIS_KEYS.riderState(r.user_id), {
              lat: String(r.lat),
              lng: String(r.lng),
              ts: String(tsMs),
              online: '1',
              seeded: '1',
            });
            restorePipe.expire(REDIS_KEYS.riderState(r.user_id), 7200);
          }
        }
        for (const ord of liveOrdersRes.rows) {
          restorePipe.sadd(REDIS_KEYS.riderActiveOrders(ord.rider_id), ord.id);
        }
        await restorePipe.exec().catch(() => {});
      }
    }
  }

  recordSweeperTick('offline_riders', performance.now() - t0, examined, markedOffline.length);
  return markedOffline;
}

export async function setRiderPresence(
  riderId: string,
  online: boolean,
  actor: AuthUser,
  coords?: { lat: number; lng: number }
): Promise<{ rider_id: string; is_online: boolean; lat?: number; lng?: number }> {
  if (actor.role !== 'admin' && (actor.role !== 'rider' || actor.id !== riderId)) {
    throw new AppError(403, 'FORBIDDEN', 'You can only change presence for your own rider account');
  }

  const riderRes = await pool.query<{
    user_id: string;
    lat: number | null;
    lng: number | null;
  }>(
    `SELECT r.user_id, u.lat, u.lng
     FROM riders r
     JOIN users u ON u.id = r.user_id
     WHERE r.user_id = $1`,
    [riderId]
  );
  const riderRow = riderRes.rows[0];
  if (!riderRow) {
    throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
  }

  if (online) {
    const cached = await redis.hgetall(REDIS_KEYS.riderState(riderId));
    const lat = coords?.lat ?? (cached.lat ? Number(cached.lat) : riderRow.lat);
    const lng = coords?.lng ?? (cached.lng ? Number(cached.lng) : riderRow.lng);
    const nowMs = Date.now();
    const hasCoords = lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng);

    await pool.query(
      `UPDATE riders SET is_online = true, last_seen_at = now() WHERE user_id = $1`,
      [riderId]
    );

    const pipe = redis.pipeline();
    pipe.zadd(REDIS_KEYS.ridersLastSeen, nowMs, riderId);
    if (hasCoords) {
      pipe.geoadd(REDIS_KEYS.ridersGeo, lng, lat, riderId);
      pipe.hset(REDIS_KEYS.riderState(riderId), {
        lat: String(lat),
        lng: String(lng),
        ts: String(nowMs),
        online: '1',
      });
    } else {
      pipe.hset(REDIS_KEYS.riderState(riderId), {
        ts: String(nowMs),
        online: '1',
      });
    }
    await pipe.exec();

    if (hooks.onRiderOnline) {
      await hooks.onRiderOnline(riderId);
    }

    return hasCoords
      ? { rider_id: riderId, is_online: true, lat, lng }
      : { rider_id: riderId, is_online: true };
  }

  await pool.query(`UPDATE riders SET is_online = false WHERE user_id = $1`, [riderId]);

  const pipe = redis.pipeline();
  pipe.zrem(REDIS_KEYS.ridersGeo, riderId);
  pipe.zrem(REDIS_KEYS.ridersLastSeen, riderId);
  pipe.hset(REDIS_KEYS.riderState(riderId), 'online', '0');
  await pipe.exec();

  if (hooks.expireOffersForRider) {
    await hooks.expireOffersForRider(riderId);
  }

  return { rider_id: riderId, is_online: false };
}

export async function getNearbyRidersAdmin(lat: number, lng: number, radiusKm: number) {
  const nearest = await findNearestRiders({ lat, lng, radiusKm, count: 50 });
  if (nearest.length === 0) return [];

  const ids = nearest.map((r) => r.riderId);
  const res = await pool.query<{
    user_id: string;
    name: string;
    capacity: number;
    reserved_slots: number;
    is_online: boolean;
  }>(
    `SELECT r.user_id, u.name, r.capacity, r.reserved_slots, r.is_online
     FROM riders r
     JOIN users u ON u.id = r.user_id
     WHERE r.user_id = ANY($1::uuid[])`,
    [ids]
  );

  const byId = new Map(res.rows.map((r) => [r.user_id, r]));
  return nearest.map((n) => {
    const info = byId.get(n.riderId);
    return {
      rider_id: n.riderId,
      distance_km: n.distanceKm,
      name: info?.name ?? 'Unknown',
      capacity: info?.capacity ?? null,
      reserved_slots: info?.reserved_slots ?? null,
      is_online: info?.is_online ?? null,
    };
  });
}

let sweeperTimer: NodeJS.Timeout | null = null;
let historyTimer: NodeJS.Timeout | null = null;
let retentionTimer: NodeJS.Timeout | null = null;
let inFlightOfflineSweep: Promise<string[]> | null = null;

export function startRiderPresenceWorkers(): void {
  const offlineIntervalMs = config.LOW_RESOURCE_MODE ? 10_000 : 5_000;
  const historyIntervalMs = config.LOW_RESOURCE_MODE ? 15_000 : 5_000;

  if (!sweeperTimer) {
    sweeperTimer = setInterval(() => {
      if (inFlightOfflineSweep) return;
      inFlightOfflineSweep = sweepOfflineRiders()
        .catch((err) => {
          logger.error({ err }, 'Error in offline rider sweeper');
          return [];
        })
        .finally(() => {
          inFlightOfflineSweep = null;
        });
    }, offlineIntervalMs);
    sweeperTimer.unref();
  }

  if (!historyTimer) {
    historyTimer = setInterval(() => {
      void flushLocationHistoryBatch().catch((err) =>
        logger.error({ err }, 'Error flushing rider location history')
      );
    }, historyIntervalMs);
    historyTimer.unref();
  }

  if (!retentionTimer) {
    retentionTimer = setInterval(() => {
      void pruneOldLocationHistory().catch((err) =>
        logger.error({ err }, 'Error pruning old rider location history')
      );
    }, 3_600_000);
    retentionTimer.unref();
  }
}

export async function stopRiderPresenceWorkers(): Promise<void> {
  if (sweeperTimer) {
    clearInterval(sweeperTimer);
    sweeperTimer = null;
  }
  if (historyTimer) {
    clearInterval(historyTimer);
    historyTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }

  // Drain any buffered GPS pings in Redis before closing DB/Redis pools
  for (let i = 0; i < 20; i++) {
    const flushed = await flushLocationHistoryBatch().catch(() => 0);
    if (flushed === 0) break;
  }
}
