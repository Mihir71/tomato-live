import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import type { Role, User } from '../auth/auth.ts';
import { closeOffer } from '../dispatch/offers.ts';
import { AppError } from '../shared/errors.ts';
import { locationSchema } from '../shared/location.ts';
import { inTransaction } from '../shared/postgres.ts';
import { lockOrder } from './lock-order.ts';

// With these limits the largest total is 1,000,000,000 paise, which fits the integer column.
const MAX_ITEMS = 50;
const MAX_QUANTITY = 20;
const MAX_PRICE_IN_RUPEES = 10_000;

const PAISE_PER_RUPEE = 100;

export const orderStatusSchema = z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']);
type OrderStatus = z.infer<typeof orderStatusSchema>;

// Every order starts as PLACED, so nobody can set that.
export const nextStatusSchema = orderStatusSchema.exclude(['PLACED']);
type NextStatus = z.infer<typeof nextStatusSchema>;

// For each new status: who may set it, and which statuses it may follow.
const STATUS_STEPS: Record<NextStatus, Partial<Record<Role, OrderStatus[]>>> = {
  ACCEPTED: { restaurant: ['PLACED'] },
  READY: { restaurant: ['ACCEPTED'] },
  PICKED_UP: { rider: ['READY'] },
  DELIVERED: { rider: ['PICKED_UP'] },
  CANCELLED: {
    customer: ['PLACED'],
    restaurant: ['PLACED', 'ACCEPTED'],
    admin: ['PLACED', 'ACCEPTED', 'READY'],
  },
};

