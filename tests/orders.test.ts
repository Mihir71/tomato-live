import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken } from '../src/auth.ts';
import { createPool, migrate } from '../src/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';

type Actor = { id: string; token: string };

const DROP = { lat: 12.98, lng: 77.6 };

let database: TestDatabase;
let app: FastifyInstance;
let pool: pg.Pool;
let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let otherRestaurant: Actor;
let rider: Actor;

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  pool = createPool(database.url, app.log);
  registerRoutes(app, { EVAL_ENABLED: true }, pool);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE users CASCADE');
  const response = await app.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: { riders: 1, restaurants: 2, customers: 2, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
  });
  const actors = response.json();
  [customer, otherCustomer] = actors.customers;
  [restaurant, otherRestaurant] = actors.restaurants;
  [rider] = actors.riders;
});

// Every call is a new order unless the test gives its own key.
function placeOrder(changes: object = {}, token = customer.token, key = randomUUID() as string) {
  const body = {
    restaurant_id: restaurant.id,
    items: [{ name: 'Paneer Roll', price: 120.5, quantity: 2 }],
    drop: DROP,
    ...changes,
  };
  return app.inject({ method: 'POST', url: '/api/orders', headers: { authorization: `Bearer ${token}`, 'idempotency-key': key }, payload: body });
}

function readOrder(orderId: string, token: string) {
  return app.inject({ url: `/api/orders/${orderId}`, headers: { authorization: `Bearer ${token}` } });
}

async function countRows(): Promise<object> {
  const { rows } = await pool.query(`SELECT (SELECT count(*)::int FROM orders) AS orders,
    (SELECT count(*)::int FROM order_items) AS items, (SELECT count(*)::int FROM order_events) AS events`);
  return rows[0];
}

const NOTHING_SAVED = { orders: 0, items: 0, events: 0 };

test('a customer places an order and reads the same order back', async () => {
  const items = [
    { name: 'Paneer Roll', price: 120.5, quantity: 2 },
    { name: 'Lassi', price: 60, quantity: 1 },
  ];
  const placed = await placeOrder({ items });
  expect(placed.statusCode).toBe(201);
  expect(placed.json()).toEqual({
    id: expect.any(String),
    status: 'PLACED',
    total: 301,
    customer_id: customer.id,
    restaurant_id: restaurant.id,
    items,
    drop: DROP,
    created_at: expect.stringMatching(/Z$/),
  });

  const read = await readOrder(placed.json().id, customer.token);
  expect(read.statusCode).toBe(200);
  expect(read.json()).toEqual(placed.json());
});

test('the first history row says who placed the order', async () => {
  const { id } = (await placeOrder()).json();
  const { rows } = await pool.query('SELECT order_id, status, actor_id FROM order_events');
  expect(rows).toEqual([{ order_id: id, status: 'PLACED', actor_id: customer.id }]);
});

test.each([
  ['prices that decimals cannot hold exactly', [{ price: 0.1, quantity: 1 }, { price: 0.2, quantity: 1 }], 0.3],
  ['many small prices', [{ price: 19.99, quantity: 3 }, { price: 0.07, quantity: 7 }], 60.46],
  ['the smallest order', [{ price: 0.01, quantity: 1 }], 0.01],
  ['the largest order', Array(50).fill({ price: 10_000, quantity: 20 }), 10_000_000],
])('the total is exact for %s', async (_case, items, total) => {
  const response = await placeOrder({ items: items.map((item) => ({ name: 'Food', ...item })) });
  expect(response.json().total).toBe(total);
});

test('a total or status sent by the customer is ignored', async () => {
  const response = await placeOrder({ total: 1, status: 'DELIVERED', customer_id: otherCustomer.id });
  expect(response.json()).toMatchObject({ total: 241, status: 'PLACED', customer_id: customer.id });
});

