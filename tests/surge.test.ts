import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { signToken } from '../src/common/auth';
import { encodeGeohash, geohashNeighbors } from '../src/common/geoMath';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { REDIS_KEYS } from '../src/modules/auth/auth.service';
import {
  attemptDispatchForOrder,
  resetDispatchQueuesForTests,
  stopDispatchWorkers,
} from '../src/modules/dispatch/dispatch.service';
import {
  computeRawSurgeMultiplier,
  recomputeSurgeCells,
  smoothSurgeMultiplier,
} from '../src/modules/dispatch/surge.service';
import { signWebhookPayload } from '../src/modules/payments/payments.service';

const CHENNAI = { lat: 13.0827, lng: 80.2707 };

describe('Bonus 2: Surge-Aware Pricing & Dispatch', () => {
  let app: FastifyInstance;
  let adminToken: string;

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    config.SURGE_ENABLED = true;
    config.BATCHING_ENABLED = false;
    app = await buildApp();
    await app.ready();

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'admin', 'Surge Admin', $2, $3)`,
      [adminId, CHENNAI.lat, CHENNAI.lng]
    );
    adminToken = signToken({ id: adminId, role: 'admin', name: 'Surge Admin' });

    await resetDispatchQueuesForTests();
    await pool.query(`UPDATE offers SET status = 'cancelled' WHERE status IN ('pending', 'accepted')`);
    await pool.query(
      `UPDATE orders SET status = 'CANCELLED' WHERE status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')`
    );
    await pool.query(`UPDATE riders SET is_online = false, reserved_slots = 0`);
    await redis.del(REDIS_KEYS.ridersGeo, REDIS_KEYS.ridersLastSeen, 'surge:snapshot');
  });

  afterAll(async () => {
    await stopDispatchWorkers();
    if (app) await app.close();
    await redis.del(REDIS_KEYS.ridersGeo, REDIS_KEYS.ridersLastSeen, 'surge:snapshot');
    await pool.query(`UPDATE riders SET is_online = false, reserved_slots = 0`);
    await redis.quit();
    await closePool();
  });

  it('unit-tests surge multiplier formula, clamping, smoothing, and geohash neighbors', () => {
    expect(computeRawSurgeMultiplier(0, 5)).toBe(1.0);
    expect(computeRawSurgeMultiplier(4, 4)).toBe(1.0);
    expect(computeRawSurgeMultiplier(2, 4)).toBe(1.0);
    expect(computeRawSurgeMultiplier(6, 2)).toBe(1.5); // 1 + 0.25*(3 - 1)
    expect(computeRawSurgeMultiplier(100, 1)).toBe(2.5); // clamped at 2.5
    expect(computeRawSurgeMultiplier(3, 0)).toBe(2.5); // zero supply -> max surge

    expect(smoothSurgeMultiplier(undefined, 2.0)).toBe(2.0);
    expect(smoothSurgeMultiplier(1.0, 2.0)).toBe(1.6); // 0.6*2.0 + 0.4*1.0

    const cell = encodeGeohash(CHENNAI.lat, CHENNAI.lng, 5);
    expect(cell).toHaveLength(5);
    const neighbors = geohashNeighbors(cell);
    expect(neighbors).toHaveLength(8);
    expect(neighbors).not.toContain(cell);
  });

  it('computes surge > 1 when demand > supply, scales delivery_fee while preserving total, and spreads load under high surge vs nearest-first under low surge', async () => {
    // Seed 1 restaurant at exact Chennai center, 1 rider (cap 2 = 2 free slots), 1 customer
    const seed = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: CHENNAI, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seed.json() as {
      riders: Array<{ id: string; token: string }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
    const rest = restaurants[0];
    const cust = customers[0];
    const r0 = riders[0];

    // Pin restaurant & r0 right inside the same geohash cell
    await pool.query(`UPDATE users SET lat = $2, lng = $3 WHERE id = $1`, [
      rest.id,
      CHENNAI.lat,
      CHENNAI.lng,
    ]);
    await redis.geoadd(REDIS_KEYS.ridersGeo, CHENNAI.lng, CHENNAI.lat, r0.id);

    // Create 6 paid ACCEPTED orders -> demand = 6, supply = 2 => raw surge = 1.5
    const runNonce = crypto.randomBytes(4).toString('hex');
    const seededOrders: string[] = [];
    for (let i = 0; i < 6; i++) {
      const oRes = await app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `surge-${runNonce}-${i}` },
        payload: { restaurant_id: rest.id, items: [{ name: 'Idli', price: 150, quantity: 2 }] },
      });
      expect(oRes.statusCode).toBe(201);
      const ord = oRes.json();
      seededOrders.push(ord.id);

      const whBody = JSON.stringify({
        id: `evt_surge_${runNonce}_${i}`,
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
      expect(whRes.json().duplicate).not.toBe(true);

      const accRes = await app.inject({
        method: 'POST',
        url: `/api/orders/${ord.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'ACCEPTED' },
      });
      expect(accRes.statusCode).toBe(200);
    }

    await redis.del('surge:snapshot');
    const snapshot = await recomputeSurgeCells();
    const restCell = encodeGeohash(CHENNAI.lat, CHENNAI.lng, 5);
    const cellStats = snapshot.cells.find((c) => c.geohash === restCell);
    expect(cellStats).toBeDefined();
    expect(cellStats!.demand).toBe(6);
    expect(cellStats!.supply).toBe(2);
    expect(cellStats!.multiplier).toBe(1.5);

    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/admin/surge',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminRes.statusCode).toBe(200);
    expect(adminRes.json().enabled).toBe(true);
    expect(adminRes.json().cells.some((c: { geohash: string; multiplier: number }) => c.geohash === restCell && c.multiplier === 1.5)).toBe(true);

    // New order placed now captures surge_multiplier=1.5 and delivery_fee=37.5 while total stays exact item sum (300)
    const surgedOrderRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': `surge-priced-${runNonce}` },
      payload: { restaurant_id: rest.id, items: [{ name: 'Dosa', price: 150, quantity: 2 }] },
    });
    expect(surgedOrderRes.statusCode).toBe(201);
    const surgedOrder = surgedOrderRes.json();
    expect(surgedOrder.total).toBe(300);
    expect(surgedOrder.surge_multiplier).toBe(1.5);
    expect(surgedOrder.delivery_fee).toBe(37.5);

    // Webhook still validates against item sum `total` (300) cleanly
    const whBody = JSON.stringify({
      id: `evt_surge_priced_${runNonce}`,
      type: 'payment.succeeded',
      data: { order_id: surgedOrder.id, amount: 300 },
    });
    const { signatureHeader } = signWebhookPayload(whBody, config.WEBHOOK_SECRET);
    const payRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signatureHeader },
      body: whBody,
    });
    expect(payRes.statusCode).toBe(200);

    // Verify dispatch tie-breaking: rClose (1.00 km away, reserved_slots=1) vs rFree (1.08 km away, within 15%, reserved_slots=0)
    await pool.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1::uuid[])`, [seededOrders]);
    await pool.query(`UPDATE riders SET is_online = false WHERE user_id = $1`, [r0.id]);
    await redis.zrem(REDIS_KEYS.ridersGeo, r0.id);

    const twoRidersRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 0, customers: 0, near: CHENNAI, rider_capacity: 2 },
    });
    const [rClose, rFree] = twoRidersRes.json().riders as Array<{ id: string }>;
    // Place rClose at 1.00km north (+0.009 deg), rFree at 1.08km north (+0.0097 deg => within 15%)
    await redis.geoadd(REDIS_KEYS.ridersGeo, CHENNAI.lng, CHENNAI.lat + 0.009, rClose.id);
    await redis.geoadd(REDIS_KEYS.ridersGeo, CHENNAI.lng, CHENNAI.lat + 0.0097, rFree.id);
    await pool.query(`UPDATE riders SET reserved_slots = 1 WHERE user_id = $1`, [rClose.id]);

    // Case A: surgedOrder has surge_multiplier=1.5 -> prefers lowest reserved_slots (rFree)
    await pool.query(
      `UPDATE orders SET status = 'READY', payment_status = 'paid', ready_at = now() WHERE id = $1`,
      [surgedOrder.id]
    );
    const d1 = await attemptDispatchForOrder(surgedOrder.id);
    expect(d1).toBe('offered');
    const off1 = await pool.query(`SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [
      surgedOrder.id,
    ]);
    expect(off1.rows[0].rider_id).toBe(rFree.id);

    // Cancel surgedOrder before Case B
    await app.inject({
      method: 'POST',
      url: `/api/orders/${surgedOrder.id}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });

    // Case B: Normal order (surge_multiplier=1.0 < 1.5) -> strict nearest-first chooses rClose despite reserved_slots=1
    const normalOrderId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, ready_at)
       VALUES ($1, $2, $3, '[]'::jsonb, 100, 25, 1.0, $4, $5, 'READY', 'paid', now())`,
      [normalOrderId, cust.id, rest.id, CHENNAI.lat, CHENNAI.lng]
    );
    const d2 = await attemptDispatchForOrder(normalOrderId);
    expect(d2).toBe('offered');
    const off2 = await pool.query(`SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'pending'`, [
      normalOrderId,
    ]);
    expect(off2.rows[0].rider_id).toBe(rClose.id);

    await app.inject({
      method: 'POST',
      url: `/api/orders/${normalOrderId}/cancel`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
  });
});
