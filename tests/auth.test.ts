import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, isNonCriticalSheddablePath } from '../src/app';
import { signToken, verifyToken } from '../src/common/auth';
import { getCurrentEventLoopLagMs, setEventLoopLagOverrideForTest, stopEventLoopMonitor } from '../src/common/metrics';
import { config, loadConfig } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool, buildPoolConfig, connectWithRetry } from '../src/db/pool';
import { redis, buildRedisOptions, checkRedisEvictionPolicy } from '../src/db/redis';
import { REDIS_KEYS } from '../src/modules/auth/auth.service';

describe('Phase 1: Foundation, Auth, Docs, Eval Actors', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await runMigrations();
    app = await buildApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    await redis.quit();
    await closePool();
  });

  it('GET /health reports Postgres and Redis ok', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', db: 'ok', redis: 'ok' });
  });

  it('GET /docs and /docs/json expose OpenAPI spec', async () => {
    const ui = await app.inject({ method: 'GET', url: '/docs/' });
    expect(ui.statusCode).toBe(200);

    const specRes = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(specRes.statusCode).toBe(200);
    const spec = specRes.json();
    expect(spec.openapi).toBeDefined();
    expect(spec.paths['/health']).toBeDefined();
    expect(spec.paths['/api/auth/register']).toBeDefined();
    expect(spec.paths['/api/eval/actors']).toBeDefined();
  });

  it('returns standard error format on 404 and validation errors', async () => {
    const notFound = await app.inject({ method: 'GET', url: '/api/nonexistent' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toMatchObject({
      error: {
        code: 'NOT_FOUND',
        message: expect.any(String),
        details: expect.any(Object),
        request_id: expect.any(String),
      },
    });

    const badReg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { role: 'customer', name: 'Bad', email: 'not-an-email', password: '123' },
    });
    expect(badReg.statusCode).toBe(400);
    expect(badReg.json()).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: expect.any(String),
        details: expect.any(Object),
        request_id: expect.any(String),
      },
    });
  });

  it('supports register, duplicate email 409, login, and /api/auth/me', async () => {
    const email = `cust-${Date.now()}@example.com`;
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        role: 'customer',
        name: 'Alice',
        email,
        password: 'password123',
        lat: 12.97,
        lng: 77.59,
      },
    });
    expect(regRes.statusCode).toBe(201);
    const regBody = regRes.json();
    expect(regBody.user.email).toBe(email);
    expect(regBody.token).toBeTypeOf('string');

    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        role: 'customer',
        name: 'Alice2',
        email,
        password: 'password123',
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error.code).toBe('EMAIL_EXISTS');

    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'wrongpassword' },
    });
    expect(badLogin.statusCode).toBe(401);
    expect(badLogin.json().error.code).toBe('INVALID_CREDENTIALS');

    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'password123' },
    });
    expect(loginRes.statusCode).toBe(200);
    const { token } = loginRes.json();

    const unauthMe = await app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(unauthMe.statusCode).toBe(401);
    expect(unauthMe.json().error.code).toBe('UNAUTHORIZED');

    const meRes = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({ id: regBody.user.id, role: 'customer', name: 'Alice' });
  });

  it('POST /api/eval/actors bulk-creates actors and writes riders to Redis GEO & lastseen', async () => {
    const prevEval = config.EVAL_ENABLED;
    config.EVAL_ENABLED = true;

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 5, restaurants: 2, customers: 3, rider_capacity: 2 },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.riders).toHaveLength(5);
      expect(body.restaurants).toHaveLength(2);
      expect(body.customers).toHaveLength(3);

      const firstRider = body.riders[0];
      expect(firstRider.capacity).toBe(2);
      const pos = await redis.geopos(REDIS_KEYS.ridersGeo, firstRider.id);
      expect(pos[0]).not.toBeNull();
      const seenScore = await redis.zscore(REDIS_KEYS.ridersLastSeen, firstRider.id);
      expect(Number(seenScore)).toBeGreaterThan(0);

      const dbRider = await pool.query('SELECT is_online, capacity FROM riders WHERE user_id = $1', [
        firstRider.id,
      ]);
      expect(dbRider.rows[0]).toEqual({ is_online: true, capacity: 2 });

      // Disabled check -> 404
      config.EVAL_ENABLED = false;
      const disabledRes = await app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1 },
      });
      expect(disabledRes.statusCode).toBe(404);
      expect(disabledRes.json().error.code).toBe('NOT_FOUND');
    } finally {
      config.EVAL_ENABLED = prevEval;
    }
  });

  it('enforces production config validation, security headers, X-Request-Id, and body limit', async () => {
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://u:p@h:5432/db',
        REDIS_URL: 'redis://localhost:6379',
      })
    ).toThrow(/JWT_SECRET|WEBHOOK_SECRET/);

    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        JWT_SECRET: 'dev_jwt_secret_change_me_in_production_32chars',
        WEBHOOK_SECRET: 'whsec_prod',
      })
    ).toThrow(/JWT_SECRET/);

    const prodCfg = loadConfig({
      NODE_ENV: 'production',
      JWT_SECRET: 'a_strong_unique_prod_jwt_secret_over_32_chars',
      WEBHOOK_SECRET: 'whsec_prod_secret',
    });
    expect(prodCfg.EVAL_ENABLED).toBe(false);
    expect(prodCfg.WEBHOOK_SECRET).toBe('whsec_prod_secret');

    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { 'x-request-id': 'req_smoke_123456' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-request-id']).toBe('req_smoke_123456');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');

    const tooBig = 'a'.repeat(120_000);
    const largeRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email: 'a@b.com', password: tooBig }),
    });
    expect(largeRes.statusCode).toBe(413);
    expect(largeRes.json().error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(largeRes.json().error.request_id).toBeTruthy();
  });

  it('supports SSL Postgres URLs, small pool caps, cold-start retries, rediss TLS, and eviction policy checks', async () => {
    // 1) Remote SSL + pool max defaults
    const cfg = loadConfig({});
    expect(cfg.PG_POOL_MAX).toBe(8);
    expect(cfg.LOW_RESOURCE_MODE).toBe(false);
    expect(cfg.REDIS_STREAM_MAXLEN).toBe(50);
    expect(cfg.REDIS_STREAM_TTL_SECONDS).toBe(7200);
    expect(cfg.REDIS_HISTORY_MAXLEN).toBe(2000);

    const sslPoolCfg = buildPoolConfig(
      'postgres://user:pass@db.example.com/tomato_live?sslmode=require',
      8
    );
    expect(sslPoolCfg.max).toBe(8);
    expect(sslPoolCfg.ssl).toEqual({ rejectUnauthorized: false });

    const verifyFullCfg = buildPoolConfig(
      'postgres://user:pass@db.example.com/tomato_live?sslmode=verify-full',
      6
    );
    expect(verifyFullCfg.max).toBe(6);
    expect(verifyFullCfg.ssl).toEqual({ rejectUnauthorized: true });

    const localCfg = buildPoolConfig('postgres://tomato:tomato@localhost:5432/tomato_live', 8);
    expect(localCfg.ssl).toBeUndefined();

    // 2) Cold-start retry handles transient errors cleanly and fails fast on permanent errors
    let attempts = 0;
    const fakeClient = {} as Awaited<ReturnType<typeof pool.connect>>;
    const recovered = await connectWithRetry({
      maxAttempts: 4,
      baseDelayMs: 5,
      connectFn: async () => {
        attempts++;
        if (attempts < 3) {
          throw Object.assign(new Error('Connection terminated unexpectedly'), { code: '57P03' });
        }
        return fakeClient;
      },
    });
    expect(recovered).toBe(fakeClient);
    expect(attempts).toBe(3);

    await expect(
      connectWithRetry({
        maxAttempts: 4,
        baseDelayMs: 5,
        connectFn: async () => {
          throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
        },
      })
    ).rejects.toThrow(/password authentication failed/);

    // 3) rediss:// TLS options + BullMQ maxRetriesPerRequest: null
    const tlsRedisOpts = buildRedisOptions(
      'rediss://default:secret@redis.example.com:6379',
      'worker'
    );
    expect(tlsRedisOpts.maxRetriesPerRequest).toBeNull();
    expect(tlsRedisOpts.tls).toEqual({ rejectUnauthorized: false });

    const plainRedisOpts = buildRedisOptions('redis://localhost:6379', 'api');
    expect(plainRedisOpts.maxRetriesPerRequest).toBeNull();
    expect(plainRedisOpts.tls).toBeUndefined();

    // 4) Real Redis eviction policy inspection + warning path for non-noeviction policies
    const realPolicy = await checkRedisEvictionPolicy(redis);
    expect(typeof realPolicy === 'string' || realPolicy === null).toBe(true);

    const mockLruPolicy = await checkRedisEvictionPolicy({
      config: async () => ['maxmemory-policy', 'allkeys-lru'],
    });
    expect(mockLruPolicy).toBe('allkeys-lru');
  });

  it('LOW_RESOURCE_MODE defaults, admin event_loop_lag metric, and graceful overload shedding guard', async () => {
    // 1) Config defaults under LOW_RESOURCE_MODE=true vs false
    const lowCfg = loadConfig({
      NODE_ENV: 'development',
      LOW_RESOURCE_MODE: 'true',
      DATABASE_URL: 'postgres://tomato:tomato@localhost:5432/tomato_live',
      REDIS_URL: 'redis://localhost:6379',
    });
    expect(lowCfg.LOW_RESOURCE_MODE).toBe(true);
    expect(lowCfg.LOG_LEVEL).toBe('warn');
    expect(lowCfg.PG_POOL_MAX).toBe(5);
    expect(lowCfg.DISPATCH_CONCURRENCY).toBe(4);
    expect(lowCfg.OVERLOAD_LAG_THRESHOLD_MS).toBe(250);

    // 2) Graceful overload guard sheds only non-critical routes with 503 + Retry-After
    expect(isNonCriticalSheddablePath('/api/support/ask')).toBe(true);
    expect(isNonCriticalSheddablePath('/api/admin/metrics')).toBe(true);
    expect(isNonCriticalSheddablePath('/api/admin/delays')).toBe(true);
    expect(isNonCriticalSheddablePath('/api/payments/webhook')).toBe(false);
    expect(isNonCriticalSheddablePath('/api/riders/123/location')).toBe(false);
    expect(isNonCriticalSheddablePath('/api/riders/123/offers')).toBe(false);
    expect(isNonCriticalSheddablePath('/api/orders')).toBe(false);
    expect(isNonCriticalSheddablePath('/health')).toBe(false);

    const adminTok = signToken({
      id: '00000000-0000-4000-8000-000000000099',
      role: 'admin',
      name: 'OpsAdmin',
    });

    const metricsRes = await app.inject({
      method: 'GET',
      url: '/api/admin/metrics',
      headers: { authorization: `Bearer ${adminTok}` },
    });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.json()).toMatchObject({
      event_loop_lag: {
        current_ms: expect.any(Number),
        smoothed_ms: expect.any(Number),
        p50_ms: expect.any(Number),
        p95_ms: expect.any(Number),
        max_ms: expect.any(Number),
      },
      llm_status: {
        configured: expect.any(Boolean),
        model: expect.any(String),
        calls: expect.any(Number),
        failures: expect.any(Number),
      },
    });

    const prevThreshold = config.OVERLOAD_LAG_THRESHOLD_MS;
    try {
      config.OVERLOAD_LAG_THRESHOLD_MS = 250;
      setEventLoopLagOverrideForTest(400);

      const shedSupport = await app.inject({
        method: 'POST',
        url: '/api/support/ask',
        headers: { authorization: `Bearer ${adminTok}` },
        payload: { question: 'Where is my order?' },
      });
      expect(shedSupport.statusCode).toBe(503);
      expect(shedSupport.headers['retry-after']).toBe('2');
      expect(shedSupport.json().error.code).toBe('OVERLOAD');

      const shedAdmin = await app.inject({
        method: 'GET',
        url: '/api/admin/metrics',
        headers: { authorization: `Bearer ${adminTok}` },
      });
      expect(shedAdmin.statusCode).toBe(503);
      expect(shedAdmin.headers['retry-after']).toBe('2');
      expect(shedAdmin.json().error.code).toBe('OVERLOAD');

      // Core routes never return 503 OVERLOAD when lag exceeds threshold
      const webhookRes = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json' },
        payload: '{}',
      });
      expect(webhookRes.statusCode).toBe(401);

      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
    } finally {
      setEventLoopLagOverrideForTest(null);
      config.OVERLOAD_LAG_THRESHOLD_MS = prevThreshold;
    }

    stopEventLoopMonitor();
    expect(getCurrentEventLoopLagMs()).toBe(0);
  });

  it('cached HS256 verification rejects forged/expired/alg-none/wrong-role/missing-sub/malformed/wrong-secret JWTs and never extends cache past exp', async () => {
    const signCustom = (headerObj: Record<string, unknown>, payloadObj: Record<string, unknown>, secret = config.JWT_SECRET) => {
      const h = Buffer.from(JSON.stringify(headerObj)).toString('base64url');
      const p = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
      const sig =
        headerObj.alg === 'none'
          ? ''
          : crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
      return `${h}.${p}.${sig}`;
    };

    const validUser = {
      id: '00000000-0000-4000-8000-000000000123',
      role: 'customer' as const,
      name: 'SecCheck',
    };

    // 1) Valid token is accepted right up to 1 ms before exp, then rejected immediately at exp (cache must never extend past exp)
    const realNow = Date.now();
    const expSec = Math.floor(realNow / 1000) + 5;
    const shortLivedTok = signCustom(
      { alg: 'HS256', typ: 'JWT' },
      { sub: validUser.id, role: validUser.role, name: validUser.name, exp: expSec }
    );

    const nowSpy = vi.spyOn(Date, 'now');
    try {
      nowSpy.mockReturnValue((expSec - 2) * 1000);
      expect(verifyToken(shortLivedTok)).toEqual(validUser);

      // Hit cached entry right up to 1 ms before expiry
      nowSpy.mockReturnValue(expSec * 1000 - 1);
      expect(verifyToken(shortLivedTok)).toEqual(validUser);

      // Exact exp timestamp -> cache bypassed & expired token rejected
      nowSpy.mockReturnValue(expSec * 1000);
      expect(() => verifyToken(shortLivedTok)).toThrow(/expired|Invalid/i);
    } finally {
      nowSpy.mockRestore();
    }

    // 2) Bad signature
    const goodTok = signToken(validUser, '1h');
    const [gh, gp, gs] = goodTok.split('.');
    const badSigChar = gs.endsWith('a') ? 'b' : 'a';
    expect(() => verifyToken(`${gh}.${gp}.${gs.slice(0, -1)}${badSigChar}`)).toThrow();

    // 3) alg:none and non-HS256 algorithms rejected
    expect(() =>
      verifyToken(signCustom({ alg: 'none', typ: 'JWT' }, { sub: validUser.id, role: 'customer', exp: expSec + 600 }))
    ).toThrow();
    expect(() =>
      verifyToken(signCustom({ alg: 'HS512', typ: 'JWT' }, { sub: validUser.id, role: 'customer', exp: expSec + 600 }))
    ).toThrow();
    expect(() =>
      verifyToken(signCustom({ alg: 'RS256', typ: 'JWT' }, { sub: validUser.id, role: 'customer', exp: expSec + 600 }))
    ).toThrow();

    // 4) Wrong / unknown role & missing sub rejected; valid customer token rejected 403 on admin route
    expect(() =>
      verifyToken(signCustom({ alg: 'HS256', typ: 'JWT' }, { sub: validUser.id, role: 'superadmin', exp: expSec + 600 }))
    ).toThrow();
    expect(() =>
      verifyToken(signCustom({ alg: 'HS256', typ: 'JWT' }, { role: 'customer', exp: expSec + 600 }))
    ).toThrow();

    const wrongRoleRoute = await app.inject({
      method: 'GET',
      url: '/api/admin/metrics',
      headers: { authorization: `Bearer ${goodTok}` },
    });
    expect(wrongRoleRoute.statusCode).toBe(403);

    // 5) Malformed tokens & wrong signing secret rejected
    for (const bad of ['', 'not-a-jwt', 'a.b', 'a.b.c.d', '###.???.!!!']) {
      expect(() => verifyToken(bad)).toThrow();
    }
    expect(() =>
      verifyToken(
        signCustom(
          { alg: 'HS256', typ: 'JWT' },
          { sub: validUser.id, role: 'customer', exp: expSec + 600 },
          'completely_different_signing_secret_32_chars'
        )
      )
    ).toThrow();
  });

  it('blocks unauthenticated admin self-registration and enforces admin-only creation via POST /api/admin/users or ADMIN_BOOTSTRAP_TOKEN', async () => {
    const prevBootstrap = config.ADMIN_BOOTSTRAP_TOKEN;
    try {
      // 1) Self-registration of customer/restaurant/rider works, but role='admin' returns 403 when ADMIN_BOOTSTRAP_TOKEN is unset
      config.ADMIN_BOOTSTRAP_TOKEN = '';
      const riderReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          role: 'rider',
          name: 'ValidRider',
          email: `valid-rider-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(riderReg.statusCode).toBe(201);
      expect(riderReg.json().user.role).toBe('rider');

      const restReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          role: 'restaurant',
          name: 'ValidRest',
          email: `valid-rest-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(restReg.statusCode).toBe(201);
      expect(restReg.json().user.role).toBe('restaurant');

      const deniedNoEnv = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          role: 'admin',
          name: 'Attacker',
          email: `attacker1-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(deniedNoEnv.statusCode).toBe(403);
      expect(deniedNoEnv.json().error.code).toBe('FORBIDDEN');

      // 2) Even with ADMIN_BOOTSTRAP_TOKEN set, missing or mismatched header returns 403
      config.ADMIN_BOOTSTRAP_TOKEN = 'bootstrap_secret_token_32chars_min';
      const deniedWrongHdr = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: { 'x-admin-bootstrap-token': 'wrong-token' },
        payload: {
          role: 'admin',
          name: 'Attacker2',
          email: `attacker2-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(deniedWrongHdr.statusCode).toBe(403);

      // 3) Matching X-Admin-Bootstrap-Token creates the initial admin
      const bootstrapEmail = `boot-admin-${Date.now()}@example.com`;
      const bootOk = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        headers: { 'x-admin-bootstrap-token': config.ADMIN_BOOTSTRAP_TOKEN },
        payload: {
          role: 'admin',
          name: 'BootAdmin',
          email: bootstrapEmail,
          password: 'password123',
        },
      });
      expect(bootOk.statusCode).toBe(201);
      expect(bootOk.json().user.role).toBe('admin');
      const bootAdminToken = bootOk.json().token as string;

      // 4) POST /api/admin/users rejects unauth (401) & non-admin roles (403)
      const unauthAdminUsers = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        payload: {
          role: 'admin',
          name: 'NoAuthAdmin',
          email: `unauth-adm-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(unauthAdminUsers.statusCode).toBe(401);

      const riderForbidden = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: { authorization: `Bearer ${riderReg.json().token}` },
        payload: {
          role: 'admin',
          name: 'RiderEscalation',
          email: `esc-adm-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(riderForbidden.statusCode).toBe(403);
      expect(riderForbidden.json().error.code).toBe('FORBIDDEN');

      // 5) Existing admin can create another admin via POST /api/admin/users
      const createdAdmin = await app.inject({
        method: 'POST',
        url: '/api/admin/users',
        headers: { authorization: `Bearer ${bootAdminToken}` },
        payload: {
          role: 'admin',
          name: 'SecondAdmin',
          email: `second-adm-${Date.now()}@example.com`,
          password: 'password123',
        },
      });
      expect(createdAdmin.statusCode).toBe(201);
      expect(createdAdmin.json().user.role).toBe('admin');

      const metricsCheck = await app.inject({
        method: 'GET',
        url: '/api/admin/metrics',
        headers: { authorization: `Bearer ${createdAdmin.json().token}` },
      });
      expect(metricsCheck.statusCode).toBe(200);
    } finally {
      config.ADMIN_BOOTSTRAP_TOKEN = prevBootstrap;
    }
  });
});
