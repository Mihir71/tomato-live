import { Redis } from 'ioredis';
import type { Dispatcher } from '../src/dispatch/dispatcher.ts';
import type { Tracker } from '../src/tracking/tracker.ts';

// For tests that do not need Redis. It is closed, so every command fails at once and nothing is limited.
export const unusedRedis = new Redis({ lazyConnect: true });
unusedRedis.disconnect();

// For tests that do not need riders to be found.
export const unusedDispatcher: Dispatcher = {
  queueOrder: async () => {},
  wakeWaitingOrders: async () => {},
  close: async () => {},
};

// For tests in which nobody follows an order.
export const unusedTracker: Tracker = {
  orderChanged: async () => {},
  watch: () => Promise.reject(new Error('This test has no tracker')),
  close: () => {},
};
