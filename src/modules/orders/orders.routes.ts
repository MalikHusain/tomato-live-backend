import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { coordsSchema, errorResponseSchema, latSchema, lngSchema, uuidSchema } from '../../common/schemas';
import { config } from '../../config';
import { triggerMockPaymentForOrder } from '../payments/payments.service';
import {
  createOrderIdempotent,
  getOrderDetails,
  listOrdersForActor,
  NormalizedOrderItem,
  serializeOrder,
} from './orders.service';
import { ORDER_STATUSES, transitionOrder } from './stateMachine';

const lenientItemSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    price: z.number().nonnegative().optional(),
    unit_price: z.number().nonnegative().optional(),
    quantity: z.number().int().positive().optional(),
    qty: z.number().int().positive().optional(),
  })
  .refine((item) => item.price !== undefined || item.unit_price !== undefined, {
    message: 'Each item must include price or unit_price',
  });

const createOrderBodySchema = z
  .object({
    restaurant_id: uuidSchema,
    items: z.array(lenientItemSchema).optional(),
    total: z.number().nonnegative().optional(),
    amount: z.number().nonnegative().optional(),
    delivery: coordsSchema.optional(),
    delivery_location: coordsSchema.optional(),
    drop: coordsSchema.optional(),
    delivery_lat: latSchema.optional(),
    delivery_lng: lngSchema.optional(),
  })
  .refine(
    (body) =>
      (body.items && body.items.length > 0) ||
      body.total !== undefined ||
      body.amount !== undefined,
    {
      message: 'Provide either non-empty items or total/amount',
    }
  );

export const orderSchema = z.object({
  id: uuidSchema,
  customer_id: uuidSchema,
  restaurant_id: uuidSchema,
  items: z.array(
    z.object({
      name: z.string(),
      price: z.number(),
      quantity: z.number().int(),
    })
  ),
  total: z.number(),
  delivery_fee: z.number(),
  surge_multiplier: z.number(),
  delivery_lat: z.number(),
  delivery_lng: z.number(),
  status: z.enum(ORDER_STATUSES),
  payment_status: z.enum(['unpaid', 'paid', 'refunded']),
  payment_id: z.string().nullable(),
  rider_id: uuidSchema.nullable(),
  batched_with: uuidSchema.nullable(),
  batch_id: uuidSchema.nullable().optional(),
  dispatch_attempts: z.number().int(),
  created_at: z.string(),
  accepted_at: z.string().nullable(),
  ready_at: z.string().nullable(),
  assigned_at: z.string().nullable(),
  picked_up_at: z.string().nullable(),
  delivered_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  promised_eta_at: z.string().nullable(),
  delay_reason: z.string().nullable(),
  eta_seconds: z.number().nullable(),
  eta_at: z.string().nullable(),
  eta_state: z.string().nullable().optional(),
  version: z.number().int(),
});

const orderDetailSchema = orderSchema.extend({
  rider: z
    .object({
      id: uuidSchema,
      name: z.string(),
      lat: z.number().nullable(),
      lng: z.number().nullable(),
      last_seen_at: z.string().nullable(),
    })
    .nullable(),
  timeline: z.array(
    z.object({
      id: z.number().int(),
      type: z.string(),
      from_status: z.string().nullable(),
      to_status: z.string().nullable(),
      actor: z.string(),
      payload: z.unknown(),
      at: z.string(),
    })
  ),
});

function normalizeOrderPayload(body: z.infer<typeof createOrderBodySchema>) {
  const items: NormalizedOrderItem[] = (body.items ?? []).map((item, idx) => ({
    name: item.name ?? `Item ${idx + 1}`,
    price: Number((item.price ?? item.unit_price ?? 0).toFixed(2)),
    quantity: item.quantity ?? item.qty ?? 1,
  }));

  const total =
    items.length > 0
      ? Number(items.reduce((sum, it) => sum + it.price * it.quantity, 0).toFixed(2))
      : Number(((body.total ?? body.amount) ?? 0).toFixed(2));

  const coords = body.delivery ?? body.delivery_location ?? body.drop;
  const delivery_lat = coords?.lat ?? body.delivery_lat;
  const delivery_lng = coords?.lng ?? body.delivery_lng;

  return {
    restaurant_id: body.restaurant_id,
    items,
    total,
    delivery_lat,
    delivery_lng,
  };
}

export async function ordersRoutes(app: FastifyInstance): Promise<void> {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/orders',
    {
      preHandler: [authenticate, requireRole('customer')],
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order (idempotent via Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: z.object({
          'idempotency-key': z.string().optional(),
        }),
        body: createOrderBodySchema,
        response: {
          200: orderSchema,
          201: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const rawKey = request.headers['idempotency-key'];
      const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required'
        );
      }

      const normalized = normalizeOrderPayload(request.body);
      const { order, replayed } = await createOrderIdempotent(
        request.user!,
        idempotencyKey,
        normalized
      );

      if (replayed) {
        reply.header('Idempotent-Replay', 'true');
        return reply.status(200).send(order);
      }

      if (config.MOCK_AUTO_PAY) {
        const payRes = await triggerMockPaymentForOrder(app, order.id);
        order.payment_status = payRes.payment_status as typeof order.payment_status;
      }

      return reply.status(201).send(order);
    }
  );

  typed.get(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated actor',
        security: [{ bearerAuth: [] }],
        querystring: z.object({
          status: z.enum(ORDER_STATUSES).optional(),
          limit: z.coerce.number().int().min(1).max(100).default(50),
          offset: z.coerce.number().int().min(0).default(0),
        }),
        response: {
          200: z.object({ orders: z.array(orderSchema) }),
          401: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const orders = await listOrdersForActor(request.user!, request.query);
      return { orders };
    }
  );

  typed.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get full order details, rider summary, ETA, and timeline',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        response: {
          200: orderDetailSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return getOrderDetails(request.params.id, request.user!);
    }
  );

  const normalizeStatusValue = (val: unknown): unknown => {
    if (typeof val !== 'string') return val;
    return val.trim().toUpperCase().replace(/[\s-]+/g, '_');
  };

  const statusUpdateBodySchema = z
    .object({
      status: z.preprocess(normalizeStatusValue, z.enum(ORDER_STATUSES)).optional(),
      to_status: z.preprocess(normalizeStatusValue, z.enum(ORDER_STATUSES)).optional(),
      state: z.preprocess(normalizeStatusValue, z.enum(ORDER_STATUSES)).optional(),
      reason: z.string().max(500).optional(),
    })
    .refine((b) => (b.status ?? b.to_status ?? b.state) !== undefined, {
      message: `status is required (accepted: ${ORDER_STATUSES.join(', ')})`,
    });

  typed.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition an order through the state machine',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        body: statusUpdateBodySchema,
        response: {
          200: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const targetStatus = (request.body.status ?? request.body.to_status ?? request.body.state)!;
      const updated = await transitionOrder(
        request.params.id,
        targetStatus,
        request.user!,
        { reason: request.body.reason }
      );
      return serializeOrder(updated);
    }
  );

const cancelBodySchema = z.object({
  reason: z.string().max(500).optional(),
});

  typed.post(
    '/api/orders/:id/cancel',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Cancel an order (delegates to state machine transition)',
        security: [{ bearerAuth: [] }],
        params: z.object({ id: uuidSchema }),
        response: {
          200: orderSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const parsed = cancelBodySchema.parse(request.body ?? {});
      const updated = await transitionOrder(
        request.params.id,
        'CANCELLED',
        request.user!,
        { reason: parsed.reason }
      );
      return serializeOrder(updated);
    }
  );
}
