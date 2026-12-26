import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp, registerRoutes } from '../src/app.ts';
import { startDispatcher, type Dispatcher } from '../src/dispatch/dispatcher.ts';
import { dispatchOrder } from '../src/dispatch/dispatch-order.ts';
import { expireOffer } from '../src/dispatch/offers.ts';
import { saveRiderLocation } from '../src/riders/rider-locations.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { connectRedis } from '../src/shared/redis.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';
import { unusedDispatcher, unusedTracker } from './unused-connections.ts';

// Its own Redis database, so test files running at the same time do not see each other's riders and jobs.
const REDIS_URL = 'redis://localhost:6379/2';
const RESTAURANT = { lat: 12.97, lng: 77.59 };

type Actor = { id: string; token: string };
type Offer = { offer_id: string; order_id: string };

let database: TestDatabase;
let pool: pg.Pool;
let redis: Redis;
let app: FastifyInstance;
let dispatcher: Dispatcher;
let customer: Actor;
let restaurant: Actor;

beforeAll(async () => {
  database = await createTestDatabase();
  await migrate(database.url);
  app = buildApp({ JWT_SECRET: 'a-secret-used-only-in-the-tests-123' }, { logger: false });
  pool = createPool(database.url, app.log);
  redis = await connectRedis(REDIS_URL, app.log);
  // Most tests do each step themselves. The tests of the queue put a real dispatcher here.
  const chosenDispatcher: Dispatcher = {
    queueOrder: (orderId) => dispatcher.queueOrder(orderId),
    wakeWaitingOrders: (finishedOrderId) => dispatcher.wakeWaitingOrders(finishedOrderId),
    close: () => dispatcher.close(),
  };
  registerRoutes(
    app,
    { EVAL_ENABLED: true, PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests' },
    pool,
    redis,
    chosenDispatcher,
    unusedTracker,
  );
});

afterAll(async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
  await database.drop();
});

beforeEach(async () => {
  dispatcher = unusedDispatcher;
  await redis.flushdb();
  await pool.query('TRUNCATE users CASCADE');
  const actors = await createActors({ restaurants: 1, customers: 1 });
  [customer] = actors.customers as [Actor];
  [restaurant] = actors.restaurants as [Actor];
});

async function createActors(counts: object): Promise<Record<'riders' | 'restaurants' | 'customers', Actor[]>> {
  const payload = { near: RESTAURANT, rider_capacity: 2, ...counts };
  return (await app.inject({ method: 'POST', url: '/api/eval/actors', payload })).json();
}

// Riders stand north of the restaurant, one after the other, 100 metres apart.
async function createRiders(count: number, capacity = 2): Promise<Actor[]> {
  const { riders } = await createActors({ riders: count, rider_capacity: capacity });
  await Promise.all(
    riders.map(({ id }, index) => saveRiderLocation(redis, id, { ...RESTAURANT, lat: RESTAURANT.lat + index * 0.0009 })),
  );
  return riders;
}

const as = (user: Actor) => ({ authorization: `Bearer ${user.token}` });

// An order that is paid and accepted. The restaurant has not finished cooking.
async function createAcceptedOrder(drop = RESTAURANT, kitchen = restaurant): Promise<string> {
  const placed = await app.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...as(customer), 'idempotency-key': randomUUID() },
    payload: { restaurant_id: kitchen.id, items: [{ name: 'Dosa', price: 80, quantity: 1 }], drop },
  });
  const orderId: string = placed.json().id;
  await pool.query('INSERT INTO payments (event_id, order_id, amount_paise) VALUES ($1::uuid::text, $1, 8000)', [orderId]);
  await setStatus(orderId, 'ACCEPTED', kitchen);
  return orderId;
}

function setStatus(orderId: string, status: string, user: Actor) {
  return app.inject({ method: 'POST', url: `/api/orders/${orderId}/status`, headers: as(user), payload: { status } });
}

