import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.ts';

const VALID_SETTINGS = {
  DATABASE_URL: 'postgresql://user:hidden-password@localhost/app',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'a-secret-used-only-in-the-tests-123',
  PAYMENT_WEBHOOK_SECRET: 'a-webhook-secret-for-the-tests',
};

test('uses port 3000 when PORT is not set', () => {
  expect(loadConfig(VALID_SETTINGS).PORT).toBe(3000);
});

test('reads PORT as a number', () => {
  expect(loadConfig({ ...VALID_SETTINGS, PORT: '8080' }).PORT).toBe(8080);
});

test.each(['', ' ', 'abc', '0', '-1', '65536', '3000.5'])('refuses PORT "%s" and names the setting', (port) => {
  expect(() => loadConfig({ ...VALID_SETTINGS, PORT: port })).toThrow(/Invalid settings\. PORT/);
});

test('names every missing setting', () => {
  expect(() => loadConfig({})).toThrow(/DATABASE_URL.*REDIS_URL.*JWT_SECRET.*PAYMENT_WEBHOOK_SECRET/);
});

test('refuses database addresses without a host', () => {
  expect(() => loadConfig({ DATABASE_URL: 'postgresql://', REDIS_URL: 'redis:foo' })).toThrow(/DATABASE_URL.*REDIS_URL/);
});

test('refuses a wrong kind of address without showing the password', () => {
  const swapped = { DATABASE_URL: 'redis://:hidden-password@localhost', REDIS_URL: VALID_SETTINGS.DATABASE_URL };
  expect(() => loadConfig(swapped)).toThrow(/DATABASE_URL.*REDIS_URL/);
  expect(() => loadConfig(swapped)).not.toThrow(/hidden-password/);
});

test('refuses a token secret shorter than 32 characters without showing it', () => {
  const shortSecret = 'x'.repeat(31);
  expect(() => loadConfig({ ...VALID_SETTINGS, JWT_SECRET: shortSecret })).toThrow(/JWT_SECRET/);
  expect(() => loadConfig({ ...VALID_SETTINGS, JWT_SECRET: shortSecret })).not.toThrow(shortSecret);
  expect(loadConfig({ ...VALID_SETTINGS, JWT_SECRET: 'x'.repeat(32) }).JWT_SECRET).toHaveLength(32);
});

test('refuses a short payment secret without showing it', () => {
  expect(() => loadConfig({ ...VALID_SETTINGS, PAYMENT_WEBHOOK_SECRET: 'only-15-letters' })).toThrow(/PAYMENT_WEBHOOK_SECRET/);
  expect(() => loadConfig({ ...VALID_SETTINGS, PAYMENT_WEBHOOK_SECRET: 'only-15-letters' })).not.toThrow(/only-15-letters/);
});

test('the test hooks are off unless EVAL_ENABLED is true', () => {
  expect(loadConfig(VALID_SETTINGS).EVAL_ENABLED).toBe(false);
  expect(loadConfig({ ...VALID_SETTINGS, EVAL_ENABLED: 'false' }).EVAL_ENABLED).toBe(false);
  expect(loadConfig({ ...VALID_SETTINGS, EVAL_ENABLED: 'true' }).EVAL_ENABLED).toBe(true);
  expect(() => loadConfig({ ...VALID_SETTINGS, EVAL_ENABLED: 'maybe' })).toThrow(/EVAL_ENABLED/);
});

test('refuses a short DEMO_PASSWORD without showing it, and works without one', () => {
  expect(loadConfig(VALID_SETTINGS).DEMO_PASSWORD).toBeUndefined();
  expect(() => loadConfig({ ...VALID_SETTINGS, DEMO_PASSWORD: '7-chars' })).toThrow(/DEMO_PASSWORD/);
  expect(() => loadConfig({ ...VALID_SETTINGS, DEMO_PASSWORD: '7-chars' })).not.toThrow(/7-chars/);
});

test.each(['', 'first-half\nsecond-half', 'with space', '“quoted”'])('refuses the broken Gemini key "%s" without showing it', (key) => {
  expect(() => loadConfig({ ...VALID_SETTINGS, GEMINI_API_KEY: key })).toThrow(/GEMINI_API_KEY: Must be one line/);
  if (key) expect(() => loadConfig({ ...VALID_SETTINGS, GEMINI_API_KEY: key })).not.toThrow(key);
});

test('the Gemini key is optional', () => {
  expect(loadConfig(VALID_SETTINGS).GEMINI_API_KEY).toBeUndefined();
  expect(loadConfig({ ...VALID_SETTINGS, GEMINI_API_KEY: 'AQ.abc-123_x' }).GEMINI_API_KEY).toBe('AQ.abc-123_x');
});

test('emails need a key, a sender and the web page together, or nothing of it', () => {
  const settings = { EMAIL_API_KEY: 'an-email-key', EMAIL_SENDER: 'hello@tomato.test', WEB_URL: 'https://tomato.test' };
  expect(loadConfig({ ...VALID_SETTINGS, ...settings })).toMatchObject(settings);
  expect(loadConfig({ ...VALID_SETTINGS, WEB_URL: settings.WEB_URL }).EMAIL_API_KEY).toBeUndefined();
  for (const missing of ['EMAIL_API_KEY', 'EMAIL_SENDER', 'WEB_URL']) {
    expect(() => loadConfig({ ...VALID_SETTINGS, ...settings, [missing]: undefined })).toThrow(/EMAIL_API_KEY: Works only together/);
  }
  expect(() => loadConfig({ ...VALID_SETTINGS, ...settings, EMAIL_SENDER: 'nobody' })).toThrow(/EMAIL_SENDER/);
  expect(() => loadConfig({ ...VALID_SETTINGS, ...settings, EMAIL_API_KEY: 'two\nlines' })).toThrow(/EMAIL_API_KEY: Must be one line/);
});

test('WEB_URL is optional, and must be a web address', () => {
  expect(loadConfig(VALID_SETTINGS).WEB_URL).toBeUndefined();
  expect(loadConfig({ ...VALID_SETTINGS, WEB_URL: 'https://tomato.test/live/' }).WEB_URL).toBe('https://tomato.test/live/');
  expect(() => loadConfig({ ...VALID_SETTINGS, WEB_URL: 'tomato.test' })).toThrow(/WEB_URL/);
  expect(() => loadConfig({ ...VALID_SETTINGS, WEB_URL: 'javascript:alert(1)' })).toThrow(/WEB_URL/);
});
