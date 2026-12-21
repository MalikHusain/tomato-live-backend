import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { signToken } from '../src/common/auth';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { runStaleOrderCleanupOnce } from '../src/modules/orders/staleCleanup';
import { ORDER_STATUSES, TRANSITION_TABLE } from '../src/modules/orders/stateMachine';

describe('Phase 2: Orders, State Machine, Idempotency', () => {
  let app: FastifyInstance;
  let customer: { id: string; token: string };
  let otherCustomer: { id: string; token: string };
  let restaurant: { id: string; token: string };
  let otherRestaurant: { id: string; token: string };
  let rider: { id: string; token: string };
  let adminToken: string;

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    app = await buildApp();
    await app.ready();

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 2, customers: 2, rider_capacity: 2 },
    });
    const actors = seedRes.json();
    customer = actors.customers[0];
    otherCustomer = actors.customers[1];
    restaurant = actors.restaurants[0];
    otherRestaurant = actors.restaurants[1];
    rider = actors.riders[0];

    const adminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, role, name, lat, lng) VALUES ($1, 'admin', 'Admin', 12.97, 77.59)`,
      [adminId]
    );
    adminToken = signToken({ id: adminId, role: 'admin', name: 'Admin' });
  });

  afterAll(async () => {
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('requires Idempotency-Key header on POST /api/orders', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${customer.token}` },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Dosa', price: 120, quantity: 1 }],
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('MISSING_IDEMPOTENCY_KEY');
  });

  it('accepts lenient payloads and computes numeric total accurately', async () => {
    const key1 = `lenient-1-${Date.now()}`;
    const res1 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': key1,
      },
      payload: {
        restaurant_id: restaurant.id,
        items: [
          { name: 'Idli', unit_price: 50, qty: 2 },
          { unit_price: 75.5 }, // default qty 1, default name
        ],
        drop: { lat: 12.98, lng: 77.6 },
      },
    });
    expect(res1.statusCode).toBe(201);
    const body1 = res1.json();
    expect(body1.total).toBe(175.5);
    expect(body1.status).toBe('PLACED');
    expect(body1.payment_status).toBe('unpaid');
    expect(body1.delivery_lat).toBe(12.98);

    // Omitted items + omitted delivery location falls back to amount + customer coords
    const key2 = `lenient-2-${Date.now()}`;
    const res2 = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': key2,
      },
      payload: {
        restaurant_id: restaurant.id,
        amount: 299,
      },
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.json().total).toBe(299);
  });

  it('enforces idempotency across 20 parallel requests and rejects reused key with different body', async () => {
    const key = `parallel-${Date.now()}`;
    const payload = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Biryani', price: 250, quantity: 2 }],
      delivery: { lat: 12.975, lng: 77.595 },
    };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${customer.token}`,
            'idempotency-key': key,
          },
          payload,
        })
      )
    );

    const statusCodes = responses.map((r) => r.statusCode);
    expect(statusCodes.filter((s) => s === 201)).toHaveLength(1);
    expect(statusCodes.filter((s) => s === 200)).toHaveLength(19);

    const replays = responses.filter((r) => r.headers['idempotent-replay'] === 'true');
    expect(replays).toHaveLength(19);

    const orderIds = new Set(responses.map((r) => r.json().id));
    expect(orderIds.size).toBe(1);

    const [createdOrderId] = Array.from(orderIds);
    const countRes = await pool.query('SELECT count(*)::int AS c FROM orders WHERE id = $1', [
      createdOrderId,
    ]);
    expect(countRes.rows[0].c).toBe(1);

    // Same key + different body -> 422 IDEMPOTENCY_KEY_REUSED
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': key,
      },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', price: 300, quantity: 2 }],
      },
    });
    expect(conflictRes.statusCode).toBe(422);
    expect(conflictRes.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('enforces state machine, payment gating, roles, ownership, and cancellation resource release', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `sm-${Date.now()}`,
      },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Thali', price: 180, quantity: 1 }],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const order = createRes.json();

    // Unpaid order cannot be accepted -> 409 PAYMENT_REQUIRED
    const unpaidAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    // Illegal jump PLACED -> READY -> 409 ILLEGAL_TRANSITION
    const illegalJump = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'READY' },
    });
    expect(illegalJump.statusCode).toBe(409);
    expect(illegalJump.json().error.code).toBe('ILLEGAL_TRANSITION');

    // Mark paid in DB (webhook module comes in Phase 3)
    await pool.query(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [order.id]);

    // Customer cannot accept -> 403 FORBIDDEN
    const custAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${customer.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(custAccept.statusCode).toBe(403);
    expect(custAccept.json().error.code).toBe('FORBIDDEN');

    // Other restaurant cannot accept -> 403 FORBIDDEN
    const otherRestAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${otherRestaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(otherRestAccept.statusCode).toBe(403);

    // Owning restaurant accepts -> ACCEPTED (case-insensitive normalization)
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'accepted' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');

    // Owning restaurant marks READY -> READY (`to_status` alias)
    const readyRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { to_status: 'ready' },
    });
    expect(readyRes.statusCode).toBe(200);
    expect(readyRes.json().status).toBe('READY');

    // Customer cannot cancel READY order -> 403 FORBIDDEN
    const custCancelReady = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/cancel`,
      headers: { authorization: `Bearer ${customer.token}` },
    });
    expect(custCancelReady.statusCode).toBe(403);

    // Assign rider directly to test PICKED_UP -> DELIVERED and post-PICKED_UP cancel block
    await pool.query(`UPDATE orders SET rider_id = $2, assigned_at = now() WHERE id = $1`, [
      order.id,
      rider.id,
    ]);
    await pool.query(`UPDATE riders SET reserved_slots = 1 WHERE user_id = $1`, [rider.id]);

    const pickupRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'picked-up' },
    });
    expect(pickupRes.statusCode).toBe(200);
    expect(pickupRes.json().status).toBe('PICKED_UP');

    // Cancel after PICKED_UP is illegal even for admin -> 409 ILLEGAL_TRANSITION
    const adminCancelLate = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { status: 'CANCELLED' },
    });
    expect(adminCancelLate.statusCode).toBe(409);
    expect(adminCancelLate.json().error.code).toBe('ILLEGAL_TRANSITION');

    const deliverRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(deliverRes.statusCode).toBe(200);
    expect(deliverRes.json().status).toBe('DELIVERED');

    // Slot released after delivery
    const riderRow = await pool.query('SELECT reserved_slots FROM riders WHERE user_id = $1', [
      rider.id,
    ]);
    expect(riderRow.rows[0].reserved_slots).toBe(0);

    // GET /api/orders/:id returns timeline & rider summary; other customer gets 403
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${customer.token}` },
    });
    expect(detailRes.statusCode).toBe(200);
    const detail = detailRes.json();
    expect(detail.rider.id).toBe(rider.id);
    expect(detail.timeline.map((e: { to_status: string }) => e.to_status)).toEqual([
      'PLACED',
      'ACCEPTED',
      'READY',
      'PICKED_UP',
      'DELIVERED',
    ]);

    const foreignDetail = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${otherCustomer.token}` },
    });
    expect(foreignDetail.statusCode).toBe(403);
  });

  it('cancelling a paid ACCEPTED order cancels live offers, releases rider slot, and refunds payment', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `cancel-${Date.now()}`,
      },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Pizza', price: 350, quantity: 1 }],
      },
    });
    const order = createRes.json();
    await pool.query(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [order.id]);

    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });

    // Simulate a live offer & reserved slot
    await pool.query(
      `INSERT INTO offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'pending', now() + interval '30 seconds')`,
      [order.id, rider.id]
    );
    await pool.query(`UPDATE riders SET reserved_slots = reserved_slots + 1 WHERE user_id = $1`, [
      rider.id,
    ]);

    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/cancel`,
      headers: { authorization: `Bearer ${customer.token}` },
      payload: { reason: 'Changed mind' },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().status).toBe('CANCELLED');
    expect(cancelRes.json().payment_status).toBe('refunded');

    const offerRow = await pool.query('SELECT status FROM offers WHERE order_id = $1', [order.id]);
    expect(offerRow.rows[0].status).toBe('cancelled');

    const riderRow = await pool.query('SELECT reserved_slots FROM riders WHERE user_id = $1', [
      rider.id,
    ]);
    expect(riderRow.rows[0].reserved_slots).toBe(0);
  });

  it('rejects every illegal (from -> to) transition in the state machine with 409 ILLEGAL_TRANSITION', async () => {
    const illegalPairs: Array<[string, string]> = [];
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        if (!TRANSITION_TABLE[from][to]) {
          illegalPairs.push([from, to]);
        }
      }
    }

    const orderIdsByStatus = new Map<string, string>();
    try {
      for (const status of ORDER_STATUSES) {
        const id = crypto.randomUUID();
        await pool.query(
          `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, rider_id)
           VALUES ($1, $2, $3, '[]'::jsonb, 100, 25, 1.0, 12.97, 77.59, $4, 'paid', $5)`,
          [id, customer.id, restaurant.id, status, status === 'READY' || status === 'PICKED_UP' ? rider.id : null]
        );
        orderIdsByStatus.set(status, id);
      }

      for (const [from, to] of illegalPairs) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/orders/${orderIdsByStatus.get(from)}/status`,
          headers: { authorization: `Bearer ${adminToken}` },
          payload: { status: to },
        });
        expect(res.statusCode, `Expected ${from} -> ${to} to return 409`).toBe(409);
        expect(res.json().error.code).toBe('ILLEGAL_TRANSITION');
      }
    } finally {
      const ids = Array.from(orderIdsByStatus.values());
      if (ids.length > 0) {
        await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
        await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
      }
    }
  });

  it('cancels stale unpaid/accepted/unassigned-ready orders once via SKIP LOCKED without touching assigned or picked-up orders', async () => {
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 0, customers: 0, rider_capacity: 2 },
    });
    const [offerRider, assignedRider] = seedRes.json().riders as Array<{ id: string }>;

    const staleUnpaidId = crypto.randomUUID();
    const freshPaidPlacedId = crypto.randomUUID();
    const staleAcceptedId = crypto.randomUUID();
    const staleReadyUnassignedId = crypto.randomUUID();
    const staleReadyAssignedId = crypto.randomUUID();
    const stalePickedUpId = crypto.randomUUID();
    const ids = [
      staleUnpaidId,
      freshPaidPlacedId,
      staleAcceptedId,
      staleReadyUnassignedId,
      staleReadyAssignedId,
      stalePickedUpId,
    ];

    try {
      await pool.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, created_at)
         VALUES
           ($1, $3, $4, '[]'::jsonb, 100, 25, 1.0, 12.97, 77.59, 'PLACED', 'unpaid', now() - interval '10 seconds'),
           ($2, $3, $4, '[]'::jsonb, 100, 25, 1.0, 12.97, 77.59, 'PLACED', 'paid', now() - interval '10 seconds')`,
        [staleUnpaidId, freshPaidPlacedId, customer.id, restaurant.id]
      );

      await pool.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, created_at, accepted_at)
         VALUES ($1, $2, $3, '[]'::jsonb, 150, 25, 1.0, 12.97, 77.59, 'ACCEPTED', 'paid', now() - interval '15 seconds', now() - interval '10 seconds')`,
        [staleAcceptedId, customer.id, restaurant.id]
      );

      await pool.query(
        `INSERT INTO orders (id, customer_id, restaurant_id, items, total, delivery_fee, surge_multiplier, delivery_lat, delivery_lng, status, payment_status, rider_id, created_at, accepted_at, ready_at)
         VALUES
           ($1, $4, $5, '[]'::jsonb, 200, 25, 1.0, 12.97, 77.59, 'READY', 'paid', NULL, now() - interval '20 seconds', now() - interval '15 seconds', now() - interval '10 seconds'),
           ($2, $4, $5, '[]'::jsonb, 200, 25, 1.0, 12.97, 77.59, 'READY', 'paid', $6, now() - interval '20 seconds', now() - interval '15 seconds', now() - interval '10 seconds'),
           ($3, $4, $5, '[]'::jsonb, 200, 25, 1.0, 12.97, 77.59, 'PICKED_UP', 'paid', $6, now() - interval '20 seconds', now() - interval '15 seconds', now() - interval '10 seconds')`,
        [staleReadyUnassignedId, staleReadyAssignedId, stalePickedUpId, customer.id, restaurant.id, assignedRider.id]
      );

      // Give stale READY unassigned order a pending offer and reserved slot, and give assignedRider 2 slots
      await pool.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'pending', now() + interval '60 seconds')`,
        [staleReadyUnassignedId, offerRider.id]
      );
      await pool.query(`UPDATE riders SET reserved_slots = 1 WHERE user_id = $1`, [offerRider.id]);
      await pool.query(`UPDATE riders SET reserved_slots = 2 WHERE user_id = $1`, [assignedRider.id]);

      // Drain any pre-existing open orders left by earlier test cases so counts isolate our 6 orders cleanly
      await pool.query(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now()
         WHERE status IN ('PLACED', 'ACCEPTED', 'READY') AND NOT (id = ANY($1))`,
        [ids]
      );

      // Run two concurrent cleanups with batchLimit=2 to verify SKIP LOCKED + batch bound
      const thresholds = { readyMinutes: 0.05, unpaidMinutes: 0.05, acceptedMinutes: 0.05, batchLimit: 2 };
      const [c1, c2] = await Promise.all([
        runStaleOrderCleanupOnce(thresholds),
        runStaleOrderCleanupOnce(thresholds),
      ]);
      expect(c1).toBeLessThanOrEqual(2);
      expect(c2).toBeLessThanOrEqual(2);
      expect(c1 + c2).toBe(3);

      // Third run is a no-op
      expect(await runStaleOrderCleanupOnce(thresholds)).toBe(0);

      const ordersRes = await pool.query<{ id: string; status: string; payment_status: string }>(
        `SELECT id, status, payment_status FROM orders WHERE id = ANY($1)`,
        [ids]
      );
      const byId = new Map(ordersRes.rows.map((r) => [r.id, r]));

      expect(byId.get(staleUnpaidId)).toMatchObject({ status: 'CANCELLED', payment_status: 'unpaid' });
      expect(byId.get(freshPaidPlacedId)).toMatchObject({ status: 'PLACED', payment_status: 'paid' });
      expect(byId.get(staleAcceptedId)).toMatchObject({ status: 'CANCELLED', payment_status: 'refunded' });
      expect(byId.get(staleReadyUnassignedId)).toMatchObject({ status: 'CANCELLED', payment_status: 'refunded' });
      expect(byId.get(staleReadyAssignedId)).toMatchObject({ status: 'READY', payment_status: 'paid' });
      expect(byId.get(stalePickedUpId)).toMatchObject({ status: 'PICKED_UP', payment_status: 'paid' });

      // Pending offer was cancelled and slot released exactly once; assignedRider slots untouched
      const offerRes = await pool.query<{ status: string }>(
        `SELECT status FROM offers WHERE order_id = $1`,
        [staleReadyUnassignedId]
      );
      expect(offerRes.rows[0].status).toBe('cancelled');

      const ridersRes = await pool.query<{ user_id: string; reserved_slots: number }>(
        `SELECT user_id, reserved_slots FROM riders WHERE user_id = ANY($1)`,
        [[offerRider.id, assignedRider.id]]
      );
      const slotsByRider = new Map(ridersRes.rows.map((r) => [r.user_id, r.reserved_slots]));
      expect(slotsByRider.get(offerRider.id)).toBe(0);
      expect(slotsByRider.get(assignedRider.id)).toBe(2);

      // Verify exact actor ('system') and payload reasons on ORDER_CANCELLED events
      const evtsRes = await pool.query<{ order_id: string; actor: string; payload: { reason?: string } }>(
        `SELECT order_id, actor, payload FROM order_events
         WHERE order_id = ANY($1) AND type = 'ORDER_CANCELLED'`,
        [[staleUnpaidId, staleAcceptedId, staleReadyUnassignedId]]
      );
      expect(evtsRes.rows).toHaveLength(3);
      const reasonByOrder = new Map(evtsRes.rows.map((e) => [e.order_id, e]));
      expect(reasonByOrder.get(staleUnpaidId)?.actor).toBe('system');
      expect(reasonByOrder.get(staleUnpaidId)?.payload.reason).toBe('PAYMENT_TIMEOUT');
      expect(reasonByOrder.get(staleAcceptedId)?.actor).toBe('system');
      expect(reasonByOrder.get(staleAcceptedId)?.payload.reason).toBe('RESTAURANT_TIMEOUT');
      expect(reasonByOrder.get(staleReadyUnassignedId)?.actor).toBe('system');
      expect(reasonByOrder.get(staleReadyUnassignedId)?.payload.reason).toBe('STALE_UNASSIGNED');
    } finally {
      await pool.query('DELETE FROM offers WHERE order_id = ANY($1)', [ids]);
      await pool.query('DELETE FROM order_events WHERE order_id = ANY($1)', [ids]);
      await pool.query('DELETE FROM orders WHERE id = ANY($1)', [ids]);
      await pool.query('DELETE FROM riders WHERE user_id = ANY($1)', [[offerRider.id, assignedRider.id]]);
      await pool.query('DELETE FROM users WHERE id = ANY($1)', [[offerRider.id, assignedRider.id]]);
    }
  });
});
