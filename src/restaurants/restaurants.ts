import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../shared/errors.ts';
import { PAISE_PER_RUPEE, pricedItemSchema, toPaise } from '../shared/priced-item.ts';

const MAX_DISHES = 50;
// The newest ones, so the list stays short however many restaurants sign up.
const MAX_LISTED_RESTAURANTS = 100;

// Half an emoji, from a text that was cut in the middle, is not valid JSON for Postgres.
const dishSchema = pricedItemSchema.extend({
  name: pricedItemSchema.shape.name.regex(/^\P{Surrogate}*$/u, 'Must not contain half a character'),
});

export const menuSchema = z
  .array(dishSchema)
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
  menu: { name: string; price_paise: number }[];
};

const SELECT_RESTAURANTS = `
  SELECT restaurants.id, users.name, restaurants.lat, restaurants.lng, restaurants.menu
  FROM restaurants JOIN users ON users.id = restaurants.id`;

function toRestaurant({ id, name, lat, lng, menu }: RestaurantRow): Restaurant {
  const dishes = menu.map((dish) => ({ name: dish.name, price: dish.price_paise / PAISE_PER_RUPEE }));
  return { id, name, location: { lat, lng }, menu: dishes };
}

// Restaurants who signed up and have a menu. Nobody can save a menu before an admin has approved them.
export async function listRestaurants(pool: Pool): Promise<Restaurant[]> {
  const { rows } = await pool.query<RestaurantRow>(
    `${SELECT_RESTAURANTS}
     WHERE users.signed_up AND restaurants.menu <> '[]'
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

// Replaces the whole menu.
export async function saveMenu(database: Pool | PoolClient, restaurantId: string, menu: Menu): Promise<void> {
  const dishes = menu.map(({ name, price }) => ({ name, price_paise: toPaise(price) }));
  await database.query('UPDATE restaurants SET menu = $2 WHERE id = $1', [restaurantId, JSON.stringify(dishes)]);
}

// The customer's app sends the prices, so without this check anyone could choose their own.
// Test restaurants have no menu and accept everything, as the automatic tests need it.
export async function assertOnMenu(client: PoolClient, restaurantId: string, names: string[], pricesInPaise: number[]): Promise<void> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT item.name
     FROM users JOIN restaurants USING (id)
     CROSS JOIN unnest($2::text[], $3::integer[]) AS item (name, price_paise)
     WHERE users.id = $1 AND users.signed_up
       AND NOT menu @> jsonb_build_array(jsonb_build_object('name', item.name, 'price_paise', item.price_paise))
     LIMIT 1`,
    [restaurantId, names, pricesInPaise],
  );
  if (rows[0]) throw new AppError(422, 'NOT_ON_MENU', `The menu has no "${rows[0].name}" at this price`);
}
