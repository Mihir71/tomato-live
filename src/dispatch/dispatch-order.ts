import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { findNearestRiders } from '../riders/rider-locations.ts';
import { expireOffer, makeOffer, SECONDS_TO_ACCEPT } from './offers.ts';
import { findRidersOnRoute } from './shared-route.ts';

// Nearest riders are asked first, so a wide radius does not send anyone far away without need.
const SEARCH_RADIUS_KM = 10;
// A rider this close to the restaurant may collect a second order on the same route, even if someone else is nearer.
const SECOND_ORDER_RADIUS_KM = 2;
// How soon to look again when no rider is free. A place that becomes free wakes the oldest orders sooner.
const RETRY_MS = 10_000;

type WaitingOrder = {
  restaurant_lat: number;
  restaurant_lng: number;
  drop_lat: number;
  drop_lng: number;
  offer_id: string | null;
  offer_ms_left: number | null;
};

// Does the next step for an order that needs a rider: offer it, wait for an answer, or move on to the next rider.
// Returns after how many milliseconds to call this again, or null when the order needs nothing more.
// It reads everything from Postgres, so calling it too often, too late or twice at once does no harm.
export async function dispatchOrder(pool: Pool, redis: Redis, orderId: string): Promise<number | null> {
  const order = await readWaitingOrder(pool, orderId);
  if (!order) return null;
  if (order.offer_id !== null) {
    if (order.offer_ms_left! > 0) return order.offer_ms_left;
    await expireOffer(pool, orderId, order.offer_id);
  }

  const restaurant = { lat: order.restaurant_lat, lng: order.restaurant_lng };
  const [nearbyRiderIds, closeRiderIds] = await Promise.all([
    findNearestRiders(redis, restaurant, SEARCH_RADIUS_KM),
    findNearestRiders(redis, restaurant, SECOND_ORDER_RADIUS_KM),
  ]);
  if (nearbyRiderIds.length === 0) return RETRY_MS;

  const trip = { restaurant, drop: { lat: order.drop_lat, lng: order.drop_lng } };
  const ridersOnRoute = await findRidersOnRoute(pool, trip, closeRiderIds, nearbyRiderIds, SEARCH_RADIUS_KM);
  // A rider may be in this list twice. Only the first time matters.
  const offered = await makeOffer(pool, orderId, [...ridersOnRoute, ...nearbyRiderIds]);
  return offered ? SECONDS_TO_ACCEPT * 1000 : RETRY_MS;
}

async function readWaitingOrder(pool: Pool, orderId: string): Promise<WaitingOrder | undefined> {
  const { rows } = await pool.query<WaitingOrder>(
    `SELECT restaurants.lat AS restaurant_lat, restaurants.lng AS restaurant_lng,
            orders.drop_lat, orders.drop_lng, offers.id AS offer_id,
            ceil(extract(epoch FROM offers.expires_at - clock_timestamp()) * 1000)::float8 AS offer_ms_left
     FROM orders
     JOIN restaurants ON restaurants.id = orders.restaurant_id
     LEFT JOIN offers ON offers.order_id = orders.id AND offers.status = 'PENDING'
     WHERE orders.id = $1 AND orders.status = 'READY' AND orders.rider_id IS NULL`,
    [orderId],
  );
  return rows[0];
}
