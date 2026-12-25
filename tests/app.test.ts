import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.ts';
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
