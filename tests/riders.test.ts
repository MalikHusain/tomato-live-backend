import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { signToken } from '../src/common/auth';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { REDIS_KEYS } from '../src/modules/auth/auth.service';
import { findNearestRiders } from '../src/modules/riders/geo';
import {
  addRiderActiveOrder,
  flushLocationHistoryBatch,
  ingestRiderLocation,
  registerRiderPresenceHooks,
  removeRiderActiveOrder,
  sweepOfflineRiders,
} from '../src/modules/riders/riders.service';

describe('Phase 4: Rider Location Store & Presence', () => {
  let app: FastifyInstance;
  let adminToken: string;

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    app = await buildApp();
    await app.ready();

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'admin', 'Admin', 12.9716, 77.5946)`,
      [adminId]
    );
    adminToken = signToken({ id: adminId, role: 'admin', name: 'Admin' });
  });

  afterAll(async () => {
    if (app) await app.close();
    await redis.del(REDIS_KEYS.ridersGeo, REDIS_KEYS.ridersLastSeen);
    await pool.query('UPDATE riders SET is_online = false WHERE is_online = true');
    await redis.quit();
    await closePool();
  });

  it('stores pings in Redis GEO and returns nearest riders ordered by distance within radius', async () => {
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 3, restaurants: 0, customers: 0 },
    });
    const riders = seedRes.json().riders as Array<{ id: string; token: string }>;
    const [rNear, rMid, rFar] = riders;

    // Isolated test center far from default Bangalore seed coords
    const baseLat = 19.076;
    const baseLng = 72.8777;
    const staleMumbai = await findNearestRiders({ lat: baseLat, lng: baseLng, radiusKm: 50, count: 200 });
    if (staleMumbai.length > 0) {
      await redis.zrem(REDIS_KEYS.ridersGeo, ...staleMumbai.map((r) => r.riderId));
    }
    const now = Date.now();

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rNear.id}/location`,
      headers: { authorization: `Bearer ${rNear.token}` },
      payload: { lat: baseLat + 0.002, lng: baseLng, ts: now }, // ~0.22 km
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rMid.id}/location`,
      headers: { authorization: `Bearer ${rMid.token}` },
      payload: { lat: baseLat + 0.02, lng: baseLng, ts: now }, // ~2.22 km
    });
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rFar.id}/location`,
      headers: { authorization: `Bearer ${rFar.token}` },
      payload: { lat: baseLat + 0.1, lng: baseLng, ts: now }, // ~11.1 km
    });

    const geopos = await redis.geopos(REDIS_KEYS.ridersGeo, rNear.id);
    expect(geopos[0]).not.toBeNull();

    const nearest = await findNearestRiders({ lat: baseLat, lng: baseLng, radiusKm: 5 });
    expect(nearest.map((r) => r.riderId)).toEqual([rNear.id, rMid.id]);
    expect(nearest[0].distanceKm).toBeLessThan(nearest[1].distanceKm);

    const adminNearby = await app.inject({
      method: 'GET',
      url: `/api/admin/riders/nearby?lat=${baseLat}&lng=${baseLng}&radius=5`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminNearby.statusCode).toBe(200);
    expect(adminNearby.json().riders.map((r: { rider_id: string }) => r.rider_id)).toEqual([
      rNear.id,
      rMid.id,
    ]);
  });

  it('enforces ownership, validation, out-of-order stale drops, and >150 km/h jump rejection', async () => {
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 0, customers: 1 },
    });
    const { riders, customers } = seedRes.json() as {
      riders: Array<{ id: string; token: string; lat: number; lng: number }>;
      customers: Array<{ id: string; token: string }>;
    };
    const [r1, r2] = riders;
    const cust = customers[0];

    // Ownership 403
    const otherRiderRes = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r2.token}` },
      payload: { lat: 12.97, lng: 77.59 },
    });
    expect(otherRiderRes.statusCode).toBe(403);

    const custPing = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { lat: 12.97, lng: 77.59 },
    });
    expect(custPing.statusCode).toBe(403);

    // Validation 400
    const badLat = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: 95, lng: 77.59 },
    });
    expect(badLat.statusCode).toBe(400);

    // First ping after seeding skips jump check even 3 km away 1s later
    const t0 = Date.now() + 1000;
    const threeKmLat = r1.lat + 0.027; // ~3.0 km north
    const p1 = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: threeKmLat, lng: r1.lng, ts: t0 },
    });
    expect(p1.statusCode).toBe(200);
    expect(p1.json().status).toBe('accepted');

    const foundAtNewSpot = await findNearestRiders({
      lat: threeKmLat,
      lng: r1.lng,
      radiusKm: 0.2,
      count: 10,
    });
    expect(foundAtNewSpot.some((r) => r.riderId === r1.id)).toBe(true);

    // Out-of-order ping (ts < t0) -> dropped as stale
    const stale = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: threeKmLat + 0.001, lng: r1.lng, ts: t0 - 500 },
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json()).toEqual({ ok: true, status: 'stale', ignored: true });

    // Impossible jump (>5 km in 5s = >3,600 km/h) -> ignored_jump
    const jump = await app.inject({
      method: 'POST',
      url: `/api/riders/${r1.id}/location`,
      headers: { authorization: `Bearer ${r1.token}` },
      payload: { lat: threeKmLat + 0.1, lng: r1.lng, ts: t0 + 5000 },
    });
    expect(jump.statusCode).toBe(200);
    expect(jump.json()).toEqual({ ok: true, status: 'ignored_jump', ignored: true });

    // Confirm Redis state still holds the accepted coordinates
    const stored = await redis.hgetall(REDIS_KEYS.riderState(r1.id));
    expect(Number(stored.lat)).toBeCloseTo(threeKmLat, 4);
  });

  it('marks silent riders offline after OFFLINE_AFTER_SECONDS and restores online on next ping', async () => {
    const prevOfflineSec = config.OFFLINE_AFTER_SECONDS;
    config.OFFLINE_AFTER_SECONDS = 2;

    const expiredHook = vi.fn(async () => {});
    const onlineHook = vi.fn(async () => {});
    registerRiderPresenceHooks({
      expireOffersForRider: expiredHook,
      onRiderOnline: onlineHook,
    });

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1 },
      });
      const rider = seedRes.json().riders[0];
      const rest = seedRes.json().restaurants[0];
      const cust = seedRes.json().customers[0];

      // Seed a live pending offer so sweepOfflineRiders actually invokes expireOffersForRider
      const offerOrderId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status)
         VALUES ($1, $2, $3, '[]'::jsonb, 100, 25, 1.0, 12.97, 77.59, 'READY', 'paid')`,
        [offerOrderId, cust.id, rest.id]
      );
      await pool.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'pending', now() + interval '30 seconds')`,
        [offerOrderId, rider.id]
      );

      // Backdate lastseen by 3 seconds
      await redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now() - 3000, rider.id);

      const swept = await sweepOfflineRiders();
      expect(swept).toContain(rider.id);
      expect(expiredHook).toHaveBeenCalledWith(rider.id);

      await pool.query('DELETE FROM offers WHERE order_id = $1', [offerOrderId]);
      await pool.query('DELETE FROM orders WHERE id = $1', [offerOrderId]);

      const dbAfterSweep = await pool.query('SELECT is_online FROM riders WHERE user_id = $1', [
        rider.id,
      ]);
      expect(dbAfterSweep.rows[0].is_online).toBe(false);
      expect((await redis.geopos(REDIS_KEYS.ridersGeo, rider.id))[0]).toBeNull();

      // Next ping brings rider back online and emits onRiderOnline
      const pingBack = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { lat: rider.lat + 0.0002, lng: rider.lng, ts: Date.now() + 5000 },
      });
      expect(pingBack.statusCode).toBe(200);
      expect(pingBack.json().status).toBe('accepted');
      expect(onlineHook).toHaveBeenCalledWith(rider.id);

      const dbAfterPing = await pool.query('SELECT is_online FROM riders WHERE user_id = $1', [
        rider.id,
      ]);
      expect(dbAfterPing.rows[0].is_online).toBe(true);
      expect((await redis.geopos(REDIS_KEYS.ridersGeo, rider.id))[0]).not.toBeNull();

      // Explicit /offline and /online endpoints
      const offRes = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offline`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(offRes.statusCode).toBe(200);
      expect(offRes.json().is_online).toBe(false);

      const onRes = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/online`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(onRes.statusCode).toBe(200);
      expect(onRes.json().is_online).toBe(true);
    } finally {
      config.OFFLINE_AFTER_SECONDS = prevOfflineSec;
    }
  });

  it('batches location history inserts in one multi-row query for active orders', async () => {
    await redis.del(REDIS_KEYS.ridersHistoryQueue);

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 0, customers: 0 },
    });
    const rider = seedRes.json().riders[0];
    const fakeOrderId = crypto.randomUUID();
    await addRiderActiveOrder(rider.id, fakeOrderId);

    const t0 = Date.now() + 5000;
    for (let i = 0; i < 10; i++) {
      const pingRes = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { lat: rider.lat + (i + 1) * 0.0001, lng: rider.lng, ts: t0 + i * 5000 },
      });
      expect(pingRes.json().status).toBe('accepted');
    }

    const inserted = await flushLocationHistoryBatch();
    expect(inserted).toBe(10);

    const rows = await pool.query(
      'SELECT count(*)::int AS c FROM rider_location_history WHERE rider_id = $1',
      [rider.id]
    );
    expect(rows.rows[0].c).toBe(10);

    await removeRiderActiveOrder(rider.id, fakeOrderId);
  });

  it('micro load test: 2000 pings across 200 riders execute with ZERO Postgres queries in the hot path', async () => {
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 200, restaurants: 0, customers: 0 },
    });
    expect(seedRes.statusCode).toBe(200);
    const riders = seedRes.json().riders as Array<{ id: string; lat: number; lng: number }>;

    const querySpy = vi.spyOn(pool, 'query');
    const startMs = performance.now();

    try {
      const baseTs = Date.now();
      for (let round = 0; round < 10; round++) {
        await Promise.all(
          riders.map((r, idx) =>
            ingestRiderLocation(r.id, {
              lat: r.lat + round * 0.00005,
              lng: r.lng + round * 0.00005,
              ts: baseTs + (round + 1) * 5000 + idx,
            })
          )
        );
      }

      const elapsedMs = performance.now() - startMs;
      const pingsPerSec = Math.round((2000 / elapsedMs) * 1000);
      console.info(
        `[Phase 4 Load Test] 2000 pings across 200 riders finished in ${elapsedMs.toFixed(1)} ms (${pingsPerSec} pings/sec)`
      );

      expect(querySpy).not.toHaveBeenCalled();
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      querySpy.mockRestore();
      await redis.del(REDIS_KEYS.ridersHistoryQueue);
    }
  });

  it('sweeps 500 stale riders in O(1) bounded DB/Redis round trips without blocking the pool', async () => {
    const prevOfflineSec = config.OFFLINE_AFTER_SECONDS;
    config.OFFLINE_AFTER_SECONDS = 5;

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 500, restaurants: 0, customers: 0 },
    });
    expect(seedRes.statusCode).toBe(200);
    const riders = seedRes.json().riders as Array<{ id: string }>;

    // Backdate all 500 riders into stale window in one pipeline
    const staleScore = Date.now() - 10_000;
    const zaddPipe = redis.pipeline();
    for (const r of riders) {
      zaddPipe.zadd(REDIS_KEYS.ridersLastSeen, staleScore, r.id);
    }
    await zaddPipe.exec();

    const querySpy = vi.spyOn(pool, 'query');
    const pipeSpy = vi.spyOn(redis, 'pipeline');

    try {
      const t0 = performance.now();
      const [swept, poolProbe] = await Promise.all([
        sweepOfflineRiders(),
        pool.query('SELECT 1 AS ok'),
      ]);
      const elapsedMs = performance.now() - t0;

      expect(poolProbe.rows[0].ok).toBe(1);
      expect(swept.length).toBeGreaterThanOrEqual(500);
      for (const r of riders) {
        expect(swept).toContain(r.id);
      }

      // Bounded O(1)-batch round trips: at most ~6 DB queries (excluding our SELECT 1 probe)
      // and <= 4 Redis pipelines even for 500 stale riders
      expect(querySpy.mock.calls.length).toBeLessThanOrEqual(8);
      expect(pipeSpy.mock.calls.length).toBeLessThanOrEqual(4);
      expect(elapsedMs).toBeLessThan(3_000);

      const sampleOnline = await pool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM riders WHERE user_id = ANY($1::uuid[]) AND is_online = true`,
        [riders.map((r) => r.id)]
      );
      expect(sampleOnline.rows[0].c).toBe(0);
    } finally {
      querySpy.mockRestore();
      pipeSpy.mockRestore();
      config.OFFLINE_AFTER_SECONDS = prevOfflineSec;
    }
  });

  it('self-heals GEO, lastseen, active_orders, and DB-stale offline sweep after Redis FLUSHALL', async () => {
    const prevOfflineSec = config.OFFLINE_AFTER_SECONDS;
    const prevHistMax = config.REDIS_HISTORY_MAXLEN;
    config.OFFLINE_AFTER_SECONDS = 30;
    config.REDIS_HISTORY_MAXLEN = 5;

    const orderId = crypto.randomUUID();
    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 2, restaurants: 1, customers: 1 },
      });
      expect(seedRes.statusCode).toBe(200);
      const { riders, restaurants, customers } = seedRes.json();
      const activeRider = riders[0];
      const staleRider = riders[1];

      // Mark staleRider old in Postgres so DB fallback sweeps it even without Redis lastseen
      await pool.query(
        `UPDATE riders SET last_seen_at = now() - interval '120 seconds' WHERE user_id = $1`,
        [staleRider.id]
      );

      // Give activeRider a live PICKED_UP order
      await pool.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, rider_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status)
         VALUES ($1, $2, $3, $4, '[]'::jsonb, 150, 25, 1.0, 12.97, 77.59, 'PICKED_UP', 'paid')`,
        [orderId, customers[0].id, restaurants[0].id, activeRider.id]
      );

      // Wipe Redis completely mid-run
      await redis.flushall();

      // Sweep detects empty Redis & heals: staleRider goes offline in DB, activeRider returns to GEO
      const swept = await sweepOfflineRiders();
      expect(swept).toContain(staleRider.id);

      const staleDb = await pool.query(`SELECT is_online FROM riders WHERE user_id = $1`, [
        staleRider.id,
      ]);
      expect(staleDb.rows[0].is_online).toBe(false);
      expect((await redis.geopos(REDIS_KEYS.ridersGeo, activeRider.id))[0]).not.toBeNull();

      // Next ping from activeRider heals rider:<id>:active_orders and caps history list length
      const t0 = Date.now() + 5000;
      for (let i = 0; i < 8; i++) {
        const ping = await app.inject({
          method: 'POST',
          url: `/api/riders/${activeRider.id}/location`,
          headers: { authorization: `Bearer ${activeRider.token}` },
          payload: {
            lat: activeRider.lat + (i + 1) * 0.0001,
            lng: activeRider.lng,
            ts: t0 + i * 5000,
          },
        });
        expect(ping.statusCode).toBe(200);
      }

      const healedOrders = await redis.smembers(REDIS_KEYS.riderActiveOrders(activeRider.id));
      expect(healedOrders).toContain(orderId);

      const histLen = await redis.llen(REDIS_KEYS.ridersHistoryQueue);
      expect(histLen).toBeLessThanOrEqual(5);

      // Rehydration uses latest rider_location_history over users.lat/lng, and skips riders with NO stored location
      const movedLat = 13.05;
      const movedLng = 77.65;
      await pool.query(
        `INSERT INTO rider_location_history (rider_id, lat, lng, at) VALUES ($1, $2, $3, now())`,
        [activeRider.id, movedLat, movedLng]
      );

      const noLocRiderId = crypto.randomUUID();
      await pool.query(
        `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'rider', 'NoLocRider', NULL, NULL)`,
        [noLocRiderId]
      );
      await pool.query(
        `INSERT INTO riders (user_id, capacity, reserved_slots, is_online, last_seen_at) VALUES ($1, 2, 0, true, now())`,
        [noLocRiderId]
      );

      await redis.flushall();
      await sweepOfflineRiders();

      const restoredPos = await redis.geopos(REDIS_KEYS.ridersGeo, activeRider.id);
      expect(restoredPos[0]).not.toBeNull();
      expect(Number(restoredPos[0]![1])).toBeCloseTo(movedLat, 3);
      expect(Number(restoredPos[0]![0])).toBeCloseTo(movedLng, 3);

      // Rider with no stored location must NOT be placed at fake coordinates in GEO
      const noLocGeo = await redis.geopos(REDIS_KEYS.ridersGeo, noLocRiderId);
      expect(noLocGeo[0]).toBeNull();
      expect(await redis.zscore(REDIS_KEYS.ridersLastSeen, noLocRiderId)).not.toBeNull();

      await pool.query(`DELETE FROM users WHERE id = $1`, [noLocRiderId]);
    } finally {
      await pool.query(`DELETE FROM orders WHERE id = $1`, [orderId]);
      await redis.del(REDIS_KEYS.ridersHistoryQueue);
      config.OFFLINE_AFTER_SECONDS = prevOfflineSec;
      config.REDIS_HISTORY_MAXLEN = prevHistMax;
    }
  });
});
