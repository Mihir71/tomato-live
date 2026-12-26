import type { Pool } from 'pg';
import { saveMenu } from '../restaurants/restaurants.ts';
import { inTransaction } from '../shared/postgres.ts';
import { addRestaurant, addRider } from './accounts.ts';
import type { Role } from './auth.ts';
import { hashPassword } from './passwords.ts';

// The accounts listed in the README. Addresses ending in .test can never belong to a real person, or get an email.
export const DEMO_EMAIL_ENDING = '@tomato.test';
// The first four belong to the test users. The kitchen and the scooter are like people who signed up and were approved,
// so everyone can try the screens of the web page at once. Their orders can never reach the riders of a test.
const DEMO_ACCOUNTS: { email: string; role: Role; signedUpAs?: string }[] = [
  { email: 'customer@tomato.test', role: 'customer' },
  { email: 'restaurant@tomato.test', role: 'restaurant' },
  { email: 'rider@tomato.test', role: 'rider' },
  { email: 'admin@tomato.test', role: 'admin' },
  { email: 'kitchen@tomato.test', role: 'restaurant', signedUpAs: 'Tomato Kitchen' },
  { email: 'scooter@tomato.test', role: 'rider', signedUpAs: 'Meera' },
];

const BENGALURU_CENTRE = { lat: 12.9716, lng: 77.5946 };
const TOMATO_KITCHEN = {
  location: { lat: 12.3052, lng: 76.6552 }, // Mysuru
  menu: [
    { name: 'Tomato rice', price: 110 },
    { name: 'Idli with tomato chutney', price: 60 },
    { name: 'Tomato soup', price: 80 },
  ],
};

// Runs at every start. Accounts that already exist stay, and only their password is updated.
export async function saveDemoAccounts(pool: Pool, password: string): Promise<void> {
  // One hash for all of them, because they share one public password and hashing is slow on purpose.
  const passwordHash = await hashPassword(password);
  await inTransaction(pool, async (client) => {
    for (const { email, role, signedUpAs } of DEMO_ACCOUNTS) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO users (email, role, password_hash, name, signed_up) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
         RETURNING id`,
        [email, role, passwordHash, signedUpAs ?? null, signedUpAs !== undefined],
      );
      const id = rows[0]!.id;
      if (role === 'rider') await addRider(client, id);
      if (role === 'restaurant') await addRestaurant(client, id, signedUpAs ? TOMATO_KITCHEN.location : BENGALURU_CENTRE);
      // Everyone knows this password, so a visitor may have changed the menu.
      if (role === 'restaurant' && signedUpAs) await saveMenu(client, id, TOMATO_KITCHEN.menu);
    }
  });
}
