import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { config, loadConfig } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool } from '../src/db/pool';
import { redis } from '../src/db/redis';

describe('Bonus 1: Per-Principal Rate Limiting (Redis Default & LOW_RESOURCE_MODE)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await runMigrations();
    config.EVAL_ENABLED = true;
    config.RATE_LIMIT_ENABLED = true;
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('defaults LOW_RESOURCE_MODE to false so Redis Lua limiter is used unless explicitly enabled', () => {
    expect(loadConfig({}).LOW_RESOURCE_MODE).toBe(false);
    expect(config.LOW_RESOURCE_MODE).toBe(false);
  });

  for (const lowResourceMode of [false, true]) {
    const label = lowResourceMode ? 'LOW_RESOURCE_MODE=true (in-process bucket)' : 'LOW_RESOURCE_MODE=false (Redis Lua default)';

    it(`throttles burst with 429 RATE_LIMITED + Retry-After + headers, then recovers [${label}]`, async () => {
      const prevLow = config.LOW_RESOURCE_MODE;
      const prevRps = config.RATE_LIMIT_LOCATION_RPS;
      const prevBurst = config.RATE_LIMIT_LOCATION_BURST;
      config.LOW_RESOURCE_MODE = lowResourceMode;
      config.RATE_LIMIT_LOCATION_RPS = 5;
      config.RATE_LIMIT_LOCATION_BURST = 3;

      const evalSpy = vi.spyOn(redis, 'eval');
      try {
        const seedRes = await app.inject({
          method: 'POST',
          url: '/api/eval/actors',
          payload: { riders: 2, restaurants: 0, customers: 0 },
        });
        const [r1, r2] = seedRes.json().riders as Array<{
          id: string;
          token: string;
          lat: number;
          lng: number;
        }>;

        await redis.del(`rl:rider_location:u:${r1.id}`, `rl:rider_location:u:${r2.id}`);
        evalSpy.mockClear();

        const baseTs = Date.now() + 2000;
        for (let i = 0; i < 3; i++) {
          const res = await app.inject({
            method: 'POST',
            url: `/api/riders/${r1.id}/location`,
            headers: { authorization: `Bearer ${r1.token}` },
            payload: { lat: r1.lat + (i + 1) * 0.0001, lng: r1.lng, ts: baseTs + i * 1000 },
          });
          expect(res.statusCode).toBe(200);
          expect(res.headers['x-ratelimit-limit']).toBe('3');
          expect(Number(res.headers['x-ratelimit-remaining'])).toBeGreaterThanOrEqual(0);
          expect(Number(res.headers['x-ratelimit-reset'])).toBeGreaterThan(0);
        }

        if (lowResourceMode) {
          expect(evalSpy).not.toHaveBeenCalled();
        } else {
          expect(evalSpy).toHaveBeenCalled();
        }

        // 4th immediate request hits 429
        const limited = await app.inject({
          method: 'POST',
          url: `/api/riders/${r1.id}/location`,
          headers: { authorization: `Bearer ${r1.token}` },
          payload: { lat: r1.lat + 0.0005, lng: r1.lng, ts: baseTs + 4000 },
        });
        expect(limited.statusCode).toBe(429);
        expect(limited.headers['retry-after']).toBeDefined();
        expect(limited.json().error.code).toBe('RATE_LIMITED');
        expect(limited.json().error.details.retry_after_seconds).toBeGreaterThanOrEqual(1);
        expect(limited.json().error.request_id).toBeTruthy();

        // Another rider is NOT affected by r1's exhausted bucket
        const r2Res = await app.inject({
          method: 'POST',
          url: `/api/riders/${r2.id}/location`,
          headers: { authorization: `Bearer ${r2.token}` },
          payload: { lat: r2.lat + 0.0001, lng: r2.lng, ts: baseTs + 5000 },
        });
        expect(r2Res.statusCode).toBe(200);

        // Wait ~260ms for >=1 token to refill at 5/sec -> recovers
        await new Promise((r) => setTimeout(r, 260));
        const recovered = await app.inject({
          method: 'POST',
          url: `/api/riders/${r1.id}/location`,
          headers: { authorization: `Bearer ${r1.token}` },
          payload: { lat: r1.lat + 0.0006, lng: r1.lng, ts: baseTs + 6000 },
        });
        expect(recovered.statusCode).toBe(200);
      } finally {
        evalSpy.mockRestore();
        config.LOW_RESOURCE_MODE = prevLow;
        config.RATE_LIMIT_LOCATION_RPS = prevRps;
        config.RATE_LIMIT_LOCATION_BURST = prevBurst;
      }
    });

    it(`isolates per-customer limits and exempts webhook/health/docs/eval [${label}]`, async () => {
      const prevLow = config.LOW_RESOURCE_MODE;
      const prevOrdersRpm = config.RATE_LIMIT_ORDERS_RPM;
      config.LOW_RESOURCE_MODE = lowResourceMode;
      config.RATE_LIMIT_ORDERS_RPM = 2;

      try {
        const seedRes = await app.inject({
          method: 'POST',
          url: '/api/eval/actors',
          payload: { riders: 0, restaurants: 1, customers: 2 },
        });
        const rest = seedRes.json().restaurants[0] as { id: string };
        const [c1, c2] = seedRes.json().customers as Array<{ id: string; token: string }>;

        await redis.del(`rl:orders_create:u:${c1.id}`, `rl:orders_create:u:${c2.id}`);

        const createPayload = { restaurant_id: rest.id, items: [{ price: 100, quantity: 1 }] };
        for (let i = 0; i < 2; i++) {
          const res = await app.inject({
            method: 'POST',
            url: '/api/orders',
            headers: {
              authorization: `Bearer ${c1.token}`,
              'idempotency-key': `rl-c1-${lowResourceMode}-${i}-${crypto.randomUUID()}`,
            },
            payload: createPayload,
          });
          expect(res.statusCode).toBe(201);
        }

        const c1Blocked = await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${c1.token}`,
            'idempotency-key': `rl-c1-blk-${lowResourceMode}-${crypto.randomUUID()}`,
          },
          payload: createPayload,
        });
        expect(c1Blocked.statusCode).toBe(429);
        expect(c1Blocked.json().error.code).toBe('RATE_LIMITED');

        // c2 still succeeds cleanly (keyed per user, not IP)
        const c2Ok = await app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: {
            authorization: `Bearer ${c2.token}`,
            'idempotency-key': `rl-c2-ok-${lowResourceMode}-${crypto.randomUUID()}`,
          },
          payload: createPayload,
        });
        expect(c2Ok.statusCode).toBe(201);

        // Exempt routes never throttled or given X-RateLimit headers
        for (let i = 0; i < 10; i++) {
          const h = await app.inject({ method: 'GET', url: '/health' });
          expect(h.statusCode).toBe(200);
          expect(h.headers['x-ratelimit-limit']).toBeUndefined();

          const wh = await app.inject({
            method: 'POST',
            url: '/api/payments/webhook',
            headers: { 'content-type': 'application/json' },
            payload: '{}',
          });
          expect(wh.statusCode).toBe(401);
        }

        // Fail-open when Redis eval fails (applicable in default Redis mode)
        if (!lowResourceMode) {
          const evalSpy = vi.spyOn(redis, 'eval').mockRejectedValueOnce(new Error('redis down'));
          try {
            const failOpenRes = await app.inject({
              method: 'POST',
              url: '/api/orders',
              headers: {
                authorization: `Bearer ${c1.token}`,
                'idempotency-key': `rl-failopen-${crypto.randomUUID()}`,
              },
              payload: createPayload,
            });
            expect(failOpenRes.statusCode).toBe(201);
          } finally {
            evalSpy.mockRestore();
          }
        }
      } finally {
        config.LOW_RESOURCE_MODE = prevLow;
        config.RATE_LIMIT_ORDERS_RPM = prevOrdersRpm;
      }
    });
  }
});
