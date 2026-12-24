import { randomUUID } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken, type Role } from '../src/auth.ts';
import { connectRedis } from '../src/redis.ts';

const REDIS_PORT = 6379;
// Database 1 of the local Redis, so these tests never touch the positions of an app running on this computer.
const REDIS_DATABASE = 1;

const HOME = { lat: 12.9716, lng: 77.5946 };

// The app reaches Redis through a proxy, so a test can cut the connection.
const sockets: Socket[] = [];
let redisIsReachable = true;
const proxy = createServer((client) => {
  if (!redisIsReachable) return client.destroy();
  const upstream = connect(REDIS_PORT, 'localhost');
  client.pipe(upstream).pipe(client);
  for (const socket of [client, upstream]) {
    socket.on('error', () => {});
    sockets.push(socket);
  }
});

let app: FastifyInstance;
let appRedis: Redis;
let redis: Redis;

beforeAll(async () => {
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as AddressInfo;
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  appRedis = await connectRedis(`redis://127.0.0.1:${port}/${REDIS_DATABASE}`, app.log);
  redis = await connectRedis(`redis://localhost:${REDIS_PORT}/${REDIS_DATABASE}`, app.log);
  // This pool has no database: a position that used Postgres would fail.
  const brokenPool = new Pool({ connectionString: 'postgres://localhost:1/none' });
  registerRoutes(app, { EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, brokenPool, appRedis);
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await redis.flushdb();
  redis.disconnect();
  appRedis.disconnect();
  sockets.forEach((socket) => socket.destroy());
  proxy.close();
});

function sendLocation(riderId: string, payload: object, user: { id: string; role: Role } = { id: riderId, role: 'rider' }) {
  const headers = { authorization: `Bearer ${createToken(app, user)}` };
  return app.inject({ method: 'POST', url: `/api/riders/${riderId}/location`, headers, payload });
}

async function savedLocation(riderId: string): Promise<{ lat: number; lng: number } | null> {
  const [position] = await redis.geopos('riders:positions', riderId);
  return position ? { lng: Number(position[0]), lat: Number(position[1]) } : null;
}

// Redis rounds positions by less than a metre.
const closeTo = ({ lat, lng }: typeof HOME) => ({ lat: expect.closeTo(lat, 4), lng: expect.closeTo(lng, 4) });

test('a rider sends a position, and it is saved with the time', async () => {
  const riderId = randomUUID();
  const sentAt = Date.now();
  const response = await sendLocation(riderId, HOME);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ received: true });
  expect(await savedLocation(riderId)).toEqual(closeTo(HOME));
  const lastSeen = Number(await redis.zscore('riders:last_seen', riderId));
  expect(lastSeen).toBeGreaterThanOrEqual(sentAt);
  expect(lastSeen).toBeLessThanOrEqual(Date.now());
});

test('a new position replaces the old one', async () => {
  const riderId = randomUUID();
  const next = { lat: 12.98, lng: 77.61 };
  await sendLocation(riderId, HOME);
  await sendLocation(riderId, next);
  expect(await savedLocation(riderId)).toEqual(closeTo(next));
});

test('a rider may write their own id in capital letters', async () => {
  const riderId = randomUUID();
  const response = await sendLocation(riderId.toUpperCase(), HOME, { id: riderId, role: 'rider' });
  expect(response.statusCode).toBe(200);
  expect(await savedLocation(riderId)).toEqual(closeTo(HOME));
});

test('nobody can send a position for another rider', async () => {
  const riderId = randomUUID();
  const otherUsers: { id: string; role: Role }[] = [
    { id: randomUUID(), role: 'rider' },
    { id: riderId, role: 'customer' },
    { id: riderId, role: 'restaurant' },
    { id: riderId, role: 'admin' },
  ];
  for (const user of otherUsers) {
    const response = await sendLocation(riderId, HOME, user);
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('FORBIDDEN');
  }
  const withoutToken = await app.inject({ method: 'POST', url: `/api/riders/${riderId}/location`, payload: HOME });
  expect(withoutToken.statusCode).toBe(401);
  expect(await savedLocation(riderId)).toBeNull();
});

test.each([
  ['latitude too high', { ...HOME, lat: 91 }],
  ['latitude Redis cannot store', { ...HOME, lat: 85.06 }],
  ['latitude too low', { ...HOME, lat: -85.06 }],
  ['longitude too high', { ...HOME, lng: 180.1 }],
  ['longitude too low', { ...HOME, lng: -180.1 }],
  ['text instead of a number', { ...HOME, lat: '12.97' }],
  ['no longitude', { lat: 12.97 }],
  ['nothing', {}],
])('a wrong position is refused: %s', async (_case, payload) => {
  const riderId = randomUUID();
  const response = await sendLocation(riderId, payload);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
  expect(await savedLocation(riderId)).toBeNull();
});

test('the most extreme positions we allow can be saved', async () => {
  for (const location of [{ lat: 85.05112878, lng: 180 }, { lat: -85.05112878, lng: -180 }]) {
    const riderId = randomUUID();
    expect((await sendLocation(riderId, location)).statusCode).toBe(200);
    expect(await savedLocation(riderId)).not.toBeNull();
  }
});

test('when Redis stays silent, a position gets 503 within a few seconds', async () => {
  sockets.forEach((socket) => socket.pause());
  try {
    const startedAt = Date.now();
    expect((await sendLocation(randomUUID(), HOME)).statusCode).toBe(503);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  } finally {
    sockets.forEach((socket) => socket.resume());
  }
  expect((await sendLocation(randomUUID(), HOME)).statusCode).toBe(200);
});

test('without Redis a position gets 503 and is not kept in memory, and positions work again when Redis is back', async () => {
  const riderId = randomUUID();
  const nextRiderId = randomUUID();
  redisIsReachable = false;
  const connectionLost = new Promise((resolve) => appRedis.once('close', resolve));
  sockets.forEach((socket) => socket.destroy());
  await connectionLost;
  try {
    const response = await sendLocation(riderId, HOME);
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe('LOCATION_UNAVAILABLE');
  } finally {
    redisIsReachable = true;
  }
  await expect.poll(async () => (await sendLocation(nextRiderId, HOME)).statusCode, { timeout: 8_000 }).toBe(200);
  expect(await savedLocation(riderId)).toBeNull();
}, 15_000);
