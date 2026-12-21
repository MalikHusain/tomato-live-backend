import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { config } from '../src/config';
import { runMigrations } from '../src/db/migrate';
import { closePool, pool } from '../src/db/pool';
import { redis } from '../src/db/redis';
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
});
