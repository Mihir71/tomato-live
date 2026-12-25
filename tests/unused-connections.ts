import { Redis } from 'ioredis';
import type { Dispatcher } from '../src/dispatch/dispatcher.ts';
import type { Tracker } from '../src/tracking/tracker.ts';

// For tests of routes that do not use Redis. It never connects, so there is nothing to close.
export const unusedRedis = new Redis({ lazyConnect: true });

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
