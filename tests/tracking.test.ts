import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
import { REDIS_KEYS } from '../src/modules/auth/auth.service';
import { attemptDispatchForOrder } from '../src/modules/dispatch/dispatch.service';
import { findNearestRiders } from '../src/modules/riders/geo';
import { computeEta, updateSmoothedSpeedKmh } from '../src/modules/tracking/eta.service';
import {
  getOrderSubscriberCount,
  getTotalSubscribedChannels,
} from '../src/modules/tracking/tracking.service';

interface ParsedSseEvent {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

async function openSseReader(
  url: string,
  headers: Record<string, string> = {}
): Promise<{
  events: ParsedSseEvent[];
  close: () => void;
  closedPromise: Promise<void>;
  waitFor: (pred: (evts: ParsedSseEvent[]) => boolean, timeoutMs?: number) => Promise<void>;
}> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { accept: 'text/event-stream', ...headers },
    signal: controller.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed: HTTP ${res.status}`);
  }

  const events: ParsedSseEvent[] = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const closedPromise = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          if (!block.trim() || block.trim().startsWith(':')) continue;
          let id: string | undefined;
          let event = 'message';
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            events.push({
              id,
              event,
              data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
            });
          }
        }
      }
    } catch {
      // AbortError on client close
    }
  })();

  return {
    events,
    close: () => controller.abort(),
    closedPromise,
    waitFor: async (pred, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (pred(events)) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(`SSE waitFor timed out; got events: ${events.map((e) => e.event).join(',')}`);
    },
  };
}

describe('Phase 6: Live Tracking (SSE) & ETA', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  const CHENNAI = { lat: 13.0827, lng: 80.2707 };

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    if (!addr || typeof addr !== 'object') throw new Error('Expected listening address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('ETA unit tests: searching, before/after pickup, speed clamping, 3km timing, 100m <= 60s, and EMA smoothing', () => {
    // 1. Before assignment ("searching")
    const searching = computeEta({
      status: 'ACCEPTED',
      restaurantLat: 13.0827,
      restaurantLng: 80.2707,
      deliveryLat: 13.1097, // ~3.0 km north
      deliveryLng: 80.2707,
    });
    expect(searching.eta_state).toBe('searching');
    expect(searching.eta_seconds).toBeGreaterThan(600);
    expect(searching.eta_at).not.toBeNull();

    // 2. After pickup: 3.0 km straight-line at 20 km/h -> 3 * 1.3 / 20 * 3600 = ~702s (11.7 min, within 9-15 min)
    const threeKmEta = computeEta({
      status: 'PICKED_UP',
      restaurantLat: 13.0827,
      restaurantLng: 80.2707,
      deliveryLat: 13.1097,
      deliveryLng: 80.2707,
      riderLat: 13.0827,
      riderLng: 80.2707,
      speedKmh: 20,
    });
    expect(threeKmEta.eta_state).toBe('en_route_to_customer');
    expect(threeKmEta.eta_seconds).toBeGreaterThanOrEqual(540);
    expect(threeKmEta.eta_seconds).toBeLessThanOrEqual(900);

    // 3. Speed clamping & EMA smoothing
    expect(updateSmoothedSpeedKmh(undefined, 200)).toBe(35);
    expect(updateSmoothedSpeedKmh(undefined, 2)).toBe(8);
    expect(updateSmoothedSpeedKmh(undefined, undefined)).toBe(20);

    // 4. Shrinking monotonically as rider moves closer
    const closerEta = computeEta({
      status: 'PICKED_UP',
      restaurantLat: 13.0827,
      restaurantLng: 80.2707,
      deliveryLat: 13.1097,
      deliveryLng: 80.2707,
      riderLat: 13.096, // halfway
      riderLng: 80.2707,
      speedKmh: 20,
      prevEtaSeconds: threeKmEta.eta_seconds,
    });
    expect(closerEta.eta_seconds).toBeLessThan(threeKmEta.eta_seconds);

    // 5. Within 100m after pickup -> 0..60s
    const nearEta = computeEta({
      status: 'PICKED_UP',
      restaurantLat: 13.0827,
      restaurantLng: 80.2707,
      deliveryLat: 13.1097,
      deliveryLng: 80.2707,
      riderLat: 13.1093, // ~44m away
      riderLng: 80.2707,
      speedKmh: 20,
      prevEtaSeconds: 300,
    });
    expect(nearEta.eta_seconds).toBeGreaterThanOrEqual(0);
    expect(nearEta.eta_seconds).toBeLessThanOrEqual(60);

    // 6. Before pickup: includes rider->rest + rest->cust
    const prePickup = computeEta({
      status: 'READY',
      restaurantLat: 13.0827,
      restaurantLng: 80.2707,
      deliveryLat: 13.1097,
      deliveryLng: 80.2707,
      riderLat: 13.0737, // ~1 km south of restaurant
      riderLng: 80.2707,
      speedKmh: 20,
    });
    expect(prePickup.eta_state).toBe('en_route_to_restaurant');
    expect(prePickup.eta_seconds).toBeGreaterThan(threeKmEta.eta_seconds);
  });

  it('SSE auth (401/403/404), snapshot, status/rider_assigned/location/eta, throttling, Last-Event-ID replay, and cleanup', async () => {
    const existing = await findNearestRiders({ lat: CHENNAI.lat, lng: CHENNAI.lng, radiusKm: 30, count: 200 });
    if (existing.length > 0) {
      await redis.zrem(REDIS_KEYS.ridersGeo, ...existing.map((r) => r.riderId));
    }

    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 2, near: CHENNAI, rider_capacity: 2 },
    });
    const { riders, restaurants, customers } = seedRes.json();
    const rider = riders[0];
    const rest = restaurants[0];
    const cust = customers[0];
    const foreignCust = customers[1];

    // Create paid ACCEPTED order with known restaurant/delivery coords ~3 km apart
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `p6-${crypto.randomUUID()}`,
      },
      payload: {
        restaurant_id: rest.id,
        amount: 250,
        delivery: { lat: rest.lat + 0.027, lng: rest.lng },
      },
    });
    const order = createRes.json();
    await pool.query(`UPDATE orders SET payment_status = 'paid' WHERE id = $1`, [order.id]);
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });

    // 401 / 403 / 404 before stream starts
    const unauth = await fetch(`${baseUrl}/api/orders/${order.id}/track`);
    expect(unauth.status).toBe(401);
    expect(((await unauth.json()) as { error: { code: string } }).error.code).toBe('UNAUTHORIZED');

    const foreign = await fetch(`${baseUrl}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${foreignCust.token}` },
    });
    expect(foreign.status).toBe(403);

    const notFound = await fetch(`${baseUrl}/api/orders/${crypto.randomUUID()}/track`, {
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(notFound.status).toBe(404);

    // Connect via ?token= query param
    const stream1 = await openSseReader(
      `${baseUrl}/api/orders/${order.id}/track?token=${encodeURIComponent(cust.token)}`
    );

    await stream1.waitFor((evts) => evts.some((e) => e.event === 'snapshot'));
    const snap = stream1.events.find((e) => e.event === 'snapshot')!;
    expect(snap.data.status).toBe('ACCEPTED');
    expect(snap.data.eta_state).toBe('searching');
    expect(getOrderSubscriberCount(order.id)).toBe(1);

    // Restaurant marks READY -> SSE receives status event
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    await stream1.waitFor((evts) =>
      evts.some((e) => e.event === 'status' && e.data.to_status === 'READY')
    );

    // Dispatch & rider accepts -> SSE receives rider_assigned and Redis active_orders contains order.id
    await attemptDispatchForOrder(order.id);
    const pendRes = await app.inject({
      method: 'GET',
      url: `/api/riders/${rider.id}/offers`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    const offerId = pendRes.json().offers[0].offer_id;
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    await stream1.waitFor((evts) => evts.some((e) => e.event === 'rider_assigned'));
    expect(await redis.smembers(REDIS_KEYS.riderActiveOrders(rider.id))).toContain(order.id);

    // Mark PICKED_UP and send 5 rapid pings within 200ms -> throttled to 1 location event
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'PICKED_UP' },
    });
    await stream1.waitFor((evts) =>
      evts.some((e) => e.event === 'status' && e.data.to_status === 'PICKED_UP')
    );

    const t0 = Date.now() + 1000;
    for (let i = 0; i < 5; i++) {
      await app.inject({
        method: 'POST',
        url: `/api/riders/${rider.id}/location`,
        headers: { authorization: `Bearer ${rider.token}` },
        payload: {
          lat: rest.lat + 0.002 * (i + 1),
          lng: rest.lng,
          ts: t0 + i * 50,
          speed: 22,
        },
      });
    }
    await stream1.waitFor((evts) => evts.some((e) => e.event === 'location'));
    await stream1.waitFor((evts) => evts.filter((e) => e.event === 'eta').length >= 1);
    await new Promise((r) => setTimeout(r, 150));
    const locEvents1 = stream1.events.filter((e) => e.event === 'location');
    expect(locEvents1.length).toBe(1);

    const etaCountBefore = stream1.events.filter((e) => e.event === 'eta').length;
    const firstEta = stream1.events.filter((e) => e.event === 'eta').at(-1)!;
    const firstEtaSec = Number(firstEta.data.eta_seconds);

    // Wait > 1s for throttle window, ping much closer to delivery -> ETA decreases
    await new Promise((r) => setTimeout(r, 1100));
    await app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: {
        lat: rest.lat + 0.025, // near delivery (rest.lat + 0.027)
        lng: rest.lng,
        ts: t0 + 6000,
        speed: 22,
      },
    });
    await stream1.waitFor(
      (evts) =>
        evts.filter((e) => e.event === 'location').length >= 2 &&
        evts.filter((e) => e.event === 'eta').length > etaCountBefore
    );
    const secondEta = stream1.events.filter((e) => e.event === 'eta').at(-1)!;
    expect(Number(secondEta.data.eta_seconds)).toBeLessThan(firstEtaSec);

    // Check GET /api/orders/:id exposes eta_seconds, eta_at, eta_state and recomputes when cached ETA > 10s old
    const orderDetailRes = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(orderDetailRes.statusCode).toBe(200);
    expect(orderDetailRes.json().eta_seconds).toBe(Number(secondEta.data.eta_seconds));
    expect(orderDetailRes.json().eta_state).toBe('en_route_to_customer');

    // Backdate cached ETA updated_at by 15s and store sentinel 550 -> GET /api/orders/:id recomputes it
    const staleTimestamp = new Date(Date.now() - 15_000).toISOString();
    await redis.hset(`order:${order.id}:eta`, {
      eta_seconds: '550',
      updated_at: staleTimestamp,
    });
    const refreshedDetail = await app.inject({
      method: 'GET',
      url: `/api/orders/${order.id}`,
      headers: { authorization: `Bearer ${cust.token}` },
    });
    expect(refreshedDetail.statusCode).toBe(200);
    expect(refreshedDetail.json().eta_seconds).not.toBe(550);
    expect(refreshedDetail.json().eta_seconds).toBeLessThan(550);

    // Capture lastEventId, disconnect stream1, verify subscriber cleanup
    const lastId = stream1.events.at(-1)!.id!;
    stream1.close();
    await stream1.closedPromise;
    await new Promise((r) => setTimeout(r, 100));
    expect(getOrderSubscriberCount(order.id)).toBe(0);
    expect(getTotalSubscribedChannels()).toBe(0);

    // Deliver order while disconnected -> terminal event stored in stream
    await app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { status: 'DELIVERED' },
    });
    expect(await redis.smembers(REDIS_KEYS.riderActiveOrders(rider.id))).toEqual([]);

    // Reconnect with Last-Event-ID -> replays missed DELIVERED status event & terminal closes stream
    const stream2 = await openSseReader(`${baseUrl}/api/orders/${order.id}/track`, {
      authorization: `Bearer ${cust.token}`,
      'Last-Event-ID': lastId,
    });
    await stream2.waitFor(
      (evts) =>
        evts.some((e) => e.event === 'status' && e.data.to_status === 'DELIVERED') &&
        evts.some((e) => e.event === 'delivered')
    );
    await stream2.closedPromise;
    await new Promise((r) => setTimeout(r, 100));
    expect(getOrderSubscriberCount(order.id)).toBe(0);
  });
});
