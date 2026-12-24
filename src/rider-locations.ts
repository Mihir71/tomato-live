import type { Redis } from 'ioredis';
import type { Location } from './location.ts';

// Rider id -> latest position.
const POSITIONS_KEY = 'riders:positions';
// Rider id -> when the rider last sent a position, in milliseconds.
const LAST_SEEN_KEY = 'riders:last_seen';

// Keeps only the latest position. Positions arrive all the time, so they go to Redis and never to Postgres.
export async function saveRiderLocation(redis: Redis, riderId: string, { lat, lng }: Location): Promise<void> {
  await Promise.all([
    redis.geoadd(POSITIONS_KEY, lng, lat, riderId), // Redis wants the longitude first
    redis.zadd(LAST_SEEN_KEY, Date.now(), riderId),
  ]);
}
