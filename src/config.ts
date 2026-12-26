import { z } from 'zod';

// Without this check, an address with no host would quietly connect to localhost.
const ANY_HOST = /./;

// Keys are sent in a header. One with a line break would fail there, and the error would show it in the log.
const headerValueSchema = z.string().regex(/^[\x21-\x7e]+$/, 'Must be one line without spaces');

const settingsSchema = z.object({
  // An empty value becomes 0, so min(1) rejects it instead of letting the system pick a random port.
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/, hostname: ANY_HOST, error: 'Must be a postgresql:// address' }),
  REDIS_URL: z.url({ protocol: /^rediss?$/, hostname: ANY_HOST, error: 'Must be a redis:// or rediss:// address' }),
  // Signs the login tokens. Anyone who knows it can pretend to be any user.
  JWT_SECRET: z.string().min(32),
  // Shared with the payment provider. Anyone who knows it can mark an order as paid.
  PAYMENT_WEBHOOK_SECRET: z.string().min(16),
  // Turns on the test hooks, which give tokens to anyone. Off unless someone switches it on.
  EVAL_ENABLED: z.stringbool().default(false),
  // The password of the test accounts in the README. Without it, no test accounts are created.
  DEMO_PASSWORD: z.string().min(8).optional(),
  // The address of the web page. "/" leads there, and browsers let only that page call the API.
  WEB_URL: z.url({ protocol: /^https?$/, hostname: ANY_HOST, error: 'Must be an http:// or https:// address' }).optional(),
  // For the AI in /api/support/ask. Without it, support answers without AI.
  GEMINI_API_KEY: headerValueSchema.optional(),
  // For the links that confirm an email address or change a password. Without them, nobody has to confirm anything.
  EMAIL_API_KEY: headerValueSchema.optional(),
  EMAIL_SENDER: z.email().optional(),
}).refine(({ EMAIL_API_KEY, EMAIL_SENDER, WEB_URL }) => (EMAIL_API_KEY || EMAIL_SENDER ? EMAIL_API_KEY && EMAIL_SENDER && WEB_URL : true), {
  path: ['EMAIL_API_KEY'],
  error: 'Works only together with EMAIL_SENDER and WEB_URL',
});

export type Config = z.infer<typeof settingsSchema>;

// Reads every setting once at startup, so a wrong value stops the app instead of breaking an order later.
export function loadConfig(environment: NodeJS.ProcessEnv): Config {
  const result = settingsSchema.safeParse(environment);
  if (result.success) return result.data;

  // Only names and reasons are shown, never values: they contain passwords and secrets.
  const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
  throw new Error(`Invalid settings. ${problems.join('; ')}`);
}
