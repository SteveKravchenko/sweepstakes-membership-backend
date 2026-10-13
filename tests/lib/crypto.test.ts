import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FieldCipher,
  hexEqual,
  lookupHmac,
  parseFieldKeys,
  randomToken,
  sha256Hex,
} from '../../src/lib/crypto';

// Throwaway keys generated per test run. Never real keys.
const keyA = randomBytes(32).toString('base64');
const keyB = randomBytes(32).toString('base64');

describe('field encryption (REQ-SEC-1)', () => {
  it('round-trips and never stores the plaintext', () => {
    const cipher = new FieldCipher(parseFieldKeys(`1:${keyA}`));
    const enc = cipher.encrypt('1990-05-17', 'members.dob');

    expect(enc).not.toContain('1990');
    expect(enc.startsWith('1.')).toBe(true);
    expect(cipher.decrypt(enc, 'members.dob')).toBe('1990-05-17');
  });

  it('uses a fresh IV, so the same value encrypts differently each time', () => {
    const cipher = new FieldCipher(parseFieldKeys(`1:${keyA}`));
    expect(cipher.encrypt('+15125550100', 'members.phone')).not.toBe(
      cipher.encrypt('+15125550100', 'members.phone'),
    );
  });

  it('rejects a value moved to another field (context is authenticated)', () => {
    const cipher = new FieldCipher(parseFieldKeys(`1:${keyA}`));
    const enc = cipher.encrypt('1990-05-17', 'members.dob');
    expect(() => cipher.decrypt(enc, 'members.phone')).toThrow();
  });

  it('rejects a tampered value', () => {
    const cipher = new FieldCipher(parseFieldKeys(`1:${keyA}`));
    const [v, iv, ct, tag] = cipher.encrypt('1990-05-17', 'members.dob').split('.');
    const flipped = ct!.startsWith('A') ? `B${ct!.slice(1)}` : `A${ct!.slice(1)}`;
    expect(() => cipher.decrypt([v, iv, flipped, tag].join('.'), 'members.dob')).toThrow();
  });

  it('supports key rotation: new key first, old key still decrypts', () => {
    const before = new FieldCipher(parseFieldKeys(`1:${keyA}`));
    const old = before.encrypt('1990-05-17', 'members.dob');

    const after = new FieldCipher(parseFieldKeys(`2:${keyB},1:${keyA}`));
    expect(after.decrypt(old, 'members.dob')).toBe('1990-05-17');
    expect(after.needsRotation(old)).toBe(true);
    expect(after.encrypt('x', 'c').startsWith('2.')).toBe(true);
  });

  it('validates the key spec without echoing key material', () => {
    expect(() => parseFieldKeys('')).toThrow(/no keys/);
    expect(() => parseFieldKeys('1:dG9vLXNob3J0')).toThrow(/must be 32 bytes/);
    expect(() => parseFieldKeys(`1:${keyA},1:${keyB}`)).toThrow(/duplicate/);
    try {
      parseFieldKeys(`x${keyA}`);
    } catch (error) {
      expect((error as Error).message).not.toContain(keyA);
    }
  });
});

describe('lookup HMAC (REQ-SEC-9)', () => {
  const key = randomBytes(32);

  it('is stable for the same input and separated by purpose', () => {
    expect(lookupHmac(key, 'email', 'jane@example.com')).toBe(
      lookupHmac(key, 'email', 'jane@example.com'),
    );
    expect(lookupHmac(key, 'email', 'jane@example.com')).not.toBe(
      lookupHmac(key, 'ip', 'jane@example.com'),
    );
    expect(lookupHmac(key, 'email', 'jane@example.com')).not.toBe(
      lookupHmac(randomBytes(32), 'email', 'jane@example.com'),
    );
  });
});

describe('tokens and hashes', () => {
  it('makes 256-bit URL-safe tokens', () => {
    const token = randomToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(token);
  });

  it('compares hex digests in constant time', () => {
    const a = sha256Hex('abc');
    expect(hexEqual(a, sha256Hex('abc'))).toBe(true);
    expect(hexEqual(a, sha256Hex('abd'))).toBe(false);
    expect(hexEqual(a, a.slice(0, 10))).toBe(false);
    expect(hexEqual('', '')).toBe(false);
  });
});