test('an old order above the limits of today can still be read', async () => {
  const { id } = (await placeOrder()).json();
  await pool.query('UPDATE order_items SET price_paise = 2000000, quantity = 30');
  const response = await readOrder(id, customer.token);
  expect(response.statusCode).toBe(200);
  expect(response.json().items).toEqual([{ name: 'Paneer Roll', price: 20_000, quantity: 30 }]);
});

test('only customers can place orders', async () => {
  for (const { token } of [restaurant, rider]) {
    expect((await placeOrder({}, token)).statusCode).toBe(403);
  }
  expect((await placeOrder({}, 'not-a-token')).statusCode).toBe(401);
  expect(await countRows()).toEqual(NOTHING_SAVED);
});

test('only the people of an order can read it', async () => {
  const { id } = (await placeOrder()).json();
  const adminToken = createToken(app, { id: randomUUID(), role: 'admin' });
  for (const token of [customer.token, restaurant.token, adminToken]) {
    expect((await readOrder(id, token)).statusCode).toBe(200);
  }
  for (const { token } of [otherCustomer, otherRestaurant, rider]) {
    const response = await readOrder(id, token);
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'This is not your order' } });
  }
  expect((await app.inject(`/api/orders/${id}`)).statusCode).toBe(401);
});

test('an unknown order gives 404 and a broken id gives 400', async () => {
  const unknown = await readOrder(randomUUID(), customer.token);
  expect(unknown.statusCode).toBe(404);
  expect(unknown.json().error.code).toBe('ORDER_NOT_FOUND');
  expect((await readOrder('not-an-id', customer.token)).statusCode).toBe(400);
});

test('an unknown restaurant gives 404 and saves nothing', async () => {
  // A customer's id is a real user, but not a restaurant.
  for (const restaurant_id of [randomUUID(), otherCustomer.id]) {
    const response = await placeOrder({ restaurant_id });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('RESTAURANT_NOT_FOUND');
  }
  expect(await countRows()).toEqual(NOTHING_SAVED);
});

const FOOD = { name: 'Food', price: 10, quantity: 1 };

test.each([
  ['no items', { items: [] }],
  ['more than 50 items', { items: Array(51).fill(FOOD) }],
  ['a price of zero', { items: [{ ...FOOD, price: 0 }] }],
  ['a negative price', { items: [{ ...FOOD, price: -5 }] }],
  ['a price with three decimals', { items: [{ ...FOOD, price: 1.005 }] }],
  ['a price above the limit', { items: [{ ...FOOD, price: 10_000.01 }] }],
  ['a price written as text', { items: [{ ...FOOD, price: '10' }] }],
  ['a quantity of zero', { items: [{ ...FOOD, quantity: 0 }] }],
  ['half a portion', { items: [{ ...FOOD, quantity: 0.5 }] }],
  ['a quantity above the limit', { items: [{ ...FOOD, quantity: 21 }] }],
  ['an empty name', { items: [{ ...FOOD, name: '  ' }] }],
  ['a name Postgres cannot store', { items: [{ ...FOOD, name: 'a\0b' }] }],
  ['no place to deliver to', { drop: undefined }],
  ['a place that does not exist', { drop: { lat: 91, lng: 0 } }],
  ['a restaurant id that is not an id', { restaurant_id: 'abc' }],
])('%s gives 400 and saves nothing', async (_case, change) => {
  const response = await placeOrder(change);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
  expect(await countRows()).toEqual(NOTHING_SAVED);
});

test('a database failure on the last step saves nothing', async () => {
  await pool.query('ALTER TABLE order_events RENAME TO hidden_order_events');
  try {
    expect((await placeOrder()).statusCode).toBe(500);
  } finally {
    await pool.query('ALTER TABLE hidden_order_events RENAME TO order_events');
  }
  expect(await countRows()).toEqual(NOTHING_SAVED);
});

test('repeating a request returns the same order and saves nothing new', async () => {
  const first = await placeOrder({}, customer.token, 'my-key');
  const repeated = await placeOrder({}, customer.token, 'my-key');
  expect(repeated.statusCode).toBe(201);
  expect(repeated.json()).toEqual(first.json());
  expect(await countRows()).toEqual({ orders: 1, items: 1, events: 1 });
});

