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
  // Both questions go in one trip. The search still finds offline riders, so they are taken out here.
  const [offlineRiderIds, riderIds] = await Promise.all([
    redis.zrangebyscore(LAST_SEEN_KEY, '-inf', Date.now() - OFFLINE_AFTER_MS),
    redis.geosearch(POSITIONS_KEY, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC'),
  ]);
  if (offlineRiderIds.length === 0) return riderIds as string[]; // ioredis does not say what is in the list
  await removeRiders(redis, offlineRiderIds);
  const offline = new Set(offlineRiderIds);
  return (riderIds as string[]).filter((riderId) => !offline.has(riderId));
}

export async function isAnyRiderOnline(redis: Redis): Promise<boolean> {
  return (await redis.zcount(LAST_SEEN_KEY, Date.now() - OFFLINE_AFTER_MS, '+inf')) > 0;
}

// Redis cannot forget one member of a set by itself, so offline riders are removed whenever a search meets them.
// A rider who comes back at this very moment may be removed too, until their next position 5 seconds later.
async function removeRiders(redis: Redis, offlineRiderIds: string[]): Promise<void> {
  await redis
    .multi()
    .zrem(POSITIONS_KEY, ...offlineRiderIds)
    .zrem(LAST_SEEN_KEY, ...offlineRiderIds)
    .exec();
}
