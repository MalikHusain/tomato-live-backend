import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { signToken } from '../src/common/auth';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { REDIS_KEYS } from '../src/modules/auth/auth.service';
import {
  attemptDispatchForOrder,
  startDispatchWorkers,
  stopDispatchWorkers,
  sweepExpiredOffers,
} from '../src/modules/dispatch/dispatch.service';
import { findNearestRiders } from '../src/modules/riders/geo';
import { sweepOfflineRiders } from '../src/modules/riders/riders.service';

const PUNE = { lat: 18.5204, lng: 73.8567 };

async function clearGeoNear(lat: number, lng: number, radiusKm = 30) {
  const existing = await findNearestRiders({ lat, lng, radiusKm, count: 500 });
  if (existing.length > 0) {
    await redis.zrem(REDIS_KEYS.ridersGeo, ...existing.map((r) => r.riderId));
    await redis.zrem(REDIS_KEYS.ridersLastSeen, ...existing.map((r) => r.riderId));
  }
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 15_000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('Phase 5: Dispatch, Offers, Concurrency & Invariants', () => {
  let app: FastifyInstance;
  let adminToken: string;

  async function createReadyOrder(
    customerToken: string,
    restaurantId: string,
    restaurantToken: string,
    amount = 200
  ): Promise<string> {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customerToken}`,
        'idempotency-key': `p5-${crypto.randomUUID()}`,
      },
      payload: { restaurant_id: restaurantId, amount },
    });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();

    await pool.query(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [order.id]);

    const acc = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acc.statusCode).toBe(200);

    const ready = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: 'READY' },
    });
    expect(ready.statusCode).toBe(200);
    return order.id;
  }

  async function checkInvariantsZero() {
    const res = await app.inject({
      method: 'GET',
      url: '/api/admin/invariants',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({
      ok: true,
      total_violations: 0,
      orders_with_multiple_live_offers: 0,
      orders_with_multiple_accepted_offers: 0,
      riders_over_capacity: 0,
      riders_reserved_slots_mismatch: 0,
      ready_orders_missing_accepted_offer: 0,
    });
  }

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    config.OFFER_TTL_SECONDS = 30;
    app = await buildApp();
    await app.ready();

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'admin', 'Admin', 18.52, 73.85)`,
      [adminId]
    );
    adminToken = signToken({ id: adminId, role: 'admin', name: 'Admin' });

    // Clean any leftover active orders/offers from earlier interrupted test runs
    await pool.query(`UPDATE offers SET status = 'cancelled' WHERE status IN ('pending', 'accepted')`);
    await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE status IN ('READY', 'PICKED_UP')`);
    await pool.query(`UPDATE riders SET reserved_slots = 0`);
    await clearGeoNear(PUNE.lat, PUNE.lng);
  });

  afterAll(async () => {
    await stopDispatchWorkers();
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('50 parallel dispatch executions for the SAME order create exactly 1 live offer', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 3, restaurants: 1, customers: 1, near: PUNE, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seedRes.json();

    const orderId = await createReadyOrder(
      customers[0].token,
      restaurants[0].id,
      restaurants[0].token
    );

    const outcomes = await Promise.all(
      Array.from({ length: 50 }, () => attemptDispatchForOrder(orderId))
    );
    expect(outcomes.filter((o) => o === 'offered')).toHaveLength(1);

    const offerRows = await pool.query(
      `SELECT rider_id FROM offers WHERE order_id = $1 AND status IN ('pending', 'accepted')`,
      [orderId]
    );
    expect(offerRows.rowCount).toBe(1);

    const totalSlots = await pool.query(
      `SELECT sum(reserved_slots)::int AS s FROM riders WHERE user_id = ANY($1::uuid[])`,
      [riders.map((r: { id: string }) => r.id)]
    );
    expect(totalSlots.rows[0].s).toBe(1);
    await checkInvariantsZero();

    // Cleanup for next test
    await app.inject({
      method: 'POST',
      url: `/api/orders/${orderId}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
  });

  it('1 rider capacity 2 with 10 READY orders never exceeds 2 reserved slots, and DELIVERED auto-dispatches waiting orders', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: PUNE, rider_capacity: 2 },
    });
    const rider = seedRes.json().riders[0];
    const rest = seedRes.json().restaurants[0];
    const cust = seedRes.json().customers[0];

    const orderIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      orderIds.push(await createReadyOrder(cust.token, rest.id, rest.token));
    }

    await Promise.all(orderIds.map((id) => attemptDispatchForOrder(id)));

    const riderDb = await pool.query('SELECT reserved_slots FROM riders WHERE user_id = $1', [
      rider.id,
    ]);
    expect(riderDb.rows[0].reserved_slots).toBe(2);

    const offersRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(offersRes.statusCode).toBe(200);
    const activeOffers = offersRes.json().offers as Array<{ offer_id: string; order_id: string }>;
    expect(activeOffers).toHaveLength(2);
    await checkInvariantsZero();

    // Accept, pick up, and deliver the 2 assigned orders; verify waiting READY orders get picked up when capacity frees
    startDispatchWorkers();
    try {
      for (const off of activeOffers) {
        const acc = await app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${off.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(acc.statusCode).toBe(200);

        // Idempotent double-accept
        const accAgain = await app.inject({
          method: 'POST',
          url: `/api/riders/${rider.id}/offers/${off.offer_id}/accept`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(accAgain.statusCode).toBe(200);

        await app.inject({
          method: 'POST',
          url: `/api/orders/${off.order_id}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'PICKED_UP' },
        });
        await app.inject({
          method: 'POST',
          url: `/api/orders/${off.order_id}/status`,
          headers: { authorization: `Bearer ${rider.token}` },
          payload: { status: 'DELIVERED' },
        });
      }

      // Waiting READY orders should automatically be offered to this rider now
      await waitUntil(async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        return (res.json().offers?.length ?? 0) === 2;
      });
      await checkInvariantsZero();
    } finally {
      await stopDispatchWorkers();
      // Cancel remaining orders so later tests start clean
      for (const id of orderIds) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }
    }
  });

  it('rejects accept after TTL with 409 OFFER_EXPIRED before sweeper runs, moves to next rider, and handles reject/offline/cancel', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const prevTtl = config.OFFER_TTL_SECONDS;
    const prevOffline = config.OFFLINE_AFTER_SECONDS;
    config.OFFER_TTL_SECONDS = 1;
    config.OFFLINE_AFTER_SECONDS = 2;

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 3, restaurants: 1, customers: 1, near: PUNE, rider_capacity: 2 },
      });
      const { riders, restaurants, customers } = seedRes.json();
      const [r1, r2, r3] = riders;
      const rest = restaurants[0];
      const cust = customers[0];

      // Position r1 closest (0.1 km), r2 next (0.4 km), r3 third (0.8 km)
      await app.inject({
        method: 'POST',
        url: `/api/riders/${r1.id}/location`,
        headers: { authorization: `Bearer ${r1.token}` },
        payload: { lat: rest.lat + 0.001, lng: rest.lng, ts: Date.now() },
      });
      await app.inject({
        method: 'POST',
        url: `/api/riders/${r2.id}/location`,
        headers: { authorization: `Bearer ${r2.token}` },
        payload: { lat: rest.lat + 0.004, lng: rest.lng, ts: Date.now() },
      });
      await app.inject({
        method: 'POST',
        url: `/api/riders/${r3.id}/location`,
        headers: { authorization: `Bearer ${r3.token}` },
        payload: { lat: rest.lat + 0.008, lng: rest.lng, ts: Date.now() },
      });

      const orderId = await createReadyOrder(cust.token, rest.id, rest.token);
      await attemptDispatchForOrder(orderId);

      // r1 has the pending offer
      const r1Offers = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${r1.id}/offers`,
          headers: { authorization: `Bearer ${r1.token}` },
        })
      ).json().offers;
      expect(r1Offers).toHaveLength(1);
      const offer1Id = r1Offers[0].offer_id;

      // Wait > 1s TTL WITHOUT running expiry sweeper first
      await new Promise((r) => setTimeout(r, 1250));

      // Late accept by r1 MUST return 409 OFFER_EXPIRED (DB clock decides)
      const lateAccept = await app.inject({
        method: 'POST',
        url: `/api/riders/${r1.id}/offers/${offer1Id}/accept`,
        headers: { authorization: `Bearer ${r1.token}` },
      });
      expect(lateAccept.statusCode).toBe(409);
      expect(lateAccept.json().error.code).toBe('OFFER_EXPIRED');

      // Sweeper / dispatch moves offer to r2
      await sweepExpiredOffers();
      await attemptDispatchForOrder(orderId);

      const r2Offers = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${r2.id}/offers`,
          headers: { authorization: `Bearer ${r2.token}` },
        })
      ).json().offers;
      expect(r2Offers).toHaveLength(1);
      const offer2Id = r2Offers[0].offer_id;

      // r2 rejects -> moves to r3
      config.OFFER_TTL_SECONDS = 30;
      const rejRes = await app.inject({
        method: 'POST',
        url: `/api/riders/${r2.id}/offers/${offer2Id}/reject`,
        headers: { authorization: `Bearer ${r2.token}` },
      });
      expect(rejRes.statusCode).toBe(200);
      await attemptDispatchForOrder(orderId);

      const r3Offers = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${r3.id}/offers`,
          headers: { authorization: `Bearer ${r3.token}` },
        })
      ).json().offers;
      expect(r3Offers).toHaveLength(1);

      // Simultaneous race: r1 tries stale offer1Id while r3 accepts offer3Id
      const [staleRace, winnerRace] = await Promise.all([
        app.inject({
          method: 'POST',
          url: `/api/riders/${r1.id}/offers/${offer1Id}/accept`,
          headers: { authorization: `Bearer ${r1.token}` },
        }),
        app.inject({
          method: 'POST',
          url: `/api/riders/${r3.id}/offers/${r3Offers[0].offer_id}/accept`,
          headers: { authorization: `Bearer ${r3.token}` },
        }),
      ]);
      expect(staleRace.statusCode).toBe(409);
      expect(winnerRace.statusCode).toBe(200);
      await checkInvariantsZero();

      // Now test rider going offline with a pending offer -> expires immediately & moves to next rider
      const order2Id = await createReadyOrder(cust.token, rest.id, rest.token);
      await attemptDispatchForOrder(order2Id);
      const r1Offers2 = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${r1.id}/offers`,
          headers: { authorization: `Bearer ${r1.token}` },
        })
      ).json().offers;
      expect(r1Offers2).toHaveLength(1);

      // Keep r2 and r3 fresh online, make r1 silent > OFFLINE_AFTER_SECONDS, then run presence sweeper
      await app.inject({
        method: 'POST',
        url: `/api/riders/${r2.id}/location`,
        headers: { authorization: `Bearer ${r2.token}` },
        payload: { lat: rest.lat + 0.004, lng: rest.lng, ts: Date.now() },
      });
      await app.inject({
        method: 'POST',
        url: `/api/riders/${r3.id}/location`,
        headers: { authorization: `Bearer ${r3.token}` },
        payload: { lat: rest.lat + 0.008, lng: rest.lng, ts: Date.now() },
      });
      startDispatchWorkers(); // registers expireOffersForRider hook
      await redis.zadd(REDIS_KEYS.ridersLastSeen, Date.now() - 5000, r1.id);
      await sweepOfflineRiders();

      await waitUntil(async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${r2.id}/offers`,
          headers: { authorization: `Bearer ${r2.token}` },
        });
        return res.json().offers.some((o: { order_id: string }) => o.order_id === order2Id);
      });

      // Cancel order2 while offer pending on r2 -> slot released once
      const cancel2 = await app.inject({
        method: 'POST',
        url: `/api/orders/${order2Id}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(cancel2.statusCode).toBe(200);
      await checkInvariantsZero();
    } finally {
      await stopDispatchWorkers();
      config.OFFER_TTL_SECONDS = prevTtl;
      config.OFFLINE_AFTER_SECONDS = prevOffline;
      const leftoverReady = await pool.query<{ id: string }>(
        `SELECT id FROM orders WHERE status = 'READY'`
      );
      for (const row of leftoverReady.rows) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${row.id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }
    }
  });

  it(
    'mini-load: 100 riders (cap 2), 300 orders READY with auto-accept & delivery -> zero invariant violations',
    async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const prevTtl = config.OFFER_TTL_SECONDS;
    const prevConc = config.DISPATCH_CONCURRENCY;
    config.OFFER_TTL_SECONDS = 5;
    config.DISPATCH_CONCURRENCY = 20;

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 100, restaurants: 10, customers: 20, near: PUNE, rider_capacity: 2 },
      });
      const { riders, restaurants, customers } = seedRes.json() as {
        riders: Array<{ id: string; token: string; lat: number; lng: number }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };

      // Bulk-create 300 orders in PLACED/paid/ACCEPTED, then mark them READY in waves over ~5s
      const orderIds: string[] = [];
      for (let i = 0; i < 300; i++) {
        const cust = customers[i % customers.length];
        const rest = restaurants[i % restaurants.length];
        const id = crypto.randomUUID();
        orderIds.push(id);
        await pool.query(
          `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, accepted_at)
           VALUES ($1, $2, $3, '[{"name":"Meal","price":200,"quantity":1}]'::jsonb, 200, 25, 1.0, 18.52, 73.85, 'ACCEPTED', 'paid', now())`,
          [id, cust.id, rest.id]
        );
      }

      startDispatchWorkers();

      // Background rider pollers: poll pending offers -> accept -> PICKED_UP -> DELIVERED
      let stopPollers = false;
      const pollerPromise = (async () => {
        while (!stopPollers) {
          try {
            const pendingRes = await pool.query<{ id: string; rider_id: string; order_id: string }>(
              `SELECT id, rider_id, order_id FROM offers WHERE status = 'pending' AND expires_at > now() LIMIT 100`
            );
            if (pendingRes.rows.length > 0) {
              const riderTokenById = new Map(riders.map((r) => [r.id, r.token]));
              await Promise.all(
                pendingRes.rows.map(async (row) => {
                  const token = riderTokenById.get(row.rider_id);
                  if (!token) return;
                  const acc = await app.inject({
                    method: 'POST',
                    url: `/api/riders/${row.rider_id}/offers/${row.id}/accept`,
                    headers: { authorization: `Bearer ${token}` },
                  });
                  if (acc.statusCode === 200) {
                    await app.inject({
                      method: 'POST',
                      url: `/api/orders/${row.order_id}/status`,
                      headers: { authorization: `Bearer ${token}` },
                      payload: { status: 'PICKED_UP' },
                    });
                    await app.inject({
                      method: 'POST',
                      url: `/api/orders/${row.order_id}/status`,
                      headers: { authorization: `Bearer ${token}` },
                      payload: { status: 'DELIVERED' },
                    });
                  }
                })
              );
            }
          } catch {
            if (stopPollers) break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
      })();

      try {
        // Transition 300 orders to READY in 10 waves of 30
        for (let w = 0; w < 10; w++) {
          const slice = orderIds.slice(w * 30, (w + 1) * 30);
          await Promise.all(
            slice.map((id, idx) => {
              const rest = restaurants[(w * 30 + idx) % restaurants.length];
              return app.inject({
                method: 'POST',
                url: `/api/orders/${id}/status`,
                headers: { authorization: `Bearer ${rest.token}` },
                payload: { status: 'READY' },
              });
            })
          );
          await new Promise((r) => setTimeout(r, 150));
        }

        // Wait until all 300 orders are DELIVERED
        await waitUntil(async () => {
          const res = await pool.query<{ c: number }>(
            `SELECT count(*)::int AS c FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'`,
            [orderIds]
          );
          return res.rows[0].c === 300;
        }, 45_000, 100);
      } finally {
        stopPollers = true;
        await pollerPromise;
      }

      // Measure READY -> first offer latency
      const latRes = await pool.query<{ p50_ms: number; p95_ms: number }>(
        `SELECT
           percentile_cont(0.50) WITHIN GROUP (ORDER BY extract(epoch from (first_offer - o.ready_at)) * 1000) AS p50_ms,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch from (first_offer - o.ready_at)) * 1000) AS p95_ms
         FROM orders o
         JOIN (
           SELECT order_id, min(created_at) AS first_offer
           FROM offers
           GROUP BY order_id
         ) f ON f.order_id = o.id
         WHERE o.id = ANY($1::uuid[])`,
        [orderIds]
      );
      const { p50_ms, p95_ms } = latRes.rows[0];
      console.info(
        `[Phase 5 Mini-Load] 300 orders / 100 riders delivered. READY->offer p50=${p50_ms.toFixed(1)}ms, p95=${p95_ms.toFixed(1)}ms`
      );

      await checkInvariantsZero();
    } finally {
      await stopDispatchWorkers();
      config.OFFER_TTL_SECONDS = prevTtl;
      config.DISPATCH_CONCURRENCY = prevConc;
    }
  },
  60_000
);
});
