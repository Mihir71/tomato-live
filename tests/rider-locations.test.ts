import { randomUUID } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken, type Role } from '../src/auth/auth.ts';
import { connectRedis } from '../src/shared/redis.ts';
import { findNearestRiders, saveRiderLocation } from '../src/riders/rider-locations.ts';
import { unusedDispatcher, unusedTracker } from './unused-connections.ts';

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
  registerRoutes(app, { EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, brokenPool, appRedis, unusedDispatcher, unusedTracker);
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

// Each test searches around its own restaurant, far from the riders of the other tests.
async function addRider(location: typeof HOME, secondsSilent = 0): Promise<string> {
  const riderId = randomUUID();
  await saveRiderLocation(redis, riderId, location);
  if (secondsSilent > 0) await redis.zadd('riders:last_seen', Date.now() - secondsSilent * 1000, riderId);
  return riderId;
}

test('riders in the radius are found, nearest first', async () => {
  const restaurant = { lat: 28.6, lng: 77.2 };
  // 0.01 degrees of latitude is about 1.1 km.
  const threeKmAway = await addRider({ ...restaurant, lat: 28.627 });
  const atTheDoor = await addRider(restaurant);
  await addRider({ ...restaurant, lat: 28.65 }); // 5.6 km away
  const oneKmAway = await addRider({ ...restaurant, lat: 28.591 });
  expect(await findNearestRiders(redis, restaurant, 5)).toEqual([atTheDoor, oneKmAway, threeKmAway]);
});

test('distance is measured on the ground, not in degrees', async () => {
  const restaurant = { lat: 60, lng: 10 };
  // So far north, a degree of longitude is half as long as a degree of latitude.
  const north = await addRider({ lat: 60.015, lng: 10 }); // 1.7 km
  const east = await addRider({ lat: 60, lng: 10.02 }); // 1.1 km
  expect(await findNearestRiders(redis, restaurant, 5)).toEqual([east, north]);
});

test('a rider silent for 60 seconds is offline and deleted, and comes back with the next position', async () => {
  const restaurant = { lat: 19.07, lng: 72.87 };
  const almostOffline = await addRider(restaurant, 58);
  const offline = await addRider({ ...restaurant, lat: 19.08 }, 60);
  expect(await findNearestRiders(redis, restaurant, 5)).toEqual([almostOffline]);
  expect(await savedLocation(offline)).toBeNull();
  expect(await redis.zscore('riders:last_seen', offline)).toBeNull();

  await sendLocation(offline, { ...restaurant, lat: 19.08 });
  expect(await findNearestRiders(redis, restaurant, 5)).toEqual([almostOffline, offline]);
});

test('a rider who comes back while another app deletes them is not left with a position but no time', async () => {
  const restaurant = { lat: 13.08, lng: 80.27 };
  const riderId = await addRider(restaurant, 60);
  // The other app's delete commands stop just before their last byte. Then the rider comes back, and the delete finishes.
  let heldBack: Buffer[] = [];
  let cameBackDuringDelete = false;
  const slowProxy = createServer((client) => {
    const upstream = connect(REDIS_PORT, 'localhost');
    upstream.pipe(client);
    client.on('close', () => upstream.destroy());
    client.on('data', (chunk) => {
      if (heldBack.length === 0 && !chunk.includes('zrem') && !chunk.includes('multi')) return upstream.write(chunk);
      heldBack.push(chunk);
      if (heldBack.length === 1) setTimeout(() => void finishDelete(upstream), 50); // by then all delete commands are here
    });
  });
  async function finishDelete(upstream: Socket): Promise<void> {
    const commands = Buffer.concat(heldBack);
    upstream.write(commands.subarray(0, -1));
    await sleep(50); // Redis runs every command that is complete
    await saveRiderLocation(redis, riderId, restaurant);
    cameBackDuringDelete = true;
    heldBack = [];
    upstream.write(commands.subarray(-1));
  }
  await new Promise<void>((resolve) => slowProxy.listen(0, '127.0.0.1', resolve));
  const { port } = slowProxy.address() as AddressInfo;
  const otherApp = await connectRedis(`redis://127.0.0.1:${port}/${REDIS_DATABASE}`, app.log);
  try {
    await findNearestRiders(otherApp, restaurant, 5);
  } finally {
    otherApp.disconnect();
    slowProxy.close();
  }
  expect(cameBackDuringDelete).toBe(true);
  const hasPosition = (await savedLocation(riderId)) !== null;
  const hasTime = (await redis.zscore('riders:last_seen', riderId)) !== null;
  expect(hasPosition).toBe(hasTime);
});

test('with no riders near, nobody is found', async () => {
  expect(await findNearestRiders(redis, { lat: 0, lng: 0 }, 5)).toEqual([]);
});

test('every rider in the radius is found, also in a crowd', async () => {
  const restaurant = { lat: 22.57, lng: 88.36 };
  const riderIds = await Promise.all(Array.from({ length: 500 }, () => addRider(restaurant)));
  expect((await findNearestRiders(redis, restaurant, 5)).sort()).toEqual(riderIds.sort());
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
