import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { PAYMENT_SUCCEEDED, paymentEventSchema, recordPayment } from './payments.ts';
import { isSignatureValid } from './webhook-signature.ts';

type Options = { pool: Pool; webhookSecret: string };

export const paymentRoutes: FastifyPluginCallbackZod<Options> = (app, { pool, webhookSecret }, done) => {
  // The signature covers the exact bytes that were sent, so in this plugin the body is not parsed on arrival.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, rawBody, parsed) => parsed(null, rawBody));

  app.post(
    '/api/payments/webhook',
    {
      // Runs before the body is checked against the schema, so nothing in an unsigned message is ever used.
      preValidation: async (request, reply) => {
        const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const signatureHeader = request.headers['x-signature'];
        if (typeof signatureHeader !== 'string' || !isSignatureValid(rawBody, signatureHeader, webhookSecret)) {
          throw new AppError(401, 'INVALID_SIGNATURE', 'The signature is missing, wrong or too old');
        }
        try {
          request.body = JSON.parse(rawBody.toString());
        } catch {
          throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON');
        }

        // We do not use other events, such as a failed payment, so their data may look like anything.
        const type = (request.body as { type?: unknown } | null)?.type;
        if (typeof type === 'string' && type !== PAYMENT_SUCCEEDED) return reply.send({ received: true });
      },
      schema: {
        summary: 'Receive a payment event',
        description:
          'Called by the payment provider, not by users. X-Signature is ' +
          't=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, and is valid for 5 minutes. ' +
          'payment.succeeded marks the order as paid. Sending the same event again is safe. Other types change nothing.',
        tags: ['Payments'],
        headers: z.object({ 'x-signature': z.string() }),
        body: paymentEventSchema,
        response: {
          200: z.object({ received: z.literal(true) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          404: errorResponseSchema,
          422: errorResponseSchema,
        },
      },
    },
    async (request) => {
      await recordPayment(pool, request.body);
      return { received: true as const };
    },
  );
  done();
};
