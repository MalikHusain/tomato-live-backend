import crypto from 'node:crypto';
import Fastify, { FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  ZodTypeProvider,
} from 'fastify-type-provider-zod';
import { z } from 'zod';
import { registerErrorHandlers } from './common/errors';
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

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.LOG_LEVEL,
    },
    forceCloseConnections: 'idle',
    genReqId: () => crypto.randomUUID(),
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
