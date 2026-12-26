import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../shared/errors.ts';
import { PAISE_PER_RUPEE, pricedItemSchema, toPaise } from '../shared/priced-item.ts';

const MAX_DISHES = 50;
// The newest ones, so the list stays short however many restaurants sign up.
const MAX_LISTED_RESTAURANTS = 100;

export const menuSchema = z
  .array(pricedItemSchema)
  .max(MAX_DISHES)
  .refine((menu) => new Set(menu.map(({ name }) => name)).size === menu.length, 'Every dish needs its own name');

export const restaurantSchema = z.object({
  id: z.string(),
  // Null for test restaurants.
  name: z.string().nullable(),
  location: z.object({ lat: z.number(), lng: z.number() }),
  menu: z.array(z.object({ name: z.string(), price: z.number() })),
});

type Menu = z.infer<typeof menuSchema>;
type Restaurant = z.infer<typeof restaurantSchema>;
type RestaurantRow = {
  id: string;
  name: string | null;
  lat: number;
  lng: number;
  dishes: { name: string; price_paise: number }[] | null;
};

const SELECT_RESTAURANTS = `
  SELECT restaurants.id, users.name, restaurants.lat, restaurants.lng,
         (SELECT json_agg(dishes ORDER BY line_number) FROM dishes WHERE restaurant_id = restaurants.id) AS dishes
  FROM restaurants JOIN users ON users.id = restaurants.id`;

function toRestaurant({ id, name, lat, lng, dishes }: RestaurantRow): Restaurant {
  const menu = (dishes ?? []).map((dish) => ({ name: dish.name, price: dish.price_paise / PAISE_PER_RUPEE }));
  return { id, name, location: { lat, lng }, menu };
}

// Restaurants who signed up and have a menu. Nobody can save a menu before an admin has approved them.
export async function listRestaurants(pool: Pool): Promise<Restaurant[]> {
  const { rows } = await pool.query<RestaurantRow>(
    `${SELECT_RESTAURANTS}
     WHERE users.signed_up AND EXISTS (SELECT FROM dishes WHERE restaurant_id = restaurants.id)
     ORDER BY users.created_at DESC LIMIT $1`,
    [MAX_LISTED_RESTAURANTS],
  );
  return rows.map(toRestaurant);
}

export async function readRestaurant(pool: Pool, id: string): Promise<Restaurant> {
  const { rows } = await pool.query<RestaurantRow>(`${SELECT_RESTAURANTS} WHERE restaurants.id = $1`, [id]);
  if (!rows[0]) throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'This restaurant does not exist');
  return toRestaurant(rows[0]);
}

// Replaces the whole menu. Call it in a transaction, so nobody ever sees half a menu.
export async function saveMenu(client: PoolClient, restaurantId: string, menu: Menu): Promise<void> {
  // If the same menu is saved twice at once, the second waits here. This lock does not hold up new orders.
  await client.query('SELECT FROM restaurants WHERE id = $1 FOR NO KEY UPDATE', [restaurantId]);
  await client.query('DELETE FROM dishes WHERE restaurant_id = $1', [restaurantId]);
  await client.query(
    `INSERT INTO dishes (restaurant_id, line_number, name, price_paise)
     SELECT $1, line_number, name, price_paise
     FROM unnest($2::text[], $3::integer[]) WITH ORDINALITY AS dish (name, price_paise, line_number)`,
    [restaurantId, menu.map(({ name }) => name), menu.map(({ price }) => toPaise(price))],
  );
}

// The customer's app sends the prices, so without this check anyone could choose their own.
// Test restaurants have no menu and accept everything, as the automatic tests need it.
export async function assertOnMenu(client: PoolClient, restaurantId: string, names: string[], pricesInPaise: number[]): Promise<void> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT item.name
     FROM users CROSS JOIN unnest($2::text[], $3::integer[]) AS item (name, price_paise)
     WHERE users.id = $1 AND users.signed_up AND NOT EXISTS (
       SELECT FROM dishes
       WHERE restaurant_id = $1 AND dishes.name = item.name AND dishes.price_paise = item.price_paise
     )
     LIMIT 1`,
    [restaurantId, names, pricesInPaise],
  );
  if (rows[0]) throw new AppError(422, 'NOT_ON_MENU', `The menu has no "${rows[0].name}" at this price`);
}
