import { buildApp, registerRoutes } from './app.ts';
import { loadConfig } from './config.ts';
import { saveDemoAccounts } from './auth/demo-accounts.ts';
import { createPool, migrate } from './shared/postgres.ts';
import { connectRedis } from './shared/redis.ts';
import { shutDown } from './shutdown.ts';

// Listen on every network interface: inside a container, localhost is unreachable from outside.
const HOST = '0.0.0.0';

const config = loadConfig(process.env);
const app = buildApp(config);

// Render sends SIGTERM before it replaces or stops the app. Ctrl+C sends SIGINT.
// Listen for them before anything slow, so the app can also be stopped while it starts.
process.once('SIGTERM', () => shutDown(app));
process.once('SIGINT', () => shutDown(app));

// If anything below fails, Node prints the error and exits with code 1.
await migrate(config.DATABASE_URL);
const pool = createPool(config.DATABASE_URL, app.log);
if (config.DEMO_PASSWORD) await saveDemoAccounts(pool, config.DEMO_PASSWORD);
const redis = await connectRedis(config.REDIS_URL, app.log);
registerRoutes(app, config, pool, redis);

await app.listen({ host: HOST, port: config.PORT });
