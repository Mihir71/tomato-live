import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { orderStatusSchema, readOwnOrder } from '../orders/orders.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import { countAndGetSecondsToWait, limitPerUser } from '../shared/rate-limit.ts';
import { delayReasonSchema, lateOrderSchema, LISTED_HOURS, listLateOrders, MAX_LISTED_ORDERS } from './delays.ts';
import { askGemini } from './gemini.ts';
import { joinAllFacts, readOrderFacts } from './order-facts.ts';

const MAX_QUESTION_LENGTH = 500;
const QUESTIONS_PER_MINUTE = 20;
// For all users together. Google's free plan refused us after about 16 requests in a minute, and a question needs two.
const AI_QUESTIONS_PER_MINUTE = 7;
// So one user cannot take all of them.
const AI_QUESTIONS_PER_USER = 5;

type Options = { pool: Pool; redis: Redis; geminiApiKey: string | undefined };

export const supportRoutes: FastifyPluginCallbackZod<Options> = (app, { pool, redis, geminiApiKey }, done) => {
  app.post(
    '/api/support/ask',
    {
      onRequest: [
        requireRole('customer', 'restaurant', 'rider', 'admin'),
        limitPerUser(redis, QUESTIONS_PER_MINUTE),
      ],
      schema: {
        summary: 'Ask where an order is, or why it is late',
        description:
          'An AI answers from the real data of the order, which it reads through tools. Its answer is checked: it can hold ' +
          'only facts of this order. If the AI fails or is busy, `source` is `fixed` and the answer lists the same facts without AI.',
        tags: ['Support'],
        security: NEEDS_TOKEN,
        body: z.object({ order_id: z.uuid(), question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH) }),
        response: {
          200: z.object({
            answer: z.string(),
            source: z.enum(['ai', 'fixed']),
            status: orderStatusSchema,
            eta_minutes: z.number().nullable(),
            // Null when the order is not late.
            delay_reason: delayReasonSchema.nullable(),
          }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const order = await readOwnOrder(pool, request.body.order_id, request.user);
      const facts = await readOrderFacts(pool, redis, request.log, order);
      const reply = { status: order.status, eta_minutes: facts.etaMinutes, delay_reason: facts.delayReason };
      if (geminiApiKey && (await mayAskAi(redis, request.user.id))) {
        try {
          return { answer: await askGemini(geminiApiKey, request.body.question, facts), source: 'ai' as const, ...reply };
        } catch (error) {
          request.log.warn({ reason: (error as Error).message }, 'Support answers without AI');
        }
      }
      return { answer: joinAllFacts(facts), source: 'fixed' as const, ...reply };
    },
  );

  app.get(
    '/api/support/delays',
    {
      onRequest: requireRole('admin'),
      schema: {
        summary: 'List late orders and why they are late',
        description:
          `Unfinished orders of the last ${LISTED_HOURS} hours, the longest delay first. ` +
          `At most ${MAX_LISTED_ORDERS} are listed; \`total\` counts all. ` +
          'The reason is the step that is furthest over its time limit.',
        tags: ['Support'],
        security: NEEDS_TOKEN,
        response: {
          200: z.object({ total: z.number(), orders: z.array(lateOrderSchema) }),
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    () => listLateOrders(pool),
  );
  done();
};

// The user's own share comes first, so questions above it do not use up the AI of the others.
async function mayAskAi(redis: Redis, userId: string): Promise<boolean> {
  return (
    (await countAndGetSecondsToWait(redis, `gemini:${userId}`, AI_QUESTIONS_PER_USER)) === 0 &&
    (await countAndGetSecondsToWait(redis, 'gemini', AI_QUESTIONS_PER_MINUTE)) === 0
  );
}
