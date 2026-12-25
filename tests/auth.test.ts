import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createToken, requireRole, type Role } from '../src/auth/auth.ts';

const JWT_SECRET = 'a-secret-used-only-in-the-tests-123';
const SEVEN_DAYS_IN_SECONDS = 7 * 24 * 60 * 60;
const nowInSeconds = Math.floor(Date.now() / 1000);
const RIDER = { sub: 'user-1', role: 'rider', exp: nowInSeconds + 3600 };

let app: FastifyInstance;

beforeAll(async () => {
  app = buildApp({ JWT_SECRET }, { logger: false });
  // Routes that exist only in this test.
  app.get('/test/riders', { onRequest: requireRole('rider') }, (request) => request.user);
  app.get('/test/staff', { onRequest: requireRole('restaurant', 'admin') }, (request) => request.user);
  await app.ready();
});

afterAll(() => app.close());

function get(url: string, authorization?: string) {
  return app.inject({ url, headers: authorization === undefined ? {} : { authorization } });
}

function encode(part: object): string {
  return Buffer.from(JSON.stringify(part)).toString('base64url');
}

// Builds a token by hand, the way an attacker would, without using our own code.
function forgeToken(payload: object, secret = JWT_SECRET, algorithm = 'HS256', hash = 'sha256'): string {
  const content = `${encode({ alg: algorithm, typ: 'JWT' })}.${encode(payload)}`;
  return `${content}.${createHmac(hash, secret).update(content).digest('base64url')}`;
}

test('a token tells the route who is calling and lasts 7 days', async () => {
  const token = createToken(app, { id: 'user-1', role: 'rider' });
  const response = await get('/test/riders', `Bearer ${token}`);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ id: 'user-1', role: 'rider' });

  const { iat, exp } = app.jwt.decode<{ iat: number; exp: number }>(token)!;
  expect(exp - iat).toBe(SEVEN_DAYS_IN_SECONDS);
});

// Without this, the 401 tests below could pass only because the handmade tokens are broken.
test('a correct handmade token is accepted', async () => {
  expect((await get('/test/riders', `Bearer ${forgeToken(RIDER)}`)).statusCode).toBe(200);
});

test.each([
  ['no token', undefined],
  ['no Bearer word', forgeToken(RIDER)],
  ['an empty token', 'Bearer '],
  ['a nonsense token', 'Bearer abc.def.ghi'],
  ['a token signed with another secret', `Bearer ${forgeToken(RIDER, 'another-secret-that-is-long-enough')}`],
  ['a token with another algorithm', `Bearer ${forgeToken(RIDER, JWT_SECRET, 'HS512', 'sha512')}`],
  ['an unsigned token', `Bearer ${encode({ alg: 'none', typ: 'JWT' })}.${encode(RIDER)}.`],
  ['an expired token', `Bearer ${forgeToken({ ...RIDER, exp: nowInSeconds - 1 })}`],
])('%s gives 401 in the standard format', async (_case, authorization) => {
  const response = await get('/test/riders', authorization);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'A valid token is required' } });
});

test('changing the role inside a token gives 401', async () => {
  const [header, , signature] = createToken(app, { id: 'user-1', role: 'customer' }).split('.');
  const response = await get('/test/riders', `Bearer ${header}.${encode(RIDER)}.${signature}`);
  expect(response.statusCode).toBe(401);
});

test.each<[Role, number]>([
  ['restaurant', 200],
  ['admin', 200],
  ['customer', 403],
  ['rider', 403],
])('a route for restaurants and admins answers a %s with %i', async (role, expectedStatus) => {
  const response = await get('/test/staff', `Bearer ${createToken(app, { id: 'user-1', role })}`);
  expect(response.statusCode).toBe(expectedStatus);
  if (expectedStatus === 403) {
    expect(response.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'Your role may not do this' } });
  }
});
