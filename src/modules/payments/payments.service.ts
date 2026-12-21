import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AuthUser } from '../../common/auth';
import { AppError } from '../../common/errors';
import { publishOrderEvent } from '../../common/events';
import { logger } from '../../common/logger';
import { config } from '../../config';
import { pool, withTx } from '../../db/pool';
import { OrderRow } from '../orders/stateMachine';
import { computeEta } from '../tracking/eta.service';

const MAX_WEBHOOK_AGE_SECONDS = 300;

export interface ParsedSignatureHeader {
  timestamp: number;
  v1Hex: string;
}

export function signWebhookPayload(rawBody: string | Buffer, secret: string, timestampSec?: number): {
  timestamp: number;
  signatureHeader: string;
} {
  const t = timestampSec ?? Math.floor(Date.now() / 1000);
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${bodyStr}`).digest('hex');
  return {
    timestamp: t,
    signatureHeader: `t=${t},v1=${mac}`,
  };
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Missing X-Signature header');
  }

  let timestampStr: string | undefined;
  let v1Hex: string | undefined;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === 't') timestampStr = val;
    if (key === 'v1') v1Hex = val;
  }

  if (!timestampStr || !v1Hex || !/^\d+$/.test(timestampStr) || !/^[0-9a-fA-F]+$/.test(v1Hex)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Malformed X-Signature header');
  }

  const timestamp = Number(timestampStr);
  if (!Number.isSafeInteger(timestamp)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid signature timestamp');
  }

  return { timestamp, v1Hex: v1Hex.toLowerCase() };
}

export function verifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: Buffer,
  secret: string = config.WEBHOOK_SECRET,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): void {
  const { timestamp, v1Hex } = parseSignatureHeader(headerValue);

  if (Math.abs(nowSeconds - timestamp) > MAX_WEBHOOK_AGE_SECONDS) {
    throw new AppError(400, 'STALE_SIGNATURE', 'Webhook timestamp is outside the allowed ±300s window', {
      timestamp,
      now: nowSeconds,
    });
  }

  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]);
  const expectedHex = crypto.createHmac('sha256', secret).update(signedPayload).digest('hex');

  const actualBuf = Buffer.from(v1Hex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
  }
}

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id?: string;
    amount?: number;
  };
}

export interface WebhookProcessResult {
  received: true;
  duplicate?: boolean;
  ignored?: boolean;
  already_paid?: boolean;
  order_id?: string;
}

export async function processPaymentWebhook(
  payload: PaymentWebhookPayload
): Promise<WebhookProcessResult> {
  if (payload.type !== 'payment.succeeded') {
    return { received: true, ignored: true };
  }

  const orderId = payload.data?.order_id;
  const amount = payload.data?.amount;
  if (!orderId || typeof amount !== 'number' || !Number.isFinite(amount)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'payment.succeeded requires data.order_id and numeric data.amount');
  }

  const txResult = await withTx<{
    duplicate: boolean;
    alreadyPaid: boolean;
    updatedOrder: OrderRow | null;
  }>(async (client) => {
    // Idempotency guard: if event_id already exists, return duplicate with zero side effects.
    // Concurrent replays block on the unique index until the first transaction commits/rolls back.
    const evtInsert = await client.query<{ event_id: string }>(
      `INSERT INTO payment_events (event_id, order_id, type, amount)
       VALUES ($1, NULL, $2, $3)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [payload.id, payload.type, amount]
    );

    if (evtInsert.rowCount === 0) {
      return { duplicate: true, alreadyPaid: false, updatedOrder: null };
    }

    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId]
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    const expectedMajor = Number(order.total);
    const expectedMinor = Math.round(expectedMajor * 100);
    const incomingRounded = Math.round(amount * 100) / 100;
    const matchesMajor = Math.abs(incomingRounded - expectedMajor) < 0.005;
    const matchesMinor = Math.abs(amount - expectedMinor) < 0.5;

    if (!matchesMajor && !matchesMinor) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Payment amount does not match order total', {
        expected: expectedMajor,
        expected_minor_units: expectedMinor,
        received: amount,
      });
    }

    await client.query(`UPDATE payment_events SET order_id = $2 WHERE event_id = $1`, [
      payload.id,
      order.id,
    ]);

    if (order.payment_status === 'paid') {
      return { duplicate: false, alreadyPaid: true, updatedOrder: order };
    }

    const restRes = await client.query<{ lat: number; lng: number }>(
      `SELECT lat, lng FROM users WHERE id = $1`,
      [order.restaurant_id]
    );
    const restCoords = restRes.rows[0] ?? { lat: order.delivery_lat, lng: order.delivery_lng };
    const initialEta = computeEta({
      status: order.status,
      restaurantLat: restCoords.lat,
      restaurantLng: restCoords.lng,
      deliveryLat: order.delivery_lat,
      deliveryLng: order.delivery_lng,
    });

    const updatedRes = await client.query<OrderRow>(
      `UPDATE orders
       SET payment_status = 'paid',
           promised_eta_at = now() + make_interval(secs => $2),
           version = version + 1
       WHERE id = $1
       RETURNING *`,
      [order.id, initialEta.eta_seconds]
    );
    const updatedOrder = updatedRes.rows[0];

    await client.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor, payload)
       VALUES ($1, 'PAYMENT_SUCCEEDED', $2, $3, 'payment_webhook', $4::jsonb)`,
      [
        order.id,
        order.status,
        order.status,
        JSON.stringify({ event_id: payload.id, amount }),
      ]
    );

    return { duplicate: false, alreadyPaid: false, updatedOrder };
  });

  if (txResult.duplicate) {
    return { received: true, duplicate: true };
  }

  if (txResult.alreadyPaid) {
    return { received: true, already_paid: true, order_id: orderId };
  }

  if (txResult.updatedOrder) {
    await publishOrderEvent({
      type: 'status',
      order_id: txResult.updatedOrder.id,
      at: new Date().toISOString(),
      data: {
        status: txResult.updatedOrder.status,
        payment_status: txResult.updatedOrder.payment_status,
        event: 'PAYMENT_SUCCEEDED',
      },
    });
  }

  return { received: true, order_id: orderId };
}

export async function triggerMockPaymentForOrder(
  app: FastifyInstance,
  orderId: string,
  actor?: AuthUser
): Promise<{ ok: boolean; event_id: string; webhook_status: number; payment_status: string }> {
  const orderRes = await pool.query<OrderRow>('SELECT * FROM orders WHERE id = $1', [orderId]);
  const order = orderRes.rows[0];
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
  }

  if (actor && actor.role !== 'admin') {
    if (actor.role !== 'customer' || order.customer_id !== actor.id) {
      throw new AppError(403, 'FORBIDDEN', 'You can only trigger mock payment for your own order');
    }
  }

  if (order.status === 'CANCELLED') {
    throw new AppError(409, 'ILLEGAL_TRANSITION', 'Cannot pay for a cancelled order');
  }

  const eventId = `evt_mock_${crypto.randomUUID()}`;
  const webhookPayload = {
    id: eventId,
    type: 'payment.succeeded',
    data: {
      order_id: order.id,
      amount: Number(order.total),
    },
  };
  const rawBody = JSON.stringify(webhookPayload);
  const { signatureHeader } = signWebhookPayload(rawBody, config.WEBHOOK_SECRET);

  let webhookStatus: number;
  const addr = app.server.address();
  if (app.server.listening && addr && typeof addr === 'object') {
    // Send over real loopback HTTP to our own /api/payments/webhook endpoint
    const url = `http://127.0.0.1:${addr.port}/api/payments/webhook`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': signatureHeader,
      },
      body: rawBody,
    });
    webhookStatus = res.status;
    if (!res.ok) {
      const errText = await res.text();
      logger.error({ status: res.status, errText, orderId }, 'Mock payment webhook HTTP call failed');
      throw new AppError(502, 'WEBHOOK_DELIVERY_FAILED', 'Mock webhook delivery failed', {
        status: res.status,
      });
    }
  } else {
    // In-memory test mode (app.inject without TCP listen)
    const res = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': signatureHeader,
      },
      payload: rawBody,
    });
    webhookStatus = res.statusCode;
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new AppError(502, 'WEBHOOK_DELIVERY_FAILED', 'Mock webhook delivery failed', {
        status: res.statusCode,
      });
    }
  }

  const updatedRes = await pool.query<{ payment_status: string }>(
    'SELECT payment_status FROM orders WHERE id = $1',
    [order.id]
  );

  return {
    ok: true,
    event_id: eventId,
    webhook_status: webhookStatus,
    payment_status: updatedRes.rows[0]?.payment_status ?? order.payment_status,
  };
}
