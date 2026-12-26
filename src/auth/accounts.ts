import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { AppError } from '../shared/errors.ts';
import { locationSchema, type Location } from '../shared/location.ts';
import { inTransaction } from '../shared/postgres.ts';
import type { Role } from './auth.ts';

// The same as the default in /api/eval/actors.
const RIDER_CAPACITY = 2;
// The newest ones. Someone who has just signed up should not have to wait behind a long list.
const MAX_LISTED_ACCOUNTS = 50;

// The longest address that email can deliver to. Emails are saved in small letters, so capitals make no difference.
export const emailSchema = z.email().max(254).toLowerCase();
export const newPasswordSchema = z.string().min(8).max(200);
const publicNameSchema = z.string().trim().min(2).max(60).regex(/^[^\0]*$/, 'Must not contain a null character');

// Nobody can sign up as an admin.
export const signUpSchema = z.discriminatedUnion('role', [
  z.object({ role: z.literal('customer'), email: emailSchema, password: newPasswordSchema }),
  z.object({ role: z.literal('rider'), email: emailSchema, password: newPasswordSchema, name: publicNameSchema }),
  z.object({
    role: z.literal('restaurant'),
    email: emailSchema,
    password: newPasswordSchema,
    name: publicNameSchema,
    location: locationSchema,
  }),
]);

type SignUp = z.infer<typeof signUpSchema>;

export const waitingAccountSchema = z.object({
  id: z.string(),
  role: z.enum(['restaurant', 'rider']),
  name: z.string(),
  signed_up_at: z.string(),
});

// Restaurants and riders deal with strangers' orders, so an admin has to approve them.
export const needsApproval = (role: Role) => role === 'restaurant' || role === 'rider';

// Returns the id of the new account. If two people use the same email at the same moment, only one gets it.
export async function createAccount(pool: Pool, signUp: SignUp, passwordHash: string, waitsForEmail: boolean): Promise<string> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO users (role, email, password_hash, name, signed_up, waits_for_email, waits_for_approval)
       VALUES ($1, $2, $3, $4, true, $5, $6)
       ON CONFLICT (email) DO NOTHING RETURNING id`,
      [
        signUp.role,
        signUp.email,
        passwordHash,
        signUp.role === 'customer' ? null : signUp.name,
        waitsForEmail,
        needsApproval(signUp.role),
      ],
    );
    const id = rows[0]?.id;
    if (!id) throw new AppError(409, 'EMAIL_TAKEN', 'This email already has an account');
    if (signUp.role === 'rider') await addRider(client, id);
    if (signUp.role === 'restaurant') await addRestaurant(client, id, signUp.location);
    return id;
  });
}

// Both do nothing if the account already has its row.
export async function addRider(client: PoolClient, id: string): Promise<void> {
  await client.query('INSERT INTO riders (id, capacity) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, RIDER_CAPACITY]);
}

export async function addRestaurant(client: PoolClient, id: string, { lat, lng }: Location): Promise<void> {
  await client.query('INSERT INTO restaurants (id, lat, lng) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [id, lat, lng]);
}

// Without email addresses: the admin's password is public in the live demo.
export async function listWaitingAccounts(pool: Pool): Promise<z.infer<typeof waitingAccountSchema>[]> {
  const { rows } = await pool.query<{ id: string; role: 'restaurant' | 'rider'; name: string; created_at: Date }>(
    'SELECT id, role, name, created_at FROM users WHERE signed_up AND waits_for_approval ORDER BY created_at DESC LIMIT $1',
    [MAX_LISTED_ACCOUNTS],
  );
  return rows.map(({ created_at, ...account }) => ({ ...account, signed_up_at: created_at.toISOString() }));
}

// Approving twice is fine: the second time changes nothing.
export async function approveAccount(pool: Pool, id: string): Promise<void> {
  const { rowCount } = await pool.query('UPDATE users SET waits_for_approval = false WHERE id = $1 AND signed_up', [id]);
  if (rowCount === 0) throw new AppError(404, 'ACCOUNT_NOT_FOUND', 'Nobody signed up with this id');
}
