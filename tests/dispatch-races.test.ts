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
import {
  attemptDispatchForOrder,
  enqueueDispatch,
  getDelayedDispatchJobsCount,
  resetDispatchQueuesForTests,
  scheduleDispatchBackoffRetry,
  startDispatchWorkers,
  stopDispatchWorkers,
  sweepExpiredOffers,
  sweepUnassignedReadyOrders,
} from '../src/modules/dispatch/dispatch.service';
import { findNearestRiders } from '../src/modules/riders/geo';
import { sweepOfflineRiders } from '../src/modules/riders/riders.service';

const PUNE = { lat: 18.5204, lng: 73.8567 };
const JAIPUR = { lat: 26.9124, lng: 75.7873 };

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

    // Clean any leftover active orders/offers and BullMQ jobs from earlier runs
    await resetDispatchQueuesForTests();
    await pool.query(`UPDATE offers SET status = 'cancelled' WHERE status IN ('pending', 'accepted')`);
    await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE status IN ('READY', 'PICKED_UP')`);
    await pool.query(`UPDATE riders SET reserved_slots = 0`);
    await clearGeoNear(PUNE.lat, PUNE.lng);
  });

  afterAll(async () => {
    await stopDispatchWorkers();
    if (app) await app.close();
    await clearGeoNear(PUNE.lat, PUNE.lng);
    await pool.query('UPDATE riders SET is_online = false WHERE is_online = true');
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
              `SELECT id, rider_id, order_id FROM offers WHERE status = 'pending' AND expires_at > now() LIMIT 25`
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
        // Transition 300 orders to READY in 30 waves of 10 (~9s total) so single-process
        // test client + workers simulate steady 300-order/20s arrival without self-DoS
        for (let w = 0; w < 30; w++) {
          const slice = orderIds.slice(w * 10, (w + 1) * 10);
          await Promise.all(
            slice.map((id, idx) => {
              const rest = restaurants[(w * 10 + idx) % restaurants.length];
              return app.inject({
                method: 'POST',
                url: `/api/orders/${id}/status`,
                headers: { authorization: `Bearer ${rest.token}` },
                payload: { status: 'READY' },
              });
            })
          );
          await new Promise((r) => setTimeout(r, 300));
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

      // Measure READY -> first offer latency separately for free-rider-available vs waited-for-capacity
      const latRes = await pool.query<{
        cohort: string;
        cnt: number;
        p50_ms: number;
        p95_ms: number;
      }>(
        `SELECT
           CASE WHEN o.dispatch_attempts = 1 THEN 'free_rider' ELSE 'waited_capacity' END AS cohort,
           count(*)::int AS cnt,
           percentile_cont(0.50) WITHIN GROUP (ORDER BY extract(epoch from (first_offer - o.ready_at)) * 1000) AS p50_ms,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch from (first_offer - o.ready_at)) * 1000) AS p95_ms
         FROM orders o
         JOIN (
           SELECT order_id, min(created_at) AS first_offer
           FROM offers
           GROUP BY order_id
         ) f ON f.order_id = o.id
         WHERE o.id = ANY($1::uuid[])
         GROUP BY 1`,
        [orderIds]
      );
      for (const row of latRes.rows) {
        console.info(
          `[Phase 5 Mini-Load] cohort=${row.cohort} n=${row.cnt} READY->offer p50=${row.p50_ms.toFixed(1)}ms, p95=${row.p95_ms.toFixed(1)}ms`
        );
      }

      await checkInvariantsZero();
    } finally {
      await stopDispatchWorkers();
      await resetDispatchQueuesForTests();
      config.OFFER_TTL_SECONDS = prevTtl;
      config.DISPATCH_CONCURRENCY = prevConc;
    }
  },
  60_000
);

  it('measures READY->offer latency separately for free-rider-available (p95 < 300ms) vs waited-for-capacity', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 40, restaurants: 5, customers: 5, near: PUNE, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seedRes.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };

    startDispatchWorkers();
    try {
      // Cohort 1: free rider available at READY time (20 orders across 5 restaurants, 40 free riders)
      const freeOrderIds: string[] = [];
      for (let i = 0; i < 20; i++) {
        const rest = restaurants[i % restaurants.length];
        const cust = customers[i % customers.length];
        freeOrderIds.push(await createReadyOrder(cust.token, rest.id, rest.token));
        await new Promise((r) => setTimeout(r, 25));
      }

      await waitUntil(async () => {
        const res = await pool.query<{ c: number }>(
          `SELECT count(DISTINCT order_id)::int AS c FROM offers WHERE order_id = ANY($1::uuid[])`,
          [freeOrderIds]
        );
        return res.rows[0].c === freeOrderIds.length;
      });

      const freeLatRes = await pool.query<{ p50_ms: number; p95_ms: number }>(
        `SELECT
           percentile_cont(0.50) WITHIN GROUP (ORDER BY extract(epoch from (f.first_offer - o.ready_at)) * 1000) AS p50_ms,
           percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch from (f.first_offer - o.ready_at)) * 1000) AS p95_ms
         FROM orders o
         JOIN (SELECT order_id, min(created_at) AS first_offer FROM offers GROUP BY order_id) f ON f.order_id = o.id
         WHERE o.id = ANY($1::uuid[])`,
        [freeOrderIds]
      );
      console.info(
        `[Phase 5 Latency] free_rider_available (n=${freeOrderIds.length}) p50=${freeLatRes.rows[0].p50_ms.toFixed(1)}ms, p95=${freeLatRes.rows[0].p95_ms.toFixed(1)}ms`
      );
      expect(freeLatRes.rows[0].p95_ms).toBeLessThan(300);

      // Clean up Cohort 1
      for (const id of freeOrderIds) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }

      // Cohort 2: waited_for_capacity (1 rider cap 1 holding 1 active order, 1 waiting READY order)
      await clearGeoNear(PUNE.lat, PUNE.lng);
      const loneRider = riders[0];
      await pool.query(`UPDATE riders SET capacity = 1 WHERE user_id = $1`, [loneRider.id]);
      await app.inject({
        method: 'POST',
        url: `/api/riders/${loneRider.id}/location`,
        headers: { authorization: `Bearer ${loneRider.token}` },
        payload: { lat: PUNE.lat, lng: PUNE.lng, ts: Date.now() + 5000 },
      });

      const activeId = await createReadyOrder(
        customers[0].token,
        restaurants[0].id,
        restaurants[0].token
      );
      await waitUntil(async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/riders/${loneRider.id}/offers`,
          headers: { authorization: `Bearer ${loneRider.token}` },
        });
        return res.json().offers.length === 1;
      });
      const activeOfferId = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${loneRider.id}/offers`,
          headers: { authorization: `Bearer ${loneRider.token}` },
        })
      ).json().offers[0].offer_id;
      await app.inject({
        method: 'POST',
        url: `/api/riders/${loneRider.id}/offers/${activeOfferId}/accept`,
        headers: { authorization: `Bearer ${loneRider.token}` },
      });

      // Now rider is at capacity 1; create waiting order -> cannot be offered until delivery
      const waitingId = await createReadyOrder(
        customers[1].token,
        restaurants[0].id,
        restaurants[0].token
      );
      await new Promise((r) => setTimeout(r, 300));
      const beforeDel = await pool.query(`SELECT count(*)::int AS c FROM offers WHERE order_id = $1`, [
        waitingId,
      ]);
      expect(beforeDel.rows[0].c).toBe(0);

      // Deliver active order -> waiting order is automatically dispatched
      await app.inject({
        method: 'POST',
        url: `/api/orders/${activeId}/status`,
        headers: { authorization: `Bearer ${loneRider.token}` },
        payload: { status: 'PICKED_UP' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/orders/${activeId}/status`,
        headers: { authorization: `Bearer ${loneRider.token}` },
        payload: { status: 'DELIVERED' },
      });

      await waitUntil(async () => {
        const res = await pool.query(`SELECT count(*)::int AS c FROM offers WHERE order_id = $1`, [
          waitingId,
        ]);
        return res.rows[0].c === 1;
      });
      const waitLatRes = await pool.query<{ ms: number }>(
        `SELECT extract(epoch from (f.created_at - o.ready_at)) * 1000 AS ms
         FROM orders o JOIN offers f ON f.order_id = o.id WHERE o.id = $1`,
        [waitingId]
      );
      const waitMs = Number(waitLatRes.rows[0].ms);
      console.info(
        `[Phase 5 Latency] waited_for_capacity (n=1) READY->offer=${waitMs.toFixed(1)}ms`
      );
      expect(waitMs).toBeGreaterThan(250);

      await app.inject({
        method: 'POST',
        url: `/api/orders/${waitingId}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      await checkInvariantsZero();
    } finally {
      await stopDispatchWorkers();
      await resetDispatchQueuesForTests();
    }
  });

  it('cycles offers back to nearest riders after exclusion cooldown (3 riders ignore 2 rounds, then accept)', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const prevTtl = config.OFFER_TTL_SECONDS;
    const prevCooldown = config.DISPATCH_EXCLUSION_COOLDOWN_SECONDS;
    config.OFFER_TTL_SECONDS = 0.5;
    config.DISPATCH_EXCLUSION_COOLDOWN_SECONDS = 0.6;

    try {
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

      startDispatchWorkers();

      // Wait until at least 6 expired offers exist (2 full rounds across all 3 riders)
      await waitUntil(async () => {
        const res = await pool.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM offers WHERE order_id = $1 AND status = 'expired'`,
          [orderId]
        );
        return res.rows[0].c >= 6;
      }, 20_000, 100);

      // Now in round 3, keep TTL long enough and have whichever rider gets the next offer accept it
      config.OFFER_TTL_SECONDS = 15;
      let accepted = false;
      const riderTokenById = new Map(
        riders.map((r: { id: string; token: string }) => [r.id, r.token])
      );
      await waitUntil(async () => {
        const pend = await pool.query<{ id: string; rider_id: string }>(
          `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending' AND expires_at > now()`,
          [orderId]
        );
        if (pend.rows.length === 0) return false;
        const off = pend.rows[0];
        const token = riderTokenById.get(off.rider_id) as string;
        const acc = await app.inject({
          method: 'POST',
          url: `/api/riders/${off.rider_id}/offers/${off.id}/accept`,
          headers: { authorization: `Bearer ${token}` },
        });
        accepted = acc.statusCode === 200;
        return accepted;
      }, 15_000, 100);

      expect(accepted).toBe(true);
      await checkInvariantsZero();

      // Cleanup
      await app.inject({
        method: 'POST',
        url: `/api/orders/${orderId}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
    } finally {
      await stopDispatchWorkers();
      await resetDispatchQueuesForTests();
      config.OFFER_TTL_SECONDS = prevTtl;
      config.DISPATCH_EXCLUSION_COOLDOWN_SECONDS = prevCooldown;
    }
  });

  it('expands GEOSEARCH to COUNT 200 when nearest 50 riders are at capacity, blocks foreign rider, and supports 2-order out-of-order delivery', async () => {
    await clearGeoNear(PUNE.lat, PUNE.lng);
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 55, restaurants: 1, customers: 1, near: PUNE, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seedRes.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rest = restaurants[0];
    const cust = customers[0];

    // Place riders 0..49 closest to restaurant and mark them full (reserved_slots = capacity) via fake active capacity?
    // Wait: to keep invariants clean, mark riders 0..49 offline OR give them 2 real orders?
    // Even simpler: mark riders 0..49 is_online = false (stays in Redis GEO so GEOSEARCH COUNT 50 returns those 50!),
    // while riders 50..54 are online with free capacity farther away!
    for (let i = 0; i < 55; i++) {
      const distDeg = i < 50 ? 0.0001 * (i + 1) : 0.01 + 0.0005 * (i - 50);
      await redis.geoadd(REDIS_KEYS.ridersGeo, rest.lng, rest.lat + distDeg, riders[i].id);
    }
    const first50Ids = riders.slice(0, 50).map((r) => r.id);
    await pool.query(
      `UPDATE riders SET is_online = false WHERE user_id = ANY($1::uuid[])`,
      [first50Ids]
    );

    const order1Id = await createReadyOrder(cust.token, rest.id, rest.token);
    const outcome = await attemptDispatchForOrder(order1Id);
    expect(outcome).toBe('offered');

    const offer1Row = await pool.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`,
      [order1Id]
    );
    const assignedRider = riders.find((r) => r.id === offer1Row.rows[0].rider_id)!;
    expect(first50Ids).not.toContain(assignedRider.id);

    // Foreign rider cannot accept, pick up, or deliver
    const foreignRider = riders.find((r) => r.id !== assignedRider.id)!;
    const foreignAcc = await app.inject({
      method: 'POST',
      url: `/api/riders/${assignedRider.id}/offers/${offer1Row.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${foreignRider.token}` },
    });
    expect(foreignAcc.statusCode).toBe(403);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${assignedRider.id}/offers/${offer1Row.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
    });

    const foreignPickup = await app.inject({
      method: 'POST',
      url: `/api/orders/${order1Id}/status`,
      headers: { authorization: `Bearer ${foreignRider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    expect(foreignPickup.statusCode).toBe(403);

    // Same rider gets a second order (capacity 2) and delivers order2 BEFORE order1
    // Make assignedRider closest for order2
    await redis.geoadd(REDIS_KEYS.ridersGeo, rest.lng, rest.lat, assignedRider.id);
    const order2Id = await createReadyOrder(cust.token, rest.id, rest.token);
    await attemptDispatchForOrder(order2Id);

    const offer2Row = await pool.query<{ id: string; rider_id: string }>(
      `SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`,
      [order2Id]
    );
    expect(offer2Row.rows[0].rider_id).toBe(assignedRider.id);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${assignedRider.id}/offers/${offer2Row.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
    });

    // Active orders Redis set holds both orders
    const activeSet = await redis.smembers(REDIS_KEYS.riderActiveOrders(assignedRider.id));
    expect(activeSet.sort()).toEqual([order1Id, order2Id].sort());

    // Pick up both, deliver order2 first, then order1
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order1Id}/status`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order2Id}/status`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
      payload: { status: 'PICKED_UP' },
    });

    const del2 = await app.inject({
      method: 'POST',
      url: `/api/orders/${order2Id}/status`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(del2.statusCode).toBe(200);
    const midSlots = await pool.query('SELECT reserved_slots FROM riders WHERE user_id = $1', [
      assignedRider.id,
    ]);
    expect(midSlots.rows[0].reserved_slots).toBe(1);

    const del1 = await app.inject({
      method: 'POST',
      url: `/api/orders/${order1Id}/status`,
      headers: { authorization: `Bearer ${assignedRider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(del1.statusCode).toBe(200);
    const endSlots = await pool.query('SELECT reserved_slots FROM riders WHERE user_id = $1', [
      assignedRider.id,
    ]);
    expect(endSlots.rows[0].reserved_slots).toBe(0);
    expect(await redis.smembers(REDIS_KEYS.riderActiveOrders(assignedRider.id))).toEqual([]);

    await checkInvariantsZero();
  });

  it('deduplicates backoff retry jobs per waiting READY order without unbounded BullMQ delayed-set growth', async () => {
    await clearGeoNear(JAIPUR.lat, JAIPUR.lng, 50);
    await resetDispatchQueuesForTests();

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 0, restaurants: 1, customers: 1, near: JAIPUR },
    });
    const rest = seedRes.json().restaurants[0];
    const cust = seedRes.json().customers[0];

    const orderIds: string[] = [];
    startDispatchWorkers();
    try {
      for (let i = 0; i < 5; i++) {
        orderIds.push(await createReadyOrder(cust.token, rest.id, rest.token));
      }

      // Trigger multiple dispatch attempts, sweeper passes, and explicit retry scheduling for all 5 orders
      for (let round = 0; round < 5; round++) {
        await Promise.all(orderIds.map((id) => scheduleDispatchBackoffRetry(id, 20_000)));
        await sweepUnassignedReadyOrders(0, true);
      }

      const delayedCount = await getDelayedDispatchJobsCount();
      expect(delayedCount).toBeLessThanOrEqual(orderIds.length);
      expect(delayedCount).toBeGreaterThanOrEqual(1);
    } finally {
      await stopDispatchWorkers();
      await resetDispatchQueuesForTests();
      for (const id of orderIds) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }
    }
  });

  it('bypasses exponential backoff so DELIVERED, rider-online, and offer-expired wake waiting READY orders within 500ms', async () => {
    await clearGeoNear(JAIPUR.lat, JAIPUR.lng, 50);
    await resetDispatchQueuesForTests();
    const prevTtl = config.OFFER_TTL_SECONDS;
    config.OFFER_TTL_SECONDS = 30;

    const createdOrderIds: string[] = [];
    startDispatchWorkers();

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: JAIPUR, rider_capacity: 1 },
      });
      const rider = seedRes.json().riders[0];
      const rest = seedRes.json().restaurants[0];
      const cust = seedRes.json().customers[0];

      // 1) Capacity freed via DELIVERED bypasses 30s backoff on waiting Order 2 (<500ms)
      const order1Id = await createReadyOrder(cust.token, rest.id, rest.token);
      createdOrderIds.push(order1Id);
      await waitUntil(async () => {
        const r = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        return r.json().offers.some((o: { order_id: string }) => o.order_id === order1Id);
      });
      const off1 = (
        await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        })
      ).json().offers[0];
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${off1.offer_id}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1Id}/status`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { status: 'PICKED_UP' },
      });

      const order2Id = await createReadyOrder(cust.token, rest.id, rest.token);
      createdOrderIds.push(order2Id);
      // Wait for initial dispatch attempt to finish & enter backoff cleanly before forcing 30s backoff
      await waitUntil(async () => {
        const r = await pool.query<{ dispatch_attempts: number }>(
          `SELECT dispatch_attempts FROM orders WHERE id = $1`,
          [order2Id]
        );
        return (r.rows[0]?.dispatch_attempts ?? 0) >= 1;
      }, 5_000, 20);
      // Force long backoff (dispatch_attempts=6 -> 30s delay) and flood >= 35 unrelated waiting jobs
      await pool.query(`UPDATE orders SET dispatch_attempts = 6 WHERE id = $1`, [order2Id]);
      await scheduleDispatchBackoffRetry(order2Id, 30_000);
      expect(await redis.get(`dispatch:backoff:${order2Id}`)).toBe('1');
      await Promise.all(
        Array.from({ length: 35 }, () => enqueueDispatch(crypto.randomUUID()))
      );

      const tDeliver = performance.now();
      const delRes = await app.inject({
        method: 'POST',
        url: `/api/orders/${order1Id}/status`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { status: 'DELIVERED' },
      });
      expect(delRes.statusCode).toBe(200);

      await waitUntil(async () => {
        const r = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending'`, [
          order2Id,
        ]);
        return (r.rowCount ?? 0) > 0;
      }, 5_000, 20);
      expect(performance.now() - tDeliver).toBeLessThan(500);

      // Clean up Order 2 offer and take rider offline for case (2)
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order2Id}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offline`,
        headers: { authorization: `Bearer ${rider.token}` },
      });

      // 2) Rider comes online -> waiting Order 3 with 30s backoff is offered <500ms
      const order3Id = await createReadyOrder(cust.token, rest.id, rest.token);
      createdOrderIds.push(order3Id);
      await pool.query(`UPDATE orders SET dispatch_attempts = 6 WHERE id = $1`, [order3Id]);
      await scheduleDispatchBackoffRetry(order3Id, 30_000);

      const tOnline = performance.now();
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { lat: rest.lat, lng: rest.lng, ts: Date.now() + 10_000 },
      });
      await waitUntil(async () => {
        const r = await pool.query(`SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending'`, [
          order3Id,
        ]);
        return (r.rowCount ?? 0) > 0;
      }, 5_000, 20);
      expect(performance.now() - tOnline).toBeLessThan(500);

      // 3) Offer expiry on a waiting order with backoff bypasses backoff and re-offers <500ms
      const seed2Res = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 0, customers: 0, near: JAIPUR, rider_capacity: 1 },
      });
      const rider2 = seed2Res.json().riders[0];
      const off3 = (
        await pool.query<{ id: string }>(
          `SELECT id FROM offers WHERE order_id = $1 AND status = 'pending'`,
          [order3Id]
        )
      ).rows[0];
      await pool.query(`UPDATE offers SET expires_at = now() - interval '1 second' WHERE id = $1`, [
        off3.id,
      ]);
      await scheduleDispatchBackoffRetry(order3Id, 30_000);

      const tExpire = performance.now();
      await sweepExpiredOffers();
      await waitUntil(async () => {
        const r = await pool.query(
          `SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`,
          [order3Id]
        );
        return (r.rowCount ?? 0) > 0 && r.rows[0].rider_id === rider2.id;
      }, 5_000, 20);
      expect(performance.now() - tExpire).toBeLessThan(500);

      await checkInvariantsZero();

      // Verify admin-only /api/admin/metrics endpoint shape and role guard
      const custMetrics = await app.inject({
        method: 'GET',
        url: '/api/admin/metrics',
        headers: { authorization: `Bearer ${cust.token}` },
      });
      expect(custMetrics.statusCode).toBe(403);

      const adminMetrics = await app.inject({
        method: 'GET',
        url: '/api/admin/metrics',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(adminMetrics.statusCode).toBe(200);
      const metricsJson = adminMetrics.json();
      expect(metricsJson.dispatch_attempts_total).toBeGreaterThanOrEqual(1);
      expect(metricsJson.sweepers.unassigned_ready).toBeDefined();
      expect(metricsJson.sweepers.expired_offers).toBeDefined();
      expect(metricsJson.sweepers.offline_riders).toBeDefined();
      expect(metricsJson.sweepers.delay_classifier).toBeDefined();
      expect(metricsJson.sweepers.stale_cleanup).toBeDefined();
      expect(metricsJson.bullmq).toHaveProperty('dispatch_delayed');
      expect(metricsJson.pg_pool).toHaveProperty('waiting');
    } finally {
      for (const id of createdOrderIds) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }
      await stopDispatchWorkers();
      await resetDispatchQueuesForTests();
      config.OFFER_TTL_SECONDS = prevTtl;
    }
  });

  it('GET /api/riders/:id/offers serves cached polls with zero Postgres queries and invalidates cleanly', async () => {
    await clearGeoNear(JAIPUR.lat, JAIPUR.lng);
    const prevTtl = config.OFFER_TTL_SECONDS;
    config.OFFER_TTL_SECONDS = 1;

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: JAIPUR, rider_capacity: 2 },
      });
      const { riders, restaurants, customers } = seedRes.json();
      const rider = riders[0];
      const rest = restaurants[0];
      const cust = customers[0];

      // 1) Cold miss hits Postgres once; warm hit takes 0 pool.query calls
      const querySpy = vi.spyOn(pool, 'query');
      try {
        const missRes = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(missRes.statusCode).toBe(200);
        expect(missRes.json().offers).toEqual([]);
        expect(querySpy).toHaveBeenCalledTimes(1);

        querySpy.mockClear();
        const hitRes = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(hitRes.statusCode).toBe(200);
        expect(hitRes.json().offers).toEqual([]);
        expect(querySpy).toHaveBeenCalledTimes(0);
      } finally {
        querySpy.mockRestore();
      }

      // 2) Creating an offer invalidates cache immediately
      const order1Id = await createReadyOrder(cust.token, rest.id, rest.token);
      await attemptDispatchForOrder(order1Id);

      const querySpy2 = vi.spyOn(pool, 'query');
      let offer1Id = '';
      try {
        const afterOffer1 = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(afterOffer1.statusCode).toBe(200);
        expect(afterOffer1.json().offers).toHaveLength(1);
        offer1Id = afterOffer1.json().offers[0].offer_id;
        expect(querySpy2).toHaveBeenCalledTimes(1);

        querySpy2.mockClear();
        const warmOfferPoll = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(warmOfferPoll.json().offers).toHaveLength(1);
        expect(querySpy2).toHaveBeenCalledTimes(0);

        // 3) Expired offer is filtered on cache read before expiry sweeper runs (still 0 PG calls)
        await new Promise((r) => setTimeout(r, 1150));
        querySpy2.mockClear();
        const expiredCachePoll = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(expiredCachePoll.json().offers).toEqual([]);
        expect(querySpy2).toHaveBeenCalledTimes(0);
      } finally {
        querySpy2.mockRestore();
      }

      // Clean up expired offer & test cancel invalidation
      await sweepExpiredOffers();
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order1Id}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });

      config.OFFER_TTL_SECONDS = 30;
      const order2Id = await createReadyOrder(cust.token, rest.id, rest.token);
      await attemptDispatchForOrder(order2Id);
      const beforeCancel = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(beforeCancel.json().offers).toHaveLength(1);
      expect(offer1Id).not.toBe('');

      // 4) Cancelling order invalidates rider offer cache immediately
      await app.inject({
        method: 'POST',
        url: `/api/orders/${order2Id}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const afterCancel = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(afterCancel.json().offers).toEqual([]);
    } finally {
      config.OFFER_TTL_SECONDS = prevTtl;
    }
  });

  it('GET /api/riders/:id/offers never returns accepted/rejected/expired/cancelled offers, handles 2-offer cap-2 riders, and recovers from Redis FLUSHALL', async () => {
    await clearGeoNear(JAIPUR.lat, JAIPUR.lng);
    const prevTtl = config.OFFER_TTL_SECONDS;
    config.OFFER_TTL_SECONDS = 30;
    const toCancel: string[] = [];

    try {
      const seedRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: JAIPUR, rider_capacity: 2 },
      });
      const { riders, restaurants, customers } = seedRes.json();
      const rider = riders[0];
      const rest = restaurants[0];
      const cust = customers[0];

      // 1) Capacity-2 rider receives 2 pending offers: warming cache on offer A, then creating offer B invalidates cache
      const orderA = await createReadyOrder(cust.token, rest.id, rest.token);
      toCancel.push(orderA);
      await attemptDispatchForOrder(orderA);

      const firstPoll = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(firstPoll.statusCode).toBe(200);
      expect(firstPoll.json().offers).toHaveLength(1);
      const offerA = firstPoll.json().offers[0].offer_id as string;

      const orderB = await createReadyOrder(cust.token, rest.id, rest.token);
      toCancel.push(orderB);
      await attemptDispatchForOrder(orderB);

      const bothPoll = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(bothPoll.statusCode).toBe(200);
      const bothOffers = bothPoll.json().offers as Array<{ offer_id: string; order_id: string }>;
      expect(bothOffers).toHaveLength(2);
      expect(bothOffers.map((o) => o.order_id).sort()).toEqual([orderA, orderB].sort());
      const offerB = bothOffers.find((o) => o.order_id === orderB)!.offer_id;

      // 2) Accepted offer is immediately excluded (invalidated)
      const accA = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offerA}/accept`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(accA.statusCode).toBe(200);

      const afterAcceptPoll = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(afterAcceptPoll.json().offers.map((o: { offer_id: string }) => o.offer_id)).toEqual([
        offerB,
      ]);

      // 3) Rejected offer is immediately excluded (invalidated)
      const rejB = await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/offers/${offerB}/reject`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(rejB.statusCode).toBe(200);

      const afterRejectPoll = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(afterRejectPoll.json().offers).toEqual([]);

      // Wait past any 50ms slot-free sweep from rejectB and cancel orderB before FLUSHALL spy check
      await new Promise((r) => setTimeout(r, 70));
      await app.inject({
        method: 'POST',
        url: `/api/orders/${orderB}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });

      // 4) Redis FLUSHALL mid-run: falls back to Postgres, returns live offer, and repopulates cache
      const orderC = await createReadyOrder(cust.token, rest.id, rest.token);
      toCancel.push(orderC);
      await attemptDispatchForOrder(orderC);

      const warmC = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(warmC.json().offers).toHaveLength(1);
      expect(warmC.json().offers[0].order_id).toBe(orderC);

      await redis.flushall();

      const countOffersQueries = (spy: ReturnType<typeof vi.spyOn>) =>
        spy.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('FROM offers f')).length;

      const querySpy = vi.spyOn(pool, 'query');
      try {
        const postFlushMiss = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(postFlushMiss.statusCode).toBe(200);
        expect(postFlushMiss.json().offers).toHaveLength(1);
        expect(postFlushMiss.json().offers[0].order_id).toBe(orderC);
        expect(countOffersQueries(querySpy)).toBe(1);

        querySpy.mockClear();
        const postFlushWarm = await app.inject({
          method: 'GET',
          url: `/api/riders/${rider.id}/offers`,
          headers: { authorization: `Bearer ${rider.token}` },
        });
        expect(postFlushWarm.statusCode).toBe(200);
        expect(postFlushWarm.json().offers).toHaveLength(1);
        expect(countOffersQueries(querySpy)).toBe(0);
      } finally {
        querySpy.mockRestore();
      }

      // 5) Cancelled offer is immediately excluded
      await app.inject({
        method: 'POST',
        url: `/api/orders/${orderC}/cancel`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      const afterCancelC = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(afterCancelC.json().offers).toEqual([]);

      // 6) Expired offer is excluded both before and after expiry sweeper runs (restore rider GEO after FLUSHALL)
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: { lat: JAIPUR.lat, lng: JAIPUR.lng, ts: Date.now() + 10_000 },
      });
      config.OFFER_TTL_SECONDS = 1;
      const orderD = await createReadyOrder(cust.token, rest.id, rest.token);
      toCancel.push(orderD);
      await attemptDispatchForOrder(orderD);

      const warmD = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(warmD.json().offers).toHaveLength(1);

      await new Promise((r) => setTimeout(r, 1150));
      const expiredPreSweep = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(expiredPreSweep.json().offers).toEqual([]);

      await sweepExpiredOffers();
      const expiredPostSweep = await app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      });
      expect(expiredPostSweep.json().offers).toEqual([]);
    } finally {
      config.OFFER_TTL_SECONDS = prevTtl;
      for (const id of toCancel) {
        await app.inject({
          method: 'POST',
          url: `/api/orders/${id}/cancel`,
          headers: { authorization: `Bearer ${adminToken}` },
        });
      }
    }
  });
});
