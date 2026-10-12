import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PASSWORD_COST,
  hashPassword,
  TEST_PASSWORD_COST,
  verifyPassword,
} from '../../src/lib/password';

// D40: scrypt password hashing. Synthetic passwords only.
describe('password hashing (D40)', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const stored = await hashPassword('correct horse battery', TEST_PASSWORD_COST);
    expect(stored).toMatch(/^scrypt\$1024\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]{43}$/);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('correct horse batterY', stored)).toBe(false);
  });

  it('uses a new salt every time', async () => {
    const a = await hashPassword('same password here', TEST_PASSWORD_COST);
    const b = await hashPassword('same password here', TEST_PASSWORD_COST);
    expect(a).not.toBe(b);
  });

  it('treats equivalent Unicode forms as the same password (NFKC)', async () => {
    const stored = await hashPassword('ﬁnest password', TEST_PASSWORD_COST);
    expect(await verifyPassword('finest password', stored)).toBe(true);
  });

  it.each([
    'not a hash',
    'bcrypt$10$8$1$c2FsdA$aGFzaA',
    'scrypt$1000$8$1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaA',
    `scrypt$${2 ** 30}$8$1$c2FsdHNhbHRzYWx0c2FsdA$${'A'.repeat(43)}`,
  ])('returns false (never throws) for a malformed stored value %#', async (stored) => {
    expect(await verifyPassword('anything at all', stored)).toBe(false);
  });

  it('uses the OWASP scrypt minimum by default (N=2^17, r=8, p=1)', async () => {
    expect(DEFAULT_PASSWORD_COST).toEqual({ N: 131072, r: 8, p: 1 });
    const stored = await hashPassword('correct horse battery');
    expect(stored.startsWith('scrypt$131072$8$1$')).toBe(true);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
  });
});
