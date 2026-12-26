import { expect, test } from 'vitest';
import { detourKm } from '../src/dispatch/shared-route.ts';

// One degree of latitude is 111.19 km everywhere, so these places are easy to check by hand.
const at = (lat: number) => ({ lat, lng: 77 });
const trip = (restaurantLat: number, dropLat: number) => ({ restaurant: at(restaurantLat), drop: at(dropLat) });

test('a customer on the way costs no detour, whoever ordered first', () => {
  expect(detourKm(trip(12, 12.05), trip(12, 12.02))).toBeCloseTo(0);
  expect(detourKm(trip(12, 12.02), trip(12, 12.05))).toBeCloseTo(0);
  expect(detourKm(trip(12, 12.05), trip(12, 12.05))).toBeCloseTo(0);
});

test('a customer in the other direction costs the way there and back', () => {
  expect(detourKm(trip(12, 12.05), trip(12, 11.99))).toBeCloseTo(2 * 1.112, 2);
});

test('a second restaurant on the way costs nothing, one behind the first costs a detour', () => {
  expect(detourKm(trip(12, 12.05), trip(12.01, 12.05))).toBeCloseTo(0);
  expect(detourKm(trip(12, 12.05), trip(12.05, 12))).toBeCloseTo(5.56, 1);
});
