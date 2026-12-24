import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError } from './errors.ts';
import { readOrder } from './orders.ts';

export const paymentEventSchema = z.object({
  // Postgres cannot store the character \0 in text.
  id: z.string().min(1).max(255).regex(/^[^\0]*$/, 'Must not contain a null character'),
  type: z.string(),
  // The amount is in rupees, like the total of an order.
  data: z.object({ order_id: z.uuid(), amount: z.number() }),
});

type PaymentEvent = z.infer<typeof paymentEventSchema>;

// Saves a successful payment. The same event can arrive many times, but is saved only once.
export async function recordPayment(pool: Pool, event: PaymentEvent): Promise<void> {
  // Other events, such as a failed payment, change nothing.
  if (event.type !== 'payment.succeeded') return;

  const order = await readOrder(pool, event.data.order_id);
  if (event.data.amount !== order.total) {
    throw new AppError(422, 'WRONG_AMOUNT', 'The amount is not the total of the order');
  }

  // The total never changes, so the amount is copied from the order, where it is already in paise.
  await pool.query(
    `INSERT INTO payments (event_id, order_id, amount_paise)
     SELECT $1, id, total_paise FROM orders WHERE id = $2
     ON CONFLICT (event_id) DO NOTHING`,
    [event.id, order.id],
  );
}
