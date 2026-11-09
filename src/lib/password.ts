/**
 * Password hashing with Node's built-in scrypt (D40). No extra dependency.
 * Stored format: `scrypt$<N>$<r>$<p>$<salt b64url>$<hash b64url>`, so the cost can be raised
 * later without breaking existing hashes.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

export interface PasswordCost {
  N: number;
  r: number;
  p: number;
}

/** OWASP Password Storage Cheat Sheet minimum for scrypt: N=2^17, r=8, p=1 (128 MiB). */
export const DEFAULT_PASSWORD_COST: PasswordCost = { N: 2 ** 17, r: 8, p: 1 };
/** Fast setting for automated tests only. */
export const TEST_PASSWORD_COST: PasswordCost = { N: 2 ** 10, r: 8, p: 1 };

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

const KEY_LENGTH = 32;
const SALT_BYTES = 16;
/**
 * Most memory a stored hash may ask for (128·N·r bytes): 256 MiB. A corrupt or tampered value
 * must not be able to exhaust memory (D40 review).
 */
const MAX_MEMORY_BYTES = 256 * 1024 * 1024;

/** Concurrent scrypt computations per instance (M4.4): the rest wait their turn. */
const MAX_CONCURRENT = 2;
let running = 0;
const waiting: (() => void)[] = [];

async function withSlot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_CONCURRENT) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

function scrypt(password: string, salt: Buffer, cost: PasswordCost): Promise<Buffer> {
  return withSlot(() => scryptNow(password, salt, cost));
}

function scryptNow(password: string, salt: Buffer, cost: PasswordCost): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(
      password.normalize('NFKC'),
      salt,
      KEY_LENGTH,
      // Node's default memory cap (32 MiB) is below what N=2^17, r=8 needs.
      { ...cost, maxmem: 256 * cost.N * cost.r },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export async function hashPassword(
  password: string,
  cost: PasswordCost = DEFAULT_PASSWORD_COST,
): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const hash = await scrypt(password, salt, cost);
  return [
    'scrypt',
    cost.N,
    cost.r,
    cost.p,
    salt.toString('base64url'),
    hash.toString('base64url'),
  ].join('$');
}

/** True only for a well-formed stored hash that matches. Never throws on bad input. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number) as [number, number, number];
  const salt = Buffer.from(parts[4]!, 'base64url');
  const expected = Buffer.from(parts[5]!, 'base64url');
  const valid =
    Number.isInteger(N) &&
    N >= 2 &&
    (N & (N - 1)) === 0 &&
    Number.isInteger(r) &&
    r >= 1 &&
    r <= 32 &&
    128 * N * r <= MAX_MEMORY_BYTES &&
    Number.isInteger(p) &&
    p >= 1 &&
    p <= 4 &&
    salt.length >= SALT_BYTES &&
    expected.length === KEY_LENGTH;
  if (!valid) return false;
  try {
    const actual = await scrypt(password, salt, { N, r, p });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}
