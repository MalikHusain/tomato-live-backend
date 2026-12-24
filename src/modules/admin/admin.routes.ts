import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import {
  getEventLoopLagSnapshot,
  getLlmStatusSnapshot,
  getSweeperMetricsSnapshot,
} from '../../common/metrics';
import { errorResponseSchema } from '../../common/schemas';
import { config } from '../../config';
import { pool } from '../../db/pool';
import { authResponseSchema, registerBodySchema } from '../auth/auth.routes';
import { registerUser } from '../auth/auth.service';
import { getDispatchQueueCounts, getSystemInvariants } from '../dispatch/dispatch.service';
import { getAdminSurgeSnapshot } from '../dispatch/surge.service';

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/admin/invariants',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Check dispatch and rider capacity invariants (all violation counts must be 0)',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            ok: z.boolean(),
            total_violations: z.number().int(),
            orders_with_multiple_live_offers: z.number().int(),
            orders_with_multiple_accepted_offers: z.number().int(),
            riders_over_capacity: z.number().int(),
            riders_reserved_slots_mismatch: z.number().int(),
            ready_orders_missing_accepted_offer: z.number().int(),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async () => {
      return getSystemInvariants();
    }
  );

  typed.get(
    '/api/admin/surge',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Current surge multiplier cells (demand, free supply slots, smoothed multiplier)',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            enabled: z.boolean(),
            updated_at: z.string(),
            cells: z.array(
              z.object({
                geohash: z.string(),
                demand: z.number().int(),
                supply: z.number().int(),
                multiplier: z.number(),
                updated_at: z.string(),
              })
            ),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async () => {
      return getAdminSurgeSnapshot();
    }
  );

  const sweeperBucketSchema = z.object({
    ticks: z.number().int(),
    p50_ms: z.number(),
    p95_ms: z.number(),
    max_ms: z.number(),
    last_ms: z.number(),
    last_examined: z.number().int(),
    last_acted: z.number().int(),
    total_examined: z.number().int(),
    total_acted: z.number().int(),
  });

  typed.get(
    '/api/admin/metrics',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Runtime sweeper tick latencies, dispatch attempts/min, BullMQ queue counts, and pg pool status',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            uptime_seconds: z.number(),
            dispatch_attempts_total: z.number().int(),
            dispatch_attempts_per_min: z.number().int(),
            bullmq: z.object({
              dispatch_waiting: z.number().int(),
              dispatch_delayed: z.number().int(),
              dispatch_active: z.number().int(),
            }),
            pg_pool: z.object({
              total: z.number().int(),
              idle: z.number().int(),
              waiting: z.number().int(),
            }),
            sweepers: z.object({
              unassigned_ready: sweeperBucketSchema,
              expired_offers: sweeperBucketSchema,
              offline_riders: sweeperBucketSchema,
              delay_classifier: sweeperBucketSchema,
              stale_cleanup: sweeperBucketSchema,
            }),
            event_loop_lag: z.object({
              current_ms: z.number(),
              smoothed_ms: z.number(),
              p50_ms: z.number(),
              p95_ms: z.number(),
              max_ms: z.number(),
            }),
            llm_status: z.object({
              configured: z.boolean(),
              model: z.string(),
              calls: z.number().int(),
              failures: z.number().int(),
              last_ok_at: z.string().nullable(),
              last_error_kind: z.string().nullable(),
              last_error_detail: z.string().nullable(),
            }),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async () => {
      const [snap, bullmq] = await Promise.all([
        Promise.resolve(getSweeperMetricsSnapshot()),
        getDispatchQueueCounts(),
      ]);
      return {
        ...snap,
        bullmq,
        pg_pool: {
          total: pool.totalCount,
          idle: pool.idleCount,
          waiting: pool.waitingCount,
        },
        event_loop_lag: getEventLoopLagSnapshot(),
        llm_status: getLlmStatusSnapshot(
          config.LLM_API_KEY.trim().length > 0,
          config.LLM_MODEL
        ),
      };
    }
  );

  typed.post(
    '/api/admin/users',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Create a user account of any role including admin (existing admin only)',
        security: [{ bearerAuth: [] }],
        body: registerBodySchema,
        response: {
          201: authResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await registerUser(request.body);
      return reply.status(201).send(result);
    }
  );
}
