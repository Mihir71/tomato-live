import { z } from 'zod';

const MAX_PRICE_IN_RUPEES = 10_000;

export const PAISE_PER_RUPEE = 100;

// Something with a name and a price: a dish on a menu, or a line of an order.
export const pricedItemSchema = z.object({
  // Postgres cannot store the character \0 in text.
  name: z.string().trim().min(1).max(200).regex(/^[^\0]*$/, 'Must not contain a null character'),
  // Rupees, with at most two decimals.
  price: z.number().min(0.01).max(MAX_PRICE_IN_RUPEES).multipleOf(0.01),
});

// Rounding removes the tiny errors of decimals: 19.99 * 100 is 1998.9999999999998.
export function toPaise(rupees: number): number {
  return Math.round(rupees * PAISE_PER_RUPEE);
}
