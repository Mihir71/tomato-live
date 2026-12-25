// Plays a busy evening against a running app: riders move, orders arrive, riders accept and deliver them,
// and every customer follows the order live.
// Usage: npm run simulate
// Change it with RIDERS, ORDERS, ORDER_SECONDS and API_URL. The app needs EVAL_ENABLED=true and the same PAYMENT_WEBHOOK_SECRET.
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { signWebhook } from '../src/payments/webhook-signature.ts';

const API_URL = process.env.API_URL ?? 'http://localhost:3000';
const RIDER_COUNT = readNumber('RIDERS', 100);
const ORDER_COUNT = readNumber('ORDERS', 200);
const ORDERS_ARRIVE_IN_SECONDS = readNumber('ORDER_SECONDS', 120);
const RESTAURANT_COUNT = 10;
const CUSTOMER_COUNT = 20;
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
if (!WEBHOOK_SECRET) throw new Error('Set PAYMENT_WEBHOOK_SECRET in .env to the same value as the app');

const CITY_CENTRE = { lat: 12.9716, lng: 77.5946 };
const CITY_SIZE_DEGREES = 0.05; // about 5 km
const RIDER_CAPACITY = 2;
const STEP_DEGREES = CITY_SIZE_DEGREES / 100; // a rider moves up to about 25 metres between two positions
const PING_SECONDS = 5;
const CHECK_OFFERS_SECONDS = 2;
const DELIVERY_SECONDS = 10; // much faster than real life, so the test stays short
const IGNORED_OFFER_SHARE = 0.05; // riders do not react to 5% of the offers, so some run out of time
const GIVE_UP_AFTER_SECONDS = 180;
const STREAMS_END_WITHIN_SECONDS = 10; // after the last delivery
const REQUEST_TIMEOUT_MS = 30_000;
const SHOW_PROGRESS_EVERY_MS = 15_000;

function readNumber(name: string, standard: number): number {
  const value = Number(process.env[name] ?? standard);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number above 0`);
  return value;
}

type Actor = { id: string; token: string };
type Offer = { offer_id: string; order_id: string };

const failedRequests: string[] = [];
let ordersStillArriving = true;
const readyAt = new Map<string, number>();
const offeredAt = new Map<string, number>();
const acceptedBy = new Map<string, Set<string>>();
const deliveredOrders = new Set<string>();
let failedDeliveries = 0;
const olderOrders = new Set<string>();
const pickedUpAt = new Map<string, number>();
const secondsToCustomer: number[] = []; // from the rider's request until the customer sees the pickup
let positionsSeen = 0;
let openStreamCount = 0;
const problems: string[] = [];

async function call(method: string, path: string, token?: string, body?: object, headers: Record<string, string> = {}) {
  try {
    const response = await fetch(API_URL + path, {
      method,
      headers: {
        ...(body && { 'content-type': 'application/json' }),
        ...(token && { authorization: `Bearer ${token}` }),
        ...headers,
      },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const json = await response.json();
    if (response.status >= 500) failedRequests.push(`${method} ${path}: ${response.status} ${JSON.stringify(json)}`);
    return { status: response.status, json };
  } catch (error) {
    const { message, cause } = error as Error;
    failedRequests.push(`${method} ${path}: ${message} ${cause instanceof Error ? cause.message : ''}`);
    return { status: 0, json: {} };
  }
}

async function pay(orderId: string, amount: number): Promise<void> {
  const body = { id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } };
  const seconds = String(Math.floor(Date.now() / 1000));
  const signature = signWebhook(Buffer.from(JSON.stringify(body)), seconds, WEBHOOK_SECRET!);
  await call('POST', '/api/payments/webhook', undefined, body, { 'x-signature': `t=${seconds},v1=${signature}` });
}

// The customer follows the order live until it is delivered.
async function follow(orderId: string, customer: Actor): Promise<void> {
  openStreamCount++;
  let status = '';
  try {
    const response = await fetch(`${API_URL}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${customer.token}` },
    });
    if (!response.ok) throw new Error(`status ${response.status}`);
    let text = '';
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const messages = text.split('\n\n');
      text = messages.pop()!;
      for (const message of messages) {
        const update = JSON.parse(message.slice('data: '.length));
        if (update.rider_location) positionsSeen++;
        if (update.status === 'PICKED_UP' && status !== 'PICKED_UP') {
          secondsToCustomer.push((Date.now() - pickedUpAt.get(orderId)!) / 1000);
        }
        status = update.status;
      }
    }
    if (status !== 'DELIVERED') problems.push(`The stream of order ${orderId} ended at ${status}`);
  } catch (error) {
    problems.push(`The stream of order ${orderId} broke: ${(error as Error).message}`);
  } finally {
    openStreamCount--;
  }
}

async function placeOrder(customer: Actor, restaurant: Actor): Promise<void> {
  const body = { restaurant_id: restaurant.id, items: [{ name: 'Thali', price: 150, quantity: 1 }], drop: CITY_CENTRE };
  const placed = await call('POST', '/api/orders', customer.token, body, { 'idempotency-key': randomUUID() });
  if (placed.status !== 201) {
    problems.push(`An order could not be placed: ${placed.status}`);
    return;
  }
  const order = placed.json;
  void follow(order.id, customer);
  await pay(order.id, order.total);
  await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'ACCEPTED' });
  const ready = await call('POST', `/api/orders/${order.id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status === 200) readyAt.set(order.id, Date.now());
  else problems.push(`An order could not be made ready: ${ready.status}`);
}

