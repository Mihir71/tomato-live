import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { readOwnOrder } from '../orders/orders.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import type { Tracker } from './tracker.ts';

export const trackRoutes: FastifyPluginCallbackZod<{ pool: Pool; tracker: Tracker }> = (app, { pool, tracker }, done) => {
  app.get(
    '/api/orders/:id/track',
    {
      // Fastify would also answer HEAD requests, and leave their streams open forever.
      exposeHeadRoute: false,
      onRequest: requireRole('customer', 'restaurant', 'rider', 'admin'),
      schema: {
        summary: 'Follow an order live',
        description:
          'A stream of server-sent events, for the people of the order. Every message is one line of JSON after `data: ` ' +
          'with the full picture: `order_id`, `status`, `rider_id`, `rider_location` (`lat`, `lng`, `seen_at`) and ' +
          '`eta` (`seconds`, `quality`). The quality is `rough` before a rider accepts, `live`, or `stale` when the ' +
          'rider has been silent. `eta` is null when nobody knows where the rider is. ' +
          'The stream ends after DELIVERED or CANCELLED.',
        tags: ['Orders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: z.uuid().toLowerCase() }),
        response: {
          200: { description: 'The stream', content: { 'text/event-stream': { schema: z.string() } } },
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      const order = await readOwnOrder(pool, request.params.id, request.user);
      const stream = await tracker.watch(order.id);
      // Without no-transform, a server in between may hold messages back to compress them.
      // `as never`: the schema describes the text of the stream, but Fastify wants the stream itself.
      return reply.type('text/event-stream').header('cache-control', 'no-cache, no-transform').send(stream as never);
    },
  );
  done();
};
