import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, afterEach, expect, test } from 'vitest';
import { buildApp } from '../src/app.ts';
import { createPool, migrate } from '../src/postgres.ts';
import { connectRedis } from '../src/redis.ts';

// The local databases from docker-compose.yml. Fixed here so tests can never touch a live one.
const POSTGRES_SERVER = 'postgresql://tomato:tomato@localhost:5433';
const REDIS_URL = 'redis://localhost:6379';

const APP_CONFIG = { JWT_SECRET: 'a-secret-used-only-in-the-tests-123' };

const { log } = buildApp(APP_CONFIG, { logger: false });
const admin = new pg.Client(`${POSTGRES_SERVER}/tomato`);
let databaseName: string;
let databaseUrl: string;
let pool: pg.Pool;

beforeAll(() => admin.connect());
afterAll(() => admin.end());

// Every test gets its own empty database.
beforeEach(async () => {
  databaseName = `test_${randomUUID().replaceAll('-', '')}`;
  databaseUrl = `${POSTGRES_SERVER}/${databaseName}`;
  await admin.query(`CREATE DATABASE ${databaseName}`);
  pool = createPool(databaseUrl, log);
});

afterEach(async () => {
  await pool.end();
  await admin.query(`DROP DATABASE ${databaseName}`);
});

test('Postgres connects and users can have only the four roles', async () => {
  await migrate(databaseUrl);
  const { rows } = await pool.query(
    "INSERT INTO users (role) VALUES ('customer'), ('restaurant'), ('rider'), ('admin') RETURNING id, role",
  );
  expect(rows.map((user) => user.role)).toEqual(['customer', 'restaurant', 'rider', 'admin']);
  expect(rows[0].id).toEqual(expect.any(String));
  await expect(pool.query("INSERT INTO users (role) VALUES ('hacker')")).rejects.toThrow(/users_role_check/);
});

test('migrations are safe to repeat and to start twice at once', async () => {
  await Promise.all([migrate(databaseUrl), migrate(databaseUrl)]);
  await migrate(databaseUrl);
  const { rows } = await pool.query('SELECT name FROM schema_migrations ORDER BY name');
  expect(rows).toEqual([{ name: '001_users.sql' }, { name: '002_admin_role.sql' }]);
});

test('a broken migration leaves nothing behind', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'migrations-'));
  try {
    await writeFile(join(folder, '001_good.sql'), 'CREATE TABLE good (id int);');
    await writeFile(join(folder, '002_bad.sql'), 'CREATE TABLE bad (id nonsense);');
    await expect(migrate(databaseUrl, pathToFileURL(folder + sep))).rejects.toThrow(/nonsense/);
  } finally {
    await rm(folder, { recursive: true });
  }
  const { rows } = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public'");
  expect(rows).toEqual([]);
});

test('a dropped connection is logged without the database address or connection keys', async () => {
  const logLines: string[] = [];
  const app = buildApp(APP_CONFIG, { logger: { stream: { write: (line: string) => logLines.push(line) } } });
  const loggedPool = createPool(databaseUrl, app.log);
  try {
    const { rows } = await loggedPool.query('SELECT pg_backend_pid() AS pid');
    const connectionLost = new Promise((resolve) => loggedPool.once('error', resolve));
    await admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
    await connectionLost;
  } finally {
    await loggedPool.end();
  }
  expect(logLines.join()).toContain('Postgres closed an idle connection');
  expect(logLines.join()).not.toMatch(new RegExp(`${databaseName}|secretKey`));
});

test('the pool recovers after Postgres drops its connection', async () => {
  const { rows } = await pool.query('SELECT pg_backend_pid() AS pid');
  const connectionLost = new Promise((resolve) => pool.once('error', resolve));
  await admin.query('SELECT pg_terminate_backend($1)', [rows[0].pid]);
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