const workIsLeft = () => ordersStillArriving || deliveredOrders.size + failedDeliveries < readyAt.size;

async function ride(rider: Actor): Promise<void> {
  const randomDistance = (size: number) => (Math.random() - 0.5) * size;
  const position = {
    lat: CITY_CENTRE.lat + randomDistance(CITY_SIZE_DEGREES),
    lng: CITY_CENTRE.lng + randomDistance(CITY_SIZE_DEGREES),
  };
  const seenOffers = new Set<string>(); // a slow app may list an offer again while we are still accepting it
  let carrying = 0;

  async function sendPositions(): Promise<void> {
    await sleep(Math.random() * PING_SECONDS * 1000); // real riders do not all send at the same moment
    while (workIsLeft()) {
      position.lat += randomDistance(STEP_DEGREES);
      position.lng += randomDistance(STEP_DEGREES);
      await call('POST', `/api/riders/${rider.id}/location`, rider.token, position);
      await sleep(PING_SECONDS * 1000);
    }
  }

  async function deliver(offer: Offer): Promise<void> {
    const accepted = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token);
    if (accepted.status !== 200) return;
    acceptedBy.set(offer.order_id, (acceptedBy.get(offer.order_id) ?? new Set()).add(rider.id));
    carrying++;
    if (carrying > RIDER_CAPACITY) problems.push(`Rider ${rider.id} carried ${carrying} orders`);
    pickedUpAt.set(offer.order_id, Date.now());
    await call('POST', `/api/orders/${offer.order_id}/status`, rider.token, { status: 'PICKED_UP' });
    await sleep(DELIVERY_SECONDS * 1000);
    carrying--; // before the request, because the app may give the place away before we read the answer
    const delivered = await call('POST', `/api/orders/${offer.order_id}/status`, rider.token, { status: 'DELIVERED' });
    // Riders also get orders that were already waiting before this run. They are delivered, but not counted.
    if (!readyAt.has(offer.order_id)) {
      olderOrders.add(offer.order_id);
      return;
    }
    if (delivered.status === 200) deliveredOrders.add(offer.order_id);
    else {
      failedDeliveries++;
      problems.push(`Order ${offer.order_id} could not be delivered: ${delivered.status}`);
    }
  }

  async function answerOffers(): Promise<void> {
    await sleep(Math.random() * CHECK_OFFERS_SECONDS * 1000);
    while (workIsLeft()) {
      const { json } = await call('GET', `/api/riders/${rider.id}/offers`, rider.token);
      for (const offer of (json.offers ?? []) as Offer[]) {
        if (!offeredAt.has(offer.order_id)) offeredAt.set(offer.order_id, Date.now());
        if (seenOffers.has(offer.offer_id)) continue;
        seenOffers.add(offer.offer_id);
        if (Math.random() >= IGNORED_OFFER_SHARE) void deliver(offer);
      }
      await sleep(CHECK_OFFERS_SECONDS * 1000);
    }
  }

  await Promise.all([sendPositions(), answerOffers()]);
}

