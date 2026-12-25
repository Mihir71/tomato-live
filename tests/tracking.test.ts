import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { dispatchOrder } from '../src/dispatch/dispatch-order.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { connectRedis } from '../src/shared/redis.ts';
import { startTracker } from '../src/tracking/tracker.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher } from './unused-connections.ts';

// Its own Redis database, so test files running at the same time do not see each other's riders.
const REDIS_URL = 'redis://localhost:6379/3';
const RESTAURANT = { lat: 12.97, lng: 77.59 };
const DROP = { lat: 12.99, lng: 77.59 };

type Actor = { id: string; token: string };
type Update = {
  order_id: string;
  status: string;
  rider_id: string | null;
  rider_location: { lat: number; lng: number; seen_at: string } | null;
  eta: { seconds: number; quality: string } | null;
};
type AppCopy = { app: FastifyInstance; url: string; redis: Redis; subscriber: Redis; pool: pg.Pool };

let database: TestDatabase;
// Two copies of the app with the same Postgres and Redis, like during a deployment.
let copy: AppCopy;
let otherCopy: AppCopy;
let customer: Actor;
let restaurant: Actor;
let rider: Actor;

async function startCopy(repeatEveryMs?: number): Promise<AppCopy> {
  const app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const pool = createPool(database.url, app.log);
  const redis = await connectRedis(REDIS_URL, app.log);
  const subscriber = await connectRedis(REDIS_URL, app.log);
  const tracker = await startTracker(pool, redis, subscriber, app.log, repeatEveryMs);
  app.addHook('preClose', async () => tracker.close());
  registerRoutes(
    app,
    { EVAL_ENABLED: true, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' },
    pool,
    redis,
    unusedDispatcher,
    tracker,
  );
  await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`, redis, subscriber, pool };
}

async function stopCopy({ app, redis, pool }: AppCopy): Promise<void> {
  await app.close();
  redis.disconnect();
  await pool.end();
}

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  [copy, otherCopy] = await Promise.all([startCopy(), startCopy()]);
});

afterAll(async () => {
  await Promise.all([stopCopy(copy), stopCopy(otherCopy)]);
  await database.drop();
});

beforeEach(async () => {
  await copy.redis.flushdb();
  await copy.pool.query('TRUNCATE users CASCADE');
  const { json } = await post(copy, '/api/eval/actors', undefined, {
    riders: 1,
    restaurants: 1,
    customers: 1,
    near: RESTAURANT,
    rider_capacity: 2,
  });
  [customer, restaurant, rider] = [json.customers[0], json.restaurants[0], json.riders[0]];
  await copy.pool.query('UPDATE restaurants SET lat = $1, lng = $2', [RESTAURANT.lat, RESTAURANT.lng]);
});

async function post(target: AppCopy, path: string, user?: Actor, body: object = {}, headers: Record<string, string> = {}) {
  const response = await fetch(target.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(user && { authorization: `Bearer ${user.token}` }), ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

async function createOrder(): Promise<string> {
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Dosa', price: 80, quantity: 1 }], drop: DROP };
  const { json } = await post(copy, '/api/orders', customer, body, { 'idempotency-key': randomUUID() });
  await copy.pool.query('INSERT INTO payments (event_id, order_id, amount_paise) VALUES ($1::uuid::text, $1, 8000)', [json.id]);
  return json.id;
}

const setStatus = (orderId: string, status: string, user: Actor, target = copy) =>
  post(target, `/api/orders/${orderId}/status`, user, { status });

const sendPosition = (lat: number, target = copy) =>
  post(target, `/api/riders/${rider.id}/location`, rider, { lat, lng: RESTAURANT.lng });

async function acceptOffer(orderId: string, target = copy): Promise<void> {
  await dispatchOrder(copy.pool, copy.redis, orderId);
  const { rows } = await copy.pool.query('SELECT id FROM offers WHERE order_id = $1', [orderId]);
  expect((await post(target, `/api/riders/${rider.id}/offers/${rows[0].id}/accept`, rider)).status).toBe(200);
}

// An order that the rider has accepted, but not picked up.
async function createAssignedOrder(): Promise<string> {
  const orderId = await createOrder();
  await setStatus(orderId, 'ACCEPTED', restaurant);
  await setStatus(orderId, 'READY', restaurant);
  await sendPosition(12.96);
  await acceptOffer(orderId);
  return orderId;
}

// Not fetch: when a stream is stopped, fetch opens a spare connection, and closing the app would wait for it.
async function follow(orderId: string, user = customer, target = copy) {
  const request = get(`${target.url}/api/orders/${orderId}/track`, {
    agent: false,
    headers: { authorization: `Bearer ${user.token}` },
  });
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  const updates: Update[] = [];
  const stream = { response, updates, ended: false, stop: () => request.destroy() };
  request.on('error', () => {});
  response.on('error', () => {});
  response.on('end', () => (stream.ended = true));
  let text = '';
  response.setEncoding('utf8').on('data', (chunk: string) => {
    const messages = (text + chunk).split('\n\n');
    text = messages.pop()!;
    if (response.statusCode === 200) for (const message of messages) updates.push(JSON.parse(message.replace(/^data: /, '')));
  });
  return stream;
}

test('the customer sees every step of the order, from the first status to the last', async () => {
  const orderId = await createOrder();
  const stream = await follow(orderId);
  expect(stream.response.headers['content-type']).toContain('text/event-stream');
  const latest = () => stream.updates.at(-1);
  await expect.poll(latest).toMatchObject({ order_id: orderId, status: 'PLACED', rider_id: null, rider_location: null });
  expect(latest()?.eta?.quality).toBe('rough');

  await setStatus(orderId, 'ACCEPTED', restaurant);
  await expect.poll(latest).toMatchObject({ status: 'ACCEPTED' });
  await setStatus(orderId, 'READY', restaurant);
  await expect.poll(latest).toMatchObject({ status: 'READY', rider_id: null });

  await sendPosition(12.96);
  await acceptOffer(orderId);
  await expect.poll(latest).toMatchObject({ rider_id: rider.id, rider_location: { lng: expect.closeTo(77.59, 4) } });
  expect(latest()?.eta?.quality).toBe('live');

  await setStatus(orderId, 'PICKED_UP', rider);
  await expect.poll(latest).toMatchObject({ status: 'PICKED_UP' });
  const seconds: number[] = [];
  for (const lat of [12.97, 12.98, 12.99]) {
    await sendPosition(lat);
    await expect.poll(latest).toMatchObject({ rider_location: { lat, lng: RESTAURANT.lng, seen_at: expect.any(String) } });
    seconds.push(latest()!.eta!.seconds);
  }
  expect(seconds[0]).toBeGreaterThan(seconds[1]!);
  expect(seconds[1]).toBeGreaterThan(seconds[2]!);

  await setStatus(orderId, 'DELIVERED', rider);
  await expect.poll(() => stream.ended).toBe(true);
  expect(latest()).toEqual({ order_id: orderId, status: 'DELIVERED', rider_id: rider.id, rider_location: null, eta: null });
});

test('updates reach a customer who is connected to another copy of the app', async () => {
  const orderId = await createAssignedOrder();
  const stream = await follow(orderId, customer, otherCopy);
  await sendPosition(12.965);
  await expect.poll(() => stream.updates.at(-1)?.rider_location?.lat).toBe(12.965);
  await setStatus(orderId, 'PICKED_UP', rider);
  await expect.poll(() => stream.updates.at(-1)?.status).toBe('PICKED_UP');
  stream.stop();
});

test('a client that reconnects gets the full picture first', async () => {
  const orderId = await createAssignedOrder();
  const first = await follow(orderId);
  await expect.poll(() => first.updates.length).toBeGreaterThan(0);
  first.stop();
  await sendPosition(12.968);
  await setStatus(orderId, 'PICKED_UP', rider);
  const second = await follow(orderId);
  await expect.poll(() => second.updates[0]).toMatchObject({
    status: 'PICKED_UP',
    rider_id: rider.id,
    rider_location: { lat: expect.closeTo(12.968, 4) },
    eta: { quality: 'live' },
  });
  second.stop();
});

test('following a finished order gives the final state, then the stream ends', async () => {
  const orderId = await createOrder();
  await setStatus(orderId, 'CANCELLED', customer);
  const stream = await follow(orderId);
  await expect.poll(() => stream.ended).toBe(true);
  expect(stream.updates).toEqual([{ order_id: orderId, status: 'CANCELLED', rider_id: null, rider_location: null, eta: null }]);
});

test('only the people of the order can follow it', async () => {
  const orderId = await createOrder();
  const { json } = await post(copy, '/api/eval/actors', undefined, { riders: 1, restaurants: 1, customers: 1, near: RESTAURANT, rider_capacity: 1 });
  const status = async (id: string, user: Actor) => {
    const { response, stop } = await follow(id, user);
    stop();
    return response.statusCode;
  };
  for (const stranger of [json.customers[0], json.restaurants[0], json.riders[0], rider]) {
    expect(await status(orderId, stranger)).toBe(403);
  }
  expect(await status(orderId, restaurant)).toBe(200);
  expect((await copy.app.inject(`/api/orders/${orderId}/track`)).statusCode).toBe(401);
  expect(await status(randomUUID(), customer)).toBe(404);
  expect(await status('not-an-id', customer)).toBe(400);
});

test('the ETA of a silent rider becomes stale, and comes back to life with the next position', async () => {
  const quickCopy = await startCopy(200);
  try {
    const orderId = await createAssignedOrder();
    await copy.redis.zadd('riders:last_seen', Date.now() - 20_000, rider.id);
    const stream = await follow(orderId, customer, quickCopy);
    await expect.poll(() => stream.updates.at(-1)?.eta?.quality).toBe('stale');
    const staleSeconds = stream.updates.at(-1)!.eta!.seconds;
    // The message is repeated, and the number does not count down without a new position.
    await expect.poll(() => stream.updates.length).toBeGreaterThan(3);
    expect(stream.updates.at(-1)!.eta).toEqual({ seconds: staleSeconds, quality: 'stale' });
    await sendPosition(12.968);
    await expect.poll(() => stream.updates.at(-1)?.eta?.quality).toBe('live');
    stream.stop();
  } finally {
    await stopCopy(quickCopy);
  }
});

test('with a rider whose position is unknown there is no invented ETA', async () => {
  const orderId = await createAssignedOrder();
  await copy.redis.del('riders:positions', 'riders:last_seen');
  const stream = await follow(orderId);
  await expect.poll(() => stream.updates[0]).toMatchObject({ rider_id: rider.id, rider_location: null, eta: null });
  stream.stop();
});

test('an open stream does not use Postgres while no rider is online', async () => {
  const quickCopy = await startCopy(100);
  try {
    const stream = await follow(await createOrder(), customer, quickCopy);
    await expect.poll(() => stream.updates.length).toBeGreaterThan(0);
    let queryCount = 0;
    quickCopy.pool.on('acquire', () => queryCount++);
    await expect.poll(() => stream.updates.length, { timeout: 3_000 }).toBeGreaterThan(5);
    expect(queryCount).toBe(0);
    stream.stop();
  } finally {
    await stopCopy(quickCopy);
  }
});

test('news that was lost while Redis was away is read again', async () => {
  const orderId = await createOrder();
  const stream = await follow(orderId);
  await expect.poll(() => stream.updates.length).toBe(1);
  await copy.pool.query("UPDATE orders SET status = 'ACCEPTED' WHERE id = $1", [orderId]); // nobody announced it
  copy.subscriber.disconnect(true);
  await expect.poll(() => stream.updates.at(-1)?.status, { timeout: 3_000 }).toBe('ACCEPTED');
  // The new connection listens again.
  await setStatus(orderId, 'READY', restaurant, otherCopy);
  await expect.poll(() => stream.updates.at(-1)?.status, { timeout: 3_000 }).toBe('READY');
  stream.stop();
});

test('without Redis a status change still works, and streams of the same copy still see it', async () => {
  const lonelyCopy = await startCopy();
  try {
    const orderId = await createOrder();
    const stream = await follow(orderId, customer, lonelyCopy);
    await expect.poll(() => stream.updates.length).toBe(1);
    lonelyCopy.redis.disconnect();
    lonelyCopy.subscriber.disconnect();
    expect((await setStatus(orderId, 'ACCEPTED', restaurant, lonelyCopy)).status).toBe(200);
    await expect.poll(() => stream.updates.at(-1)?.status).toBe('ACCEPTED');
    stream.stop();
  } finally {
    await stopCopy(lonelyCopy);
  }
});

test('closing the app ends the open streams, so it does not wait for them', async () => {
  const closingCopy = await startCopy();
  const stream = await follow(await createOrder(), customer, closingCopy);
  await expect.poll(() => stream.updates.length).toBe(1);
  closingCopy.app.server.keepAliveTimeout = 1; // like shutDown() does
  const startedAt = Date.now();
  await stopCopy(closingCopy);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  await expect.poll(() => stream.ended).toBe(true);
});

test('a client that does not read cannot fill the memory, and streams are forgotten when clients leave', async () => {
  const app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const subscriber = await connectRedis(REDIS_URL, app.log);
  const tracker = await startTracker(copy.pool, copy.redis, subscriber, app.log);
  try {
    const orderId = await createAssignedOrder();
    const stream = await tracker.watch(orderId);
    for (let round = 0; round < 40; round++) {
      await Promise.all(Array.from({ length: 50 }, () => copy.redis.publish('tracking:positions', JSON.stringify({ riderId: rider.id, ...DROP, seenAt: Date.now() }))));
    }
    await expect.poll(() => stream.writableNeedDrain).toBe(true);
    const bufferedBytes = stream.writableLength + stream.readableLength;
    expect(bufferedBytes).toBeLessThan(300_000); // all messages together would be more than 400,000

    let readCount = 0;
    const countRead = () => readCount++;
    copy.pool.on('acquire', countRead);
    stream.destroy();
    await new Promise((resolve) => stream.once('close', resolve));
    await tracker.orderChanged(orderId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    copy.pool.off('acquire', countRead);
    expect(readCount).toBe(0); // nobody watches, so nobody reads
  } finally {
    tracker.close();
  }
});

test('news that arrives late never replaces newer news', async () => {
  const app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const subscriber = await connectRedis(REDIS_URL, app.log);
  // A pool that can hold back the answer of one query.
  let holdBack: Promise<void> | undefined;
  const slowPool = {
    query: async (...query: [string, unknown[]]) => {
      const waitFor = holdBack;
      holdBack = undefined;
      const result = await copy.pool.query(...query);
      await waitFor;
      return result;
    },
  } as unknown as pg.Pool;
  const tracker = await startTracker(slowPool, copy.redis, subscriber, app.log);
  try {
    const orderId = await createAssignedOrder();
    const stream = await tracker.watch(orderId);
    const updates: Update[] = [];
    stream.on('data', (message) => updates.push(JSON.parse(String(message).replace(/^data: /, ''))));

    // The first read sees READY, but its answer comes after the second read saw PICKED_UP.
    let release = () => {};
    holdBack = new Promise((resolve) => (release = resolve));
    await tracker.orderChanged(orderId);
    await expect.poll(() => holdBack === undefined).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100)); // until the first read has its answer
    await setStatus(orderId, 'PICKED_UP', rider);
    await expect.poll(() => updates.at(-1)?.status).toBe('PICKED_UP');
    release();
    await sendPosition(12.98);
    await expect.poll(() => updates.at(-1)?.rider_location?.lat).toBe(12.98);
    expect(updates.at(-1)?.status).toBe('PICKED_UP');

    const oldPosition = { riderId: rider.id, ...RESTAURANT, seenAt: Date.now() - 5_000 };
    await copy.redis.publish('tracking:positions', JSON.stringify(oldPosition));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(updates.at(-1)?.rider_location?.lat).toBe(12.98);
    stream.destroy();
  } finally {
    tracker.close();
  }
});

test('news that failed once is announced again, also while no rider is online', async () => {
  const quickCopy = await startCopy(200);
  try {
    const orderId = await createOrder();
    const [stream, quickStream] = [await follow(orderId, customer, otherCopy), await follow(orderId, customer, quickCopy)];
    await expect.poll(() => stream.updates.length).toBeGreaterThan(0);

    // The announcement fails, but the other copy never lost its connection.
    const publish = quickCopy.redis.publish.bind(quickCopy.redis);
    quickCopy.redis.publish = () => {
      quickCopy.redis.publish = publish;
      return Promise.reject(new Error('Redis was away for a moment'));
    };
    expect((await setStatus(orderId, 'ACCEPTED', restaurant, quickCopy)).status).toBe(200);
    await expect.poll(() => stream.updates.at(-1)?.status, { timeout: 3_000 }).toBe('ACCEPTED');

    // The announcement arrives, but reading the order fails.
    const query = quickCopy.pool.query.bind(quickCopy.pool);
    quickCopy.pool.query = (() => {
      quickCopy.pool.query = query;
      return Promise.reject(new Error('Postgres was away for a moment'));
    }) as typeof query;
    await setStatus(orderId, 'READY', restaurant);
    await expect.poll(() => quickStream.updates.at(-1)?.status, { timeout: 3_000 }).toBe('READY');
    stream.stop();
    quickStream.stop();
  } finally {
    await stopCopy(quickCopy);
  }
});

test('a HEAD request opens no stream', async () => {
  const response = await copy.app.inject({
    method: 'HEAD',
    url: `/api/orders/${await createOrder()}/track`,
    headers: { authorization: `Bearer ${customer.token}` },
  });
  expect(response.statusCode).toBe(404);
});

test.each([
  ['on the way', false],
  ['delivered', true],
])('a client that has stopped reading does not block closing the app, with an order %s', async (_state, delivered) => {
  const closingCopy = await startCopy();
  const orderId = await createAssignedOrder();
  const { port } = closingCopy.app.server.address() as AddressInfo;
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.pause();
  socket.write(`GET /api/orders/${orderId}/track HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${customer.token}\r\n\r\n`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  for (let round = 0; round < 60; round++) {
    const position = () => JSON.stringify({ riderId: rider.id, ...DROP, seenAt: Date.now() });
    await Promise.all(Array.from({ length: 100 }, () => copy.redis.publish('tracking:positions', position())));
  }
  if (delivered) {
    await setStatus(orderId, 'PICKED_UP', rider);
    await setStatus(orderId, 'DELIVERED', rider);
    await new Promise((resolve) => setTimeout(resolve, 200)); // until the closing copy has heard it
  }
  const startedAt = Date.now();
  await stopCopy(closingCopy);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
  socket.destroy();
});

test('a slow client still gets the final state when more news follows', async () => {
  const app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const subscriber = await connectRedis(REDIS_URL, app.log);
  const tracker = await startTracker(copy.pool, copy.redis, subscriber, app.log, 50);
  try {
    const orderId = await createAssignedOrder();
    const stream = await tracker.watch(orderId); // not read yet
    await setStatus(orderId, 'PICKED_UP', rider);
    await setStatus(orderId, 'DELIVERED', rider);
    await tracker.orderChanged(orderId);
    await expect.poll(() => stream.writableEnded).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200)); // the repeated messages come every 50 ms
    let text = '';
    for await (const chunk of stream) text += chunk;
    expect(text.trim().split('\n\n').at(-1)).toContain('"status":"DELIVERED"');
  } finally {
    tracker.close();
  }
});
