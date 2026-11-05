/** M4.2 admin login: authenticator codes (RFC 6238 test vectors, SHA-1, 6 of the 8 digits). */
import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  newTotpSecret,
  otpauthUri,
  stepAt,
  totpCode,
  verifyTotp,
} from '../../src/domain/admin/totp';

const RFC_SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('TOTP (RFC 6238)', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ])('at %i s the RFC code is %s', (seconds, code) => {
    const step = stepAt(new Date(seconds * 1000));
    expect(totpCode(RFC_SECRET, step, 8)).toBe(code);
    expect(totpCode(RFC_SECRET, step)).toBe(code.slice(2));
  });

  it('accepts the code of the step before, now and after, nothing older or newer', () => {
    const now = new Date(1_900_000_000_000);
    const step = stepAt(now);
    for (const d of [-1, 0, 1]) {
      expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step + d), now, null)).toBe(step + d);
    }
    for (const d of [-2, 2]) {
      expect(verifyTotp(RFC_SECRET, totpCode(RFC_SECRET, step + d), now, null)).toBeNull();
    }
  });

  it('never accepts a code twice (a step at or before the last accepted one)', () => {
    const now = new Date(1_900_000_000_000);
    const step = stepAt(now);
    const code = totpCode(RFC_SECRET, step);
    expect(verifyTotp(RFC_SECRET, code, now, step - 1)).toBe(step);
    expect(verifyTotp(RFC_SECRET, code, now, step)).toBeNull();
  });

  it('ignores spaces; refuses anything but 6 digits', () => {
    const now = new Date(1_900_000_000_000);
    const code = totpCode(RFC_SECRET, stepAt(now));
    expect(
      verifyTotp(RFC_SECRET, `${code.slice(0, 3)} ${code.slice(3)}`, now, null),
    ).not.toBeNull();
    for (const bad of ['', '12345', '1234567', 'abcdef', `${code}0`]) {
      expect(verifyTotp(RFC_SECRET, bad, now, null)).toBeNull();
    }
  });

  it('base32 round-trips; a new secret is 160 bits; the URI is what authenticator apps read', () => {
    const secret = newTotpSecret();
    expect(secret).toHaveLength(20);
    expect(base32Decode(base32Encode(secret))).toEqual(secret);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    const uri = otpauthUri('Voyage for Good', 'admin@example.com', RFC_SECRET);
    expect(uri).toBe(
      'otpauth://totp/Voyage%20for%20Good%3Aadmin%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=Voyage+for+Good&algorithm=SHA1&digits=6&period=30',
    );
  });
});
