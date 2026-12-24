import { buildApp, registerRoutes } from './app.ts';
import { loadConfig } from './config.ts';
import { saveDemoAccounts } from './demo-accounts.ts';
import { createPool, migrate } from './postgres.ts';
import { connectRedis } from './redis.ts';

// Listen on every network interface: inside a container, localhost is unreachable from outside.
const HOST = '0.0.0.0';

const config = loadConfig(process.env);
const app = buildApp(config);

// If anything below fails, Node prints the error and exits with code 1.
await migrate(config.DATABASE_URL);
const pool = createPool(config.DATABASE_URL, app.log);
if (config.DEMO_PASSWORD) await saveDemoAccounts(pool, config.DEMO_PASSWORD);
const redis = await connectRedis(config.REDIS_URL, app.log);
registerRoutes(app, config, pool);

async function shutDown(): Promise<void> {
  // Finish the requests already running before closing the connections they use.
  await app.close();
  // disconnect() does not wait for a reply, so a frozen Redis cannot block the shutdown.
  redis.disconnect();
  await pool.end();
}

// Render sends SIGTERM before it replaces or stops the app. Ctrl+C sends SIGINT.
process.once('SIGTERM', shutDown);
process.once('SIGINT', shutDown);

await app.listen({ host: HOST, port: config.PORT });
