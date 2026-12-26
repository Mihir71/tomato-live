import type { FastifyBaseLogger } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { Order } from '../orders/orders.ts';
import { readRiderLocations } from '../riders/rider-locations.ts';
import { calculateEta, type Eta } from '../tracking/eta.ts';
import { readDelayReason, type DelayReason } from './delays.ts';

// Everything support may say about an order, as true and finished sentences.
export type OrderFacts = {
  etaMinutes: number | null;
  delayReason: DelayReason | null;
  statusSentences: string[];
  delaySentences: string[];
};

const SLOW_STEPS: Record<DelayReason, string> = {
  PAYMENT: 'the payment took long',
  RESTAURANT_ACCEPTANCE: 'the restaurant took long to accept it',
  KITCHEN: 'the food took long to prepare',
  FINDING_RIDER: 'it took long to find a rider',
  RIDER_PICKUP: 'the rider took long to pick up the food',
  RIDE_TO_CUSTOMER: 'the ride to the drop address took long',
};

const SEARCH_HAS_ENDED = 'The food is ready, but we found no rider and have stopped looking.';
const LATE_WITHOUT_RIDER = 'The order is late because we found no rider.';

// Everything at once, for when nobody picks the sentences that fit the question.
export function joinAllFacts({ statusSentences, delaySentences }: OrderFacts): string {
  return [...statusSentences, ...delaySentences].join(' ');
}

export async function readOrderFacts(
  pool: Pool,
  redis: Redis,
  log: FastifyBaseLogger,
  order: Order,
): Promise<OrderFacts> {
  const searchHasEnded = order.status === 'READY' && order.rider_id === null && (await hasSearchEnded(pool, order.id));
  const [eta, delayReason] = await Promise.all([
    searchHasEnded ? null : readEta(pool, redis, log, order), // without a rider, the food will not arrive
    // After two hours without a rider, this is the reason that counts, even if an earlier step took longer.
    searchHasEnded ? ('FINDING_RIDER' as const) : order.status === 'CANCELLED' ? null : readDelayReason(pool, order.id),
  ]);
  const etaMinutes = eta && Math.ceil(eta.seconds / 60);
  return {
    etaMinutes,
    delayReason,
    statusSentences: [searchHasEnded ? SEARCH_HAS_ENDED : statusSentence(order), ...(eta && etaMinutes ? [etaSentence(eta.quality, etaMinutes)] : [])],
    delaySentences: [searchHasEnded ? LATE_WITHOUT_RIDER : delaySentence(order, delayReason)],
  };
}

// One query reads the order and its offers together, so an order that a rider accepts at this moment never counts.
// An offer that ran out may still be PENDING, because the worker closes offers only while riders are online.
async function hasSearchEnded(pool: Pool, orderId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `SELECT FROM rider_searches
     WHERE id = $1 AND has_ended
       AND NOT EXISTS (SELECT FROM offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now())`,
    [orderId],
  );
  return rowCount === 1;
}

async function readEta(pool: Pool, redis: Redis, log: FastifyBaseLogger, order: Order): Promise<Eta | null> {
  // Nobody knows when an unpaid order will be paid.
  if (!order.paid) return null;
  const { rows } = await pool.query<{ lat: number; lng: number }>('SELECT lat, lng FROM restaurants WHERE id = $1', [
    order.restaurant_id,
  ]);
  try {
    const riderIds = order.rider_id === null ? [] : [order.rider_id];
    const [riderLocation = null] = (await readRiderLocations(redis, riderIds)).values();
    return calculateEta({ ...order, restaurant: rows[0]! }, riderLocation);
  } catch (error) {
    // The rest of the answer does not need Redis.
    log.warn({ reason: (error as Error).message }, 'Support answers without an ETA');
    return null;
  }
}

function statusSentence(order: Order): string {
  switch (order.status) {
    case 'PLACED':
      return order.paid
        ? 'The order is paid and is waiting for the restaurant to accept it.'
        : 'The order is waiting for the payment.';
    case 'ACCEPTED':
      return 'The restaurant has accepted the order and is preparing the food.';
    case 'READY':
      return order.rider_id === null
        ? 'The food is ready and we are looking for a rider.'
        : 'The food is ready and a rider is coming to pick it up.';
    case 'PICKED_UP':
      return 'The rider has picked up the food and is on the way.';
    case 'DELIVERED':
      return 'The order has been delivered.';
    case 'CANCELLED':
      return 'The order was cancelled.';
  }
}

function etaSentence(quality: Eta['quality'], minutes: number): string {
  if (quality === 'rough') return `It should arrive in roughly ${minutes} minutes.`;
  if (quality === 'live') return `It should arrive in about ${minutes} minutes.`;
  return `We have not heard from the rider for a moment, but from the last known position it is about ${minutes} minutes away.`;
}

function delaySentence({ status }: Order, reason: DelayReason | null): string {
  if (status === 'CANCELLED') return 'A cancelled order will not arrive.';
  const verb = status === 'DELIVERED' ? 'was' : 'is';
  return reason ? `The order ${verb} late because ${SLOW_STEPS[reason]}.` : `The order ${verb} not late.`;
}
