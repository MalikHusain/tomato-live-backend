import { FastifyInstance } from 'fastify';
import { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { authenticate, requireRole } from '../../common/auth';
import { AppError } from '../../common/errors';
import { errorResponseSchema, uuidSchema } from '../../common/schemas';
import {
  processPaymentWebhook,
  triggerMockPaymentForOrder,
  verifyWebhookSignature,
} from './payments.service';

declare module 'fastify' {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

const webhookBodySchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z
    .object({
      order_id: uuidSchema.optional(),
      amount: z.number().optional(),
    })
    .passthrough(),
});

export async function paymentsRoutes(app: FastifyInstance): Promise<void> {
  // Encapsulated raw-body parser: keeps exact wire bytes on request.rawBody WITHOUT
  // JSON.parse so signature verification runs before any JSON parsing or schema validation.
  // Must register 'application/json' explicitly to override Fastify's built-in JSON parser,
  // plus '*' for any non-JSON content-types.
  const rawBodyParser = (
    req: { rawBody?: Buffer },
    body: string | Buffer,
    done: (err: Error | null, result?: unknown) => void
  ) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    req.rawBody = buf;
    done(null, buf);
  };
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, rawBodyParser);
  app.addContentTypeParser('*', { parseAs: 'buffer' }, rawBodyParser);

  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.post(
    '/api/payments/webhook',
    {
      preValidation: async (request) => {
        const sigHeader = request.headers['x-signature'];
        const rawBody = request.rawBody ?? Buffer.alloc(0);

        // Verify signature BEFORE any JSON.parse or Zod schema validation
        verifyWebhookSignature(
          typeof sigHeader === 'string' ? sigHeader : undefined,
          rawBody
        );

        try {
          request.body = rawBody.length === 0 ? {} : JSON.parse(rawBody.toString('utf8'));
        } catch {
          throw new AppError(400, 'BAD_REQUEST', 'Invalid JSON body');
        }
      },
      schema: {
        tags: ['Payments'],
        summary: 'Receive HMAC-SHA256 signed payment webhook (idempotent)',
        headers: z.object({
          'x-signature': z.string().optional(),
        }),
        body: webhookBodySchema,
        response: {
          200: z.object({
            received: z.literal(true),
            duplicate: z.boolean().optional(),
            ignored: z.boolean().optional(),
            already_paid: z.boolean().optional(),
            order_id: uuidSchema.optional(),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await processPaymentWebhook(request.body);
      return reply.status(200).send(result);
    }
  );

  typed.post(
    '/api/payments/mock/:orderId/succeed',
    {
      preHandler: [authenticate, requireRole('customer', 'admin')],
      schema: {
        tags: ['Payments'],
        summary: 'Trigger mock payment provider to send a signed webhook over HTTP',
        security: [{ bearerAuth: [] }],
        params: z.object({ orderId: uuidSchema }),
        response: {
          200: z.object({
            ok: z.boolean(),
            event_id: z.string(),
            webhook_status: z.number().int(),
            payment_status: z.string(),
          }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
          502: errorResponseSchema,
        },
      },
    },
    async (request) => {
      return triggerMockPaymentForOrder(app, request.params.orderId, request.user!);
    }
  );
}