async function createReadyOrder(drop = RESTAURANT, kitchen = restaurant): Promise<string> {
  const orderId = await createAcceptedOrder(drop, kitchen);
  expect((await setStatus(orderId, 'READY', kitchen)).statusCode).toBe(200);
  return orderId;
}

async function listOffers(rider: Actor): Promise<Offer[]> {
  return (await app.inject({ url: `/api/riders/${rider.id}/offers`, headers: as(rider) })).json().offers;
}

function accept(rider: Actor, offerId: string) {
  return app.inject({ method: 'POST', url: `/api/riders/${rider.id}/offers/${offerId}/accept`, headers: as(rider) });
}

const letOfferExpire = (orderId: string) =>
  pool.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE order_id = $1", [orderId]);

async function loadOf(rider: Actor): Promise<number> {
  return (await pool.query('SELECT load FROM riders WHERE id = $1', [rider.id])).rows[0].load;
}

async function cancelAsAdmin(orderId: string) {
  const { rows } = await pool.query("INSERT INTO users (role) VALUES ('admin') RETURNING id");
  return setStatus(orderId, 'CANCELLED', { id: rows[0].id, token: app.jwt.sign({ sub: rows[0].id, role: 'admin' }) });
}

// Must hold at every moment, whatever happened before.
async function expectNoViolations(): Promise<void> {
  const { rows: wrongLoads } = await pool.query(
    `SELECT id FROM riders WHERE load > capacity
     OR load <> (SELECT count(*) FROM offers WHERE rider_id = riders.id AND status IN ('PENDING', 'ACCEPTED'))`,
  );
  const { rows: wrongRiders } = await pool.query(
    `SELECT orders.id FROM orders JOIN offers ON offers.order_id = orders.id AND offers.status IN ('ACCEPTED', 'COMPLETED')
     GROUP BY orders.id HAVING count(*) > 1 OR bool_or(orders.rider_id IS DISTINCT FROM offers.rider_id)`,
  );
  expect({ wrongLoads, wrongRiders }).toEqual({ wrongLoads: [], wrongRiders: [] });
}

test('a ready order is offered to the nearest rider, who accepts and delivers it', async () => {
  const [nearest, second] = (await createRiders(2)) as [Actor, Actor];
  const orderId = await createReadyOrder();
  const msLeft = await dispatchOrder(pool, redis, orderId);
  expect(msLeft).toBeGreaterThan(29_000);
  expect(msLeft).toBeLessThanOrEqual(30_000);
  expect(await listOffers(second)).toEqual([]);
  const offers = await listOffers(nearest);
  expect(offers).toEqual([{ offer_id: expect.any(String), order_id: orderId }]);
  expect(await loadOf(nearest)).toBe(1);

  const accepted = await accept(nearest, offers[0]!.offer_id);
  expect(accepted.statusCode).toBe(200);
  expect(accepted.json()).toEqual(offers[0]);
  expect(await listOffers(nearest)).toEqual([]);
  expect(await dispatchOrder(pool, redis, orderId)).toBeNull();

  const pickedUp = await setStatus(orderId, 'PICKED_UP', nearest);
  expect(pickedUp.json()).toMatchObject({ status: 'PICKED_UP', rider_id: nearest.id });
  await expectNoViolations();
  expect((await setStatus(orderId, 'DELIVERED', nearest)).statusCode).toBe(200);
  expect(await loadOf(nearest)).toBe(0);
  await expectNoViolations();
});

test('accepting twice gives 200 twice and one assignment', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  await dispatchOrder(pool, redis, await createReadyOrder());
  const [offer] = (await listOffers(rider)) as [Offer];
  const responses = await Promise.all(Array.from({ length: 50 }, () => accept(rider, offer.offer_id)));
  expect(new Set(responses.map((response) => response.statusCode))).toEqual(new Set([200]));
  expect(await loadOf(rider)).toBe(1);
  await setStatus(offer.order_id, 'PICKED_UP', rider);
  await setStatus(offer.order_id, 'DELIVERED', rider);
  expect((await accept(rider, offer.offer_id)).statusCode).toBe(200);
  expect(await loadOf(rider)).toBe(0);
});

