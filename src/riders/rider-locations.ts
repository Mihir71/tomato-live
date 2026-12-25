import type { Redis } from 'ioredis';
import type { Location } from '../shared/location.ts';

// Rider id -> latest position.
const POSITIONS_KEY = 'riders:positions';
// Rider id -> when the rider last sent a position, in milliseconds.
const LAST_SEEN_KEY = 'riders:last_seen';

// Riders send a position every 5 seconds. After this much silence a rider is offline.
const OFFLINE_AFTER_MS = 60_000;

// Both keys always change together, in one multi(). A rider with a position but no time could never go offline.

// Keeps only the latest position. Positions arrive all the time, so they go to Redis and never to Postgres.
export async function saveRiderLocation(redis: Redis, riderId: string, { lat, lng }: Location): Promise<void> {
  await redis
    .multi()
    .geoadd(POSITIONS_KEY, lng, lat, riderId) // Redis wants the longitude first
    .zadd(LAST_SEEN_KEY, Date.now(), riderId)
    .exec();
}

// The ids of all online riders in the radius, nearest first, in a straight line.
// They are only suggestions: Postgres knows who can still take an order.
export async function findNearestRiders(redis: Redis, { lat, lng }: Location, radiusKm: number): Promise<string[]> {
  await removeOfflineRiders(redis);
  const riderIds = await redis.geosearch(POSITIONS_KEY, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC');
  return riderIds as string[]; // ioredis does not say what is in the list
}

// Redis cannot forget one member of a set by itself, so offline riders are removed before each search.
// A rider who comes back at this very moment may be removed too, until their next position 5 seconds later.
async function removeOfflineRiders(redis: Redis): Promise<void> {
  const offlineRiderIds = await redis.zrangebyscore(LAST_SEEN_KEY, '-inf', Date.now() - OFFLINE_AFTER_MS);
  if (offlineRiderIds.length === 0) return;
  await redis
    .multi()
    .zrem(POSITIONS_KEY, ...offlineRiderIds)
    .zrem(LAST_SEEN_KEY, ...offlineRiderIds)
    .exec();
}
