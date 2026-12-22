import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { errorResponseSchema, uuidSchema } from '../../common/schemas';
import { classifyAndPersistOrderDelay, getDelayStatsAdmin } from './delay';
import { askSupport } from './support.service';

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/support/ask',
    {
      preHandler: [authenticate, requireRole('customer', 'admin')],
      schema: {
        tags: ['Support'],
        summary: 'Ask AI support about an order (grounded via live tools + deterministic fallback)',
        security: [{ bearerAuth: [] }],
        body: z.object({
          question: z.string().min(1).max(1000),
          order_id: z.string().optional(),
        }),
        response: {
          200: z.object({
            answer: z.string(),
            order_id: z.string().nullable(),
            status: z.string().nullable(),
            tools_used: z.array(z.string()),
            grounded: z.boolean(),
            source: z.enum(['llm', 'fallback']),
            data: z.record(z.unknown()),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return askSupport(request.user!, request.body);
    }
  );

  typed.post(
    '/api/support/classify',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Support'],
        summary: 'Run deterministic delay classifier on demand for an order',
        security: [{ bearerAuth: [] }],
        body: z.object({
          order_id: uuidSchema,
        }),
        response: {
          200: z.object({
            order_id: uuidSchema,
            reason: z.string(),
            late: z.boolean(),
            minutes_late: z.number(),
            evidence: z.record(z.unknown()),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const result = await classifyAndPersistOrderDelay(request.body.order_id);
      if (!result) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${request.body.order_id} not found`);
      }
      return result;
    }
  );

  typed.get(
    '/api/admin/delays',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Aggregate delay reason counts and recent delayed order examples',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          since: z.string().optional(),
        }),
        response: {
          200: z.object({
            since: z.string(),
            total_late: z.number().int(),
            counts_by_reason: z.record(z.number().int()),
            recent_examples: z.array(
              z.object({
                order_id: uuidSchema,
                status: z.string(),
                delay_reason: z.string(),
                delay_evidence: z.record(z.unknown()).nullable(),
                promised_eta_at: z.string().nullable(),
                delivered_at: z.string().nullable(),
                created_at: z.string(),
              })
            ),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return getDelayStatsAdmin(request.query.since);
    }
  );
}