test('a late accept gets 409, and the order goes to the next rider', async () => {
  const [nearest, second] = (await createRiders(2)) as [Actor, Actor];
  const orderId = await createReadyOrder();
  await dispatchOrder(pool, redis, orderId);
  const [offer] = (await listOffers(nearest)) as [Offer];
  await letOfferExpire(orderId);

  expect(await listOffers(nearest)).toEqual([]);
  const beforeCleanUp = await accept(nearest, offer.offer_id);
  await dispatchOrder(pool, redis, orderId);
  const afterCleanUp = await accept(nearest, offer.offer_id);
  for (const response of [beforeCleanUp, afterCleanUp]) {
    expect(response.statusCode).toBe(409);
    expect(response.json().error.code).toBe('OFFER_EXPIRED');
  }
  expect(await listOffers(second)).toHaveLength(1);
  expect([await loadOf(nearest), await loadOf(second)]).toEqual([0, 1]);
});

test('when every rider ignored the order, a new round starts with the nearest', async () => {
  const riders = await createRiders(3);
  const orderId = await createReadyOrder();
  const askedRiders: number[] = [];
  for (let offerNumber = 0; offerNumber < 5; offerNumber++) {
    await dispatchOrder(pool, redis, orderId);
    const offersOfRiders = await Promise.all(riders.map(listOffers));
    askedRiders.push(offersOfRiders.findIndex((offers) => offers.length === 1));
    await letOfferExpire(orderId);
  }
  expect(askedRiders).toEqual([0, 1, 2, 0, 1]);
  await expectNoViolations();
});

test('with no free rider near, the order waits', async () => {
  const orderId = await createReadyOrder();
  expect(await dispatchOrder(pool, redis, orderId)).toBe(10_000);
  const { riders } = await createActors({ riders: 1 });
  await saveRiderLocation(redis, riders[0]!.id, { ...RESTAURANT, lat: RESTAURANT.lat + 0.1 }); // 11 km away
  expect(await dispatchOrder(pool, redis, orderId)).toBe(10_000);
  await saveRiderLocation(redis, riders[0]!.id, { ...RESTAURANT, lat: RESTAURANT.lat + 0.08 }); // 9 km away
  await dispatchOrder(pool, redis, orderId);
  expect(await listOffers(riders[0]!)).toHaveLength(1);
});

test('riders can see and accept only their own offers', async () => {
  const [rider, otherRider] = (await createRiders(2)) as [Actor, Actor];
  await dispatchOrder(pool, redis, await createReadyOrder());
  const [offer] = (await listOffers(rider)) as [Offer];
  expect((await accept(otherRider, offer.offer_id)).statusCode).toBe(403);
  const inTheNameOfRider = await app.inject({
    method: 'POST',
    url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
    headers: as(otherRider),
  });
  expect(inTheNameOfRider.statusCode).toBe(403);
  const foreignList = await app.inject({ url: `/api/riders/${rider.id}/offers`, headers: as(otherRider) });
  expect(foreignList.statusCode).toBe(403);
  expect((await app.inject({ url: `/api/riders/${rider.id}/offers`, headers: as(customer) })).statusCode).toBe(403);
  expect((await app.inject({ url: `/api/riders/${rider.id}/offers` })).statusCode).toBe(401);
  expect((await accept(rider, randomUUID())).statusCode).toBe(404);
  expect((await accept(rider, 'not-an-id')).statusCode).toBe(400);
});

