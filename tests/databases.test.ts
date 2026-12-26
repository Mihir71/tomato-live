import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type pg from 'pg';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createPool, migrate } from '../src/shared/postgres.ts';
import { connectRedis } from '../src/shared/redis.ts';
import { createTestDatabase, type TestDatabase } from './test-database.ts';

// The local Redis from docker-compose.yml. Fixed here so tests can never touch a live one.
const REDIS_URL = 'redis://localhost:6379';

const APP_CONFIG = { JWT_SECRET: 'a-secret-used-only-in-the-tests-123' };

const { log } = buildApp(APP_CONFIG, { logger: false });
let database: TestDatabase;
let pool: pg.Pool;

// Every test gets its own empty database.
beforeEach(async () => {
  database = await createTestDatabase();
  pool = createPool(database.url, log);
});

afterEach(async () => {
  await pool.end();
  await database.drop();
});

test('Postgres connects and users can have only the four roles', async () => {
  await migrate(database.url);
  const { rows } = await pool.query(
    "INSERT INTO users (role) VALUES ('customer'), ('restaurant'), ('rider'), ('admin') RETURNING id, role",
  );
  expect(rows.map((user) => user.role)).toEqual(['customer', 'restaurant', 'rider', 'admin']);
  expect(rows[0].id).toEqual(expect.any(String));
  await expect(pool.query("INSERT INTO users (role) VALUES ('hacker')")).rejects.toThrow(/users_role_check/);
});

test('migrations are safe to repeat and to start twice at once', async () => {
  await Promise.all([migrate(database.url), migrate(database.url)]);
  await migrate(database.url);
  const { rows } = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
  expect(rows.map((row) => row.name)).toEqual([
    '001_users.sql',
    '002_admin_role.sql',
    '003_riders_restaurants.sql',
    '004_login.sql',
    '005_orders.sql',
    '006_payments.sql',
    '007_offers.sql',
    '008_open_offers_by_rider.sql',
    '009_accounts.sql',
  ]);
});

test('migration 008 and a running copy of the app never wait for each other in a circle', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  const app = await pool.connect();
  try {
    for (const fileName of (await readdir('migrations')).filter((name) => name < '008')) {
      await copyFile(join('migrations', fileName), join(folder, fileName));
    }
    await migrate(database.url, pathToFileURL(folder + sep));

    // Accepting an offer first reads offers and then changes them. The migration starts between the two.
    await app.query('BEGIN');
    await app.query('SELECT FROM offers');
    const migration = migrate(database.url).then(() => 'done', (error: Error) => error.message);
    const waitingForLock = async () => (await pool.query('SELECT FROM pg_locks WHERE NOT granted')).rowCount;
    await expect.poll(waitingForLock).toBeGreaterThan(0);
    await app.query("UPDATE offers SET status = 'ACCEPTED'");
    await app.query('COMMIT');
    expect(await migration).toBe('done');
  } finally {
    app.release(true);
    await rm(folder, { recursive: true });
  }
});

test('migration 009 and a running copy of the app that places an order never wait for each other in a circle', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  const app = await pool.connect();
  try {
    for (const fileName of (await readdir('migrations')).filter((name) => name < '009')) {
      await copyFile(join('migrations', fileName), join(folder, fileName));
    }
    await migrate(database.url, pathToFileURL(folder + sep));
    const { rows } = await pool.query("INSERT INTO users (role) VALUES ('restaurant') RETURNING id");
    const id = rows[0].id;
    await pool.query('INSERT INTO restaurants VALUES ($1, 12.97, 77.59)', [id]);

    // A new order first locks orders, and only its history row reaches users. The migration starts between the two.
    await app.query('BEGIN');
    await app.query('LOCK TABLE orders IN ROW EXCLUSIVE MODE');
    const migration = migrate(database.url).then(() => 'done', (error: Error) => error.message);
    const waitingForLock = async () => (await pool.query('SELECT FROM pg_locks WHERE NOT granted')).rowCount;
    await expect.poll(waitingForLock).toBeGreaterThan(0);
    await app.query(
      `WITH placed AS (
         INSERT INTO orders (customer_id, restaurant_id, total_paise, drop_lat, drop_lng, idempotency_key, request_hash)
         VALUES ($1, $1, 100, 0, 0, 'key', 'hash') RETURNING id
       )
       INSERT INTO order_events (order_id, status, actor_id) SELECT id, 'PLACED', $1 FROM placed`,
      [id],
    );
    await app.query('COMMIT');
    expect(await migration).toBe('done');
    expect((await pool.query('SELECT signed_up, name, waits_for_email, waits_for_approval FROM users')).rows).toEqual([
      { signed_up: false, name: null, waits_for_email: false, waits_for_approval: false },
    ]);
  } finally {
    app.release(true);
    await rm(folder, { recursive: true });
  }
});

