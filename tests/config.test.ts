import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';

const DATABASES = {
  DATABASE_URL: 'postgresql://user:hidden-password@localhost/app',
  REDIS_URL: 'redis://localhost:6379',
};

test('uses port 3000 when PORT is not set', () => {
  expect(loadConfig(DATABASES).PORT).toBe(3000);
});

test('reads PORT as a number', () => {
  expect(loadConfig({ ...DATABASES, PORT: '8080' }).PORT).toBe(8080);
});

test.each(['', ' ', 'abc', '0', '-1', '65536', '3000.5'])('refuses PORT "%s" and names the setting', (port) => {
  expect(() => loadConfig({ ...DATABASES, PORT: port })).toThrow(/Invalid settings\. PORT/);
});

test('names every missing database address', () => {
  expect(() => loadConfig({})).toThrow(/DATABASE_URL.*REDIS_URL/);
});

test('refuses database addresses without a host', () => {
  expect(() => loadConfig({ DATABASE_URL: 'postgresql://', REDIS_URL: 'redis:foo' })).toThrow(/DATABASE_URL.*REDIS_URL/);
});

test('refuses a wrong kind of address without showing the password', () => {
  const swapped = { DATABASE_URL: 'redis://:hidden-password@localhost', REDIS_URL: DATABASES.DATABASE_URL };
  expect(() => loadConfig(swapped)).toThrow(/DATABASE_URL.*REDIS_URL/);
  expect(() => loadConfig(swapped)).not.toThrow(/hidden-password/);
});
