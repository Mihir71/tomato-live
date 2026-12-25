import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { z } from 'zod';

// The one shape every error response has.
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
  }),
});

type ErrorResponse = z.infer<typeof errorResponseSchema>;
type ErrorDetails = ErrorResponse['error']['details'];

// Thrown by our own code when a request cannot be done, for example an illegal status change.
export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function errorResponse(code: string, message: string, details?: ErrorDetails): ErrorResponse {
  return { error: { code, message, details } };
}

// An address that Fastify cannot read, such as /%zz, never reaches a route or the error handler below.
// Fastify's own message is not used, because it repeats the query string, which can hold private data.
export function sendAddressError(error: FastifyError, _request: FastifyRequest, reply: FastifyReply): void {
  reply.code(error.statusCode ?? 400).send(errorResponse('BAD_REQUEST', 'The address is not valid'));
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    // The query string is left out because it can hold private data.
    const path = request.url.split('?')[0];
    return reply.code(404).send(errorResponse('NOT_FOUND', `No route for ${request.method} ${path}`));
  });

  app.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
    if (error instanceof AppError) {
      return reply.code(error.statusCode).send(errorResponse(error.code, error.message));
    }

    if (hasZodFastifySchemaValidationErrors(error)) {
      const details = error.validation.map((problem) => ({
        field: problem.instancePath.slice(1).replaceAll('/', '.'),
        message: problem.message ?? 'Invalid value',
      }));
      return reply.code(400).send(errorResponse('VALIDATION_ERROR', 'The request is not valid', details));
    }

    // Fastify's own request errors, such as broken JSON or a body that is too large.
    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send(errorResponse('BAD_REQUEST', error.message));
    }

    // Anything else is our bug: log the details, and tell the caller nothing about the inside.
    request.log.error(error);
    return reply.code(500).send(errorResponse('INTERNAL_ERROR', 'Something went wrong'));
  });
}
