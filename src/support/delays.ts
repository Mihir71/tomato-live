import type { Pool } from 'pg';
import { z } from 'zod';
import { orderStatusSchema } from '../orders/orders.ts';

export const delayReasonSchema = z.enum([
  'PAYMENT',
  'RESTAURANT_ACCEPTANCE',
  'KITCHEN',
  'FINDING_RIDER',
  'RIDER_PICKUP',
  'RIDE_TO_CUSTOMER',
]);
export type DelayReason = z.infer<typeof delayReasonSchema>;

export const lateOrderSchema = z.object({
  order_id: z.string(),
  status: orderStatusSchema,
  reason: delayReasonSchema,
  // How much longer than its limit this step took, or has taken so far.
  minutes_over: z.number(),
});
type LateOrder = z.infer<typeof lateOrderSchema>;

export const MAX_LISTED_ORDERS = 100;
export const LISTED_HOURS = 24;

// An order is late when one of its steps took longer than its limit. The reason is the step that is furthest over.
// The limits are our own estimates. A step that has not started has no start time, so it can never be late.
// Accepting an offer sets its expires_at to that moment, see acceptOffer.
// Add this after FROM orders: it gives every late order one row with reason and seconds_over, and other orders none.
const DELAY_OF_ORDER = `LATERAL (
  SELECT reason, extract(epoch FROM coalesce(finished_at, now()) - started_at - time_limit)::float8 AS seconds_over
  FROM (
    SELECT (SELECT min(created_at) FROM payments WHERE order_id = orders.id) AS paid_at,
           (SELECT expires_at FROM offers WHERE order_id = orders.id AND status IN ('ACCEPTED', 'COMPLETED')) AS rider_accepted_at,
           min(created_at) FILTER (WHERE status = 'ACCEPTED') AS accepted_at,
           min(created_at) FILTER (WHERE status = 'READY') AS ready_at,
           min(created_at) FILTER (WHERE status = 'PICKED_UP') AS picked_up_at,
           min(created_at) FILTER (WHERE status = 'DELIVERED') AS delivered_at
    FROM order_events WHERE order_id = orders.id
  ) AS history,
  LATERAL (VALUES
    ('PAYMENT',               orders.created_at,  paid_at,           interval '5 minutes'),
    ('RESTAURANT_ACCEPTANCE', paid_at,            accepted_at,       interval '5 minutes'),
    ('KITCHEN',               accepted_at,        ready_at,          interval '20 minutes'),
    ('FINDING_RIDER',         ready_at,           rider_accepted_at, interval '5 minutes'),
    ('RIDER_PICKUP',          rider_accepted_at,  picked_up_at,      interval '15 minutes'),
    ('RIDE_TO_CUSTOMER',      picked_up_at,       delivered_at,      interval '30 minutes')
  ) AS step (reason, started_at, finished_at, time_limit)
  WHERE coalesce(finished_at, now()) - started_at > time_limit
  ORDER BY seconds_over DESC
  LIMIT 1
) AS delay`;

// Null when the order is not late. Do not ask this about a cancelled order: its next step never ends.
export async function readDelayReason(pool: Pool, orderId: string): Promise<DelayReason | null> {
  const { rows } = await pool.query<{ reason: DelayReason }>(
    `SELECT reason FROM orders, ${DELAY_OF_ORDER} WHERE orders.id = $1`,
    [orderId],
  );
  return rows[0]?.reason ?? null;
}

// The recent late orders that can still be helped, the longest delay first.
export async function listLateOrders(pool: Pool): Promise<{ total: number; orders: LateOrder[] }> {
  const { rows } = await pool.query<LateOrder & { total: number }>(
    `SELECT orders.id AS order_id, orders.status, reason, ceil(seconds_over / 60) AS minutes_over,
            count(*) OVER ()::int AS total
     FROM orders, ${DELAY_OF_ORDER}
     WHERE orders.status NOT IN ('DELIVERED', 'CANCELLED') AND orders.created_at > now() - make_interval(hours => $2)
     ORDER BY seconds_over DESC
     LIMIT $1`,
    [MAX_LISTED_ORDERS, LISTED_HOURS],
  );
  return { total: rows[0]?.total ?? 0, orders: rows };
}
