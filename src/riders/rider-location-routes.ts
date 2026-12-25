import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { assertOwnId, NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { locationSchema } from '../shared/location.ts';
import { limitPerUser } from '../shared/rate-limit.ts';
import { saveRiderLocation } from './rider-locations.ts';

// A rider normally sends 12.
const POSITIONS_PER_MINUTE = 120;

export const riderLocationRoutes: FastifyPluginCallbackZod<{ redis: Redis }> = (app, { redis }, done) => {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: [requireRole('rider'), limitPerUser(redis, POSITIONS_PER_MINUTE)],
      schema: {
        summary: 'Send the current position of a rider',
        description: 'Riders send this every 5 seconds, and only for themselves. Only the latest position is kept.',
        tags: ['Riders'],
        security: NEEDS_TOKEN,
        params: z.object({ id: z.uuid().toLowerCase() }),
        body: locationSchema,
        response: {
          200: z.object({ received: z.literal(true) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: errorResponseSchema,
          503: errorResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnId(request.user, request.params.id);
      try {
        await saveRiderLocation(redis, request.user.id, request.body);
      } catch (error) {
        // Only the message: with many riders, a stack trace for each position would flood the log.
        request.log.error(`Position not saved: ${(error as Error).message}`);
        throw new AppError(503, 'LOCATION_UNAVAILABLE', 'The position could not be saved, please send the next one');
      }
      return { received: true as const };
    },
  );
  done();
};
