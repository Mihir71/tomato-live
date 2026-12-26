import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { accountRoutes } from './auth/account-routes.ts';
import { registerAuth } from './auth/auth.ts';
import { createLinkSender } from './auth/email-links.ts';
import type { Config } from './config.ts';
import type { Dispatcher } from './dispatch/dispatcher.ts';
import { offerRoutes } from './dispatch/offer-routes.ts';
import { registerErrorHandling, sendAddressError } from './shared/errors.ts';
import { evalRoutes } from './eval/eval.ts';
import { healthRoutes } from './health.ts';
import { loginRoutes } from './auth/login.ts';
import { orderRoutes } from './orders/order-routes.ts';
import { mockProviderRoutes } from './payments/mock-provider.ts';
import { paymentRoutes } from './payments/payment-routes.ts';
import { restaurantRoutes } from './restaurants/restaurant-routes.ts';
import { riderLocationRoutes } from './riders/rider-location-routes.ts';
import { supportRoutes } from './support/support-routes.ts';
import { trackRoutes } from './tracking/track-routes.ts';
import type { Tracker } from './tracking/tracker.ts';

// Errors are logged, but not every request: on Render's 0.1 CPU those two lines per request slow everything down.
const DEFAULT_OPTIONS: FastifyServerOptions = {
  logger: true,
  logController: new LogController({ disableRequestLogging: true }),
};

// How long browsers may remember that the web page is allowed to call an address. Chrome's own maximum is two hours.
const REMEMBER_PERMISSION_SECONDS = 2 * 60 * 60;

// Builds the app without opening a port, so tests can use it directly.
export function buildApp(
  config: Pick<Config, 'JWT_SECRET' | 'WEB_URL'>,
  options: FastifyServerOptions = DEFAULT_OPTIONS,
): FastifyInstance {
  const app = Fastify({ ...options, frameworkErrors: sendAddressError });

  // Zod schemas check requests, shape responses and describe the API in /docs.
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app);
  registerAuth(app, config.JWT_SECRET);
  if (config.WEB_URL) openToWebPage(app, config.WEB_URL);

  // Swagger must come before the routes, because it only documents routes added after it.
  app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live', description: 'Order dispatch and live tracking', version: '0.1.0' },
      // Adds the Authorize button to /docs.
      components: { securitySchemes: { token: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
    transform: jsonSchemaTransform,
  });
  app.register(swaggerUi, { routePrefix: '/docs' });

  app.register(healthRoutes);
  return app;
}

// A page from another address may read our answers only with this permission.
function openToWebPage(app: FastifyInstance, webUrl: string): void {
  app.register(cors, {
    origin: new URL(webUrl).origin,
    methods: ['GET', 'POST', 'PUT'],
    maxAge: REMEMBER_PERMISSION_SECONDS,
  });
  app.get('/', { schema: { hide: true } }, (_request, reply) => reply.redirect(webUrl));
}

// Adds the routes that need Postgres or Redis. Both connections log through the app, so the app is built first.
export function registerRoutes(
  app: FastifyInstance,
  config: Pick<
    Config,
    'EVAL_ENABLED' | 'PAYMENT_WEBHOOK_SECRET' | 'GEMINI_API_KEY' | 'EMAIL_API_KEY' | 'EMAIL_SENDER' | 'WEB_URL'
  >,
  pool: Pool,
  redis: Redis,
  dispatcher: Dispatcher,
  tracker: Tracker,
): void {
  const sendLink = createLinkSender(config, pool, app.log);
  app.register(loginRoutes, { pool, redis, sendLink });
  app.register(accountRoutes, { pool, redis, sendLink });
  app.register(restaurantRoutes, { pool, redis });
  app.register(orderRoutes, { pool, redis, dispatcher, tracker });
  app.register(trackRoutes, { pool, tracker });
  app.register(paymentRoutes, { pool, webhookSecret: config.PAYMENT_WEBHOOK_SECRET });
  app.register(riderLocationRoutes, { redis });
  app.register(offerRoutes, { pool, tracker });
  app.register(supportRoutes, { pool, redis, geminiApiKey: config.GEMINI_API_KEY });
  if (config.EVAL_ENABLED) {
    app.register(evalRoutes, { pool, redis });
    app.register(mockProviderRoutes, { pool, webhookSecret: config.PAYMENT_WEBHOOK_SECRET });
  }
}
