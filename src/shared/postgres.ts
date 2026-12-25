import { readdir, readFile } from 'node:fs/promises';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';

// Long enough for a sleeping Neon database to wake, short enough that a request never hangs.
const CONNECT_TIMEOUT_MS = 10_000;
// Requests share 10 connections. On a slow server at a busy moment, waiting longer for one is better than failing.
const POOL_WAIT_LIMIT_MS = 20_000;
// A connection can die without a word. Without a limit, a query on it would wait forever, and dispatch with it.
const QUERY_LIMIT_MS = 10_000;

const MIGRATIONS_FOLDER = new URL('../../migrations/', import.meta.url);

// Any fixed number works, as long as nothing else in this database locks on the same one.
const MIGRATION_LOCK_ID = 7001;

export function createPool(databaseUrl: string, log: FastifyBaseLogger, queryLimitMs = QUERY_LIMIT_MS): pg.Pool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: POOL_WAIT_LIMIT_MS,
    query_timeout: queryLimitMs,
  });
  // Neon closes idle connections when it sleeps. Without this listener, Node would crash the app.
  // The pool replaces the lost connection by itself.
  // Log only the reason: the error object also carries the database address and connection keys.
  pool.on('error', (error) => log.warn({ reason: error.message }, 'Postgres closed an idle connection'));
  // The same for a connection that is lost while a request uses it. The request's own query already fails with the reason.
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

// Runs several queries so that all of them are saved or none are.
export async function inTransaction<Result>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<Result>,
): Promise<Result> {
  const client = await pool.connect();
  let rollbackFailed = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    // On a lost connection this fails too, but Postgres undoes unfinished work by itself. Report the first error.
    await client.query('ROLLBACK').catch(() => {
      rollbackFailed = true;
    });
    throw error;
  } finally {
    // Back to the pool, or closed if it could not even roll back, so the next request never gets a dying connection.
    client.release(rollbackFailed);
  }
}

// Runs the .sql files that have not run yet, in name order. All of them succeed or none do.
export async function migrate(databaseUrl: string, folder: URL = MIGRATIONS_FOLDER): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  await client.connect();
  try {
    await client.query('BEGIN');
    // If two copies of the app start together, the second waits here until the first commits.
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');

    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const finishedNames = new Set(rows.map((row) => row.name));
    const fileNames = (await readdir(folder)).filter((name) => name.endsWith('.sql')).sort();

    for (const fileName of fileNames) {
      if (finishedNames.has(fileName)) continue;
      await client.query(await readFile(new URL(fileName, folder), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [fileName]);
    }
    await client.query('COMMIT');
  } finally {
    await client.end();
  }
}
