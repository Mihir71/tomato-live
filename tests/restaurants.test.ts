import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createAccount } from '../src/auth/accounts.ts';
import { createToken, type Role } from '../src/auth/auth.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

type Actor = { id: string; token: string };

const PLACE = { lat: 12.3, lng: 76.65 };
const MENU = [
  { name: 'Masala dosa', price: 89.5 },
  { name: 'Filter coffee', price: 40 },
];

let database: TestDatabase;
let app: FastifyInstance;
let pool: pg.Pool;
let customer: Actor;
let kitchen: Actor;

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  pool = createPool(database.url, app.log);
  registerRoutes(app, { EVAL_ENABLED: true, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, pool, unusedRedis, unusedDispatcher, unusedTracker);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE users CASCADE');
  customer = await signUp('customer');
  kitchen = await signUp('restaurant');
});

async function signUp(role: 'customer' | 'restaurant' | 'rider', name = 'Spice Route'): Promise<Actor> {
  const email = `${randomUUID()}@people.test`;
  const id = await createAccount(pool, { role, email, password: '', name, location: PLACE }, 'a-hash', false);
  return { id, token: createToken(app, { id, role: role as Role }) };
}

const as = ({ token }: Actor) => ({ authorization: `Bearer ${token}` });
const saveMenu = (menu: unknown, restaurant = kitchen, user = restaurant) =>
  app.inject({ method: 'PUT', url: `/api/restaurants/${restaurant.id}/menu`, headers: as(user), payload: { menu } as object });
const placeOrder = (items: object[], restaurant = kitchen, key: string = randomUUID()) =>
  app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...as(customer), 'idempotency-key': key },
    payload: { restaurant_id: restaurant.id, items, drop: PLACE },
  });
const pay = (orderId: string) =>
  pool.query('INSERT INTO payments (event_id, order_id, amount_paise) VALUES ($1::uuid::text, $1, 100)', [orderId]);
const listOrders = async (user: Actor) => (await app.inject({ url: '/api/orders', headers: as(user) })).json().orders;

test('a restaurant saves its menu, and everyone can see it', async () => {
  expect((await app.inject('/api/restaurants')).json()).toEqual({ restaurants: [] });
  const expected = { id: kitchen.id, name: 'Spice Route', location: PLACE, menu: MENU };
  expect((await saveMenu(MENU)).json()).toEqual(expected);
  expect((await app.inject('/api/restaurants')).json()).toEqual({ restaurants: [expected] });
  expect((await app.inject(`/api/restaurants/${kitchen.id}`)).json()).toEqual(expected);

  await saveMenu([MENU[1]]);
  expect((await app.inject(`/api/restaurants/${kitchen.id}`)).json().menu).toEqual([MENU[1]]);
  await saveMenu([]);
  expect((await app.inject('/api/restaurants')).json()).toEqual({ restaurants: [] });
});

test('test restaurants are not in the list, even with a menu', async () => {
  const actors = await app.inject({ method: 'POST', url: '/api/eval/actors', payload: { restaurants: 1, near: PLACE } });
  const [testRestaurant] = actors.json().restaurants;
  expect((await saveMenu(MENU, testRestaurant)).statusCode).toBe(200);
  expect((await app.inject('/api/restaurants')).json()).toEqual({ restaurants: [] });
  expect((await app.inject(`/api/restaurants/${testRestaurant.id}`)).json()).toMatchObject({ name: null, menu: MENU });
  // As the brief wants it: a test restaurant takes any order.
  expect((await placeOrder([{ name: 'Not on the menu', price: 1, quantity: 1 }], testRestaurant)).statusCode).toBe(201);
});

test('only the restaurant itself can change its menu', async () => {
  expect((await saveMenu(MENU, kitchen, await signUp('restaurant'))).statusCode).toBe(403);
  expect((await saveMenu(MENU, kitchen, customer)).statusCode).toBe(403);
  expect((await app.inject(`/api/restaurants/${kitchen.id}`)).json().menu).toEqual([]);
  expect((await app.inject(`/api/restaurants/${randomUUID()}`)).statusCode).toBe(404);
});

test.each([
  ['two dishes with one name', [MENU[0], MENU[0]]],
  ['a free dish', [{ name: 'Water', price: 0 }]],
  ['a dish without a name', [{ name: ' ', price: 10 }]],
  ['more than 50 dishes', Array.from({ length: 51 }, (_none, index) => ({ name: `Dish ${index}`, price: 10 }))],
  ['half an emoji in a name', [{ name: 'Dosa \ud83c', price: 10 }]],
  ['no list', 'dosa'],
])('a menu with %s gives 400', async (_case, menu) => {
  const response = await saveMenu(menu);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
});

