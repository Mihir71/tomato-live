import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Pool } from 'pg';
import { z } from 'zod';
import { assertOwnId, NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import type { Tracker } from '../tracking/tracker.ts';
import { acceptOffer, listOffers, SECONDS_TO_ACCEPT } from './offers.ts';

const uuidSchema = z.uuid().toLowerCase();
const offerSchema = z.object({ offer_id: z.string(), order_id: z.string() });

export const offerRoutes: FastifyPluginCallbackZod<{ pool: Pool; tracker: Tracker }> = (app, { pool, tracker }, done) => {
  app.get(
    '/api/riders/:id/offers',
    {
      onRequest: requireRole('rider'),
      schema: {
        summary: 'List the offers a rider can accept now',
        tags: ['Riders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: uuidSchema }),
        response: {
          200: z.object({ offers: z.array(offerSchema) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnId(request.user, request.params.id);
      return { offers: await listOffers(pool, request.user.id) };
    },
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: requireRole('rider'),
      schema: {
        summary: 'Accept an offered order',
        description:
          `An offer is open for ${SECONDS_TO_ACCEPT} seconds. After that it gives 409, and the order goes to the next rider. ` +
          'Accepting the same offer again is fine and changes nothing.',
        tags: ['Riders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: uuidSchema, offerId: uuidSchema }),
        response: {
          200: offerSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          409: errorResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnId(request.user, request.params.id);
      const { offerId } = request.params;
      const { order_id } = await acceptOffer(pool, offerId, request.user.id);
      await tracker.orderChanged(order_id);
      return { offer_id: offerId, order_id };
    },
  );
  done();
};
