import type { FastifyInstance } from 'fastify';

// Longer than any normal request, but shorter than the 30 seconds after which Render kills the app.
const SHUTDOWN_LIMIT_MS = 20_000;

// Finishes the requests already running, then ends the process.
export async function shutDown(app: FastifyInstance, limitMs = SHUTDOWN_LIMIT_MS): Promise<void> {
  // A request that waits for a frozen Postgres never finishes.
  setTimeout(() => {
    app.log.error('Shutdown took too long, stopping now');
    process.exit(1);
  }, limitMs);

  // Clients keep their connection open after an answer, and app.close() would wait for it.
  // From now on, a connection closes by itself soon after its request is finished.
  app.server.keepAliveTimeout = 1;
  await app.close();

  // Exiting closes the Postgres and Redis connections. Closing them politely could wait for a frozen one.
  process.exit(0);
}
