import type { Pool } from 'pg';
import type { Role } from './auth.ts';
import { hashPassword } from './passwords.ts';
import { inTransaction } from '../shared/postgres.ts';

// The accounts listed in the README. Addresses ending in .test can never belong to a real person.
const DEMO_ACCOUNTS: { email: string; role: Role }[] = [
  { email: 'customer@tomato.test', role: 'customer' },
  { email: 'restaurant@tomato.test', role: 'restaurant' },
  { email: 'rider@tomato.test', role: 'rider' },
  { email: 'admin@tomato.test', role: 'admin' },
];

// The same as the default in /api/eval/actors.
const RIDER_CAPACITY = 2;
const BENGALURU_CENTRE = { lat: 12.9716, lng: 77.5946 };

// Runs at every start. Accounts that already exist stay, and only their password is updated.
export async function saveDemoAccounts(pool: Pool, password: string): Promise<void> {
  // One hash for all four, because they share one public password and hashing is slow on purpose.
  const passwordHash = await hashPassword(password);
  await inTransaction(pool, async (client) => {
    for (const { email, role } of DEMO_ACCOUNTS) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO users (email, role, password_hash) VALUES ($1, $2, $3)
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash
         RETURNING id`,
        [email, role, passwordHash],
      );
      const id = rows[0]!.id;
      if (role === 'rider') {
        await client.query('INSERT INTO riders (id, capacity) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
          id,
          RIDER_CAPACITY,
        ]);
      }
      if (role === 'restaurant') {
        await client.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
          id,
          BENGALURU_CENTRE.lat,
          BENGALURU_CENTRE.lng,
        ]);
      }
    }
  });
}
