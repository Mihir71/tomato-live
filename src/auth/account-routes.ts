import type { FastifyPluginCallbackZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, errorResponseSchema } from '../shared/errors.ts';
import { limitPerAddress } from '../shared/rate-limit.ts';
import {
  approveAccount,
  createAccount,
  emailSchema,
  listWaitingAccounts,
  needsApproval,
  newPasswordSchema,
  signUpSchema,
  waitingAccountSchema,
} from './accounts.ts';
import { NEEDS_TOKEN, requireRole } from './auth.ts';
import { applyLink, type SendLink } from './email-links.ts';
import { hashPassword } from './passwords.ts';

// Hashing a password is slow on purpose, and emails can annoy strangers.
const CALLS_PER_MINUTE = 10;
const ADMIN_CALLS_PER_MINUTE = 60;

// What a new person has to do or wait for before they can use their account.
const nextStepSchema = z.object({ next_step: z.enum(['confirm_email', 'wait_for_approval', 'log_in']) });

const linkTokenSchema = z.string().min(1).max(100);

type Options = { pool: Pool; redis: Redis; sendLink: SendLink | null };

// Nobody gets a token here. Only the login gives one, after it has checked everything.
export const accountRoutes: FastifyPluginCallbackZod<Options> = (app, { pool, redis, sendLink }, done) => {
  const onRequest = limitPerAddress(redis, CALLS_PER_MINUTE);

  app.post(
    '/api/auth/signup',
    {
      onRequest,
      schema: {
        summary: 'Create an account',
        description:
          'Restaurants and riders have to wait until an admin approves them. If this server can send emails, everyone first ' +
          'has to open the link we send. `next_step` says what comes next. Restaurants and riders who signed up work only with ' +
          'each other, never with test users.',
        tags: ['Accounts'],
        body: signUpSchema,
        response: { 201: nextStepSchema, 400: errorResponseSchema, 409: errorResponseSchema, 429: errorResponseSchema },
      },
    },
    async (request, reply) => {
      const { email, password, role } = request.body;
      const id = await createAccount(pool, request.body, await hashPassword(password), sendLink !== null);
      sendLink?.({ id, email }, 'confirm');
      return reply.code(201).send({ next_step: sendLink ? 'confirm_email' : nextStep(needsApproval(role)) });
    },
  );

  app.post(
    '/api/auth/confirm-email',
    {
      onRequest,
      schema: {
        summary: 'Confirm an email address with the link we sent',
        tags: ['Accounts'],
        body: z.object({ token: linkTokenSchema }),
        response: { 200: nextStepSchema, 400: errorResponseSchema, 410: errorResponseSchema, 429: errorResponseSchema },
      },
    },
    async (request) => {
      const { waitsForApproval } = await applyLink(pool, request.body.token, 'confirm');
      return { next_step: nextStep(waitsForApproval) };
    },
  );

  app.post(
    '/api/auth/forgot-password',
    {
      onRequest,
      schema: {
        summary: 'Ask for an email with a link to choose a new password',
        description: 'The answer is the same whether or not the account exists, so it does not reveal who has one.',
        tags: ['Accounts'],
        body: z.object({ email: emailSchema }),
        response: {
          202: z.object({ accepted: z.literal(true) }),
          400: errorResponseSchema,
          429: errorResponseSchema,
          503: errorResponseSchema,
        },
      },
    },
    async (request, reply) => {
      if (!sendLink) throw new AppError(503, 'NO_EMAIL_SERVICE', 'This server cannot send emails');
      const { email } = request.body;
      const { rows } = await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email]);
      if (rows[0]) sendLink({ id: rows[0].id, email }, 'reset');
      return reply.code(202).send({ accepted: true });
    },
  );

  app.post(
    '/api/auth/reset-password',
    {
      onRequest,
      schema: {
        summary: 'Choose a new password with the link we sent',
        tags: ['Accounts'],
        body: z.object({ token: linkTokenSchema, password: newPasswordSchema }),
        response: { 200: nextStepSchema, 400: errorResponseSchema, 410: errorResponseSchema, 429: errorResponseSchema },
      },
    },
    async (request) => {
      const { token, password } = request.body;
      const { waitsForApproval } = await applyLink(pool, token, 'reset', await hashPassword(password));
      return { next_step: nextStep(waitsForApproval) };
    },
  );

  app.get(
    '/api/admin/accounts',
    {
      onRequest: [requireRole('admin'), limitPerAddress(redis, ADMIN_CALLS_PER_MINUTE)],
      schema: {
        summary: 'List restaurants and riders who wait for approval, the newest first',
        tags: ['Accounts'],
        security: NEEDS_TOKEN,
        response: {
          200: z.object({ accounts: z.array(waitingAccountSchema) }),
          401: errorResponseSchema,
          403: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async () => ({ accounts: await listWaitingAccounts(pool) }),
  );

  app.post(
    '/api/admin/accounts/:id/approve',
    {
      onRequest: [requireRole('admin'), limitPerAddress(redis, ADMIN_CALLS_PER_MINUTE)],
      schema: {
        summary: 'Let a restaurant or a rider log in',
        tags: ['Accounts'],
        security: NEEDS_TOKEN,
        params: z.object({ id: z.uuid() }),
        response: {
          200: z.object({ approved: z.literal(true) }),
          400: errorResponseSchema,
          401: errorResponseSchema,
          403: errorResponseSchema,
          404: errorResponseSchema,
          429: errorResponseSchema,
        },
      },
    },
    async (request) => {
      await approveAccount(pool, request.params.id);
      return { approved: true as const };
    },
  );

  done();
};

function nextStep(waitsForApproval: boolean): 'wait_for_approval' | 'log_in' {
  return waitsForApproval ? 'wait_for_approval' : 'log_in';
}