test('50 requests at once with one key make one order', async () => {
  const responses = await Promise.all(Array.from({ length: 50 }, () => placeOrder({}, customer.token, 'my-key')));
  expect(responses.map((response) => response.statusCode)).toEqual(Array(50).fill(201));
  expect(new Set(responses.map((response) => response.json().id)).size).toBe(1);
  expect(await countRows()).toEqual({ orders: 1, items: 1, events: 1 });
});

test('the same key with a different order gives 422', async () => {
  await placeOrder({}, customer.token, 'my-key');
  const response = await placeOrder({ drop: { lat: 13, lng: 77.6 } }, customer.token, 'my-key');
  expect(response.statusCode).toBe(422);
  expect(response.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  expect(await countRows()).toEqual({ orders: 1, items: 1, events: 1 });
});

test('the same order written differently still counts as the same', async () => {
  const first = await placeOrder({}, customer.token, 'my-key');
  const items = [{ quantity: 2, price: 120.5, name: ' Paneer Roll ' }];
  const repeated = await placeOrder({ items, note: 'ignored' }, customer.token, 'my-key');
  expect(repeated.statusCode).toBe(201);
  expect(repeated.json().id).toBe(first.json().id);
});

test('two customers can use the same key', async () => {
  const mine = await placeOrder({}, customer.token, 'my-key');
  const theirs = await placeOrder({}, otherCustomer.token, 'my-key');
  expect(theirs.statusCode).toBe(201);
  expect(theirs.json()).toMatchObject({ customer_id: otherCustomer.id });
  expect(theirs.json().id).not.toBe(mine.json().id);

  // Each repeat must find the customer's own order, never the other one.
  expect((await placeOrder({}, customer.token, 'my-key')).json()).toEqual(mine.json());
  expect((await placeOrder({}, otherCustomer.token, 'my-key')).json()).toEqual(theirs.json());
});

test('a key can be used again after its order failed', async () => {
  expect((await placeOrder({ items: [] }, customer.token, 'my-key')).statusCode).toBe(400);
  expect((await placeOrder({ restaurant_id: randomUUID() }, customer.token, 'my-key')).statusCode).toBe(404);
  await pool.query('ALTER TABLE order_events RENAME TO hidden_order_events');
  try {
    expect((await placeOrder({}, customer.token, 'my-key')).statusCode).toBe(500);
  } finally {
    await pool.query('ALTER TABLE hidden_order_events RENAME TO order_events');
  }
  expect((await placeOrder({}, customer.token, 'my-key')).statusCode).toBe(201);
  expect(await countRows()).toEqual({ orders: 1, items: 1, events: 1 });
});

test.each([
  ['an empty key', '  '],
  ['a key longer than 255 characters', 'k'.repeat(256)],
])('%s gives 400', async (_case, key) => {
  const response = await placeOrder({}, customer.token, key);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.details[0].field).toBe('idempotency-key');
});

test('no Idempotency-Key gives 400', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { authorization: `Bearer ${customer.token}` },
    payload: { restaurant_id: restaurant.id, items: [FOOD], drop: DROP },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json().error.details[0].field).toBe('idempotency-key');
  expect(await countRows()).toEqual(NOTHING_SAVED);
});

test('the database refuses an unknown status and a total of zero', async () => {
  await placeOrder();
  await expect(pool.query("UPDATE orders SET status = 'LOST'")).rejects.toThrow(/order_status/);
  await expect(pool.query("UPDATE order_events SET status = 'LOST'")).rejects.toThrow(/order_status/);
  await expect(pool.query('UPDATE orders SET total_paise = 0')).rejects.toThrow(/orders_total_paise_check/);
});

test('/docs sends the token for both order endpoints', async () => {
  const { paths } = (await app.inject('/docs/json')).json();
  expect(paths['/api/orders'].post.security).toEqual([{ token: [] }]);
  expect(paths['/api/orders/{id}'].get.security).toEqual([{ token: [] }]);
});
