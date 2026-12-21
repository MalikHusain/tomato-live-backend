import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { signWebhookPayload } from '../src/modules/payments/payments.service';

describe('Phase 3: Payments Webhook & Mock Provider', () => {
  let app: FastifyInstance;
  let customer: { id: string; token: string };
  let otherCustomer: { id: string; token: string };
  let restaurant: { id: string; token: string };

  async function createTestOrder(total = 250) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${customer.token}`,
        'idempotency-key': `p3-${crypto.randomUUID()}`,
      },
      payload: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Paneer Tikka', price: total, quantity: 1 }],
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json();
  }

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    config.MOCK_AUTO_PAY = false;
    app = await buildApp();
    await app.ready();

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 2 },
    });
    const actors = seedRes.json();
    customer = actors.customers[0];
    otherCustomer = actors.customers[1];
    restaurant = actors.restaurants[0];
  });

  afterAll(async () => {
    config.MOCK_AUTO_PAY = false;
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('rejects missing header, forged signature, wrong secret, stale timestamp, and tampered raw body', async () => {
    const order = await createTestOrder(200);
    const payloadObj = {
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 200 },
    };
    const rawBody = JSON.stringify(payloadObj);

    // 1. Missing header -> 401 INVALID_SIGNATURE
    const missing = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json' },
      payload: rawBody,
    });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().error.code).toBe('INVALID_SIGNATURE');

    // 2. Forged signature -> 401 INVALID_SIGNATURE
    const now = Math.floor(Date.now() / 1000);
    const forged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${now},v1=${'a'.repeat(64)}`,
      },
      payload: rawBody,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe('INVALID_SIGNATURE');

    // 3. Wrong secret -> 401 INVALID_SIGNATURE
    const wrongSecretSig = signWebhookPayload(rawBody, 'wrong_secret', now).signatureHeader;
    const wrongSecret = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': wrongSecretSig,
      },
      payload: rawBody,
    });
    expect(wrongSecret.statusCode).toBe(401);
    expect(wrongSecret.json().error.code).toBe('INVALID_SIGNATURE');

    // 4. Stale timestamp (>300s ago) -> 400 STALE_SIGNATURE
    const staleTs = now - 305;
    const staleSig = signWebhookPayload(rawBody, config.WEBHOOK_SECRET, staleTs).signatureHeader;
    const stale = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': staleSig,
      },
      payload: rawBody,
    });
    expect(stale.statusCode).toBe(400);
    expect(stale.json().error.code).toBe('STALE_SIGNATURE');

    // 5. Tampered raw body (even whitespace change invalidates HMAC over raw bytes) -> 401
    const validSig = signWebhookPayload(rawBody, config.WEBHOOK_SECRET, now).signatureHeader;
    const tamperedRaw = rawBody + ' ';
    const tampered = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': validSig,
      },
      payload: tamperedRaw,
    });
    expect(tampered.statusCode).toBe(401);
    expect(tampered.json().error.code).toBe('INVALID_SIGNATURE');

    // Confirm order remained unpaid
    const check = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [order.id]);
    expect(check.rows[0].payment_status).toBe('unpaid');

    // 6. Forged signature + garbage non-JSON body -> 401 INVALID_SIGNATURE (never 400/422)
    const garbageForged = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${now},v1=${'f'.repeat(64)}`,
      },
      payload: '{this is not valid json!!!',
    });
    expect(garbageForged.statusCode).toBe(401);
    expect(garbageForged.json().error.code).toBe('INVALID_SIGNATURE');
  });

  it('returns 404 for unknown order, 422 on amount mismatch, and 200 ignored on unknown event types', async () => {
    const order = await createTestOrder(300);

    // Unknown order -> 404
    const unknownBody = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: crypto.randomUUID(), amount: 300 },
    });
    const unknownRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(unknownBody, config.WEBHOOK_SECRET).signatureHeader,
      },
      payload: unknownBody,
    });
    expect(unknownRes.statusCode).toBe(404);
    expect(unknownRes.json().error.code).toBe('ORDER_NOT_FOUND');

    // Amount mismatch -> 422 AMOUNT_MISMATCH, order stays unpaid, and event_id is rolled back
    const retryableEventId = `evt_${crypto.randomUUID()}`;
    const mismatchBody = JSON.stringify({
      id: retryableEventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 299 },
    });
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(mismatchBody, config.WEBHOOK_SECRET).signatureHeader,
      },
      payload: mismatchBody,
    });
    expect(mismatchRes.statusCode).toBe(422);
    expect(mismatchRes.json().error.code).toBe('AMOUNT_MISMATCH');

    const check = await pool.query('SELECT payment_status FROM orders WHERE id = $1', [order.id]);
    expect(check.rows[0].payment_status).toBe('unpaid');

    // Retrying the same event_id with the corrected amount succeeds because 422 rolled back payment_events
    const correctedBody = JSON.stringify({
      id: retryableEventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 300 },
    });
    const correctedRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(correctedBody, config.WEBHOOK_SECRET).signatureHeader,
      },
      payload: correctedBody,
    });
    expect(correctedRes.statusCode).toBe(200);
    expect(correctedRes.json()).toEqual({ received: true, order_id: order.id });

    // Unknown event type -> 200 ignored
    const otherEvtBody = JSON.stringify({
      id: `evt_${crypto.randomUUID()}`,
      type: 'payment.processing',
      data: { order_id: order.id },
    });
    const ignoredRes = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhookPayload(otherEvtBody, config.WEBHOOK_SECRET).signatureHeader,
      },
      payload: otherEvtBody,
    });
    expect(ignoredRes.statusCode).toBe(200);
    expect(ignoredRes.json()).toEqual({ received: true, ignored: true });
  });

  it('dedupes sequential and 20 parallel replays, keeps PLACED until restaurant accepts, and unlocks ACCEPTED', async () => {
    const order = await createTestOrder(180);
    expect(order.promised_eta_at).toBeNull();

    // Unpaid ACCEPT -> 409 PAYMENT_REQUIRED
    const earlyAccept = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(earlyAccept.statusCode).toBe(409);
    expect(earlyAccept.json().error.code).toBe('PAYMENT_REQUIRED');

    const eventId = `evt_parallel_${crypto.randomUUID()}`;
    const rawBody = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 180 },
    });
    const sig = signWebhookPayload(rawBody, config.WEBHOOK_SECRET).signatureHeader;

    // 20 parallel replays
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/payments/webhook',
          headers: {
            'content-type': 'application/json',
            'x-signature': sig,
          },
          payload: rawBody,
        })
      )
    );

    expect(results.every((r) => r.statusCode === 200)).toBe(true);
    const bodies = results.map((r) => r.json());
    const duplicates = bodies.filter((b) => b.duplicate === true);
    const processed = bodies.filter((b) => !b.duplicate);
    expect(processed).toHaveLength(1);
    expect(duplicates).toHaveLength(19);

    // Sequential replay also returns duplicate: true
    const seqReplay = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': sig,
      },
      payload: rawBody,
    });
    expect(seqReplay.statusCode).toBe(200);
    expect(seqReplay.json()).toEqual({ received: true, duplicate: true });

    // Exactly 1 payment_events row and 1 PAYMENT_SUCCEEDED order_events row
    const payEvtCount = await pool.query(
      'SELECT count(*)::int AS c FROM payment_events WHERE event_id = $1',
      [eventId]
    );
    expect(payEvtCount.rows[0].c).toBe(1);

    const orderEvtCount = await pool.query(
      `SELECT count(*)::int AS c FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'`,
      [order.id]
    );
    expect(orderEvtCount.rows[0].c).toBe(1);

    // Order is paid, STILL in PLACED (not auto-accepted), and promised_eta_at is now set
    const orderCheck = await pool.query(
      'SELECT status, payment_status, promised_eta_at FROM orders WHERE id = $1',
      [order.id]
    );
    expect(orderCheck.rows[0].status).toBe('PLACED');
    expect(orderCheck.rows[0].payment_status).toBe('paid');
    expect(orderCheck.rows[0].promised_eta_at).not.toBeNull();

    // Now restaurant ACCEPT succeeds!
    const acceptRes = await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurant.token}` },
      payload: { status: 'ACCEPTED' },
    });
    expect(acceptRes.statusCode).toBe(200);
    expect(acceptRes.json().status).toBe('ACCEPTED');
  });

  it('POST /api/payments/mock/:orderId/succeed sends real signed HTTP webhook and MOCK_AUTO_PAY works', async () => {
    const httpApp = await buildApp();
    await httpApp.listen({ port: 0, host: '127.0.0.1' });
    const addr = httpApp.server.address();
    if (!addr || typeof addr !== 'object') throw new Error('Expected listening address');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // Create order via real HTTP
      const createRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customer.token}`,
          'idempotency-key': `http-mock-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ name: 'Dosa', price: 120, quantity: 2 }],
        }),
      });
      expect(createRes.status).toBe(201);
      const order = (await createRes.json()) as { id: string; payment_status: string };
      expect(order.payment_status).toBe('unpaid');

      // Other customer cannot trigger mock payment -> 403
      const forbiddenRes = await fetch(`${baseUrl}/api/payments/mock/${order.id}/succeed`, {
        method: 'POST',
        headers: { authorization: `Bearer ${otherCustomer.token}` },
      });
      expect(forbiddenRes.status).toBe(403);

      // Owning customer triggers mock payment -> real HTTP loopback webhook -> paid!
      const mockRes = await fetch(`${baseUrl}/api/payments/mock/${order.id}/succeed`, {
        method: 'POST',
        headers: { authorization: `Bearer ${customer.token}` },
      });
      expect(mockRes.status).toBe(200);
      const mockBody = (await mockRes.json()) as {
        ok: boolean;
        webhook_status: number;
        payment_status: string;
      };
      expect(mockBody).toMatchObject({
        ok: true,
        webhook_status: 200,
        payment_status: 'paid',
      });

      // Now test MOCK_AUTO_PAY=true
      config.MOCK_AUTO_PAY = true;
      const autoRes = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${customer.token}`,
          'idempotency-key': `autopay-${crypto.randomUUID()}`,
        },
        body: JSON.stringify({
          restaurant_id: restaurant.id,
          items: [{ name: 'Coffee', price: 60, quantity: 1 }],
        }),
      });
      expect(autoRes.status).toBe(201);
      const autoOrder = (await autoRes.json()) as { id: string; payment_status: string; status: string };
      expect(autoOrder.payment_status).toBe('paid');
      expect(autoOrder.status).toBe('PLACED');
    } finally {
      config.MOCK_AUTO_PAY = false;
      await httpApp.close();
    }
  });
});
