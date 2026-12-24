import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { paymentRoutes } from '../src/payment-routes.ts';
import { signWebhook } from '../src/webhook-signature.ts';

const SECRET = 'a-webhook-secret-for-the-tests';

const EVENT = JSON.stringify({
  id: 'evt_1',
  type: 'payment.succeeded',
  data: { order_id: randomUUID(), amount: 241 },
});

let app: FastifyInstance;

beforeAll(() => {
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  app.register(paymentRoutes, { webhookSecret: SECRET });
});

afterAll(() => app.close());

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
  const otherApp = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  otherApp.register(paymentRoutes, { webhookSecret: SECRET });
  otherApp.post('/echo', (request) => request.body);
  const response = await otherApp.inject({ method: 'POST', url: '/echo', payload: { hello: 'world' } });
  expect(response.json()).toEqual({ hello: 'world' });
  await otherApp.close();
});
