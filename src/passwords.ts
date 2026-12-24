import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify<string, string, number, Buffer>(scrypt);

const SALT_BYTES = 16;
const HASH_BYTES = 64;

// Has the shape of a real hash, but no password leads to it.
const IMPOSSIBLE_HASH = `${'0'.repeat(SALT_BYTES * 2)}:${'0'.repeat(HASH_BYTES * 2)}`;

// Turns a password into "salt:hash". It cannot be turned back, so a stolen database does not reveal passwords.
// The random salt gives two people with the same password different hashes.
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const hash = await scryptAsync(password, salt, HASH_BYTES);
  return `${salt}:${hash.toString('hex')}`;
}

// Without a stored hash it still does the slow work, so the response time does not reveal which emails exist.
export async function passwordMatches(password: string, storedHash = IMPOSSIBLE_HASH): Promise<boolean> {
  const [salt, expectedHash] = storedHash.split(':') as [string, string];
  const hash = await scryptAsync(password, salt, HASH_BYTES);
  return timingSafeEqual(hash, Buffer.from(expectedHash, 'hex'));
}
