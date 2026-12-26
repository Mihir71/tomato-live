import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { saveDemoAccounts } from '../src/auth/demo-accounts.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedRedis, unusedTracker } from './unused-connections.ts';

const PASSWORD = 'password-used-only-in-the-tests';
const EMAIL = 'asha@people.test';
const EMAIL_API_KEY = 'an-email-key-for-the-tests';
const KITCHEN = { role: 'restaurant', email: 'spice@people.test', password: PASSWORD, name: 'Spice Route', location: { lat: 12.3, lng: 76.65 } };
const RIDER = { role: 'rider', email: 'ravi@people.test', password: PASSWORD, name: 'Ravi' };
const CUSTOMER = { role: 'customer', email: EMAIL, password: PASSWORD };

type SentEmail = { sender: { email: string }; to: { email: string }[]; subject: string; textContent: string };

let database: TestDatabase;
let pool: pg.Pool;
// One server that can send emails, and one that cannot.
let app: FastifyInstance;
let appWithoutEmail: FastifyInstance;
let sentEmails: SentEmail[];
const logLines: string[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  const startApp = (emailSettings: object) => {
    const settings = { JWT_SECRET: 'a-secret-used-only-in-the-tests-123', WEB_URL: 'https://tomato.test/live/' };
    const started = buildApp(settings, { logger: { level: 'trace', stream: { write: (line: string) => logLines.push(line) } } });
    pool ??= createPool(database.url, started.log);
    const routeSettings = { ...settings, ...emailSettings, EVAL_ENABLED: false, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' };
    registerRoutes(started, routeSettings, pool, unusedRedis, unusedDispatcher, unusedTracker);
    return started;
  };
  app = startApp({ EMAIL_API_KEY, EMAIL_SENDER: 'hello@tomato.test' });
  appWithoutEmail = startApp({});
});

afterAll(async () => {
  await Promise.all([app.close(), appWithoutEmail.close()]);
  await pool.end();
  await database.drop();
});

beforeEach(async () => {
  await pool.query('TRUNCATE users CASCADE');
  logLines.length = 0;
  sentEmails = [];
  vi.stubGlobal('fetch', async (url: string, { headers, body }: { headers: Record<string, string>; body: string }) => {
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(headers['api-key']).toBe(EMAIL_API_KEY);
    sentEmails.push(JSON.parse(body));
    return new Response('{"messageId":"1"}', { status: 201 });
  });
});

afterEach(() => vi.unstubAllGlobals());

const post = (path: string, body: object, copy = app, token = '') =>
  copy.inject({ method: 'POST', url: path, payload: body, headers: token ? { authorization: `Bearer ${token}` } : {} });
const signUp = (body: object, copy = app) => post('/api/auth/signup', body, copy);
const logIn = (email: string, password = PASSWORD, copy = app) => post('/api/auth/login', { email, password }, copy);

// Emails are sent after the answer, so a test has to wait for them.
async function readLink(emailNumber = 1): Promise<{ page: string; token: string }> {
  await expect.poll(() => sentEmails.length).toBe(emailNumber);
  const [, page, token] = /https:\/\/tomato\.test\/live\/#\/(\w+)\/([\w-]{43})\s/.exec(sentEmails.at(-1)!.textContent)!;
  return { page: page!, token: token! };
}

const letTimePass = (interval: string) => pool.query('UPDATE email_links SET sent_at = sent_at - $1::interval', [interval]);

async function adminToken(): Promise<string> {
  await saveDemoAccounts(pool, PASSWORD);
  return (await logIn('admin@tomato.test')).json().token;
}

test('without an email service, a new customer can log in at once', async () => {
  const response = await signUp({ ...CUSTOMER, email: 'Asha@People.TEST' }, appWithoutEmail);
  expect(response.statusCode).toBe(201);
  expect(response.json()).toEqual({ next_step: 'log_in' });
  const login = await logIn(EMAIL, PASSWORD, appWithoutEmail);
  expect(login.json()).toEqual({ token: expect.any(String), user: { id: expect.any(String), role: 'customer' } });
  expect(sentEmails).toEqual([]);
});