const newOrderItemSchema = z.object({
  // Postgres cannot store the character \0 in text.
  name: z.string().trim().min(1).max(200).regex(/^[^\0]*$/, 'Must not contain a null character'),
  // Rupees, with at most two decimals.
  price: z.number().min(0.01).max(MAX_PRICE_IN_RUPEES).multipleOf(0.01),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

export const newOrderSchema = z.object({
  // Lowercase, so the same id written in capitals still counts as the same order.
  restaurant_id: z.uuid().toLowerCase(),
  items: z.array(newOrderItemSchema).min(1).max(MAX_ITEMS),
  drop: locationSchema,
});

export const orderSchema = z.object({
  id: z.string(),
  status: orderStatusSchema,
  total: z.number(),
  paid: z.boolean(),
  // In rupees. Money we received but may not keep: the order was cancelled, or it was paid twice.
  refund_due: z.number(),
  customer_id: z.string(),
  restaurant_id: z.string(),
  rider_id: z.string().nullable(),
  // Without the limits for new orders, so changing a limit never makes an old order unreadable.
  items: z.array(z.object({ name: z.string(), price: z.number(), quantity: z.number() })),
  drop: z.object({ lat: z.number(), lng: z.number() }),
  created_at: z.string(),
});

type NewOrder = z.infer<typeof newOrderSchema>;
export type Order = z.infer<typeof orderSchema>;

type OrderRow = Pick<Order, 'id' | 'status' | 'customer_id' | 'restaurant_id' | 'rider_id'> & {
  total_paise: number;
  received_paise: number;
  drop_lat: number;
  drop_lng: number;
  created_at: Date;
  items: { name: string; price_paise: number; quantity: number }[];
};

// Saves the order, its items and its first history row together, and returns the order's id.
// Repeating a request with the same key returns the id of the order it already made.
export async function createOrder(
  pool: Pool,
  customerId: string,
  idempotencyKey: string,
  newOrder: NewOrder,
): Promise<string> {
  // Rounding removes the tiny errors of decimals: 19.99 * 100 is 1998.9999999999998.
  const pricesInPaise = newOrder.items.map((item) => Math.round(item.price * PAISE_PER_RUPEE));
  const quantities = newOrder.items.map((item) => item.quantity);
  const names = newOrder.items.map((item) => item.name);
  const totalInPaise = pricesInPaise.reduce((sum, priceInPaise, index) => sum + priceInPaise * quantities[index]!, 0);
  // The checked order always has its fields in the same sequence, so equal orders give equal fingerprints.
  const requestHash = createHash('sha256').update(JSON.stringify(newOrder)).digest('hex');

  return inTransaction(pool, async (client) => {
    // Inserts nothing if the restaurant does not exist or the key was used before.
    // If another request is using the same key right now, Postgres waits here until that one has finished.
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, total_paise, drop_lat, drop_lng, idempotency_key, request_hash)
       SELECT $1, id, $3, $4, $5, $6, $7 FROM restaurants WHERE id = $2
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING id`,
      [
        customerId,
        newOrder.restaurant_id,
        totalInPaise,
        newOrder.drop.lat,
        newOrder.drop.lng,
        idempotencyKey,
        requestHash,
      ],
    );
    const orderId = rows[0]?.id;
    if (!orderId) return findRepeatedOrder(client, customerId, idempotencyKey, requestHash);

    // One query for all items: unnest turns the three lists into rows, and ORDINALITY numbers them.
    await client.query(
      `INSERT INTO order_items (order_id, line_number, name, price_paise, quantity)
       SELECT $1, line_number, name, price_paise, quantity
       FROM unnest($2::text[], $3::integer[], $4::integer[])
         WITH ORDINALITY AS item (name, price_paise, quantity, line_number)`,
      [orderId, names, pricesInPaise, quantities],
    );
    await client.query("INSERT INTO order_events (order_id, status, actor_id) VALUES ($1, 'PLACED', $2)", [
      orderId,
      customerId,
    ]);
    return orderId;
  });
}

// Called when no order was inserted: either the key was used before, or the restaurant does not exist.
async function findRepeatedOrder(
  client: PoolClient,
  customerId: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string; request_hash: string }>(
    'SELECT id, request_hash FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
    [customerId, idempotencyKey],
  );
  const earlierOrder = rows[0];
  if (!earlierOrder) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'This restaurant does not exist');
  if (earlierOrder.request_hash !== requestHash) {
    throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used for a different order');
  }
  return earlierOrder.id;
}

// Moves an order one step forward, or cancels it, and writes the step in its history.
export async function changeStatus(pool: Pool, orderId: string, newStatus: NextStatus, user: User): Promise<Order> {
  return inTransaction(pool, async (client) => {
    await lockOrder(client, orderId);
    const order = await readOrder(client, orderId);

    const allowedFrom = STATUS_STEPS[newStatus][user.role];
    if (!allowedFrom || !isPartOfOrder(order, user)) {
      throw new AppError(403, 'FORBIDDEN', `You may not set this order to ${newStatus}`);
    }
    if (!allowedFrom.includes(order.status)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `An order that is ${order.status} cannot become ${newStatus}`);
    }
    if (newStatus === 'ACCEPTED' && !order.paid) {
      throw new AppError(409, 'PAYMENT_REQUIRED', 'An order can be accepted only after it is paid');
    }

    await client.query('UPDATE orders SET status = $2 WHERE id = $1', [orderId, newStatus]);
    await client.query('INSERT INTO order_events (order_id, status, actor_id) VALUES ($1, $2, $3)', [
      orderId,
      newStatus,
      user.id,
    ]);
    // The rider has a free place again.
    if (newStatus === 'DELIVERED') await closeOffer(client, orderId, 'COMPLETED');
    if (newStatus === 'CANCELLED') await closeOffer(client, orderId, 'WITHDRAWN');
    return readOrder(client, orderId);
  });
}

export async function readOrder(database: Pool | PoolClient, orderId: string): Promise<Order> {
  // float8, because pg returns the normal result of sum() as text.
  const { rows } = await database.query<OrderRow>(
    `SELECT id, status, customer_id, restaurant_id, rider_id, total_paise, drop_lat, drop_lng, created_at,
            (SELECT coalesce(sum(amount_paise), 0)::float8 FROM payments WHERE order_id = orders.id) AS received_paise,
            (SELECT json_agg(order_items ORDER BY line_number) FROM order_items WHERE order_id = orders.id) AS items
     FROM orders WHERE id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row) throw new AppError(404, 'ORDER_NOT_FOUND', 'This order does not exist');

  const paid = row.received_paise > 0;
  const amountToKeepPaise = paid && row.status !== 'CANCELLED' ? row.total_paise : 0;

  return {
    id: row.id,
    status: row.status,
    total: row.total_paise / PAISE_PER_RUPEE,
    paid,
    refund_due: (row.received_paise - amountToKeepPaise) / PAISE_PER_RUPEE,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items.map((item) => ({
      name: item.name,
      price: item.price_paise / PAISE_PER_RUPEE,
      quantity: item.quantity,
    })),
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    created_at: row.created_at.toISOString(),
  };
}

// Refuses everyone who is not part of the order.
export async function readOwnOrder(pool: Pool, orderId: string, user: User): Promise<Order> {
  const order = await readOrder(pool, orderId);
  if (!isPartOfOrder(order, user)) throw new AppError(403, 'FORBIDDEN', 'This is not your order');
  return order;
}

// The order's customer, its restaurant and its assigned rider, and every admin.
function isPartOfOrder(order: Order, user: User): boolean {
  return user.role === 'admin' || [order.customer_id, order.restaurant_id, order.rider_id].includes(user.id);
}
