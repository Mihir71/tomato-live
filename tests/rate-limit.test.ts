import { randomUUID } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { createToken, type Role } from '../src/auth/auth.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { countAndGetSecondsToWait } from '../src/shared/rate-limit.ts';
import { connectRedis } from '../src/shared/redis.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

// Its own Redis database, so test files running at the same time do not count each other's requests.
const REDIS_URL = 'redis://localhost:6379/10';

let database: TestDatabase;
let pool: pg.Pool;
let redis: Redis;
// Two copies of the app with the same Redis, like during a deployment, and one whose Redis is down.
let app: FastifyInstance;
let otherCopy: FastifyInstance;
let appWithoutRedis: FastifyInstance;

function startCopy(copyRedis: Redis): FastifyInstance {
  const copy = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const settings = { EVAL_ENABLED: true, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' };
  registerRoutes(copy, settings, pool, copyRedis, unusedDispatcher, unusedTracker);
  return copy;
}

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  const log = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false }).log;
  pool = createPool(database.url, log);
  redis = await connectRedis(REDIS_URL, log);
  app = startCopy(redis);
  otherCopy = startCopy(redis);
  appWithoutRedis = startCopy(unusedRedis);
  await Promise.all([app.ready(), otherCopy.ready(), appWithoutRedis.ready()]);
});

afterAll(async () => {
  await Promise.all([app.close(), otherCopy.close(), appWithoutRedis.close()]);
  await pool.end();
  redis.disconnect();
  await database.drop();
});

beforeEach(async () => {
  await redis.flushdb();
  // The clock stands still 15 seconds after a minute began.
  vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / 60_000) * 60_000 + 15_000 });
});

afterEach(() => {
  vi.useRealTimers();
});

function as(role: Role, id: string = randomUUID()) {
  return { authorization: `Bearer ${createToken(app, { id, role })}` };
}

async function send(copy: FastifyInstance, request: InjectOptions, times: number): Promise<number[]> {
  const responses = await Promise.all(Array.from({ length: times }, () => copy.inject({ method: 'POST', payload: {}, ...request })));
  return responses.map((response) => response.statusCode);
}

test.each<[string, InjectOptions, Role | undefined, number]>([
  ['the list of restaurants', { method: 'GET', url: '/api/restaurants' }, undefined, 60],
  ['one restaurant', { method: 'GET', url: `/api/restaurants/${randomUUID()}` }, undefined, 60],
  ['menus', { method: 'PUT', url: `/api/restaurants/${randomUUID()}/menu`, payload: {} }, 'restaurant', 20],
  ['lists of own orders', { method: 'GET', url: '/api/orders' }, 'rider', 300],
  ['accounts waiting for approval', { method: 'GET', url: '/api/admin/accounts' }, 'admin', 60],
  ['approvals', { method: 'POST', url: `/api/admin/accounts/${randomUUID()}/approve` }, 'admin', 60],
])('%s are limited', async (_name, request, role, limit) => {
  const headers = role && as(role);
  const responses = await Promise.all(Array.from({ length: limit + 3 }, () => app.inject({ ...request, headers })));
  expect(responses.filter(({ statusCode }) => statusCode === 429)).toHaveLength(3);
});

test('reading the list of orders does not use up the new orders of a customer', async () => {
  const headers = as('customer');
  await Promise.all(Array.from({ length: 60 }, () => app.inject({ url: '/api/orders', headers })));
  expect(await send(app, { url: '/api/orders', headers }, 300)).not.toContain(429);
});

// Empty requests are refused with 400, but they are counted like all others.
test.each<[string, string, Role | undefined, number]>([
  ['login', '/api/auth/login', undefined, 10],
  ['sign-ups', '/api/auth/signup', undefined, 10],
  ['confirmed emails', '/api/auth/confirm-email', undefined, 10],
  ['forgotten passwords', '/api/auth/forgot-password', undefined, 10],
  ['new passwords', '/api/auth/reset-password', undefined, 10],
  ['test users', '/api/eval/actors', undefined, 30],
  ['new orders', '/api/orders', 'customer', 300],
  ['positions', `/api/riders/${randomUUID()}/location`, 'rider', 120],
  ['questions', '/api/support/ask', 'customer', 20],
])('%s: the limit is shared by two copies of the app, and ends with the minute', async (_name, url, role, limit) => {
  const request = { url, headers: role ? as(role) : {} };
  expect(await send(app, request, limit / 2)).not.toContain(429);
  expect(await send(otherCopy, request, limit / 2)).not.toContain(429);

  const refused = await app.inject({ method: 'POST', payload: {}, ...request });
  expect(refused.statusCode).toBe(429);
  expect(refused.headers['retry-after']).toBe('45');
  expect(refused.json()).toEqual({
    error: { code: 'TOO_MANY_REQUESTS', message: 'Too many requests, try again in 45 seconds' },
  });

  vi.setSystemTime(Date.now() + 45_000);
  expect(await send(app, request, 1)).toEqual([400]);
});

test('users are counted separately, and so are different requests of one user', async () => {
  const customer = as('customer');
  await send(app, { url: '/api/orders', headers: customer }, 20);
  expect(await send(app, { url: '/api/support/ask', headers: customer }, 20)).not.toContain(429);
  expect(await send(app, { url: '/api/support/ask', headers: customer }, 1)).toEqual([429]);
  expect(await send(app, { url: '/api/support/ask', headers: as('customer') }, 1)).toEqual([400]);
});

test('logins are counted by the address from Cloudflare, not by one the caller can make up', async () => {
  const from = (address: string) => ({ url: '/api/auth/login', headers: { 'cf-connecting-ip': address } });
  await send(app, from('203.0.113.1'), 10);
  expect(await send(app, from('203.0.113.1'), 1)).toEqual([429]);
  expect(await send(app, from('2001:db8::1'), 1)).toEqual([400]);

  // Without Cloudflare, the connection's own address counts.
  for (let attempt = 0; attempt < 10; attempt++) {
    await send(app, { url: '/api/auth/login', headers: { 'x-forwarded-for': `203.0.113.${attempt}` } }, 1);
  }
  expect(await send(app, { url: '/api/auth/login' }, 1)).toEqual([429]);
});

test('without Redis, nobody is refused', async () => {
  expect(new Set(await send(appWithoutRedis, { url: '/api/orders', headers: as('customer') }, 310))).toEqual(new Set([400]));
});

test('a request without a valid token is refused before it is counted', async () => {
  expect(await send(app, { url: '/api/orders' }, 1)).toEqual([401]);
  expect(await redis.dbsize()).toBe(0);
});

test('the counters disappear by themselves', async () => {
  expect(await countAndGetSecondsToWait(redis, 'test', 1)).toBe(0);
  expect(await countAndGetSecondsToWait(redis, 'test', 1)).toBe(45);
  const [key] = await redis.keys('*');
  expect(await redis.ttl(key!)).toBeGreaterThan(0);
});

test('a silent Redis holds up each count for only half a second', async () => {
  const silentRedis = { multi: () => ({ incr: () => ({ expire: () => ({ exec: () => new Promise(() => {}) }) }) }) };
  const startedAt = performance.now();
  expect(await countAndGetSecondsToWait(silentRedis as unknown as Redis, 'test', 1)).toBe(0);
  expect(performance.now() - startedAt).toBeLessThan(1_500);
});
