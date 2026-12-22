import type { FastifyBaseLogger } from 'fastify';
import { Redis } from 'ioredis';

// Redis normally answers in milliseconds, so 10 seconds of silence means the connection is dead.
const SILENCE_LIMIT_MS = 10_000;

// Fails if Redis cannot be reached at startup. After that, it reconnects by itself.
// Do not use this connection for commands that wait on purpose, such as a queue worker's:
// the silence limit would cut them off.
export async function connectRedis(
  redisUrl: string,
  log: FastifyBaseLogger,
  silenceLimitMs = SILENCE_LIMIT_MS,
): Promise<Redis> {
  const redis = new Redis(redisUrl, { lazyConnect: true, socketTimeout: silenceLimitMs });
  redis.on('error', (error) => log.warn(error, 'Redis connection problem'));
  try {
    await redis.connect();
    return redis;
  } catch (error) {
    redis.disconnect(); // stop retrying in the background
    throw error;
  }
}