test('with an email service, a customer first has to open the link, which works once', async () => {
  expect((await signUp(CUSTOMER)).json()).toEqual({ next_step: 'confirm_email' });
  const { page, token } = await readLink();
  expect(page).toBe('confirm');
  expect(sentEmails[0]).toMatchObject({ sender: { email: 'hello@tomato.test' }, to: [{ email: EMAIL }] });

  const early = await logIn(EMAIL);
  expect(early.statusCode).toBe(403);
  expect(early.json().error.code).toBe('EMAIL_NOT_CONFIRMED');
  expect(early.body).not.toContain('token');

  const answers = await Promise.all([1, 2, 3].map(() => post('/api/auth/confirm-email', { token })));
  expect(answers.map(({ statusCode }) => statusCode).sort()).toEqual([200, 410, 410]);
  expect(answers.find(({ statusCode }) => statusCode === 200)!.json()).toEqual({ next_step: 'log_in' });
  expect((await logIn(EMAIL)).statusCode).toBe(200);
});

test('logging in too early sends a new link, but only one every five minutes, and the old link stops working', async () => {
  await signUp(CUSTOMER);
  const first = await readLink();
  await logIn(EMAIL);
  await letTimePass('4 minutes');
  await logIn(EMAIL);
  await letTimePass('2 minutes');
  await logIn(EMAIL);
  const second = await readLink(2);
  expect((await post('/api/auth/confirm-email', { token: first.token })).statusCode).toBe(410);
  expect((await post('/api/auth/confirm-email', { token: second.token })).statusCode).toBe(200);
});

test('a wrong password never sends an email', async () => {
  await signUp(CUSTOMER);
  await readLink();
  await letTimePass('10 minutes');
  expect((await logIn(EMAIL, 'a-wrong-password')).statusCode).toBe(401);
  await logIn('nobody@people.test');
  expect(sentEmails).toHaveLength(1);
});

test('a confirmation link runs out after a day', async () => {
  await signUp(CUSTOMER);
  const { token } = await readLink();
  await letTimePass('25 hours');
  const response = await post('/api/auth/confirm-email', { token });
  expect(response.statusCode).toBe(410);
  expect(response.json().error.code).toBe('LINK_NOT_VALID');
  expect((await logIn(EMAIL)).statusCode).toBe(403);
});

test.each([KITCHEN, RIDER])('a new $role waits for an admin, and can then log in', async (person) => {
  expect((await signUp(person, appWithoutEmail)).json()).toEqual({ next_step: 'wait_for_approval' });
  const early = await logIn(person.email, PASSWORD, appWithoutEmail);
  expect(early.statusCode).toBe(403);
  expect(early.json().error.code).toBe('WAITING_FOR_APPROVAL');

  const token = await adminToken();
  const list = await app.inject({ url: '/api/admin/accounts', headers: { authorization: `Bearer ${token}` } });
  const { accounts } = list.json();
  expect(accounts).toEqual([{ id: expect.any(String), role: person.role, name: person.name, signed_up_at: expect.stringMatching(/Z$/) }]);
  expect(list.body).not.toContain('people.test');

  for (let time = 0; time < 2; time++) {
    expect((await post(`/api/admin/accounts/${accounts[0].id}/approve`, {}, app, token)).json()).toEqual({ approved: true });
  }
  expect((await logIn(person.email, PASSWORD, appWithoutEmail)).json().user).toEqual({ id: accounts[0].id, role: person.role });
  expect((await app.inject({ url: '/api/admin/accounts', headers: { authorization: `Bearer ${token}` } })).json()).toEqual({ accounts: [] });
});

test('a restaurant needs both, the link and the approval, in any sequence', async () => {
  await signUp(KITCHEN);
  const { token } = await readLink();
  expect((await post('/api/auth/confirm-email', { token })).json()).toEqual({ next_step: 'wait_for_approval' });
  expect((await logIn(KITCHEN.email)).json().error.code).toBe('WAITING_FOR_APPROVAL');

  await signUp(RIDER);
  await pool.query('UPDATE users SET waits_for_approval = false');
  expect((await logIn(RIDER.email)).json().error.code).toBe('EMAIL_NOT_CONFIRMED');
  expect((await logIn(KITCHEN.email)).statusCode).toBe(200);
});

