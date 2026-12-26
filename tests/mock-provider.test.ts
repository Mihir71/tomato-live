import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken, type User } from '../src/auth/auth.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

const SECRET = 'a-webhook-secret-for-the-tests';
const CUSTOMER: User = { id: randomUUID(), role: 'customer' };
const RESTAURANT: User = { id: randomUUID(), role: 'restaurant' };

let database: TestDatabase;
let pool: pg.Pool;
let app: FastifyInstance;

function startApp(evalEnabled: boolean): FastifyInstance {
  const newApp = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  registerRoutes(newApp, { EVAL_ENABLED: evalEnabled, PAYMENT_WEBHOOK_SECRET: SECRET }, pool, unusedRedis, unusedDispatcher, unusedTracker);
  return newApp;
}

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  pool = createPool(database.url, buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false }).log);
  app = startApp(true);
  await app.ready();
  await pool.query("INSERT INTO users (id, role) VALUES ($1, 'customer'), ($2, 'restaurant')", [CUSTOMER.id, RESTAURANT.id]);
  await pool.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, 12.97, 77.59)', [RESTAURANT.id]);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

const authorize = (user: User) => ({ authorization: `Bearer ${createToken(app, user)}` });

async function placeOrder(): Promise<string> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...authorize(CUSTOMER), 'idempotency-key': randomUUID() },
    // A total with decimals, which must arrive at the webhook unchanged.
    payload: { restaurant_id: RESTAURANT.id, items: [{ name: 'Dosa', price: 19.99, quantity: 3 }], drop: { lat: 12.98, lng: 77.6 } },
  });
  return response.json().id;
}

function pay(orderId: string, user: User) {
  return app.inject({ method: 'POST', url: '/api/eval/pay', headers: authorize(user), payload: { order_id: orderId } });
}

test('the customer pays the exact total, and the answer does not contain the signature', async () => {
  const orderId = await placeOrder();
  const response = await pay(orderId, CUSTOMER);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ paid: true });
  const order = (await app.inject({ url: `/api/orders/${orderId}`, headers: authorize(CUSTOMER) })).json();
  expect(order).toMatchObject({ paid: true, refund_due: 0, status: 'PLACED', total: 59.97 });
});

test("nobody can pay a stranger's order, and other roles cannot pay at all", async () => {
  const orderId = await placeOrder();
  expect((await pay(orderId, { id: randomUUID(), role: 'customer' })).statusCode).toBe(403);
  expect((await pay(orderId, RESTAURANT)).statusCode).toBe(403);
  expect((await pay(randomUUID(), CUSTOMER)).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: '/api/eval/pay', payload: { order_id: orderId } })).statusCode).toBe(401);
  const { rows } = await pool.query('SELECT 1 FROM payments WHERE order_id = $1', [orderId]);
  expect(rows).toHaveLength(0);
});

test('without EVAL_ENABLED the address does not exist', async () => {
  const realApp = startApp(false);
  try {
    const response = await realApp.inject({ method: 'POST', url: '/api/eval/pay', headers: authorize(CUSTOMER), payload: {} });
    expect(response.statusCode).toBe(404);
  } finally {
    await realApp.close();
  }
});