test('cancelling withdraws the offer and frees the place, before and after it is accepted', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  for (const acceptFirst of [false, true]) {
    const orderId = await createReadyOrder();
    await dispatchOrder(pool, redis, orderId);
    const [offer] = (await listOffers(rider)) as [Offer];
    if (acceptFirst) await accept(rider, offer.offer_id);
    expect((await cancelAsAdmin(orderId)).statusCode).toBe(200);
    expect(await listOffers(rider)).toEqual([]);
    const response = await accept(rider, offer.offer_id);
    expect([response.statusCode, response.json().error.code]).toEqual([409, 'OFFER_WITHDRAWN']);
    expect(await loadOf(rider)).toBe(0);
    expect(await dispatchOrder(pool, redis, orderId)).toBeNull();
  }
});

test('many workers on one order make one offer', async () => {
  const riders = await createRiders(20);
  const orderId = await createReadyOrder();
  await Promise.all(Array.from({ length: 50 }, () => dispatchOrder(pool, redis, orderId)));
  const offers = (await Promise.all(riders.map(listOffers))).flat();
  expect(offers).toHaveLength(1);
  await expectNoViolations();
});

test('many orders at once never fill a rider above capacity', async () => {
  const riders = await createRiders(3);
  const orderIds = await Promise.all(Array.from({ length: 20 }, () => createReadyOrder()));
  await Promise.all(orderIds.map((orderId) => dispatchOrder(pool, redis, orderId)));
  expect(await Promise.all(riders.map(loadOf))).toEqual([2, 2, 2]);
  await expectNoViolations();
});

test('an accepted offer never expires', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  const orderId = await createReadyOrder();
  await dispatchOrder(pool, redis, orderId);
  const [offer] = (await listOffers(rider)) as [Offer];
  await accept(rider, offer.offer_id);
  await letOfferExpire(orderId);
  await expireOffer(pool, orderId, offer.offer_id);
  expect(await loadOf(rider)).toBe(1);
  expect((await setStatus(orderId, 'PICKED_UP', rider)).statusCode).toBe(200);
  await expectNoViolations();
});

test('when accept and expiry arrive together, exactly one wins', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  const results = new Set<number>();
  for (let round = 0; round < 15; round++) {
    const orderId = await createReadyOrder();
    await dispatchOrder(pool, redis, orderId);
    const [offer] = (await listOffers(rider)) as [Offer];
    await pool.query("UPDATE offers SET expires_at = clock_timestamp() + interval '4 ms' WHERE id = $1", [offer.offer_id]);
    const [response] = await Promise.all([
      accept(rider, offer.offer_id),
      ...Array.from({ length: 5 }, () => expireOffer(pool, orderId, offer.offer_id)),
    ]);
    await expireOffer(pool, orderId, offer.offer_id);
    results.add(response.statusCode);
    expect(await loadOf(rider)).toBe(response.statusCode === 200 ? 1 : 0);
    await expectNoViolations();
    await cancelAsAdmin(orderId);
  }
  expect([200, 409]).toEqual(expect.arrayContaining([...results]));
});

test('when accept and cancel arrive together, the order ends cancelled and the place is free', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  for (let round = 0; round < 10; round++) {
    const orderId = await createReadyOrder();
    await dispatchOrder(pool, redis, orderId);
    const [offer] = (await listOffers(rider)) as [Offer];
    const [accepted, cancelled] = await Promise.all([accept(rider, offer.offer_id), cancelAsAdmin(orderId)]);
    expect([200, 409]).toContain(accepted.statusCode);
    expect(cancelled.statusCode).toBe(200);
    expect(await loadOf(rider)).toBe(0);
    await expectNoViolations();
  }
});

test('the database itself refuses a second open offer for one order', async () => {
  const [rider, otherRider] = (await createRiders(2)) as [Actor, Actor];
  const orderId = await createReadyOrder();
  await dispatchOrder(pool, redis, orderId);
  await accept(rider, (await listOffers(rider))[0]!.offer_id);
  await expect(
    pool.query('INSERT INTO offers (order_id, rider_id, expires_at) VALUES ($1, $2, now())', [orderId, otherRider.id]),
  ).rejects.toThrow(/offers_one_open_per_order/);
});

