import { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

export type ErrorDetails = Record<string, unknown>;

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details: ErrorDetails;

  constructor(statusCode: number, code: string, message: string, details: ErrorDetails = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function formatErrorBody(
  code: string,
  message: string,
  details: ErrorDetails,
  requestId: string
) {
  return {
    error: {
      code,
      message,
      details,
      request_id: requestId,
    },
  };
}

export function registerErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    reply
      .status(404)
      .send(
        formatErrorBody(
          'NOT_FOUND',
          `Route ${request.method} ${request.url} not found`,
          { method: request.method, url: request.url },
          request.id
        )
      );
  });

  app.setErrorHandler((err: FastifyError | AppError | ZodError | Error, request, reply) => {
    if (err instanceof AppError) {
      return reply
        .status(err.statusCode)
        .send(formatErrorBody(err.code, err.message, err.details, request.id));
    }

    // fastify-type-provider-zod validation errors attach `validation` or throw ZodError
    if (err instanceof ZodError) {
      return reply.status(400).send(
        formatErrorBody(
          'VALIDATION_ERROR',
          'Request validation failed',
          { issues: err.issues },
          request.id
        )
      );
    }

    const fastifyErr = err as FastifyError;
    if (fastifyErr.validation) {
      return reply.status(400).send(
        formatErrorBody(
          'VALIDATION_ERROR',
          fastifyErr.message || 'Request validation failed',
          { validation: fastifyErr.validation },
          request.id
        )
      );
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      const code =
        fastifyErr.statusCode === 401
          ? 'UNAUTHORIZED'
          : fastifyErr.statusCode === 403
            ? 'FORBIDDEN'
            : fastifyErr.statusCode === 404
              ? 'NOT_FOUND'
              : fastifyErr.statusCode === 413
                ? 'PAYLOAD_TOO_LARGE'
                : fastifyErr.statusCode === 429
                  ? 'RATE_LIMIT_EXCEEDED'
                  : 'BAD_REQUEST';
      return reply
        .status(fastifyErr.statusCode)
        .send(formatErrorBody(code, fastifyErr.message, {}, request.id));
    }

    request.log.error({ err }, 'Unhandled internal error');
    return reply
      .status(500)
      .send(formatErrorBody('INTERNAL_ERROR', 'Internal server error', {}, request.id));
  });
}
