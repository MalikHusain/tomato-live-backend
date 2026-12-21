import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { errorResponseSchema } from '../../common/schemas';
import { getSystemInvariants } from '../dispatch/dispatch.service';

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
}
