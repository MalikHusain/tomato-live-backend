import crypto from 'node:crypto';
import Fastify, { FastifyInstance, LogController } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, registerErrorHandlers } from './common/errors';
import { loggerOptions } from './common/logger';
import {
  getCurrentEventLoopLagMs,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from './common/metrics';
import { applyRateLimit } from './common/rateLimit';
import { config } from './config';
import { pool } from './db/pool';
import { redis } from './db/redis';
import { adminRoutes } from './modules/admin/admin.routes';
import { authRoutes } from './modules/auth/auth.routes';
import { closeDispatchQueues, registerAllDispatchHooks } from './modules/dispatch/dispatch.service';
import { offersRoutes } from './modules/dispatch/offers.routes';
import { ordersRoutes } from './modules/orders/orders.routes';
import { paymentsRoutes } from './modules/payments/payments.routes';
import { ridersRoutes } from './modules/riders/riders.routes';
import { supportRoutes } from './modules/support/support.routes';
import { trackingRoutes } from './modules/tracking/tracking.routes';
import { closeTrackingSubscribers, initTrackingHooks } from './modules/tracking/tracking.service';

export function isNonCriticalSheddablePath(routeUrl: string): boolean {
  const path = routeUrl.split('?')[0];
  return path.startsWith('/api/support/') || path.startsWith('/api/admin/');
}

export async function buildApp(): Promise<FastifyInstance> {
  startEventLoopMonitor();

  const disableReqLogs =
    config.LOW_RESOURCE_MODE ||
    config.LOG_LEVEL === 'warn' ||
    config.LOG_LEVEL === 'error' ||
    config.LOG_LEVEL === 'fatal' ||
    config.LOG_LEVEL === 'silent';

  const app = Fastify({
    logger: loggerOptions,
    logController: new LogController({
      disableRequestLogging: disableReqLogs,
    }),
    bodyLimit: config.BODY_LIMIT_BYTES,
    trustProxy: true,
    forceCloseConnections: 'idle',
    requestIdHeader: 'x-request-id',
    genReqId: (req) => {
      const incoming = req.headers['x-request-id'];
      if (typeof incoming === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(incoming.trim())) {
        return incoming.trim();
      }
      return crypto.randomUUID();
    },
  });

  const allowedOrigins = config.CORS_ORIGIN.split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.addHook('onRequest', async (request, reply) => {
    const reqOrigin = request.headers.origin;
    const allowOrigin =
      allowedOrigins.includes('*')
        ? '*'
        : reqOrigin && allowedOrigins.includes(reqOrigin)
          ? reqOrigin
          : undefined;

    if (allowOrigin) {
      reply.header('Access-Control-Allow-Origin', allowOrigin);
      if (allowOrigin !== '*') {
        reply.header('Vary', 'Origin');
      }
      reply.header('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      reply.header(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Idempotency-Key, X-Signature, X-Admin-Bootstrap-Token, Last-Event-ID, X-Request-Id'
      );
      reply.header(
        'Access-Control-Expose-Headers',
        'X-Request-Id, Idempotent-Replay, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset'
      );
    }

    if (request.method === 'OPTIONS') {
      return reply.status(204).send();
    }

    // Graceful overload shedding for non-critical routes (/api/support/*, /api/admin/*)
    // while never dropping core dispatch, webhook, offers, location, or order status flows.
    if (config.OVERLOAD_LAG_THRESHOLD_MS > 0) {
      const routeUrl = request.routeOptions?.url ?? request.url;
      if (isNonCriticalSheddablePath(routeUrl)) {
        const lagMs = getCurrentEventLoopLagMs();
        if (lagMs > config.OVERLOAD_LAG_THRESHOLD_MS) {
          reply.header('Retry-After', '2');
          throw new AppError(
            503,
            'OVERLOAD',
            'Server event loop overloaded; retry non-critical request shortly',
            { lag_ms: lagMs, threshold_ms: config.OVERLOAD_LAG_THRESHOLD_MS }
          );
        }
      }
    }

    await applyRateLimit(request, reply);
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', request.id);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-XSS-Protection', '0');
    reply.header('Permissions-Policy', 'geolocation=()');
    return payload;
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerErrorHandlers(app);

  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description: 'Real-time order dispatch and live tracking backend',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.get(
    '/health',
    {
      schema: {
        tags: ['System'],
        summary: 'Health check for PostgreSQL and Redis connectivity',
        response: {
          200: z.object({
            status: z.literal('ok'),
            db: z.literal('ok'),
            redis: z.literal('ok'),
            role: z.string(),
          }),
          503: z.object({
            status: z.literal('degraded'),
            db: z.string(),
            redis: z.string(),
            role: z.string(),
          }),
        },
      },
    },
    async (_request, reply) => {
      let dbStatus = 'ok';
      let redisStatus = 'ok';

      try {
        await pool.query('SELECT 1');
      } catch {
        dbStatus = 'error';
      }

      try {
        const pong = await redis.ping();
        if (pong !== 'PONG') redisStatus = 'error';
      } catch {
        redisStatus = 'error';
      }

      if (dbStatus === 'ok' && redisStatus === 'ok') {
        return reply.status(200).send({
          status: 'ok',
          db: 'ok',
          redis: 'ok',
          role: config.ROLE,
        });
      }

      return reply.status(503).send({
        status: 'degraded',
        db: dbStatus,
        redis: redisStatus,
        role: config.ROLE,
      });
    }
  );

  registerAllDispatchHooks();
  initTrackingHooks();
  app.addHook('preClose', async () => {
    await closeTrackingSubscribers();
  });
  app.addHook('onClose', async () => {
    stopEventLoopMonitor();
    await closeTrackingSubscribers();
    await closeDispatchQueues();
  });

  await app.register(authRoutes);
  await app.register(ordersRoutes);
  await app.register(paymentsRoutes);
  await app.register(ridersRoutes);
  await app.register(offersRoutes);
  await app.register(adminRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);

  return app;
}
