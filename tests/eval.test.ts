import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { requireRole, type Role } from '../src/auth/auth.ts';
import { createPool, inTransaction, migrate } from '../src/shared/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

const JWT_SECRET = 'a-secret-used-only-in-the-tests-123';
const NEAR = { lat: 12.9716, lng: 77.5946 };
const REQUEST = { riders: 3, restaurants: 2, customers: 1, near: NEAR, rider_capacity: 2 };

let database: TestDatabase;
let app: FastifyInstance;
let pool: pg.Pool;

// Creating a database is slow, so these tests share one and empty it before each test.
beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
});

afterAll(() => database.drop());

beforeEach(async () => {
  app = buildApp({ JWT_SECRET }, { logger: false });
  pool = createPool(database.url, app.log);
  registerRoutes(app, { EVAL_ENABLED: true, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, pool, unusedRedis, unusedDispatcher, unusedTracker);
  await pool.query('TRUNCATE users CASCADE');
  // Routes that exist only in this test, to check the tokens.
  for (const role of ['rider', 'restaurant', 'customer'] as const) {
    app.get(`/test/${role}`, { onRequest: requireRole(role) }, (request) => request.user);
  }
});

afterEach(async () => {
  await app.close();
  await pool.end();
});

function createActors(body: object) {
  return app.inject({ method: 'POST', url: '/api/eval/actors', payload: body });
}

async function countUsers(): Promise<number> {
  const { rows } = await pool.query('SELECT count(*)::int AS total FROM users');
  return rows[0].total;
}

test('answers in the exact format from the brief', async () => {
  const response = await createActors(REQUEST);
  expect(response.statusCode).toBe(200);
  const actor = { id: expect.any(String), token: expect.any(String) };
  const rider = { ...actor, capacity: 2 };
  expect(response.json()).toEqual({
    riders: [rider, rider, rider],
    restaurants: [actor, actor],
    customers: [actor],
  });
});

test('every token belongs to its own user and role', async () => {
  const { riders, restaurants, customers } = (await createActors(REQUEST)).json();
  const check = async (role: Role, actors: { id: string; token: string }[]) => {
    for (const { id, token } of actors) {
      const response = await app.inject({ url: `/test/${role}`, headers: { authorization: `Bearer ${token}` } });
      expect(response.json()).toEqual({ id, role });
    }
  };
  await check('rider', riders);
  await check('restaurant', restaurants);
  await check('customer', customers);
});

test('saves riders empty and restaurants at the given place', async () => {
  await createActors({ ...REQUEST, riders: 1, restaurants: 1, rider_capacity: 5 });
  expect((await pool.query('SELECT capacity, load FROM riders')).rows).toEqual([{ capacity: 5, load: 0 }]);
  expect((await pool.query('SELECT lat, lng FROM restaurants')).rows).toEqual([NEAR]);
});

test('creates 1000 of each kind, and calls at the same time do not mix', async () => {
  const largest = { ...REQUEST, riders: 1000, restaurants: 1000, customers: 1000 };
  const responses = await Promise.all([createActors(largest), createActors(largest)]);
  const ids = responses.flatMap((response) => {
    const { riders, restaurants, customers } = response.json();
    return [...riders, ...restaurants, ...customers].map((actor) => actor.id);
  });
  expect(new Set(ids).size).toBe(6000);
  expect(await countUsers()).toBe(6000);
});

test('uses the same number of queries for 1 user and for 50', async () => {
  const querySpy = vi.spyOn(pg.Client.prototype, 'query');
  try {
    await createActors({ ...REQUEST, riders: 1, restaurants: 1, customers: 1 });
    const queriesForOne = querySpy.mock.calls.length;
    querySpy.mockClear();
    await createActors({ ...REQUEST, riders: 50, restaurants: 50, customers: 50 });
    // BEGIN, one insert per role, COMMIT.
    expect([queriesForOne, querySpy.mock.calls.length]).toEqual([5, 5]);
  } finally {
    querySpy.mockRestore();
  }
});

test('counts left out mean zero, and capacity left out means 2', async () => {
  const response = await createActors({ riders: 1, near: NEAR });
  expect(response.json()).toMatchObject({ riders: [{ capacity: 2 }], restaurants: [], customers: [] });
});

test.each([
  ['a negative count', { riders: -1 }],
  ['a count above the limit', { customers: 1001 }],
  ['a count that is not whole', { restaurants: 1.5 }],
  ['a count written as text', { riders: '3' }],
  ['no place', { near: undefined }],
  ['a latitude that does not exist', { near: { lat: 91, lng: 0 } }],
  ['a longitude that does not exist', { near: { lat: 0, lng: -181 } }],
  ['a capacity of zero', { rider_capacity: 0 }],
  ['a capacity above the limit', { rider_capacity: 101 }],
])('%s gives 400 and creates nobody', async (_case, change) => {
  const response = await createActors({ ...REQUEST, ...change });
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
  expect(await countUsers()).toBe(0);
});

test('a database failure halfway creates nobody', async () => {
  // Restaurants are saved last, after customers and riders.
  await pool.query('ALTER TABLE restaurants RENAME TO hidden_restaurants');
  try {
    const response = await createActors(REQUEST);
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe('INTERNAL_ERROR');
    expect(await countUsers()).toBe(0);
  } finally {
    await pool.query('ALTER TABLE hidden_restaurants RENAME TO restaurants');
  }
});

test('losing the connection inside a transaction does not stop the app', async () => {
  const lostConnection = inTransaction(pool, async (client) => {
    await client.query("INSERT INTO users (role) VALUES ('rider')");
    await client.query('SELECT pg_terminate_backend(pg_backend_pid())');
  });
  await expect(lostConnection).rejects.toThrow();
  expect(await countUsers()).toBe(0);
  expect((await createActors(REQUEST)).statusCode).toBe(200);
});

test('a connection goes back to the pool only if it could roll back', async () => {
  const failingWork = async () => {
    throw new Error('the work failed');
  };
  await expect(inTransaction(pool, failingWork)).rejects.toThrow('the work failed');
  expect(pool.totalCount).toBe(1);

  const failingWorkAndRollback = async (client: pg.PoolClient) => {
    vi.spyOn(client, 'query').mockImplementation(() => Promise.reject(new Error('the rollback failed')));
    throw new Error('the work failed');
  };
  await expect(inTransaction(pool, failingWorkAndRollback)).rejects.toThrow('the work failed');
  expect(pool.totalCount).toBe(0);
});

test('the database refuses a rider with too many or fewer than zero orders', async () => {
  await createActors(REQUEST);
  await expect(pool.query('UPDATE riders SET load = 3')).rejects.toThrow(/riders_load_within_capacity/);
  await expect(pool.query('UPDATE riders SET load = -1')).rejects.toThrow(/riders_load_within_capacity/);
});

test('the endpoint does not exist when EVAL_ENABLED is false', async () => {
  const appWithoutEval = buildApp({ JWT_SECRET }, { logger: false });
  registerRoutes(appWithoutEval, { EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, pool, unusedRedis, unusedDispatcher, unusedTracker);
  try {
    const response = await appWithoutEval.inject({ method: 'POST', url: '/api/eval/actors', payload: REQUEST });
    expect(response.statusCode).toBe(404);
    expect((await appWithoutEval.inject('/docs/json')).json().paths).not.toHaveProperty('/api/eval/actors');
  } finally {
    await appWithoutEval.close();
  }
});
