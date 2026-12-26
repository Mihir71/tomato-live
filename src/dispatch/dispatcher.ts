import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { isAnyRiderOnline } from '../riders/rider-locations.ts';
import { dispatchOrder } from './dispatch-order.ts';

// The queue: order id -> when to look at this order, in milliseconds. A sorted set holds each order at most once.
const QUEUE_KEY = 'dispatch:queue';
// How many orders are worked on at the same time. Most of that time is spent waiting for Postgres and Redis:
// on an overloaded server, riders saw an order about a third sooner with 20 at a time than with 5.
const PARALLEL_ORDERS = 20;
// How often the worker checks the queue when nothing wakes it.
const CHECK_QUEUE_MS = 500;
// If dispatching an order fails, or the app crashes meanwhile, the order is tried again after this time.
const TRY_AGAIN_MS = 10_000;
// A free place wakes a few orders, not one: the oldest may be too far away, or two places may become free at once.
const ORDERS_TO_WAKE = 5;

export type Dispatcher = {
  queueOrder: (orderId: string) => Promise<void>;
  wakeWaitingOrders: (finishedOrderId: string) => Promise<void>;
  close: () => Promise<void>;
};

// Finds riders for ready orders in the background, never inside a web request.
// The queue only says which order to look at and when: the truth is in Postgres. So the worker regularly adds
// the orders that are missing in the queue, whatever the reason, and looking at an order twice does no harm.
export function startDispatcher(pool: Pool, redis: Redis, log: FastifyBaseLogger, refillEveryMs = 30_000): Dispatcher {
  let stopping = false;
  let nextRefillAt = 0;
  let wakeWorker = () => {};

  async function runWorker(): Promise<void> {
    while (!stopping) {
      const foundOrders = await dispatchDueOrders().catch((error: Error) => {
        log.warn(`The dispatch worker failed, trying again: ${error.message}`);
        return false;
      });
      if (!foundOrders) {
        await new Promise<void>((resolve) => {
          wakeWorker = resolve;
          setTimeout(resolve, CHECK_QUEUE_MS);
        });
      }
    }
  }

  async function dispatchDueOrders(): Promise<boolean> {
    // Without riders there is nothing to do, and Postgres is left alone: the free database has to sleep when it is quiet.
    if (!(await isAnyRiderOnline(redis))) return false;
    if (Date.now() >= nextRefillAt) {
      nextRefillAt = Date.now() + refillEveryMs;
      await addMissingOrders();
    }
    const orderIds = await redis.zrangebyscore(QUEUE_KEY, '-inf', Date.now(), 'LIMIT', 0, PARALLEL_ORDERS);
    if (orderIds.length === 0) return false;
    // First move the orders into the future, so a failure or a crash cannot lose them.
    const tryAgainAt = Date.now() + TRY_AGAIN_MS;
    await redis.zadd(QUEUE_KEY, ...orderIds.flatMap((orderId) => [tryAgainAt, orderId]));
    await Promise.all(orderIds.map(dispatchAndReschedule));
    return true;
  }

  async function dispatchAndReschedule(orderId: string): Promise<void> {
    try {
      const nextLookMs = await dispatchOrder(pool, redis, orderId);
      if (nextLookMs === null) await redis.zrem(QUEUE_KEY, orderId);
      else await redis.zadd(QUEUE_KEY, Date.now() + nextLookMs, orderId);
    } catch (error) {
      log.error(`Dispatch of order ${orderId} failed, trying again: ${(error as Error).message}`);
    }
  }

  // NX leaves the orders alone that are already in the queue.
  async function addMissingOrders(): Promise<void> {
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM orders_to_dispatch');
    if (rows.length > 0) await redis.zadd(QUEUE_KEY, 'NX', ...rows.flatMap(({ id }) => [Date.now(), id]));
  }

  const worker = runWorker();

  return {
    // The order is already saved as READY. If Redis is down, the request still succeeds and the worker adds the order later.
    async queueOrder(orderId) {
      try {
        await redis.zadd(QUEUE_KEY, Date.now(), orderId);
        wakeWorker();
      } catch (error) {
        log.error(`Order ${orderId} is not in the queue yet: ${(error as Error).message}`);
      }
    },

    // Call this when a rider has a free place again. If it fails, the waiting orders are tried again soon anyway.
    // Only orders this rider may get: those of test restaurants, or those of restaurants who signed up.
    async wakeWaitingOrders(finishedOrderId) {
      try {
        const { rows } = await pool.query<{ id: string }>(
          `SELECT id FROM orders_to_dispatch AS waiting
           WHERE NOT EXISTS (SELECT FROM offers WHERE order_id = waiting.id AND status = 'PENDING')
             AND signed_up = (SELECT users.signed_up FROM orders JOIN users ON users.id = restaurant_id WHERE orders.id = $1)
           ORDER BY created_at LIMIT $2`,
          [finishedOrderId, ORDERS_TO_WAKE],
        );
        if (rows.length === 0) return;
        await redis.zadd(QUEUE_KEY, ...rows.flatMap(({ id }) => [Date.now(), id]));
        wakeWorker();
      } catch (error) {
        log.warn(`No waiting order was woken: ${(error as Error).message}`);
      }
    },

    // Lets the worker finish the orders it is working on.
    async close() {
      stopping = true;
      wakeWorker();
      await worker;
    },
  };
}
