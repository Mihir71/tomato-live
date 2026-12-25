import { PassThrough } from 'node:stream';
import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Order } from '../orders/orders.ts';
import { isAnyRiderOnline, POSITIONS_CHANNEL, readRiderLocations, type RiderLocation } from '../riders/rider-locations.ts';
import { calculateEta, type OrderToTrack } from './eta.ts';

// Carries the id of an order whose status or rider has changed.
const ORDERS_CHANNEL = 'tracking:orders';
// Every stream gets a message at least this often. It keeps the connection open, and shows when a position is getting old.
const REPEAT_EVERY_MS = 5_000;

export type Tracker = {
  // Tells the streams of every copy of the app that this order has changed.
  orderChanged: (orderId: string) => Promise<void>;
  // Opens a stream that starts with the full picture and ends when the order is finished.
  watch: (orderId: string) => Promise<PassThrough>;
  close: () => void;
};

type TrackedOrder = {
  streams: Set<PassThrough>;
  order: OrderToTrack | null; // null until it is read for the first time
  riderLocation: RiderLocation | null;
  newestRead: number;
};

// Sends live updates to everyone who watches an order. Every message holds the full picture, not only the change.
// So a client that reconnects or misses a message has nothing to repair.
// Redis passes the news between copies of the app. `subscriber` is a second connection, because a connection
// that listens to channels can do nothing else.
export async function startTracker(
  pool: Pool,
  redis: Redis,
  subscriber: Redis,
  log: FastifyBaseLogger,
  repeatEveryMs = REPEAT_EVERY_MS,
): Promise<Tracker> {
  const trackedOrders = new Map<string, TrackedOrder>();
  // Changed orders whose news did not get through. They are announced again.
  const missedOrderIds = new Set<string>();
  let readCount = 0;
  let closed = false;

  // Reads these orders again and sends them to their streams.
  async function refresh(orderIds: string[]): Promise<void> {
    if (orderIds.length === 0) return;
    const readNumber = ++readCount;
    const orders = await readOrdersToTrack(pool, orderIds);
    const riderIds = orders.flatMap(({ rider_id }) => rider_id ?? []);
    const riderLocations = await readRiderLocations(redis, riderIds).catch((error: Error) => {
      log.warn(`Rider positions could not be read: ${error.message}`);
      return new Map<string, RiderLocation>();
    });
    for (const order of orders) {
      const tracked = trackedOrders.get(order.id);
      // Two reads can finish in the wrong order. The one that began last knows more.
      if (!tracked || tracked.newestRead > readNumber) continue;
      tracked.newestRead = readNumber;
      tracked.order = order;
      const readLocation = order.rider_id === null ? undefined : riderLocations.get(order.rider_id);
      if (readLocation) keepNewerLocation(tracked, readLocation);
      send(order.id, tracked);
    }
  }

  function send(orderId: string, { streams, order, riderLocation }: TrackedOrder): void {
    if (!order) return;
    const finished = order.status === 'DELIVERED' || order.status === 'CANCELLED';
    const update = {
      order_id: orderId,
      status: order.status,
      rider_id: order.rider_id,
      // After the delivery, the rider's position is private again.
      rider_location: riderLocation && !finished
        ? { lat: riderLocation.lat, lng: riderLocation.lng, seen_at: new Date(riderLocation.seenAt).toISOString() }
        : null,
      eta: calculateEta(order, riderLocation),
    };
    const message = `data: ${JSON.stringify(update)}\n\n`;
    for (const stream of streams) {
      if (stream.writableEnded) continue; // already has the final state, but the client has not read everything yet
      if (finished) stream.end(message);
      // A client that reads too slowly misses this message, so its messages cannot fill the memory.
      else if (!stream.writableNeedDrain) stream.write(message);
    }
  }

  function moveRider({ riderId, ...location }: RiderLocation & { riderId: string }): void {
    for (const [orderId, tracked] of trackedOrders) {
      if (tracked.order?.rider_id !== riderId) continue;
      keepNewerLocation(tracked, location);
      send(orderId, tracked);
    }
  }

  // Reading the orders again is a safety net: a copy of the app may crash after saving a change, before announcing it.
  // It is skipped while no rider is online, because the free database has to sleep when it is quiet.
  async function repeat(): Promise<void> {
    await subscriber.ping(); // without this, nobody would notice that the connection is dead
    const orderIdsToAnnounce = [...missedOrderIds];
    missedOrderIds.clear();
    await Promise.all(orderIdsToAnnounce.map(announce));
    if (trackedOrders.size > 0 && (await isAnyRiderOnline(redis))) await refresh([...trackedOrders.keys()]);
    else sendAll();
  }

  // Every copy of the app hears this, also this one, and reads the order again if somebody watches it.
  async function announce(orderId: string): Promise<void> {
    try {
      await redis.publish(ORDERS_CHANNEL, orderId);
    } catch (error) {
      logProblem(error as Error);
      missedOrderIds.add(orderId);
      if (trackedOrders.has(orderId)) await refreshSafely([orderId]); // at least the streams of this copy
    }
  }

  async function refreshSafely(orderIds: string[]): Promise<void> {
    try {
      await refresh(orderIds);
    } catch (error) {
      logProblem(error as Error);
      for (const orderId of orderIds) missedOrderIds.add(orderId);
    }
  }

  function sendAll(): void {
    for (const [orderId, tracked] of trackedOrders) send(orderId, tracked);
  }

  const logProblem = (error: Error) => log.warn(`Tracking problem: ${error.message}`);
  subscriber.on('message', (channel, message) => {
    if (channel === POSITIONS_CHANNEL) moveRider(JSON.parse(message));
    else if (trackedOrders.has(message)) void refreshSafely([message]);
  });
  await subscriber.subscribe(ORDERS_CHANNEL, POSITIONS_CHANNEL);
  // News sent while the connection was lost never arrives, so read everything again.
  subscriber.on('ready', () => void refreshSafely([...trackedOrders.keys()]));

  const repeatTimer = setInterval(() => {
    repeat().catch((error: Error) => {
      logProblem(error);
      sendAll();
    });
  }, repeatEveryMs);

  return {
    // The change is already saved, so a Redis failure must not fail the request.
    orderChanged: announce,

    async watch(orderId) {
      const stream = new PassThrough();
      if (closed) return stream.end();

      const tracked = trackedOrders.get(orderId) ?? { streams: new Set(), order: null, riderLocation: null, newestRead: 0 };
      trackedOrders.set(orderId, tracked);
      tracked.streams.add(stream);
      stream.on('close', () => {
        tracked.streams.delete(stream);
        if (tracked.streams.size === 0) trackedOrders.delete(orderId);
      });

      try {
        await refresh([orderId]);
        return stream;
      } catch (error) {
        stream.destroy();
        throw error;
      }
    },

    // Clients reconnect by themselves, and then reach the new copy of the app.
    close() {
      closed = true;
      clearInterval(repeatTimer);
      for (const { streams } of trackedOrders.values()) {
        for (const stream of streams) {
          // Unread messages mean that the client has stopped reading. Waiting for it would block the shutdown.
          if (stream.readableLength > 0) stream.destroy();
          else stream.end();
        }
      }
      trackedOrders.clear();
      subscriber.disconnect();
    },
  };
}

function keepNewerLocation(tracked: TrackedOrder, location: RiderLocation): void {
  if (!tracked.riderLocation || location.seenAt >= tracked.riderLocation.seenAt) tracked.riderLocation = location;
}

async function readOrdersToTrack(pool: Pool, orderIds: string[]): Promise<(OrderToTrack & { id: string })[]> {
  type Row = Pick<Order, 'id' | 'status' | 'rider_id'> & {
    drop_lat: number;
    drop_lng: number;
    restaurant_lat: number;
    restaurant_lng: number;
  };
  const { rows } = await pool.query<Row>(
    `SELECT orders.id, orders.status, orders.rider_id, orders.drop_lat, orders.drop_lng,
            restaurants.lat AS restaurant_lat, restaurants.lng AS restaurant_lng
     FROM orders JOIN restaurants ON restaurants.id = orders.restaurant_id
     WHERE orders.id = ANY($1::uuid[])`,
    [orderIds],
  );
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    rider_id: row.rider_id,
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    restaurant: { lat: row.restaurant_lat, lng: row.restaurant_lng },
  }));
}
