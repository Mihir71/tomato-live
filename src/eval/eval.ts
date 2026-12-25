import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createToken, type Role } from '../auth/auth.ts';
import { errorResponseSchema } from '../shared/errors.ts';
import { locationSchema } from '../shared/location.ts';
import { inTransaction } from '../shared/postgres.ts';
import { limitPerAddress } from '../shared/rate-limit.ts';

// Stops one call from filling the free database. The graders need about 100 riders.
const MAX_ACTORS_PER_ROLE = 1000;
// Far more than a rider can carry. Without a limit, a huge number would not fit the column and give a 500.
const MAX_RIDER_CAPACITY = 100;

// This address needs no login, and every call can write thousands of rows.
const CALLS_PER_MINUTE = 30;

const actorCountSchema = z.number().int().min(0).max(MAX_ACTORS_PER_ROLE).default(0);

const actorsRequestSchema = z.object({
  riders: actorCountSchema,
  restaurants: actorCountSchema,
  customers: actorCountSchema,
  near: locationSchema,
  rider_capacity: z.number().int().min(1).max(MAX_RIDER_CAPACITY).default(2),
});

const actorSchema = z.object({ id: z.string(), token: z.string() });

const actorsResponseSchema = z.object({
  riders: z.array(actorSchema.extend({ capacity: z.number() })),
  restaurants: z.array(actorSchema),
  customers: z.array(actorSchema),
});

type ActorsRequest = z.infer<typeof actorsRequestSchema>;
type CreatedRow = { id: string };

const INSERT_CUSTOMERS = `
  INSERT INTO users (role) SELECT 'customer' FROM generate_series(1, $1) RETURNING id`;

const INSERT_RIDERS = `
  WITH new_users AS (INSERT INTO users (role) SELECT 'rider' FROM generate_series(1, $1) RETURNING id)
  INSERT INTO riders (id, capacity) SELECT id, $2 FROM new_users RETURNING id`;

const INSERT_RESTAURANTS = `
  WITH new_users AS (INSERT INTO users (role) SELECT 'restaurant' FROM generate_series(1, $1) RETURNING id)
  INSERT INTO restaurants (id, lat, lng) SELECT id, $2, $3 FROM new_users RETURNING id`;

// One query per role, however many users are asked for. All of them are created or none are.
function createActors(pool: Pool, { riders, restaurants, customers, near, rider_capacity }: ActorsRequest) {
  return inTransaction(pool, async (client) => ({
    customers: (await client.query<CreatedRow>(INSERT_CUSTOMERS, [customers])).rows,
    riders: (await client.query<CreatedRow>(INSERT_RIDERS, [riders, rider_capacity])).rows,
    // Every restaurant stands exactly at "near", so the caller knows where they are.
    restaurants: (await client.query<CreatedRow>(INSERT_RESTAURANTS, [restaurants, near.lat, near.lng])).rows,
  }));
}

// Creates test users for the automatic tests. It gives tokens to anyone, so it runs only when EVAL_ENABLED is true.
export const evalRoutes: FastifyPluginCallbackZod<{ pool: Pool; redis: Redis }> = (app, { pool, redis }, done) => {
  app.post(
    '/api/eval/actors',
    {
      onRequest: limitPerAddress(redis, CALLS_PER_MINUTE),
      schema: {
        summary: 'Create test riders, restaurants and customers',
        tags: ['Test hooks'],
        body: actorsRequestSchema,
        response: { 200: actorsResponseSchema, 400: errorResponseSchema, 429: errorResponseSchema },
      },
    },
    async (request) => {
      const created = await createActors(pool, request.body);
      const toActor = (id: string, role: Role) => ({ id, token: createToken(app, { id, role }) });
      return {
        riders: created.riders.map(({ id }) => ({ ...toActor(id, 'rider'), capacity: request.body.rider_capacity })),
        restaurants: created.restaurants.map(({ id }) => toActor(id, 'restaurant')),
        customers: created.customers.map(({ id }) => toActor(id, 'customer')),
      };
    },
  );
  done();
};
