import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { errorResponseSchema, uuidSchema } from '../../common/schemas';
import { orderSchema } from '../orders/orders.routes';
import { acceptOffer, listRiderPendingOffers, rejectOffer } from './dispatch.service';

export async function offersRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'List pending, unexpired offers for a rider',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        response: {
          200: z.object({
            offers: z.array(
              z.object({
                offer_id: uuidSchema,
                order_id: uuidSchema,
                status: z.string(),
                created_at: z.string(),
                expires_at: z.string(),
                restaurant_id: uuidSchema,
                restaurant_lat: z.number(),
                restaurant_lng: z.number(),
                delivery_lat: z.number(),
                delivery_lng: z.number(),
                distance_km: z.number(),
              })
            ),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.user!.role === 'rider' && request.user!.id !== request.params.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
      }
      const offers = await listRiderPendingOffers(request.params.id);
      return { offers };
    }
  );

  typed.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate, requireRole('rider')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Accept a pending offer (DB-clock expiry check, idempotent)',
        security: [{ bearerAuth: [] }],
        params: z.object({
          id: uuidSchema,
          offerId: uuidSchema,
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            offer_id: uuidSchema,
            order_id: uuidSchema,
            status: z.literal('accepted'),
            order: orderSchema,
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.user!.id !== request.params.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
      }
      return acceptOffer(request.params.id, request.params.offerId);
    }
  );

  typed.post(
    '/api/riders/:id/offers/:offerId/reject',
    {
      preHandler: [authenticate, requireRole('rider')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Reject a pending offer and trigger re-dispatch to next candidate',
        security: [{ bearerAuth: [] }],
        params: z.object({
          id: uuidSchema,
          offerId: uuidSchema,
        }),
        response: {
          200: z.object({
            ok: z.literal(true),
            offer_id: uuidSchema,
            order_id: uuidSchema,
            status: z.literal('rejected'),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.user!.id !== request.params.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only reject their own offers');
      }
      return rejectOffer(request.params.id, request.params.offerId);
    }
  );
}