// Two orders on one route. One hundredth of a degree of latitude is 1.1 km.
const north = (hundredths: number) => ({ ...RESTAURANT, lat: RESTAURANT.lat + hundredths / 100 });

// A rider who has accepted an order to a customer 3.3 km north, and now waits 1.1 km from the restaurant.
// Someone without an order stands right at the restaurant.
async function createBusyAndNearestRider(capacity = 2) {
  const [busy] = (await createRiders(1, capacity)) as [Actor];
  const firstOrderId = await createReadyOrder(north(3));
  await dispatchOrder(pool, redis, firstOrderId);
  await accept(busy, (await listOffers(busy))[0]!.offer_id);
  await saveRiderLocation(redis, busy.id, north(1));
  const [nearest] = (await createRiders(1)) as [Actor];
  return { busy, nearest, firstOrderId };
}

async function expectOffered(orderId: string, rider: Actor): Promise<void> {
  await dispatchOrder(pool, redis, orderId);
  expect(await listOffers(rider)).toContainEqual({ offer_id: expect.any(String), order_id: orderId });
  await expectNoViolations();
}

test('a second order on the same route goes to the rider who collects the first, not to the nearest', async () => {
  const { busy } = await createBusyAndNearestRider();
  const orderId = await createReadyOrder(north(4));
  await expectOffered(orderId, busy);
  expect((await accept(busy, (await listOffers(busy))[0]!.offer_id)).statusCode).toBe(200);
  expect(await loadOf(busy)).toBe(2);
});

test('a second order in the other direction goes to the nearest rider', async () => {
  const { nearest } = await createBusyAndNearestRider();
  await expectOffered(await createReadyOrder(north(-3)), nearest);
});

test('a rider who has left with the food, is too far away or has two orders gets no preference', async () => {
  const left = await createBusyAndNearestRider();
  await setStatus(left.firstOrderId, 'PICKED_UP', left.busy);
  await expectOffered(await createReadyOrder(north(3)), left.nearest);

  await redis.flushdb();
  const far = await createBusyAndNearestRider();
  await saveRiderLocation(redis, far.busy.id, north(2)); // 2.2 km from the restaurant
  await expectOffered(await createReadyOrder(north(3)), far.nearest);

  await redis.flushdb();
  const full = await createBusyAndNearestRider(3);
  await expectOffered(await createReadyOrder(north(3)), full.busy);
  await expectOffered(await createReadyOrder(north(3)), full.nearest);
});

test('a rider who ignored the second order is not preferred again', async () => {
  const { busy, nearest } = await createBusyAndNearestRider();
  const orderId = await createReadyOrder(north(3));
  await expectOffered(orderId, busy);
  await letOfferExpire(orderId);
  await expectOffered(orderId, nearest);
});

test('a rider who let the first order run out gets no preference, even before it is cleaned up', async () => {
  const { busy, nearest, firstOrderId } = await createBusyAndNearestRider();
  await pool.query("UPDATE orders SET rider_id = NULL WHERE id = $1", [firstOrderId]);
  await pool.query("UPDATE offers SET status = 'PENDING', expires_at = now() - interval '1 second' WHERE order_id = $1", [firstOrderId]);
  expect(await loadOf(busy)).toBe(1);
  await expectOffered(await createReadyOrder(north(3)), nearest);
});

test('of two riders on the route, the one with the shorter detour is asked first', async () => {
  const riders = await createRiders(2, 1); // room for one order, so each rider gets one
  for (const drop of [north(-0.4), north(3)]) await dispatchOrder(pool, redis, await createReadyOrder(drop));
  await pool.query('UPDATE riders SET capacity = 2');
  // The nearest rider would first ride 0.4 km the other way and back. The other rides to the same place anyway.
  await expectOffered(await createReadyOrder(north(3)), riders[1]!);
});

