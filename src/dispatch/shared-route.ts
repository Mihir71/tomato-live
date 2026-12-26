import type { Pool } from 'pg';
import { distanceKm, type Location } from '../shared/location.ts';

// How much longer the ride with two orders may be than the longer ride alone, in a straight line. Our own estimates.
const MAX_DETOUR_KM = 1;
const MAX_DETOUR_IN_SURGE_KM = 3;

export type Trip = { restaurant: Location; drop: Location };

type RouteSearch = {
  trip: Trip;
  // These may get a second order.
  closeRiderIds: string[];
  // All riders within areaKm, where we look for a surge.
  nearbyRiderIds: string[];
  areaKm: number;
  // Restaurants who signed up and test restaurants have their own riders, so each has its own surge.
  signedUp: boolean;
};

// Riders who are about to pick up one other order that fits on the same route, the shortest detour first.
// That other order is accepted, or it is offered to them and they can still accept it.
// Like the search by distance, this only suggests riders: make_offer still checks for a free place.
export async function findRidersOnRoute(pool: Pool, search: RouteSearch): Promise<string[]> {
  const { trip, closeRiderIds } = search;
  if (closeRiderIds.length === 0) return [];
  // unnest and not ANY: with thousands of close riders, Postgres could compare every offer with the whole list.
  const { rows } = await pool.query<{
    rider_id: string;
    restaurant_lat: number;
    restaurant_lng: number;
    drop_lat: number;
    drop_lng: number;
  }>(
    `SELECT riders.id AS rider_id, restaurants.lat AS restaurant_lat, restaurants.lng AS restaurant_lng,
            orders.drop_lat, orders.drop_lng
     FROM unnest($1::uuid[]) AS close_rider (id)
     JOIN riders ON riders.id = close_rider.id
     JOIN offers ON offers.rider_id = riders.id AND offers.status IN ('PENDING', 'ACCEPTED')
     JOIN orders ON orders.id = offers.order_id AND orders.status = 'READY'
     JOIN restaurants ON restaurants.id = orders.restaurant_id
     WHERE riders.load = 1 AND riders.capacity > 1
       AND (offers.status = 'ACCEPTED' OR offers.expires_at > clock_timestamp())`,
    [closeRiderIds],
  );

  const ridersOnRoute = rows
    .map((row) => ({
      riderId: row.rider_id,
      detour: detourKm(trip, {
        restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
        drop: { lat: row.drop_lat, lng: row.drop_lng },
      }),
    }))
    .filter(({ detour }) => detour <= MAX_DETOUR_IN_SURGE_KM)
    .sort((first, second) => first.detour - second.detour);

  const needsSurge = ridersOnRoute.some(({ detour }) => detour > MAX_DETOUR_KM);
  const surge = needsSurge && (await isSurge(pool, search));
  const maxDetour = surge ? MAX_DETOUR_IN_SURGE_KM : MAX_DETOUR_KM;
  return ridersOnRoute.filter(({ detour }) => detour <= maxDetour).map(({ riderId }) => riderId);
}

// Surge: more orders are waiting in this area than there are riders without an order, so some riders must carry two.
async function isSurge(pool: Pool, { trip, nearbyRiderIds, areaKm, signedUp }: RouteSearch): Promise<boolean> {
  const [waitingOrders, ridersWithoutOrder] = await Promise.all([
    pool.query<Location & { order_count: number }>(
      `SELECT restaurants.lat, restaurants.lng, count(*)::int AS order_count
       FROM orders_to_dispatch AS waiting JOIN restaurants ON restaurants.id = waiting.restaurant_id
       WHERE waiting.signed_up = $1
         AND NOT EXISTS (SELECT FROM offers WHERE order_id = waiting.id AND status = 'PENDING')
       GROUP BY restaurants.id`,
      [signedUp],
    ),
    pool.query<{ rider_count: number }>(
      'SELECT count(*)::int AS rider_count FROM riders WHERE id = ANY($1::uuid[]) AND load = 0',
      [nearbyRiderIds],
    ),
  ]);
  const waitingCount = waitingOrders.rows
    .filter((restaurant) => distanceKm(trip.restaurant, restaurant) <= areaKm)
    .reduce((sum, { order_count }) => sum + order_count, 0);
  return waitingCount > ridersWithoutOrder.rows[0]!.rider_count;
}

// How much longer it is to deliver both orders in one ride than to deliver only the farther one.
// The rider collects both orders first, and may visit the restaurants and the customers in any sequence.
export function detourKm(first: Trip, second: Trip): number {
  const firstAlone = distanceKm(first.restaurant, first.drop);
  const secondAlone = distanceKm(second.restaurant, second.drop);
  const shortestRideToADrop = Math.min(
    firstAlone,
    secondAlone,
    distanceKm(first.restaurant, second.drop),
    distanceKm(second.restaurant, first.drop),
  );
  const together =
    distanceKm(first.restaurant, second.restaurant) + shortestRideToADrop + distanceKm(first.drop, second.drop);
  return together - Math.max(firstAlone, secondAlone);
}
