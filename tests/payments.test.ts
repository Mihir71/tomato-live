import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken } from '../src/auth.ts';
import { createPool, migrate } from '../src/postgres.ts';
import { signWebhook } from '../src/webhook-signature.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';

const SECRET = 'a-webhook-secret-for-the-tests';

const CUSTOMER_ID = randomUUID();
const RESTAURANT_ID = randomUUID();
// Two orders of 241 rupees.
const ORDER_ID = randomUUID();
const OTHER_ORDER_ID = randomUUID();

function paymentEvent(changes: object = {}, data: object = {}): string {
  return JSON.stringify({
    id: 'evt_1',
    type: 'payment.succeeded',
    data: { order_id: ORDER_ID, amount: 241, ...data },
    ...changes,
  });
}

const EVENT = paymentEvent();

let database: TestDatabase;
let pool: pg.Pool;
let app: FastifyInstance;

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  pool = createPool(database.url, app.log);
  registerRoutes(app, { EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: SECRET }, pool);
  app.post('/echo', (request) => request.body);
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE users CASCADE');
  await pool.query("INSERT INTO users (id, role) VALUES ($1, 'customer'), ($2, 'restaurant')", [
    CUSTOMER_ID,
    RESTAURANT_ID,
  ]);
  await pool.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, 12.97, 77.59)', [RESTAURANT_ID]);
  for (const orderId of [ORDER_ID, OTHER_ORDER_ID]) {
    await pool.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, total_paise, drop_lat, drop_lng, idempotency_key, request_hash)
       VALUES ($1, $2, $3, 24100, 12.98, 77.6, $1::uuid::text, 'not used here')`,
      [orderId, CUSTOMER_ID, RESTAURANT_ID],
    );
    await pool.query("INSERT INTO order_items VALUES ($1, 1, 'Paneer Roll', 12050, 2)", [orderId]);
  }
});

async function isPaid(orderId: string): Promise<boolean> {
  const token = createToken(app, { id: CUSTOMER_ID, role: 'customer' });
  const response = await app.inject({ url: `/api/orders/${orderId}`, headers: { authorization: `Bearer ${token}` } });
  return response.json().paid;
}

async function savedPayments(): Promise<object[]> {
  return (await pool.query('SELECT event_id, order_id, amount_paise FROM payments')).rows;
}

function secondsFromNow(seconds: number): string {
  return String(Math.floor(Date.now() / 1000) + seconds);
}

function sign(body: string, sentAt = secondsFromNow(0), secret = SECRET): string {
  return `t=${sentAt},v1=${signWebhook(Buffer.from(body), sentAt, secret)}`;
}

function send(body: string | undefined, signature?: string, contentType = 'application/json') {
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    headers: { 'content-type': contentType, ...(signature !== undefined && { 'x-signature': signature }) },
    payload: body,
  });
}

test('the signature matches one calculated by another program', () => {
  // printf '1700000000.{"id":"evt_1"}' | openssl dgst -sha256 -hmac 'test-secret'
  expect(signWebhook(Buffer.from('{"id":"evt_1"}'), '1700000000', 'test-secret')).toBe('c0b7fea967577b3e73bd69e865e3a4daeb36816fab0de39e128565fa68cbab61');
});

test('a genuine message is accepted', async () => {
  const response = await send(EVENT, sign(EVENT));
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ received: true });
});

test('the exact bytes are checked: unusual spacing and Hindi text are accepted', async () => {
  const spaced = `{ "note":"भुगतान",\n  ${EVENT.slice(1)} `;
  expect((await send(spaced, sign(spaced))).statusCode).toBe(200);
});

const goodSignature = sign(EVENT);
const now = secondsFromNow(0);

test.each([
  ['no signature', EVENT, undefined],
  ['an empty signature', EVENT, ''],
  ['another secret', EVENT, sign(EVENT, now, 'wrong-secret')],
  ['a changed amount', EVENT.replace('241', '1'), goodSignature],
  ['one added space', `${EVENT} `, goodSignature],
  ['a changed time', EVENT, goodSignature.replace(/t=\d+/, `t=${secondsFromNow(60)}`)],
  ['a message from 6 minutes ago', EVENT, sign(EVENT, secondsFromNow(-360))],
  ['a message from 6 minutes in the future', EVENT, sign(EVENT, secondsFromNow(360))],
  ['a time that is not a number', EVENT, sign(EVENT, 'NaN')],
  ['a shortened signature', EVENT, goodSignature.slice(0, -1)],
  ['a signature without its time', EVENT, goodSignature.split(',')[1]],
  ['an unsigned message that is not JSON', 'hello', undefined],
])('%s gives 401', async (_case, body, signature) => {
  const response = await send(body, signature);
  expect(response.statusCode).toBe(401);
  expect(response.json().error.code).toBe('INVALID_SIGNATURE');
});

test('another content type or no body does not get around the signature', async () => {
  expect((await send(EVENT, undefined, 'text/plain')).statusCode).toBe(401);
  expect((await app.inject({ method: 'POST', url: '/api/payments/webhook' })).statusCode).toBe(401);
});

test('a message that is 4 minutes old is still accepted', async () => {
  expect((await send(EVENT, sign(EVENT, secondsFromNow(-240)))).statusCode).toBe(200);
});

test.each([
  ['not JSON', 'hello'],
  ['empty', ''],
  ['not an object', 'null'],
  ['without an order', JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', data: { amount: 241 } })],
  ['with an amount written as text', EVENT.replace('241', '"241"')],
])('a genuine message that is %s gives 400', async (_case, body) => {
  expect((await send(body, sign(body))).statusCode).toBe(400);
});

test('other endpoints still read JSON as before', async () => {
  const response = await app.inject({ method: 'POST', url: '/echo', payload: { hello: 'world' } });
  expect(response.json()).toEqual({ hello: 'world' });
});

test('a payment marks its own order as paid, and no other', async () => {
  expect(await isPaid(ORDER_ID)).toBe(false);
  await send(EVENT, sign(EVENT));
  expect(await isPaid(ORDER_ID)).toBe(true);
  expect(await isPaid(OTHER_ORDER_ID)).toBe(false);
  expect(await savedPayments()).toEqual([{ event_id: 'evt_1', order_id: ORDER_ID, amount_paise: 24100 }]);
});

test('the same event 20 times at once is saved once, and every sender gets 200', async () => {
  const responses = await Promise.all(Array.from({ length: 20 }, () => send(EVENT, sign(EVENT))));
  expect(responses.map((response) => response.statusCode)).toEqual(Array(20).fill(200));
  expect(await savedPayments()).toHaveLength(1);
});

test('an unsigned payment changes nothing', async () => {
  await send(EVENT);
  expect(await savedPayments()).toEqual([]);
});

test.each([1, 240.99, 241.001, 24100, 0, -241])('an amount of %s for an order of 241 gives 422', async (amount) => {
  const event = paymentEvent({}, { amount });
  const response = await send(event, sign(event));
  expect(response.statusCode).toBe(422);
  expect(response.json().error.code).toBe('WRONG_AMOUNT');
  expect(await savedPayments()).toEqual([]);
});

test('an amount with paise is compared exactly', async () => {
  await pool.query('UPDATE orders SET total_paise = 1999 WHERE id = $1', [ORDER_ID]);
  const event = paymentEvent({}, { amount: 19.99 });
  expect((await send(event, sign(event))).statusCode).toBe(200);
  expect(await savedPayments()).toMatchObject([{ amount_paise: 1999 }]);
});

test('a payment for an unknown order gives 404', async () => {
  const event = paymentEvent({}, { order_id: randomUUID() });
  const response = await send(event, sign(event));
  expect(response.statusCode).toBe(404);
  expect(response.json().error.code).toBe('ORDER_NOT_FOUND');
});

test('other events are answered with 200 and change nothing', async () => {
  const event = paymentEvent({ type: 'payment.failed' });
  expect((await send(event, sign(event))).statusCode).toBe(200);
  expect(await savedPayments()).toEqual([]);
});

test('an event id Postgres cannot store gives 400', async () => {
  const event = paymentEvent({ id: 'evt\0' });
  expect((await send(event, sign(event))).statusCode).toBe(400);
});

test('an event can be sent again after the database failed', async () => {
  await pool.query('ALTER TABLE payments ADD CONSTRAINT refuse_all CHECK (false)');
  expect((await send(EVENT, sign(EVENT))).statusCode).toBe(500);
  await pool.query('ALTER TABLE payments DROP CONSTRAINT refuse_all');
  expect((await send(EVENT, sign(EVENT))).statusCode).toBe(200);
  expect(await savedPayments()).toHaveLength(1);
});
