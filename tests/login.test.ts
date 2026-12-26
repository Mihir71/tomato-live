import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { requireRole, type Role } from '../src/auth/auth.ts';
import { saveDemoAccounts } from '../src/auth/demo-accounts.ts';
import { hashPassword } from '../src/auth/passwords.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

const PASSWORD = 'password-used-only-in-the-tests';
const WRONG_LOGIN = { error: { code: 'INVALID_LOGIN', message: 'Wrong email or password' } };

let database: TestDatabase;
let app: FastifyInstance;
let pool: pg.Pool;
const logLines: string[] = [];

// Creating a database is slow, so these tests share one.
beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  // Logs everything, including each request, to check that no password gets into the log.
  app = buildApp(
    { JWT_SECRET: 'a-secret-used-only-in-the-tests-123' },
    { logger: { level: 'trace', stream: { write: (line: string) => logLines.push(line) } } },
  );
  pool = createPool(database.url, app.log);
  registerRoutes(app, { EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' }, pool, unusedRedis, unusedDispatcher, unusedTracker);
  // Routes that exist only in this test, to check the tokens.
  for (const role of ['customer', 'restaurant', 'rider', 'admin'] as const) {
    app.get(`/test/${role}`, { onRequest: requireRole(role) }, (request) => request.user);
  }
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await database.drop();
});

// Every test starts with fresh accounts.
beforeEach(async () => {
  await pool.query('TRUNCATE users CASCADE');
  await saveDemoAccounts(pool, PASSWORD);
});

function login(body: object) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: body });
}

test.each<Role>(['customer', 'restaurant', 'rider', 'admin'])('the %s test account gets a working token', async (role) => {
  const response = await login({ email: `${role}@tomato.test`, password: PASSWORD });
  expect(response.statusCode).toBe(200);
  const { token, user } = response.json();
  expect(user).toEqual({ id: expect.any(String), role });

  const whoAmI = await app.inject({ url: `/test/${role}`, headers: { authorization: `Bearer ${token}` } });
  expect(whoAmI.json()).toEqual(user);
});

test('capital letters in the email make no difference', async () => {
  expect((await login({ email: 'Rider@Tomato.TEST', password: PASSWORD })).statusCode).toBe(200);
});

test.each([
  ['a wrong password', { email: 'rider@tomato.test', password: 'wrong' }],
  ['a password with different capitals', { email: 'rider@tomato.test', password: PASSWORD.toUpperCase() }],
  ['an unknown email', { email: 'nobody@tomato.test', password: PASSWORD }],
])('%s gives the same 401', async (_case, body) => {
  const response = await login(body);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual(WRONG_LOGIN);
});

test('an unknown email does the same slow hashing work as a real one', async () => {
  const measure = async (work: () => Promise<unknown>) => {
    const startedAt = performance.now();
    await work();
    return performance.now() - startedAt;
  };
  const hashingTimes = [];
  for (let round = 0; round < 3; round += 1) hashingTimes.push(await measure(() => hashPassword(PASSWORD)));
  const loginTime = await measure(() => login({ email: 'nobody@tomato.test', password: PASSWORD }));
  // Without the hashing, the answer comes many times faster than this.
  expect(loginTime).toBeGreaterThan(Math.min(...hashingTimes) / 3);
});

test('a very long password works', async () => {
  const longPassword = 'x'.repeat(1000);
  await saveDemoAccounts(pool, longPassword);
  expect((await login({ email: 'rider@tomato.test', password: longPassword })).statusCode).toBe(200);
});

test.each([
  ['no password', { email: 'rider@tomato.test' }],
  ['an empty password', { email: 'rider@tomato.test', password: '' }],
  ['something that is not an email', { email: 'rider', password: PASSWORD }],
])('%s gives 400', async (_case, body) => {
  const response = await login(body);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
});

test('the database holds only a hash, and answers and logs hold neither password nor hash', async () => {
  const { rows } = await pool.query('SELECT password_hash FROM users');
  const hash = rows[0].password_hash;
  expect(hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);

  const right = await login({ email: 'rider@tomato.test', password: PASSWORD });
  const wrong = await login({ email: 'rider@tomato.test', password: 'wrong-password' });
  const everythingVisible = [right.body, wrong.body, ...logLines].join();
  expect(logLines).not.toHaveLength(0);
  for (const secret of [PASSWORD, 'wrong-password', hash]) expect(everythingVisible).not.toContain(secret);
});

test('starting again adds no accounts, and a new password replaces the old one', async () => {
  const readAccounts = async () => (await pool.query('SELECT id, email, role FROM users ORDER BY email')).rows;
  const before = await readAccounts();
  await Promise.all([saveDemoAccounts(pool, 'the-new-password'), saveDemoAccounts(pool, 'the-new-password')]);
  expect(await readAccounts()).toEqual(before);
  expect(before).toHaveLength(6);

  expect((await login({ email: 'rider@tomato.test', password: PASSWORD })).statusCode).toBe(401);
  expect((await login({ email: 'rider@tomato.test', password: 'the-new-password' })).statusCode).toBe(200);
});

test('the test rider and restaurant can be used for orders', async () => {
  const { rows: riders } = await pool.query('SELECT email, capacity, signed_up FROM riders JOIN users USING (id) ORDER BY email');
  expect(riders).toEqual([
    { email: 'rider@tomato.test', capacity: 2, signed_up: false },
    { email: 'scooter@tomato.test', capacity: 2, signed_up: true },
  ]);
  const { rows: restaurants } = await pool.query('SELECT email, signed_up FROM restaurants JOIN users USING (id) ORDER BY email');
  expect(restaurants).toEqual([
    { email: 'kitchen@tomato.test', signed_up: true },
    { email: 'restaurant@tomato.test', signed_up: false },
  ]);
});

test('starting again repairs the menu of the kitchen, because everyone knows its password', async () => {
  const readMenu = async () => (await pool.query("SELECT menu FROM restaurants WHERE menu <> '[]'")).rows[0].menu;
  const menu = await readMenu();
  expect(menu.length).toBeGreaterThan(0);
  await pool.query("UPDATE restaurants SET menu = '[{\"name\":\"nonsense\",\"price_paise\":1}]' WHERE menu <> '[]'");
  await saveDemoAccounts(pool, PASSWORD);
  expect(await readMenu()).toEqual(menu);
});
