import { expect, test } from 'vitest';
import { calculateEta, type OrderToTrack } from '../src/tracking/eta.ts';

const NOW = 1_800_000_000_000;
// One degree of latitude is 111.19 km everywhere, so these places are easy to check by hand.
const restaurant = { lat: 12, lng: 77 };
const drop = { lat: 12.05, lng: 77 }; // 5.56 km from the restaurant: 1401 seconds at 20 km/h on roads 1.4 times as long
const order: OrderToTrack = { status: 'READY', rider_id: 'a-rider', restaurant, drop };
const riderAt = (lat: number, secondsAgo = 0) => ({ lat, lng: 77, seenAt: NOW - secondsAgo * 1000 });

test('without a rider the ETA is rough: cooking, finding a rider, the way and the handover', () => {
  const eta = (status: OrderToTrack['status']) => calculateEta({ ...order, rider_id: null, status }, null, NOW);
  expect(eta('READY')).toEqual({ seconds: 300 + 1401 + 120, quality: 'rough' });
  expect(eta('PLACED')).toEqual({ seconds: 900 + 300 + 1401 + 120, quality: 'rough' });
  expect(eta('ACCEPTED')).toEqual(eta('PLACED'));
});

test('before the pickup the rider first goes to the restaurant, afterwards straight to the customer', () => {
  expect(calculateEta(order, riderAt(11.95), NOW)).toEqual({ seconds: 2 * 1401 + 120, quality: 'live' });
  expect(calculateEta({ ...order, status: 'PICKED_UP' }, riderAt(12), NOW)).toEqual({ seconds: 1401 + 120, quality: 'live' });
});

test('the ETA falls as the rider gets closer, down to the handover', () => {
  const seconds = [12, 12.01, 12.03, 12.05].map(
    (lat) => calculateEta({ ...order, status: 'PICKED_UP' }, riderAt(lat), NOW)!.seconds,
  );
  expect(seconds).toEqual([...seconds].sort((first, second) => second - first));
  expect(seconds.at(-1)).toBe(120);
});

test('after 15 seconds of silence the ETA is stale and stays the same', () => {
  expect(calculateEta(order, riderAt(12, 14.9), NOW)?.quality).toBe('live');
  expect(calculateEta(order, riderAt(12, 15), NOW)).toEqual({ seconds: 1401 + 120, quality: 'stale' });
});

test('there is no ETA without a position, or when the order is finished', () => {
  expect(calculateEta(order, null, NOW)).toBeNull();
  expect(calculateEta({ ...order, status: 'DELIVERED' }, riderAt(12), NOW)).toBeNull();
  expect(calculateEta({ ...order, status: 'CANCELLED', rider_id: null }, null, NOW)).toBeNull();
});
