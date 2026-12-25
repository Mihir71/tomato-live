import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { locationSchema } from '../shared/location.ts';
import { saveRiderLocation } from './rider-locations.ts';

export const riderLocationRoutes: FastifyPluginCallbackZod<{ redis: Redis }> = (app, { redis }, done) => {
  app.post(
    '/api/riders/:id/location',
    {
      onRequest: requireRole('rider'),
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
          503: errorResponseSchema,
        },
      },
    },
    async (request) => {
      if (request.params.id !== request.user.id) {
        throw new AppError(403, 'FORBIDDEN', 'You may only send your own position');
      }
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