test('saving menus many times at once leaves one complete menu', async () => {
  const menus = Array.from({ length: 20 }, (_none, index) => [{ name: 'Dosa', price: index + 1 }, { name: 'Coffee', price: index + 1 }]);
  const answers = await Promise.all(menus.map((menu) => saveMenu(menu)));
  expect(new Set(answers.map(({ statusCode }) => statusCode))).toEqual(new Set([200]));
  const { menu } = (await app.inject(`/api/restaurants/${kitchen.id}`)).json();
  expect(menus).toContainEqual(menu);
});

test('customers can order only what is on the menu, at its price', async () => {
  await saveMenu(MENU);
  const ordered = await placeOrder([{ ...MENU[0], quantity: 2 }, { ...MENU[1], quantity: 1 }]);
  expect(ordered.statusCode).toBe(201);
  expect(ordered.json().total).toBe(219);
  for (const item of [{ ...MENU[0], price: 1 }, { name: 'Pizza', price: 40 }]) {
    const refused = await placeOrder([{ ...MENU[1], quantity: 1 }, { ...item, quantity: 1 }]);
    expect(refused.statusCode).toBe(422);
    expect(refused.json().error.code).toBe('NOT_ON_MENU');
  }
  expect(await listOrders(customer)).toHaveLength(1);
});

test('a repeated order still gives the first one after the menu has changed', async () => {
  await saveMenu(MENU);
  const items = [{ ...MENU[0], quantity: 1 }];
  const first = await placeOrder(items, kitchen, 'the-same-key');
  await saveMenu([]);
  const again = await placeOrder(items, kitchen, 'the-same-key');
  expect([again.statusCode, again.json().id]).toEqual([201, first.json().id]);
  expect((await placeOrder(items)).statusCode).toBe(422);
});

test('customers and restaurants see only their own orders, the newest first', async () => {
  await saveMenu(MENU);
  const ids: string[] = [];
  for (const dish of MENU) ids.unshift((await placeOrder([{ ...dish, quantity: 1 }])).json().id);
  expect(await listOrders(kitchen)).toEqual([]); // nothing to do before they are paid
  for (const id of ids) await pay(id);
  const read = await app.inject({ url: `/api/orders/${ids[0]}`, headers: as(customer) });
  for (const user of [customer, kitchen]) {
    const orders = await listOrders(user);
    expect(orders.map(({ id }: { id: string }) => id)).toEqual(ids);
    expect(orders[0]).toEqual({ ...read.json(), restaurant: { name: 'Spice Route', location: PLACE } });
  }
  for (const stranger of [await signUp('customer'), await signUp('restaurant'), await signUp('rider')]) {
    expect(await listOrders(stranger)).toEqual([]);
  }
  expect((await app.inject('/api/orders')).statusCode).toBe(401);
});

test('open and finished orders never push each other out of the list', async () => {
  await saveMenu(MENU);
  const placeOrders = (count: number) =>
    Promise.all(Array.from({ length: count }, async () => (await placeOrder([{ ...MENU[1], quantity: 1 }])).json().id as string));
  const finish = async (ids: string[]) => {
    await pool.query("UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)", [ids]);
    await pool.query("INSERT INTO order_events (order_id, status, actor_id) SELECT unnest($1::uuid[]), 'CANCELLED', $2", [ids, kitchen.id]);
  };
  const [cooking] = await placeOrders(1);
  const finished = await placeOrders(55);
  await Promise.all([cooking!, ...finished].map(pay));
  await finish(finished);
  for (const user of [kitchen, customer]) {
    const orders = await listOrders(user);
    expect(orders).toHaveLength(1 + 10);
    expect(orders[0].id).toBe(cooking);
  }

  // The slowest one: placed before all the others, and finished after them.
  const justFinished = cooking;
  const open = await placeOrders(55);
  await Promise.all(open.map(pay));
  await finish([justFinished!]);
  for (const user of [kitchen, customer]) {
    const orders = await listOrders(user);
    expect(orders).toHaveLength(50 + 10);
    expect(orders[50].id).toBe(justFinished);
  }
});

test('a rider sees the orders they are delivering now, and no longer after the delivery', async () => {
  await saveMenu(MENU);
  const rider = await signUp('rider');
  const { id } = (await placeOrder([{ ...MENU[0], quantity: 1 }])).json();
  await pool.query("INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now() + interval '30 seconds')", [id, rider.id]);
  expect(await listOrders(rider)).toEqual([]);
  await pool.query("UPDATE offers SET status = 'ACCEPTED'");
  expect(await listOrders(rider)).toMatchObject([{ id }]);
  await pool.query("UPDATE offers SET status = 'COMPLETED'");
  expect(await listOrders(rider)).toEqual([]);
});