test('a broken migration leaves nothing behind', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  try {
    await writeFile(join(folder, '001_good.sql'), 'CREATE TABLE good (id int);');
    await writeFile(join(folder, '002_bad.sql'), 'CREATE TABLE bad (id nonsense);');
    await expect(migrate(database.url, pathToFileURL(folder + sep))).rejects.toThrow(/nonsense/);
  } finally {
    await rm(folder, { recursive: true });
  }
  const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  expect(rows).toEqual([]);
});

test('a dropped connection is logged without the database address or connection keys', async () => {
  const logLines: string[] = [];
  const app = buildApp(APP_CONFIG, { logger: { stream: { write: (line: string) => logLines.push(line) } } });
  const loggedPool = createPool(database.url, app.log);
  try {
    const { rows } = await loggedPool.query('SELECT pg_backend_pid() AS pid');
    const connectionLost = new Promise((resolve) => loggedPool.once('error', resolve));
    await database.admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
    await connectionLost;
  } finally {
    await loggedPool.end();
  }
  expect(logLines.join()).toContain('Postgres closed an idle connection');
  expect(logLines.join()).not.toMatch(new RegExp(`${database.name}|secretKey`));
});

test('the pool recovers after Postgres drops its connection', async () => {
  const { rows } = await pool.query('SELECT pg_backend_pid() AS pid');
  const connectionLost = new Promise((resolve) => pool.once('error', resolve));
  await database.admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
  await connectionLost;
  expect((await pool.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
});

test('Redis connects and finds a rider by location', async () => {
  const redis = await connectRedis(REDIS_URL, log);
  const key = `test:${randomUUID()}`;
  try {
    await redis.geoadd(key, 77.5946, 12.9716, 'near', 77.7, 12.99, 'far');
    expect(await redis.geosearch(key, 'FROMLONLAT', 77.59, 12.97, 'BYRADIUS', 5, 'km', 'ASC')).toEqual(['near']);
  } finally {
    await redis.del(key);
    await redis.quit();
  }
});

test('connecting fails when Redis accepts the connection but never answers', async () => {
  const sockets: Socket[] = [];
  const silentServer = createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => silentServer.listen(0, '127.0.0.1', resolve));
  const { port } = silentServer.address() as AddressInfo;
  try {
    await expect(connectRedis(`redis://127.0.0.1:${port}`, log, 200)).rejects.toThrow();
  } finally {
    sockets.forEach((socket) => socket.destroy());
    silentServer.close();
  }
});

test('Redis reconnects when a working connection goes silent', async () => {
  const sockets: Socket[] = [];
  const proxy = createServer((client) => {
    const upstream = connect(6379, 'localhost');
    client.pipe(upstream).pipe(client);
    sockets.push(client, upstream);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const { port } = proxy.address() as AddressInfo;
  const redis = await connectRedis(`redis://127.0.0.1:${port}`, log, 200);
  try {
    // Stop passing data on, but keep the connection open.
    const [client, upstream] = sockets;
    client!.unpipe(upstream);
    upstream!.unpipe(client);
    expect(await redis.ping()).toBe('PONG');
  } finally {
    redis.disconnect();
    sockets.forEach((socket) => socket.destroy());
    proxy.close();
  }
});

test('connecting fails when Redis is down', async () => {
  await expect(connectRedis('redis://localhost:1', log)).rejects.toThrow();
});
