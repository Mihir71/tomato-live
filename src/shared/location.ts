import { z } from 'zod';

// Redis cannot store positions closer to the poles than this.
const MAX_LATITUDE = 85.05112878;

const EARTH_RADIUS_KM = 6371;

export const locationSchema = z.object({
  lat: z.number().min(-MAX_LATITUDE).max(MAX_LATITUDE),
  lng: z.number().min(-180).max(180),
});

export type Location = z.infer<typeof locationSchema>;

// The haversine formula: the straight line over the surface of the earth.
export function distanceKm(from: Location, to: Location): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const haversine = (degrees: number) => Math.sin(toRadians(degrees) / 2) ** 2;
  const angleHaversine =
    haversine(to.lat - from.lat) +
    Math.cos(toRadians(from.lat)) * Math.cos(toRadians(to.lat)) * haversine(to.lng - from.lng);
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(angleHaversine)));
}
