import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { assertOwnId, NEEDS_TOKEN, requireRole } from '../auth/auth.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import { inTransaction } from '../shared/postgres.ts';
import { limitPerAddress, limitPerUser } from '../shared/rate-limit.ts';
import { listRestaurants, menuSchema, readRestaurant, restaurantSchema, saveMenu } from './restaurants.ts';

const READS_PER_MINUTE = 60;
const MENU_CHANGES_PER_MINUTE = 20;

const paramsSchema = z.object({ id: z.uuid().toLowerCase() });

export const restaurantRoutes: FastifyPluginCallbackZod<{ pool: Pool; redis: Redis }> = (app, { pool, redis }, done) => {
  app.get(
    '/api/restaurants',
    {
      onRequest: limitPerAddress(redis, READS_PER_MINUTE),
      schema: {
        summary: 'List the restaurants who signed up, with their menus',
        description: 'Test restaurants from /api/eval/actors are not in this list.',
        tags: ['Restaurants'],
        response: { 200: z.object({ restaurants: z.array(restaurantSchema) }), 429: errorResponseSchema },
      },
    },
    async () => ({ restaurants: await listRestaurants(pool) }),
  );

  app.get(
    '/api/restaurants/:id',
    {
      onRequest: limitPerAddress(redis, READS_PER_MINUTE),
      schema: {
        summary: 'Read one restaurant',
        tags: ['Restaurants'],
        params: paramsSchema,
        response: { 200: restaurantSchema, 400: errorResponseSchema, 404: errorResponseSchema, 429: errorResponseSchema },
      },
    },
    (request) => readRestaurant(pool, request.params.id),
  );

  app.put(
    '/api/restaurants/:id/menu',
    {
      onRequest: [requireRole('restaurant'), limitPerUser(redis, MENU_CHANGES_PER_MINUTE)],
      schema: {
        summary: 'Replace the whole menu of your restaurant',
        description: 'Prices are in rupees. Orders at restaurants who signed up may hold only dishes of the menu, at the price of the menu.',
        tags: ['Restaurants'],
        security: NEEDS_TOKEN,
        params: paramsSchema,
        body: z.object({ menu: menuSchema }),
        response: {
          200: restaurantSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request) => {
      assertOwnId(request.user, request.params.id);
      await inTransaction(pool, (client) => saveMenu(client, request.user.id, request.body.menu));
      return readRestaurant(pool, request.user.id);
    },
  );
  done();
};
