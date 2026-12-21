import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { errorResponseSchema, latSchema, lngSchema, uuidSchema } from '../../common/schemas';
import {
  getNearbyRidersAdmin,
  ingestRiderLocation,
  setRiderPresence,
} from './riders.service';

const locationBodySchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  ts: z.number().positive().optional(),
  speed: z.number().min(0).max(300).optional(),
  heading: z.number().min(0).max(360).optional(),
});

const optionalCoordsSchema = z
  .object({
    lat: latSchema,
    lng: lngSchema,
  })
  .optional();

export async function ridersRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate, requireRole('rider')],
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (Redis hot path, no SQL on steady state)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        body: locationBodySchema,
        response: {
          200: z.object({
            ok: z.literal(true),
            status: z.enum(['accepted', 'stale', 'ignored_jump']),
            ignored: z.boolean(),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.user!.id !== request.params.id) {
        throw new AppError(403, 'FORBIDDEN', 'Riders can only report their own location');
      }
      return ingestRiderLocation(request.params.id, request.body);
    }
  );

  typed.post(
    '/api/riders/:id/online',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Mark rider online',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        response: {
          200: z.object({
            rider_id: uuidSchema,
            is_online: z.boolean(),
            lat: z.number().optional(),
            lng: z.number().optional(),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const coords = optionalCoordsSchema.parse(request.body ?? undefined);
      return setRiderPresence(request.params.id, true, request.user!, coords);
    }
  );

  typed.post(
    '/api/riders/:id/offline',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Riders'],
        summary: 'Mark rider offline and remove from active GEO pool',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        response: {
          200: z.object({
            rider_id: uuidSchema,
            is_online: z.boolean(),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return setRiderPresence(request.params.id, false, request.user!);
    }
  );

  typed.get(
    '/api/admin/riders/nearby',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Admin'],
        summary: 'Query nearest online riders from Redis GEO index',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          lat: z.coerce.number().min(-90).max(90),
          lng: z.coerce.number().min(-180).max(180),
          radius: z.coerce.number().positive().max(100).default(5),
        }),
        response: {
          200: z.object({
            riders: z.array(
              z.object({
                rider_id: uuidSchema,
                distance_km: z.number(),
                name: z.string(),
                capacity: z.number().int().nullable(),
                reserved_slots: z.number().int().nullable(),
                is_online: z.boolean().nullable(),
              })
            ),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const riders = await getNearbyRidersAdmin(
        request.query.lat,
        request.query.lng,
        request.query.radius
      );
      return { riders };
    }
  );
}
