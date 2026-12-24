import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError, errorResponseSchema } from './errors.ts';
import { isSignatureValid } from './webhook-signature.ts';

const paymentEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string(),
  // The amount is in rupees, like the total of an order.
  data: z.object({ order_id: z.uuid(), amount: z.number() }),
});

export const paymentRoutes: FastifyPluginCallbackZod<{ webhookSecret: string }> = (app, { webhookSecret }, done) => {
  // The signature covers the exact bytes that were sent, so in this plugin the body is not parsed on arrival.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, rawBody, parsed) => parsed(null, rawBody));

  app.post(
    '/api/payments/webhook',
    {
      // Runs before the body is checked against the schema, so nothing in an unsigned message is ever used.
      preValidation: async (request) => {
        const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const signatureHeader = String(request.headers['x-signature']);
        if (!isSignatureValid(rawBody, signatureHeader, webhookSecret)) {
          throw new AppError(401, 'INVALID_SIGNATURE', 'The signature is missing, wrong or too old');
        }
        try {
          request.body = JSON.parse(rawBody.toString());
        } catch {
          throw new AppError(400, 'BAD_REQUEST', 'The body is not valid JSON');
        }
      },
      schema: {
        summary: 'Receive a payment event',
        description:
          'Called by the payment provider, not by users. X-Signature is ' +
          't=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">, and is valid for 5 minutes.',
        tags: ['Payments'],
        headers: z.object({ 'x-signature': z.string() }),
        body: paymentEventSchema,
        response: {
          200: z.object({ received: z.literal(true) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
        },
      },
    },
    () => ({ received: true as const }),
  );
  done();
};
