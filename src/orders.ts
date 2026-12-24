import type { Pool } from 'pg';
import { z } from 'zod';
import type { User } from './auth.ts';
import { AppError } from './errors.ts';
import { locationSchema } from './location.ts';
import { inTransaction } from './postgres.ts';

// With these limits the largest total is 1,000,000,000 paise, which fits the integer column.
const MAX_ITEMS = 50;
const MAX_QUANTITY = 20;
const MAX_PRICE_IN_RUPEES = 10_000;

const PAISE_PER_RUPEE = 100;

const newOrderItemSchema = z.object({
  // Postgres cannot store the character \0 in text.
  name: z.string().trim().min(1).max(200).regex(/^[^\0]*$/, 'Must not contain a null character'),
  // Rupees, with at most two decimals.
  price: z.number().min(0.01).max(MAX_PRICE_IN_RUPEES).multipleOf(0.01),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});

export const newOrderSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(newOrderItemSchema).min(1).max(MAX_ITEMS),
  // Where the food goes.
  drop: locationSchema,
});

export const orderSchema = z.object({
  id: z.string(),
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  total: z.number(),
  customer_id: z.string(),
  restaurant_id: z.string(),
  // Without the limits for new orders, so changing a limit never makes an old order unreadable.
  items: z.array(z.object({ name: z.string(), price: z.number(), quantity: z.number() })),
  drop: locationSchema,
  created_at: z.string(),
});

type NewOrder = z.infer<typeof newOrderSchema>;
export type Order = z.infer<typeof orderSchema>;

type OrderRow = Pick<Order, 'id' | 'status' | 'customer_id' | 'restaurant_id'> & {
  total_paise: number;
  drop_lat: number;
  drop_lng: number;
  created_at: Date;
  items: { name: string; price_paise: number; quantity: number }[];
};

// Saves the order, its items and its first history row together, and returns the new id.
export async function createOrder(pool: Pool, customerId: string, newOrder: NewOrder): Promise<string> {
  // Rounding removes the tiny errors of decimals: 19.99 * 100 is 1998.9999999999998.
  const pricesInPaise = newOrder.items.map((item) => Math.round(item.price * PAISE_PER_RUPEE));
  const quantities = newOrder.items.map((item) => item.quantity);
  const names = newOrder.items.map((item) => item.name);
  const totalInPaise = pricesInPaise.reduce((sum, priceInPaise, index) => sum + priceInPaise * quantities[index]!, 0);

  return inTransaction(pool, async (client) => {
    // Selecting from restaurants means nothing is inserted when the restaurant does not exist.
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO orders (customer_id, restaurant_id, total_paise, drop_lat, drop_lng)
       SELECT $1, id, $3, $4, $5 FROM restaurants WHERE id = $2
       RETURNING id`,
      [customerId, newOrder.restaurant_id, totalInPaise, newOrder.drop.lat, newOrder.drop.lng],
    );
    const orderId = rows[0]?.id;
    if (!orderId) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'This restaurant does not exist');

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

export async function readOrder(pool: Pool, orderId: string): Promise<Order> {
  const { rows } = await pool.query<OrderRow>(
    `SELECT id, status, customer_id, restaurant_id, total_paise, drop_lat, drop_lng, created_at,
            (SELECT json_agg(order_items ORDER BY line_number) FROM order_items WHERE order_id = orders.id) AS items
     FROM orders WHERE id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row) throw new AppError(404, 'ORDER_NOT_FOUND', 'This order does not exist');

  return {
    id: row.id,
    status: row.status,
    total: row.total_paise / PAISE_PER_RUPEE,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: row.items.map((item) => ({
      name: item.name,
      price: item.price_paise / PAISE_PER_RUPEE,
      quantity: item.quantity,
    })),
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    created_at: row.created_at.toISOString(),
  };
}

export function canSeeOrder(order: Order, user: User): boolean {
  return user.role === 'admin' || user.id === order.customer_id || user.id === order.restaurant_id;
}
