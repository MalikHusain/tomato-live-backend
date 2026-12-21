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
  getSystemInvariants,
  resetDispatchQueuesForTests,
  startDispatchWorkers,
  stopDispatchWorkers,
} from '../src/modules/dispatch/dispatch.service';
import { signWebhookPayload } from '../src/modules/payments/payments.service';
import { computeBatchedEta } from '../src/modules/tracking/eta.service';

const HYD = { lat: 17.385, lng: 78.4867 };

async function clearGeoNearHyd(): Promise<void> {
  const nearby = (await redis.geosearch(
    REDIS_KEYS.ridersGeo,
    'FROMLONLAT',
    HYD.lng,
    HYD.lat,
    'BYRADIUS',
    80,
    'km',
    'ASC',
    'COUNT',
    500
  )) as string[];
  if (nearby.length > 0) {
    await redis.zrem(REDIS_KEYS.ridersGeo, ...nearby);
  }
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 15_000, pollMs = 50): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

describe('Bonus 3: Conservative 2-Order Batching', () => {
  let app: FastifyInstance;
  let adminToken: string;

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    config.BATCHING_ENABLED = true;
    config.SURGE_ENABLED = false;
    app = await buildApp();
    await app.ready();

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'admin', 'Batch Admin', $2, $3)`,
      [adminId, HYD.lat, HYD.lng]
    );
    adminToken = signToken({ id: adminId, role: 'admin', name: 'Batch Admin' });

    await resetDispatchQueuesForTests();
    await pool.query(`UPDATE offers SET status = 'cancelled' WHERE status IN ('pending', 'accepted')`);
    await pool.query(
      `UPDATE orders SET status = 'CANCELLED' WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')`
    );
    await pool.query(`UPDATE riders SET is_online = false, reserved_slots = 0`);
    await clearGeoNearHyd();
  });

  afterAll(async () => {
    await stopDispatchWorkers();
    if (app) await app.close();
    await clearGeoNearHyd();
    await pool.query(`UPDATE riders SET is_online = false, reserved_slots = 0`);
    await redis.quit();
    await closePool();
  });

  async function createReadyOrder(
    custToken: string,
    restId: string,
    restToken: string,
    deliveryLat: number,
    deliveryLng: number
  ): Promise<string> {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${custToken}`,
        'idempotency-key': `batch-${crypto.randomUUID()}`,
      },
      payload: {
        restaurant_id: restId,
        items: [{ name: 'Biryani', price: 220, quantity: 1 }],
        delivery: { lat: deliveryLat, lng: deliveryLng },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const ord = createRes.json();

    const whBody = JSON.stringify({
      id: `evt_batch_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: ord.id, amount: ord.total },
    });
    const { signatureHeader } = signWebhookPayload(whBody, config.WEBHOOK_SECRET);
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signatureHeader },
      body: whBody,
    });
    expect(whRes.statusCode).toBe(200);

    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord.id}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'ACCEPTED' },
    });
    await app.inject({
      method: 'POST',
      url: `/api/orders/${ord.id}/status`,
      headers: { authorization: `Bearer ${restToken}` },
      payload: { status: 'READY' },
    });
    return ord.id;
  }

  it('batches two nearby-drop same-restaurant orders onto 1 rider, blocks far drops and cap-1 riders', async () => {
    await clearGeoNearHyd();
    const seed = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: HYD, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seed.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
      customers: Array<{ id: string; token: string }>;
    };
    const [rBusy, rIdle] = riders;
    const rest = restaurants[0];
    const cust = customers[0];

    // rBusy starts right next to restaurant, rIdle 100m farther (within the +300m detour allowance)
    await redis.geoadd(REDIS_KEYS.ridersGeo, rest.lng, rest.lat, rBusy.id);
    await redis.geoadd(REDIS_KEYS.ridersGeo, rest.lng, rest.lat + 0.0009, rIdle.id);

    const drop1Lat = rest.lat + 0.01;
    const drop1Lng = rest.lng;
    const o1 = await createReadyOrder(cust.token, rest.id, rest.token, drop1Lat, drop1Lng);
    expect(await attemptDispatchForOrder(o1)).toBe('offered');
    const off1 = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [o1]);
    expect(off1.rows[0].rider_id).toBe(rBusy.id);

    await app.inject({
      method: 'POST',
      url: `/api/riders/${rBusy.id}/offers/${off1.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${rBusy.token}` },
    });

    // Order 2: same restaurant, drop only 400m from order1 drop -> batched onto rBusy even though rIdle is free!
    const o2 = await createReadyOrder(cust.token, rest.id, rest.token, drop1Lat + 0.0036, drop1Lng);
    expect(await attemptDispatchForOrder(o2)).toBe('offered');
    const off2 = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [o2]);
    expect(off2.rows[0].rider_id).toBe(rBusy.id);

    const acc2 = await app.inject({
      method: 'POST',
      url: `/api/riders/${rBusy.id}/offers/${off2.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${rBusy.token}` },
    });
    expect(acc2.statusCode).toBe(200);
    expect(acc2.json().order.batched_with).toBe(o1);
    expect(acc2.json().order.batch_id).toBeTruthy();

    const o1Get = await app.inject({
      method: 'GET',
      url: `/api/orders/${o1}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(o1Get.json().batched_with).toBe(o2);
    expect(o1Get.json().batch_id).toBe(acc2.json().order.batch_id);

    // Order 3: drop > 1.0 km away (~1.22 km) -> MUST NOT batch even when rBusy has spare slot; rIdle gets it
    const o3 = await createReadyOrder(cust.token, rest.id, rest.token, drop1Lat + 0.011, drop1Lng);
    expect(await attemptDispatchForOrder(o3)).toBe('offered');
    const off3 = await pool.query(`SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [o3]);
    expect(off3.rows[0].rider_id).toBe(rIdle.id);

    // Cancel o3 and set rIdle capacity=1 with an active order -> verify cap-1 rider NEVER batches
    await app.inject({
      method: 'POST',
      url: `/api/orders/${o3}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    await pool.query(`UPDATE riders SET capacity = 1 WHERE user_id = $1`, [rIdle.id]);
    const o4 = await createReadyOrder(cust.token, rest.id, rest.token, drop1Lat, drop1Lng);
    // rBusy now holds 2/2 slots, rIdle holds 0/1 -> o4 offered to rIdle
    await attemptDispatchForOrder(o4);
    const off4 = await pool.query(`SELECT id FROM offers WHERE order_id = $1 AND status = 'pending'`, [o4]);
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rIdle.id}/offers/${off4.rows[0].id}/accept`,
      headers: { authorization: `Bearer ${rIdle.token}` },
    });
    // Now rBusy is 2/2 and rIdle is 1/1 -> o5 near drop finds NO candidate (never exceeds cap 1)
    const o5 = await createReadyOrder(cust.token, rest.id, rest.token, drop1Lat + 0.001, drop1Lng);
    expect(await attemptDispatchForOrder(o5)).toBe('no_candidates');

    // Deliver rBusy's 2 orders and rIdle's 1 order, cancel o5 -> invariants clean
    for (const [ordId, rId, tok] of [
      [o1, rBusy.id, rBusy.token],
      [o2, rBusy.id, rBusy.token],
      [o4, rIdle.id, rIdle.token],
    ] as const) {
      await app.inject({
        method: 'POST',
        url: `/api/orders/${ordId}/status`,
        headers: { authorization: `Bearer ${tok}` },
        payload: { status: 'PICKED_UP' },
      });
      await app.inject({
        method: 'POST',
        url: `/api/orders/${ordId}/status`,
        headers: { authorization: `Bearer ${tok}` },
        payload: { status: 'DELIVERED' },
      });
      expect(rId).toBeTruthy();
    }
    await app.inject({
      method: 'POST',
      url: `/api/orders/${o5}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });

    const inv = await getSystemInvariants();
    expect(inv.ok).toBe(true);
    expect(inv.total_violations).toBe(0);
  });

  it('unit-tests batched route ETA ordering (pickup both, drop nearer first)', () => {
    const restLat = 17.385;
    const restLng = 78.4867;
    const nearDrop = { lat: 17.395, lng: 78.4867 }; // ~1.1 km north
    const farDrop = { lat: 17.408, lng: 78.4867 }; // ~2.55 km north

    const nearEta = computeBatchedEta({
      target: {
        status: 'PICKED_UP',
        restaurantId: 'rest-1',
        restaurantLat: restLat,
        restaurantLng: restLng,
        deliveryLat: nearDrop.lat,
        deliveryLng: nearDrop.lng,
      },
      peer: {
        status: 'PICKED_UP',
        restaurantId: 'rest-1',
        restaurantLat: restLat,
        restaurantLng: restLng,
        deliveryLat: farDrop.lat,
        deliveryLng: farDrop.lng,
      },
      riderLat: restLat,
      riderLng: restLng,
      speedKmh: 20,
      nowMs: 1_000_000,
    });

    const farEta = computeBatchedEta({
      target: {
        status: 'PICKED_UP',
        restaurantId: 'rest-1',
        restaurantLat: restLat,
        restaurantLng: restLng,
        deliveryLat: farDrop.lat,
        deliveryLng: farDrop.lng,
      },
      peer: {
        status: 'PICKED_UP',
        restaurantId: 'rest-1',
        restaurantLat: restLat,
        restaurantLng: restLng,
        deliveryLat: nearDrop.lat,
        deliveryLng: nearDrop.lng,
      },
      riderLat: restLat,
      riderLng: restLng,
      speedKmh: 20,
      nowMs: 1_000_000,
    });

    expect(nearEta.eta_seconds).toBeLessThan(farEta.eta_seconds);
    expect(nearEta.eta_seconds).toBeGreaterThan(0);
  });

  it('20 parallel orders with 4 capacity-2 riders batch safely with zero over-capacity or double-assignment', async () => {
    await clearGeoNearHyd();
    await pool.query(`UPDATE riders SET is_online = false, reserved_slots = 0`);

    const seed = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 4, restaurants: 1, customers: 4, near: HYD, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seed.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string; lat: number; lng: number }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rest = restaurants[0];
    for (const r of riders) {
      await redis.geoadd(REDIS_KEYS.ridersGeo, rest.lng, rest.lat, r.id);
    }

    const orderIds = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        createReadyOrder(
          customers[i % customers.length].token,
          rest.id,
          rest.token,
          rest.lat + 0.008,
          rest.lng + 0.001
        )
      )
    );

    startDispatchWorkers();
    let stopLoop = false;
    const driver = (async () => {
      const tokenById = new Map(riders.map((r) => [r.id, r.token]));
      while (!stopLoop) {
        const res = await pool.query<{ id: string; rider_id: string; order_id: string }>(
          `SELECT id, rider_id, order_id FROM offers WHERE status = 'pending' AND expires_at > now()`
        );
        await Promise.all(
          res.rows.map(async (row) => {
            const tok = tokenById.get(row.rider_id);
            if (!tok) return;
            const acc = await app.inject({
              method: 'POST',
              url: `/api/riders/${row.rider_id}/offers/${row.id}/accept`,
              headers: { authorization: `Bearer ${tok}` },
            });
            if (acc.statusCode === 200) {
              // Hold active order briefly (like real pickup/travel) so batching & concurrent cap=2 overlap
              await new Promise((r) => setTimeout(r, 150));
              await app.inject({
                method: 'POST',
                url: `/api/orders/${row.order_id}/status`,
                headers: { authorization: `Bearer ${tok}` },
                payload: { status: 'PICKED_UP' },
              });
              await new Promise((r) => setTimeout(r, 150));
              await app.inject({
                method: 'POST',
                url: `/api/orders/${row.order_id}/status`,
                headers: { authorization: `Bearer ${tok}` },
                payload: { status: 'DELIVERED' },
              });
            }
          })
        );
        await new Promise((r) => setTimeout(r, 30));
      }
    })();

    try {
      await waitUntil(async () => {
        const res = await pool.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM orders WHERE id = ANY($1::uuid[]) AND status = 'DELIVERED'`,
          [orderIds]
        );
        return res.rows[0].c === 20;
      }, 25_000);
    } finally {
      stopLoop = true;
      await driver;
      await stopDispatchWorkers();
    }

    const batchedCountRes = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM orders WHERE id = ANY($1::uuid[]) AND batched_with IS NOT NULL`,
      [orderIds]
    );
    expect(batchedCountRes.rows[0].c).toBeGreaterThanOrEqual(2);

    const inv = await getSystemInvariants();
    expect(inv.ok).toBe(true);
    expect(inv.total_violations).toBe(0);
  });
});
