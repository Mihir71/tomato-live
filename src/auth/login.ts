import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createToken, type User } from './auth.ts';
import type { SendLink } from './email-links.ts';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { limitPerAddress } from '../shared/rate-limit.ts';
import { passwordMatches } from './passwords.ts';

// Checking a password is slow on purpose, so many logins at once would keep the server busy.
const LOGINS_PER_MINUTE = 10;

const loginRequestSchema = z.object({
  // Emails are saved in small letters, so capital letters make no difference.
  email: z.email().toLowerCase(),
  password: z.string().min(1),
});

const loginResponseSchema = z.object({
  token: z.string(),
  user: z.object({ id: z.string(), role: z.enum(['customer', 'restaurant', 'rider', 'admin']) }),
});

type Options = { pool: Pool; redis: Redis; sendLink: SendLink | null };
type Account = User & { password_hash: string; waits_for_email: boolean; waits_for_approval: boolean };

export const loginRoutes: FastifyPluginCallbackZod<Options> = (app, { pool, redis, sendLink }, done) => {
  app.post(
    '/api/auth/login',
    {
      onRequest: limitPerAddress(redis, LOGINS_PER_MINUTE),
      schema: {
        summary: 'Get a token with an email and password',
        tags: ['Login'],
        body: loginRequestSchema,
        response: {
          200: loginResponseSchema,
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request) => {
      const { email, password } = request.body;
      const { rows } = await pool.query<Account>(
        'SELECT id, role, password_hash, waits_for_email, waits_for_approval FROM users WHERE email = $1',
        [email],
      );
      const account = rows[0];
      const isCorrect = await passwordMatches(password, account?.password_hash);
      // The same answer for a wrong email and a wrong password, so nobody can find out which emails exist.
      if (!account || !isCorrect) throw new AppError(401, 'INVALID_LOGIN', 'Wrong email or password');

      // Every other route trusts the token, so this is the one place that keeps unfinished accounts out.
      if (sendLink && account.waits_for_email) {
        sendLink({ id: account.id, email }, 'confirm'); // the first one may be lost, or too old
        throw new AppError(403, 'EMAIL_NOT_CONFIRMED', 'Open the link in the email we sent you, then log in');
      }
      if (account.waits_for_approval) {
        throw new AppError(403, 'WAITING_FOR_APPROVAL', 'An admin has to approve this account first');
      }

      const user = { id: account.id, role: account.role };
      return { token: createToken(app, user), user };
    },
  );
  done();
};
