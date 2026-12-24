import type { FastifyInstance } from 'fastify';
import { beforeEach, expect, test, vi } from 'vitest';
import { buildApp } from '../src/app.ts';
import { shutDown } from '../src/shutdown.ts';

// The tests must keep running, so exiting is only recorded.
const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

let app: FastifyInstance;
let finishRequest: () => void;
let answer: Promise<Response>;

// Starts a request that stays unfinished until the test calls finishRequest.
beforeEach(async () => {
  exit.mockClear();
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  const requestStarted = new Promise<void>((started) => {
    app.get('/slow', async () => {
      started();
      await new Promise<void>((finish) => (finishRequest = finish));
      return { answer: 'done' };
    });
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  answer = fetch(`${url}/slow`);
  await requestStarted;
});

test('a running request is finished before the app stops', async () => {
  const stopping = shutDown(app);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(exit).not.toHaveBeenCalled();

  finishRequest();
  expect(await (await answer).json()).toEqual({ answer: 'done' });
  await stopping;
  expect(exit.mock.calls).toEqual([[0]]);
});

test('the app still stops when a request never finishes', async () => {
  const stopping = shutDown(app, 200);
  await vi.waitUntil(() => exit.mock.calls.length > 0);
  expect(exit.mock.calls).toEqual([[1]]);

  // The real app is gone by now. The test has to clean up by itself.
  finishRequest();
  await answer;
  await stopping;
});
