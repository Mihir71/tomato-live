import { Redis } from 'ioredis';

// For tests of routes that do not use Redis. It never connects, so there is nothing to close.
export const unusedRedis = new Redis({ lazyConnect: true });
