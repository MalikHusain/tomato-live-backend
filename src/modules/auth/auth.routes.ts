import crypto from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, ROLES } from '../../common/auth';
import { AppError } from '../../common/errors';
import { coordsSchema, errorResponseSchema, latSchema, lngSchema } from '../../common/schemas';
import { config } from '../../config';
import { getUserProfile, loginUser, registerUser, seedEvalActors } from './auth.service';

export const registerBodySchema = z.object({
  role: z.enum(ROLES),
  name: z.string().min(1).max(120),
  email: z.string().email(),
  password: z.string().min(6).max(128),
  lat: latSchema.optional().default(12.9716),
  lng: lngSchema.optional().default(77.5946),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export const authResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    role: z.enum(ROLES),
    name: z.string(),
    email: z.string().nullable().optional(),
    lat: z.number(),
    lng: z.number(),
    capacity: z.number().int().optional(),
  }),
  token: z.string(),
});

const evalActorsBodySchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(500).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: coordsSchema.default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

const evalActorsResponseSchema = z.object({
  riders: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
      capacity: z.number().int(),
      lat: z.number(),
      lng: z.number(),
    })
  ),
  restaurants: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
      lat: z.number(),
      lng: z.number(),
    })
  ),
  customers: z.array(
    z.object({
      id: z.string().uuid(),
      token: z.string(),
      lat: z.number(),
      lng: z.number(),
    })
  ),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, or rider account (admin requires admin API or bootstrap token)',
        body: registerBodySchema,
        response: {
          201: authResponseSchema,
          400: errorResponseSchema,
          403: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (request.body.role === 'admin') {
        const expected = config.ADMIN_BOOTSTRAP_TOKEN.trim();
        const rawHdr = request.headers['x-admin-bootstrap-token'];
        const provided = typeof rawHdr === 'string' ? rawHdr.trim() : '';
        const expectedBuf = Buffer.from(expected, 'utf8');
        const providedBuf = Buffer.from(provided, 'utf8');
        const validBootstrap =
          expectedBuf.length > 0 &&
          providedBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(expectedBuf, providedBuf);

        if (!validBootstrap) {
          throw new AppError(403, 'FORBIDDEN', 'Self-registration as admin is not permitted');
        }
      }
      const result = await registerUser(request.body);
      return reply.status(201).send(result);
    }
  );

  typed.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT',
        body: loginBodySchema,
        response: {
          200: authResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await loginUser(request.body);
      return reply.status(200).send(result);
    }
  );

  typed.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Get authenticated user profile',
        security: [{ bearerAuth: [] }],
        response: {
          200: z.object({
            id: z.string().uuid(),
            role: z.enum(ROLES),
            name: z.string(),
            email: z.string().nullable(),
            lat: z.number(),
            lng: z.number(),
            created_at: z.string(),
            capacity: z.number().int().optional(),
            reserved_slots: z.number().int().optional(),
            is_online: z.boolean().optional(),
          }),
          401: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return getUserProfile(request.user!.id);
    }
  );

  typed.post(
    '/api/eval/actors',
    {
      schema: {
        tags: ['Eval'],
        summary: 'Bulk-seed riders, restaurants, and customers for evaluation (EVAL_ENABLED=true only)',
        body: evalActorsBodySchema,
        response: {
          200: evalActorsResponseSchema,
          400: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!config.EVAL_ENABLED) {
        throw new AppError(404, 'NOT_FOUND', 'Eval actors endpoint is disabled');
      }
      const seeded = await seedEvalActors(request.body);
      return reply.status(200).send(seeded);
    }
  );
}
