import type { Pool } from 'pg';
import { distanceKm, type Location } from '../shared/location.ts';

// How much longer the ride with two orders may be than the longer ride alone, in a straight line. Our own estimates.
const MAX_DETOUR_KM = 1;
const MAX_DETOUR_IN_SURGE_KM = 3;

const KM_PER_DEGREE = 111.2;

export type Trip = { restaurant: Location; drop: Location };

// Riders who are about to pick up one other order that fits on the same route, the shortest detour first.
// Like the search by distance, this only suggests riders: make_offer still checks for a free place.
// closeRiderIds may get a second order. nearbyRiderIds and areaKm describe the area in which we look for a surge.
export async function findRidersOnRoute(
  pool: Pool,
  trip: Trip,
  closeRiderIds: string[],
  nearbyRiderIds: string[],
  areaKm: number,
): Promise<string[]> {
  if (closeRiderIds.length === 0) return [];
  const { lat, lng } = trip.restaurant;
  const latDegrees = areaKm / KM_PER_DEGREE;
  const lngDegrees = latDegrees / Math.cos((lat * Math.PI) / 180); // these degrees get narrower towards the poles

  // Surge: more orders are waiting here than there are riders without an order, so some riders must carry two.
  const { rows } = await pool.query<{
    rider_id: string;
    restaurant_lat: number;
    restaurant_lng: number;
    drop_lat: number;
    drop_lng: number;
    surge: boolean;
  }>(
    `SELECT riders.id AS rider_id, restaurants.lat AS restaurant_lat, restaurants.lng AS restaurant_lng,
            orders.drop_lat, orders.drop_lng,
            (SELECT count(*) FROM orders AS waiting JOIN restaurants AS place ON place.id = waiting.restaurant_id
             WHERE waiting.status = 'READY' AND waiting.rider_id IS NULL
               AND NOT EXISTS (SELECT FROM offers WHERE order_id = waiting.id AND status = 'PENDING')
               AND place.lat BETWEEN $3 AND $4 AND place.lng BETWEEN $5 AND $6)
            > (SELECT count(*) FROM riders WHERE id = ANY($2::uuid[]) AND load = 0) AS surge
     FROM riders
     JOIN offers ON offers.rider_id = riders.id AND offers.status IN ('PENDING', 'ACCEPTED')
     JOIN orders ON orders.id = offers.order_id AND orders.status = 'READY'
     JOIN restaurants ON restaurants.id = orders.restaurant_id
     WHERE riders.id = ANY($1::uuid[]) AND riders.load = 1 AND riders.capacity > 1
       AND (offers.status = 'ACCEPTED' OR offers.expires_at > clock_timestamp())`,
    [closeRiderIds, nearbyRiderIds, lat - latDegrees, lat + latDegrees, lng - lngDegrees, lng + lngDegrees],
  );

  return rows
    .map((row) => ({
      riderId: row.rider_id,
      maxDetour: row.surge ? MAX_DETOUR_IN_SURGE_KM : MAX_DETOUR_KM,
      detour: detourKm(trip, {
        restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
        drop: { lat: row.drop_lat, lng: row.drop_lng },
      }),
    }))
    .filter(({ detour, maxDetour }) => detour <= maxDetour)
    .sort((first, second) => first.detour - second.detour)
    .map(({ riderId }) => riderId);
}

// How much longer it is to deliver both orders in one ride than to deliver only the farther one.
// The rider collects both orders first, and may visit the restaurants and the customers in any sequence.
export function detourKm(first: Trip, second: Trip): number {
  const lastRestaurantToDrops = (restaurant: Location) =>
    Math.min(distanceKm(restaurant, first.drop), distanceKm(restaurant, second.drop));
  const together =
    distanceKm(first.restaurant, second.restaurant) +
    Math.min(lastRestaurantToDrops(first.restaurant), lastRestaurantToDrops(second.restaurant)) +
    distanceKm(first.drop, second.drop);
  const alone = Math.max(distanceKm(first.restaurant, first.drop), distanceKm(second.restaurant, second.drop));
  return together - alone;
}
