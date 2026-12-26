import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
import { requireRole } from '../src/auth/auth.ts';
import { AppError, errorResponseSchema } from '../src/shared/errors.ts';

let app: FastifyInstance;

beforeEach(() => {
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  // Routes that exist only in this test, to trigger each kind of error.
  app.withTypeProvider<ZodTypeProvider>().post(
    '/test/validated',
    { schema: { body: z.object({ location: z.object({ lat: z.number() }) }) } },
    () => 'ok',
  );
  app.get('/test/app-error', () => {
    throw new AppError(409, 'ILLEGAL_TRANSITION', 'Not allowed');
  });
  app.get('/test/orders/:id', () => 'ok');
  app.get('/test/crash', () => {
    throw new Error('secret database detail');
  });
});

afterEach(() => app.close());

test('/health says the app is running', async () => {
  const response = await app.inject('/health');
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: 'ok' });
});

test('/docs shows the page and describes /health', async () => {
  expect((await app.inject('/docs')).statusCode).toBe(200);
  const description = (await app.inject('/docs/json')).json();
  expect(description.paths).toHaveProperty('/health');
  // The Authorize button.
  expect(description.components.securitySchemes.token.scheme).toBe('bearer');
});

test('an unknown route gives 404 without repeating the query string', async () => {
  const response = await app.inject('/nope?token=private');
  expect(response.statusCode).toBe(404);
  expect(response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'No route for GET /nope' } });
});

test('invalid input gives 400 and names the field', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/test/validated',
    payload: { location: { lat: 'north' } },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json().error.code).toBe('VALIDATION_ERROR');
  expect(response.json().error.details[0].field).toBe('location.lat');
});

test('broken JSON gives 400 in the standard format', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/test/validated',
    headers: { 'content-type': 'application/json' },
    payload: '{broken',
  });
  expect(response.statusCode).toBe(400);
  expect(errorResponseSchema.parse(response.json()).error.code).toBe('BAD_REQUEST');
});

test('an address that cannot be read gives an error in the standard format', async () => {
  const unreadable = await app.inject('/api/%zz?token=private');
  expect(unreadable.statusCode).toBe(400);
  expect(errorResponseSchema.parse(unreadable.json()).error.code).toBe('BAD_REQUEST');
  expect(unreadable.body).not.toContain('private');

  const tooLong = await app.inject(`/test/orders/${'1'.repeat(200)}`);
  expect(tooLong.statusCode).toBe(414);
  expect(errorResponseSchema.parse(tooLong.json()).error.code).toBe('BAD_REQUEST');
});

test('our own errors keep their status and code', async () => {
  const response = await app.inject('/test/app-error');
  expect(response.statusCode).toBe(409);
  expect(response.json()).toEqual({ error: { code: 'ILLEGAL_TRANSITION', message: 'Not allowed' } });
});

test('an unexpected crash gives 500 and hides the reason', async () => {
  const response = await app.inject('/test/crash');
  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
});

test('without WEB_URL there is no first page, and no other page may call the API', async () => {
  expect((await app.inject('/')).statusCode).toBe(404);
  const response = await app.inject({ url: '/health', headers: { origin: 'https://tomato.test' } });
  expect(response.headers).not.toHaveProperty('access-control-allow-origin');
});

test('with WEB_URL, / leads to the web page, and only that page may call the API', async () => {
  const webApp = buildApp(
    { JWT_SECRET: 'a-secret-used-only-in-the-tests-123', WEB_URL: 'https://tomato.test/live/' },
    { logger: false },
  );
  try {
    webApp.get('/test/private', { onRequest: requireRole('rider') }, () => 'ok');

    const firstPage = await webApp.inject('/');
    expect(firstPage.statusCode).toBe(302);
    expect(firstPage.headers.location).toBe('https://tomato.test/live/');

    // Before a request with a token, a browser first asks for permission, without the token.
    const permission = await webApp.inject({
      method: 'OPTIONS',
      url: '/test/private',
      headers: {
        origin: 'https://tomato.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,idempotency-key,x-signature',
      },
    });
    expect(permission.statusCode).toBe(204);
    expect(permission.headers['access-control-allow-methods']).toBe('GET, POST, PUT');
    expect(permission.headers['access-control-allow-headers']).toBe('authorization,idempotency-key,x-signature');

    // The page must be able to read errors too.
    const refused = await webApp.inject({ url: '/test/private', headers: { origin: 'https://tomato.test' } });
    expect(refused.statusCode).toBe(401);
    expect(refused.headers['access-control-allow-origin']).toBe('https://tomato.test');

    // Browsers compare this with the address of the page that asked, so another page is refused.
    const stranger = await webApp.inject({ url: '/health', headers: { origin: 'https://stranger.test' } });
    expect(stranger.headers['access-control-allow-origin']).toBe('https://tomato.test');
  } finally {
    await webApp.close();
  }
});
