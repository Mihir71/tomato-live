import { randomUUID } from 'node:crypto';
import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { readOwnOrder } from '../orders/orders.ts';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { PAYMENT_SUCCEEDED } from './payments.ts';
import { signWebhook } from './webhook-signature.ts';

type Options = { pool: Pool; webhookSecret: string };

// Plays the payment provider for the web page, which must never hold the secret.
// Orders become paid without money, so it runs only when EVAL_ENABLED is true.
export const mockProviderRoutes: FastifyPluginCallbackZod<Options> = (app, { pool, webhookSecret }, done) => {
  app.post(
    '/api/eval/pay',
    {
      onRequest: requireRole('customer'),
      schema: {
        summary: 'Pay your order with pretend money',
        description: 'Sends a signed payment.succeeded event for the full total to /api/payments/webhook, as a real provider would.',
        tags: ['Test hooks'],
        security: NEEDS_TOKEN,
        body: z.object({ order_id: z.uuid() }),
        response: {
          200: z.object({ paid: z.literal(true) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          502: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await readOwnOrder(pool, request.body.order_id, request.user);
      const event = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: PAYMENT_SUCCEEDED,
        data: { order_id: order.id, amount: order.total },
      });
      const sentAt = String(Math.floor(Date.now() / 1000));
      const signature = signWebhook(Buffer.from(event), sentAt, webhookSecret);
      // A complete request to the real webhook, only without the network.
      const answer = await app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': `t=${sentAt},v1=${signature}` },
        payload: event,
      });
      if (answer.statusCode !== 200) throw new AppError(502, 'PAYMENT_FAILED', 'The payment was not accepted');
      return { paid: true as const };
    },
  );
  done();
};