test('only an admin can see and approve accounts, and only accounts that exist', async () => {
  const token = await adminToken();
  const { token: customerToken } = (await logIn('customer@tomato.test')).json();
  const unknown = '00000000-0000-4000-8000-000000000000';
  expect((await app.inject('/api/admin/accounts')).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/admin/accounts', headers: { authorization: `Bearer ${customerToken}` } })).statusCode).toBe(403);
  expect((await post(`/api/admin/accounts/${unknown}/approve`, {}, app, customerToken)).statusCode).toBe(403);
  expect((await post(`/api/admin/accounts/${unknown}/approve`, {}, app, token)).statusCode).toBe(404);
});

test('a new rider and a new restaurant are complete', async () => {
  await signUp(KITCHEN);
  await signUp(RIDER);
  const { rows } = await pool.query(
    `SELECT users.role, users.signed_up, riders.capacity, restaurants.lat, restaurants.lng
     FROM users LEFT JOIN riders USING (id) LEFT JOIN restaurants USING (id) ORDER BY role`,
  );
  expect(rows).toEqual([
    { role: 'restaurant', signed_up: true, capacity: null, ...KITCHEN.location },
    { role: 'rider', signed_up: true, capacity: 2, lat: null, lng: null },
  ]);
});

test.each([
  ['the role admin', { ...CUSTOMER, role: 'admin' }],
  ['no role', { email: EMAIL, password: PASSWORD }],
  ['a password with 7 characters', { ...CUSTOMER, password: '1234567' }],
  ['an endless password', { ...CUSTOMER, password: 'x'.repeat(201) }],
  ['something that is not an email', { ...CUSTOMER, email: 'asha' }],
  ['an endless email', { ...CUSTOMER, email: `${'x'.repeat(5000)}@people.test` }],
  ['a rider without a name', { ...RIDER, name: '  ' }],
  ['a name Postgres cannot store', { ...RIDER, name: 'Ra\0vi' }],
  ['a restaurant without a place', { ...KITCHEN, location: undefined }],
  ['a restaurant outside the world', { ...KITCHEN, location: { lat: 91, lng: 0 } }],
])('signing up with %s gives 400 and creates nothing', async (_case, body) => {
  const response = await signUp(body);
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
  expect((await pool.query('SELECT FROM users')).rowCount).toBe(0);
});

test('nobody can approve themselves while signing up', async () => {
  await signUp({ ...RIDER, waits_for_approval: false, signed_up: false, capacity: 100 }, appWithoutEmail);
  expect((await logIn(RIDER.email, PASSWORD, appWithoutEmail)).json().error.code).toBe('WAITING_FOR_APPROVAL');
});

test('an email that has an account is refused, and its password stays', async () => {
  await saveDemoAccounts(pool, PASSWORD);
  const response = await signUp({ ...CUSTOMER, email: 'ADMIN@tomato.test', password: 'another-password' });
  expect(response.statusCode).toBe(409);
  expect(response.json().error.code).toBe('EMAIL_TAKEN');
  expect((await logIn('admin@tomato.test')).json().user.role).toBe('admin');
  expect(sentEmails).toEqual([]);
});

test('ten sign-ups with one email at the same moment create one complete account', async () => {
  const responses = await Promise.all(Array.from({ length: 10 }, () => signUp(RIDER)));
  expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([201, ...Array(9).fill(409)]);
  const { rows } = await pool.query('SELECT (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM riders) AS riders');
  expect(rows).toEqual([{ users: 1, riders: 1 }]);
});

test('a forgotten password is changed with a link that works once and runs out after an hour', async () => {
  await signUp(CUSTOMER, appWithoutEmail);
  const known = await post('/api/auth/forgot-password', { email: 'ASHA@people.test' });
  const unknown = await post('/api/auth/forgot-password', { email: 'nobody@people.test' });
  expect([known.statusCode, known.json()]).toEqual([202, { accepted: true }]);
  expect([unknown.statusCode, unknown.json()]).toEqual([known.statusCode, known.json()]);
  const { page, token } = await readLink();
  expect(page).toBe('reset');

  // A link that confirms an address must not change a password, and the other way round.
  expect((await post('/api/auth/confirm-email', { token })).statusCode).toBe(410);
  expect((await post('/api/auth/reset-password', { token, password: 'short' })).statusCode).toBe(400);
  expect((await post('/api/auth/reset-password', { token, password: 'the-new-password' })).json()).toEqual({ next_step: 'log_in' });
  expect((await post('/api/auth/reset-password', { token, password: 'one-more-password' })).statusCode).toBe(410);
  expect((await logIn(EMAIL)).statusCode).toBe(401);
  expect((await logIn(EMAIL, 'the-new-password')).statusCode).toBe(200);

  await post('/api/auth/forgot-password', { email: EMAIL });
  const { token: lateToken } = await readLink(2);
  await letTimePass('61 minutes');
  expect((await post('/api/auth/reset-password', { token: lateToken, password: 'a-late-password' })).statusCode).toBe(410);
  expect((await logIn(EMAIL, 'the-new-password')).statusCode).toBe(200);
});

test('a new password also confirms the address, but approves nobody', async () => {
  await signUp(RIDER);
  await readLink();
  await post('/api/auth/forgot-password', { email: RIDER.email });
  const { token } = await readLink(2);
  expect((await post('/api/auth/reset-password', { token, password: 'the-new-password' })).json()).toEqual({ next_step: 'wait_for_approval' });
  expect((await logIn(RIDER.email, 'the-new-password')).json().error.code).toBe('WAITING_FOR_APPROVAL');
});

test('without an email service, a forgotten password gives a clear answer', async () => {
  const response = await post('/api/auth/forgot-password', { email: EMAIL }, appWithoutEmail);
  expect(response.statusCode).toBe(503);
  expect(response.json().error.code).toBe('NO_EMAIL_SERVICE');
});

test('someone who waited for an email can log in when the email service is switched off', async () => {
  await signUp(CUSTOMER);
  expect((await logIn(EMAIL, PASSWORD, appWithoutEmail)).statusCode).toBe(200);
});

test('signing up works while the email service is down, and the log holds nothing private', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ message: `cannot reach ${EMAIL}` }, { status: 500 }));
  expect((await signUp(CUSTOMER)).statusCode).toBe(201);
  await expect.poll(() => logLines.join()).toContain('An email was not sent: The email service answered with status 500');
  await post('/api/auth/forgot-password', { email: EMAIL });
  await post('/api/auth/reset-password', { token: 'a-token-somebody-guessed', password: PASSWORD });
  const { rows } = await pool.query('SELECT password_hash FROM users');
  const everythingLogged = logLines.join();
  for (const secret of [PASSWORD, EMAIL, EMAIL_API_KEY, 'a-token-somebody-guessed', rows[0].password_hash, '#/']) {
    expect(everythingLogged).not.toContain(secret);
  }
});

test('after an email that could not be sent, the next login sends a new link at once', async () => {
  const workingService = globalThis.fetch;
  vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));
  await signUp(CUSTOMER);
  await expect.poll(async () => logLines.join().includes('was not sent')).toBe(true);
  vi.stubGlobal('fetch', workingService);
  await logIn(EMAIL);
  expect((await post('/api/auth/confirm-email', { token: (await readLink()).token })).statusCode).toBe(200);
});

test('test accounts get no emails, because nobody can receive them', async () => {
  await saveDemoAccounts(pool, PASSWORD);
  expect((await post('/api/auth/forgot-password', { email: 'admin@tomato.test' })).statusCode).toBe(202);
  expect((await pool.query('SELECT FROM email_links')).rowCount).toBe(0);
});

test('the database holds only a hash of the link', async () => {
  await signUp(CUSTOMER);
  const { token } = await readLink();
  const { rows } = await pool.query('SELECT * FROM email_links');
  expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
  expect(JSON.stringify(rows)).not.toContain(token);
});