test('with more waiting orders than riders without an order, a longer detour is accepted', async () => {
  const { busy, nearest } = await createBusyAndNearestRider();
  // 1.1 km the other way: delivering both makes the ride 2.2 km longer.
  const calm = await createReadyOrder(north(-1));
  await expectOffered(calm, nearest);
  await cancelAsAdmin(calm);

  const [first, second] = [await createReadyOrder(north(-1)), await createReadyOrder(north(-1))];
  await expectOffered(first, busy);
  await expectOffered(second, nearest);
});

test('orders waiting outside the area are no surge', async () => {
  const { nearest } = await createBusyAndNearestRider();
  // 9.8 km north and 9.8 km east, so 13.8 km away.
  const near = { lat: RESTAURANT.lat + 0.088, lng: RESTAURANT.lng + 0.09 };
  const [farAway] = (await createActors({ restaurants: 1, near })).restaurants as [Actor];
  const waiting = await createReadyOrder();
  await pool.query('UPDATE orders SET restaurant_id = $2 WHERE id = $1', [waiting, farAway.id]);
  await expectOffered(await createReadyOrder(north(-1)), nearest);
});

// Restaurants and riders who signed up on the web page, at the same place as the test users.
const signUp = (user: Actor) => pool.query('UPDATE users SET signed_up = true WHERE id = $1', [user.id]);

async function createSignedUpKitchen(): Promise<Actor> {
  const [kitchen] = (await createActors({ restaurants: 1 })).restaurants as [Actor];
  await signUp(kitchen);
  await pool.query(`UPDATE restaurants SET menu = '[{"name":"Dosa","price_paise":8000}]' WHERE id = $1`, [kitchen.id]);
  return kitchen;
}

test('riders who signed up never get orders of test restaurants, and test riders never those of the others', async () => {
  const [stranger, tester] = (await createRiders(2)) as [Actor, Actor];
  await signUp(stranger); // the nearest one
  const kitchen = await createSignedUpKitchen();
  const testOrder = await createReadyOrder();
  const kitchenOrder = await createReadyOrder(RESTAURANT, kitchen);
  await expectOffered(testOrder, tester);
  await expectOffered(kitchenOrder, stranger);
  expect(await listOffers(tester)).toHaveLength(1);
});

test('an order waits when only riders of the other kind are near', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  const kitchenOrder = await createReadyOrder(RESTAURANT, await createSignedUpKitchen());
  expect(await dispatchOrder(pool, redis, kitchenOrder)).toBe(10_000);
  await signUp(rider);
  expect(await dispatchOrder(pool, redis, await createReadyOrder())).toBe(10_000);
  expect(await listOffers(rider)).toEqual([]);
  await expectOffered(kitchenOrder, rider);
});

test('riders and waiting orders of people who signed up do not change what counts as a surge for test orders', async () => {
  const { busy, nearest } = await createBusyAndNearestRider();
  const kitchen = await createSignedUpKitchen();
  for (let count = 0; count < 3; count++) await createReadyOrder(RESTAURANT, kitchen);
  const calm = await createReadyOrder(north(-1));
  await expectOffered(calm, nearest); // three orders wait, but not for these riders
  await cancelAsAdmin(calm);

  const [stranger] = (await createRiders(1)) as [Actor];
  await signUp(stranger); // free, but not for these orders
  const [first, second] = [await createReadyOrder(north(-1)), await createReadyOrder(north(-1))];
  await expectOffered(first, busy);
  await expectOffered(second, nearest);
});

const setReadyHoursAgo = (orderId: string, hours: number) =>
  pool.query("UPDATE order_events SET created_at = now() - make_interval(hours => $2) WHERE order_id = $1 AND status = 'READY'", [orderId, hours]);

