import { randomUUID } from 'node:crypto';
import pg from 'pg';

// The local database from docker-compose.yml. Fixed here so tests can never touch a live one.
const POSTGRES_SERVER = 'postgresql://tomato:tomato@localhost:5433';

export type TestDatabase = { name: string; url: string; admin: pg.Client; drop: () => Promise<void> };

// Gives a test file or a single test its own database, so files running at the same time cannot disturb each other.
export async function createTestDatabase(): Promise<TestDatabase> {
  const admin = new pg.Client(`${POSTGRES_SERVER}/tomato`);
  await admin.connect();
  const name = `test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${name}`);
  return {
    name,
    url: `${POSTGRES_SERVER}/${name}`,
    admin,
    drop: async () => {
      await admin.query(`DROP DATABASE ${name}`);
      await admin.end();
    },
  };
}
