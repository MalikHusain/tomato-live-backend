import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticateSse } from '../../common/auth';
import { errorResponseSchema, uuidSchema } from '../../common/schemas';
import { openOrderSseStream } from './tracking.service';

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticateSse],
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to live SSE tracking stream (supports Authorization Bearer or ?token=)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        querystring: z.object({
          token: z.string().optional(),
          lastEventId: z.string().optional(),
        }),
        response: {
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      await openOrderSseStream(request, reply, request.params.id, request.user!);
    }
  );
}