test('for restaurants who signed up the search ends after two hours, for test restaurants never', async () => {
  const kitchen = await createSignedUpKitchen();
  const forgotten = await createReadyOrder(RESTAURANT, kitchen);
  const [stranger, tester] = (await createRiders(2)) as [Actor, Actor];
  await signUp(stranger);
  await setReadyHoursAgo(forgotten, 3);
  expect(await dispatchOrder(pool, redis, forgotten)).toBeNull();
  expect(await listOffers(stranger)).toEqual([]);

  // Only the time since the food was ready counts, however long the kitchen needed.
  const slowlyCooked = await createReadyOrder(RESTAURANT, kitchen);
  await pool.query("UPDATE orders SET created_at = now() - interval '5 hours' WHERE id = $1", [slowlyCooked]);
  await expectOffered(slowlyCooked, stranger);

  const testOrder = await createReadyOrder();
  await setReadyHoursAgo(testOrder, 300);
  await expectOffered(testOrder, tester);
});

test('when the search ends while an offer is open, the rider can still accept it, or gets the place back', async () => {
  const kitchen = await createSignedUpKitchen();
  const [rider] = (await createRiders(1)) as [Actor];
  await signUp(rider);
  const [accepted, ignored] = [await createReadyOrder(RESTAURANT, kitchen), await createReadyOrder(RESTAURANT, kitchen)];
  for (const orderId of [accepted, ignored]) {
    await expectOffered(orderId, rider);
    await setReadyHoursAgo(orderId, 3);
    expect(await dispatchOrder(pool, redis, orderId)).toBeGreaterThan(29_000);
  }
  const offer = (await listOffers(rider)).find(({ order_id }) => order_id === accepted)!;
  expect((await accept(rider, offer.offer_id)).statusCode).toBe(200);

  await letOfferExpire(ignored);
  expect(await dispatchOrder(pool, redis, ignored)).toBe(0); // look again at once
  expect(await dispatchOrder(pool, redis, ignored)).toBeNull();
  expect(await loadOf(rider)).toBe(1);
  await expectNoViolations();
});

// From here on, the real queue and its worker do the work.
async function withDispatcher(work: () => Promise<void>, refillEveryMs?: number, dispatcherPool = pool): Promise<void> {
  dispatcher = startDispatcher(dispatcherPool, redis, app.log, refillEveryMs);
  try {
    await work();
  } finally {
    await dispatcher.close();
  }
}

test('the queue offers an order as soon as it is ready', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  await withDispatcher(async () => {
    const orderId = await createReadyOrder();
    await expect.poll(() => listOffers(rider)).toEqual([{ offer_id: expect.any(String), order_id: orderId }]);
  });
});

test('the queue moves on to the next rider when the time is over', async () => {
  const [, second] = (await createRiders(2)) as [Actor, Actor];
  const orderId = await createReadyOrder();
  await dispatchOrder(pool, redis, orderId);
  await pool.query("UPDATE offers SET expires_at = now() + interval '1 second' WHERE order_id = $1", [orderId]);
  await withDispatcher(async () => {
    await expect.poll(() => listOffers(second), { timeout: 3_000 }).toHaveLength(1);
  });
});

test('a delivered order frees a place for a waiting order at once, also when older orders have no rider near', async () => {
  const [rider] = (await createRiders(1, 1)) as [Actor];
  const farAway = (await createActors({ restaurants: 1, near: { lat: 28.6, lng: 77.2 } })).restaurants[0]!;
  await withDispatcher(async () => {
    const first = await createReadyOrder();
    await expect.poll(() => listOffers(rider)).toHaveLength(1);
    await accept(rider, (await listOffers(rider))[0]!.offer_id);
    const unreachable = await createReadyOrder();
    await pool.query('UPDATE orders SET restaurant_id = $2 WHERE id = $1', [unreachable, farAway.id]);
    const waiting = await createReadyOrder();
    // Both looked for a rider, found none, and will look again in 10 seconds.
    const nextLook = async (orderId: string) => Number(await redis.zscore('dispatch:queue', orderId));
    for (const orderId of [unreachable, waiting]) {
      await expect.poll(() => nextLook(orderId)).toBeGreaterThan(Date.now() + 5_000);
    }
    await setStatus(first, 'PICKED_UP', rider);
    await setStatus(first, 'DELIVERED', rider);
    await expect.poll(() => listOffers(rider), { timeout: 3_000 }).toHaveLength(1);
  });
});

