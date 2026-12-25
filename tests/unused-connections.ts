import { Redis } from 'ioredis';
import type { Dispatcher } from '../src/dispatch/dispatcher.ts';

// For tests of routes that do not use Redis. It never connects, so there is nothing to close.
export const unusedRedis = new Redis({ lazyConnect: true });

// For tests that do not need riders to be found.
export const unusedDispatcher: Dispatcher = {
  queueOrder: async () => {},
  wakeWaitingOrders: async () => {},
  close: async () => {},
};
