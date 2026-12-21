import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { errorResponseSchema } from '../../common/schemas';
import { getSystemInvariants } from '../dispatch/dispatch.service';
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
}