const actors = await call('POST', '/api/eval/actors', undefined, {
  riders: RIDER_COUNT,
  restaurants: RESTAURANT_COUNT,
  customers: CUSTOMER_COUNT,
  near: CITY_CENTRE,
  rider_capacity: RIDER_CAPACITY,
});
if (actors.status !== 200) throw new Error(`Test users could not be created: ${actors.status}`);
const { riders, restaurants, customers } = actors.json as Record<string, Actor[]>;

console.log(`${RIDER_COUNT} riders, ${ORDER_COUNT} orders in ${ORDERS_ARRIVE_IN_SECONDS} seconds, on ${API_URL}`);
const progress = setInterval(
  () => console.log(`ready ${readyAt.size}, accepted ${acceptedBy.size}, delivered ${deliveredOrders.size}`),
  SHOW_PROGRESS_EVERY_MS,
);
const allRiders = Promise.all(riders!.map(ride));
await sleep(PING_SECONDS * 1000); // until every rider has sent a position

const placedOrders: Promise<void>[] = [];
for (let orderNumber = 0; orderNumber < ORDER_COUNT; orderNumber++) {
  placedOrders.push(placeOrder(customers![orderNumber % customers!.length]!, restaurants![orderNumber % restaurants!.length]!));
  await sleep((ORDERS_ARRIVE_IN_SECONDS * 1000) / ORDER_COUNT);
}
await Promise.all(placedOrders);
ordersStillArriving = false;
await Promise.race([allRiders, sleep(GIVE_UP_AFTER_SECONDS * 1000)]);
clearInterval(progress);

for (let second = 0; second < STREAMS_END_WITHIN_SECONDS && openStreamCount > 0; second++) await sleep(1000);
if (openStreamCount > 0) problems.push(`${openStreamCount} streams did not end after the delivery`);

const secondsToOffer = [...offeredAt].map(([orderId, time]) => Math.max(0, time - (readyAt.get(orderId) ?? time)) / 1000);
function summarize(seconds: number[]): string {
  const sorted = seconds.sort((first, second) => first - second);
  const percentile = (share: number) => sorted[Math.floor(sorted.length * share)]?.toFixed(1);
  return `half under ${percentile(0.5)}, 95% under ${percentile(0.95)}, slowest ${sorted.at(-1)?.toFixed(1)}`;
}
for (const [orderId, riderIds] of acceptedBy) {
  if (riderIds.size > 1) problems.push(`Order ${orderId} was given to ${riderIds.size} riders`);
}
if (deliveredOrders.size < ORDER_COUNT) problems.push(`${ORDER_COUNT - deliveredOrders.size} orders were not delivered`);

console.log(`Delivered: ${deliveredOrders.size} of ${ORDER_COUNT}`);
console.log(`Seconds until a rider saw the order: ${summarize(secondsToOffer)}`);
console.log(`Seconds until the customer saw the pickup: ${summarize(secondsToCustomer)} (${secondsToCustomer.length} orders)`);
console.log(`Rider positions seen by customers: ${positionsSeen}`);
if (olderOrders.size > 0) console.log(`Also delivered ${olderOrders.size} orders from before this run`);
console.log(`Failed requests: ${failedRequests.length}`);
for (const failedRequest of failedRequests.slice(0, 10)) console.log(`  ${failedRequest}`);
console.log(problems.length === 0 ? 'No problems: no order had two riders, no rider had too many orders' : `PROBLEMS:\n${problems.join('\n')}`);
process.exit(problems.length === 0 ? 0 : 1);
