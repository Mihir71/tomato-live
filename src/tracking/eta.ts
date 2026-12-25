import type { Order } from '../orders/orders.ts';
import type { RiderLocation } from '../riders/rider-locations.ts';
import type { Location } from '../shared/location.ts';

// Our own estimates for a city. Change them here when real deliveries show better values.
const ROAD_FACTOR = 1.4; // roads are longer than the straight line
const RIDER_SPEED_KMH = 20;
const HANDOVER_SECONDS = 2 * 60;
const COOKING_SECONDS = 15 * 60;
const RIDER_ARRIVAL_SECONDS = 5 * 60; // to find a rider, who then rides to the restaurant

// Riders send a position every 5 seconds. After three missing ones, the position is old.
const STALE_AFTER_MS = 15_000;

const EARTH_RADIUS_KM = 6371;

export type OrderToTrack = Pick<Order, 'status' | 'rider_id' | 'drop'> & { restaurant: Location };

// rough: no rider yet, typical times. live: from the rider's position. stale: from the last position of a silent rider.
export type Eta = { seconds: number; quality: 'rough' | 'live' | 'stale' };

// Seconds until the customer has the food. Null when it is finished, or when nobody knows where the rider is.
export function calculateEta(order: OrderToTrack, riderLocation: RiderLocation | null, now = Date.now()): Eta | null {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') return null;
  const restaurantToDrop = travelSeconds(order.restaurant, order.drop);

  if (order.rider_id === null) {
    const cooking = order.status === 'READY' ? 0 : COOKING_SECONDS;
    return { seconds: Math.round(cooking + RIDER_ARRIVAL_SECONDS + restaurantToDrop + HANDOVER_SECONDS), quality: 'rough' };
  }

  if (!riderLocation) return null;
  const travel =
    order.status === 'PICKED_UP'
      ? travelSeconds(riderLocation, order.drop)
      : travelSeconds(riderLocation, order.restaurant) + restaurantToDrop;
  const quality = now - riderLocation.seenAt < STALE_AFTER_MS ? 'live' : 'stale';
  return { seconds: Math.round(travel + HANDOVER_SECONDS), quality };
}

function travelSeconds(from: Location, to: Location): number {
  return ((distanceKm(from, to) * ROAD_FACTOR) / RIDER_SPEED_KMH) * 3600;
}

// The haversine formula: the straight line over the surface of the earth.
function distanceKm(from: Location, to: Location): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const haversine = (degrees: number) => Math.sin(toRadians(degrees) / 2) ** 2;
  const angleHaversine =
    haversine(to.lat - from.lat) +
    Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * haversine(to.lng - from.lng);
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(angleHaversine)));
}
