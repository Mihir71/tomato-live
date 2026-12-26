import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { AppError } from './errors.ts';

const WINDOW_SECONDS = 60;
// Counting must not hold up an order when Redis is silent. Much shorter would be wrong too: on a busy server
// a normal answer can be this late, and the limits are needed most just then.
const MAX_WAIT_MS = 500;

// Counts one more use in this minute. Returns 0 if it is allowed, or how many seconds to wait.
// The count is in Redis, so all copies of the app share it.
export async function countAndGetSecondsToWait(redis: Redis, counterName: string, maxPerMinute: number): Promise<number> {
  const now = Date.now() / 1000;
  const minute = Math.floor(now / WINDOW_SECONDS);
  const key = `limit:${counterName}:${minute}`;
  try {
    // Every minute has its own key, which disappears by itself.
    const counting = redis.multi().incr(key).expire(key, WINDOW_SECONDS).exec();
    const results = await Promise.race([counting, sleep(MAX_WAIT_MS, null, { ref: false })]);
    const uses = Number(results?.[0]?.[1] ?? 0);
    return uses > maxPerMinute ? Math.ceil((minute + 1) * WINDOW_SECONDS - now) : 0;
  } catch {
    // Without Redis nobody is refused. Orders matter more than limits, and the connection logs its own problems.
    return 0;
  }
}

// Both are used as a route's onRequest hook, so a refused request costs almost nothing.
// Put this one after requireRole, which finds out who the user is.
export function limitPerUser(redis: Redis, maxPerMinute: number) {
  return (request: FastifyRequest, reply: FastifyReply) =>
    refuseTooMany(redis, request, reply, request.user.id, maxPerMinute);
}

export function limitPerAddress(redis: Redis, maxPerMinute: number) {
  return (request: FastifyRequest, reply: FastifyReply) =>
    refuseTooMany(redis, request, reply, readAddress(request), maxPerMinute);
}

async function refuseTooMany(
  redis: Redis,
  request: FastifyRequest,
  reply: FastifyReply,
  caller: string,
  maxPerMinute: number,
): Promise<void> {
  const counterName = `${request.method} ${request.routeOptions.url}:${caller}`;
  const secondsToWait = await countAndGetSecondsToWait(redis, counterName, maxPerMinute);
  if (secondsToWait === 0) return;
  reply.header('retry-after', secondsToWait);
  throw new AppError(429, 'TOO_MANY_REQUESTS', `Too many requests, try again in ${secondsToWait} seconds`);
}

// On Render, every request comes through Cloudflare, which writes the caller's address in this header.
// Do not use x-forwarded-for instead: callers can put false addresses in it.
function readAddress(request: FastifyRequest): string {
  return String(request.headers['cf-connecting-ip'] ?? request.ip);
}