test('older orders of people who signed up do not hold up a waiting test order when a place becomes free', async () => {
  const kitchen = await createSignedUpKitchen();
  const [rider] = (await createRiders(1, 1)) as [Actor];
  await withDispatcher(async () => {
    const first = await createReadyOrder();
    await expect.poll(() => listOffers(rider)).toHaveLength(1);
    await accept(rider, (await listOffers(rider))[0]!.offer_id);
    const older = await Promise.all(Array.from({ length: 8 }, () => createReadyOrder(RESTAURANT, kitchen)));
    const waiting = await createReadyOrder();
    const nextLook = async (orderId: string) => Number(await redis.zscore('dispatch:queue', orderId));
    for (const orderId of [...older, waiting]) {
      await expect.poll(() => nextLook(orderId)).toBeGreaterThan(Date.now() + 5_000);
    }
    await setStatus(first, 'PICKED_UP', rider);
    await setStatus(first, 'DELIVERED', rider);
    await expect.poll(async () => (await listOffers(rider)).map(({ order_id }) => order_id), { timeout: 3_000 }).toEqual([waiting]);
  });
});

test('while no rider is online, a waiting order does not use Postgres', async () => {
  await withDispatcher(async () => {
    await createReadyOrder();
    let queryCount = 0;
    const countQuery = () => queryCount++;
    pool.on('acquire', countQuery);
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // the worker checks its queue about three times
    pool.off('acquire', countQuery);
    expect(queryCount).toBe(0);

    const [rider] = (await createRiders(1)) as [Actor];
    await expect.poll(() => listOffers(rider), { timeout: 3_000 }).toHaveLength(1);
  }, 100);
});

test('orders missing in the queue are found at the start and while the app runs', async () => {
  const riders = await createRiders(3, 1);
  const allOffers = async () => (await Promise.all(riders.map(listOffers))).flat();
  await createReadyOrder(); // before the start
  await withDispatcher(async () => {
    await expect.poll(allOffers).toHaveLength(1);

    dispatcher = { ...dispatcher, queueOrder: async () => {} }; // the app never got to queue this one
    await createReadyOrder();
    await expect.poll(allOffers, { timeout: 3_000 }).toHaveLength(2);

    await pool.query("UPDATE offers SET expires_at = now() + interval '1 second'");
    await redis.del('dispatch:queue'); // Redis lost the queue, but the connection stayed open
    await expect.poll(async () => (await pool.query("SELECT FROM offers WHERE status = 'EXPIRED'")).rowCount, { timeout: 4_000 }).toBe(2);
    await expect.poll(allOffers).toHaveLength(2);
  }, 300);
});

test('one order that hangs does not stop the others', async () => {
  const [rider] = (await createRiders(1)) as [Actor];
  const hanging = await createReadyOrder(); // no worker is running yet
  const other = await createAcceptedOrder();
  const impatientPool = createPool(database.url, app.log, 500);
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT FROM orders WHERE id = $1 FOR UPDATE', [hanging]);
    await withDispatcher(
      async () => {
        // The worker has taken the hanging order when its next look is in the future.
        const nextLook = async () => Number(await redis.zscore('dispatch:queue', hanging));
        await expect.poll(nextLook).toBeGreaterThan(Date.now());
        await setStatus(other, 'READY', restaurant);
        const offeredOrders = async () => (await listOffers(rider)).map((offer) => offer.order_id);
        await expect.poll(offeredOrders, { timeout: 3_000 }).toEqual([other]);
      },
      undefined,
      impatientPool,
    );
  } finally {
    blocker.release(true); // closes the connection, which also ends the lock
    await impatientPool.end();
  }
});
