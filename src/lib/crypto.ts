import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

/**
 * App-level field encryption for DOB, phone, IP addresses, and waitlist emails (REQ-SEC-1).
 * AES-256-GCM with a random 96-bit IV per value. The `context` (e.g. 'members.dob') is bound
 * as additional authenticated data, so a ciphertext can't be moved to another field.
 *
 * Stored format: `<keyVersion>.<iv>.<ciphertext>.<tag>` (base64url parts).
 */

export interface FieldKey {
  version: string;
  key: Buffer;
}

/**
 * Parses FIELD_ENCRYPTION_KEYS: comma-separated `version:base64key` pairs, each key 32 bytes.
 * The FIRST key encrypts; every key can decrypt (rotation: put the new key first, re-encrypt,
 * then remove the old one).
 */
export function parseFieldKeys(spec: string): FieldKey[] {
  const keys = spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((pair) => {
      const match = /^(\d+):(.+)$/.exec(pair);
      if (!match) throw new Error('FIELD_ENCRYPTION_KEYS: expected "version:base64key" pairs');
      const key = Buffer.from(match[2]!, 'base64');
      if (key.length !== 32) {
        throw new Error(`FIELD_ENCRYPTION_KEYS: key version ${match[1]} must be 32 bytes`);
      }
      return { version: match[1]!, key };
    });
  if (keys.length === 0) throw new Error('FIELD_ENCRYPTION_KEYS: no keys');
  if (new Set(keys.map((k) => k.version)).size !== keys.length) {
    throw new Error('FIELD_ENCRYPTION_KEYS: duplicate key versions');
  }
  return keys;
}

export class FieldCipher {
  readonly #current: FieldKey;
  readonly #byVersion: Map<string, Buffer>;

  constructor(keys: FieldKey[]) {
    if (!keys[0]) throw new Error('FieldCipher needs at least one key');
    this.#current = keys[0];
    this.#byVersion = new Map(keys.map((k) => [k.version, k.key]));
  }

  encrypt(plaintext: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#current.key, iv);
    cipher.setAAD(Buffer.from(context, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return [
      this.#current.version,
      iv.toString('base64url'),
      ciphertext.toString('base64url'),
      cipher.getAuthTag().toString('base64url'),
    ].join('.');
  }

  decrypt(payload: string, context: string): string {
    const [version, iv, ciphertext, tag, extra] = payload.split('.');
    if (!version || !iv || ciphertext === undefined || !tag || extra !== undefined) {
      throw new Error('Malformed encrypted value');
    }
    const key = this.#byVersion.get(version);
    if (!key) throw new Error(`Unknown encryption key version: ${version}`);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(context, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  }

  /** True if the value was encrypted with an older key and should be re-encrypted. */
  needsRotation(payload: string): boolean {
    return payload.split('.')[0] !== this.#current.version;
  }
}

/**
 * Keyed HMAC-SHA256 for lookups without storing the value in clear (waitlist email matching,
 * IP hashes; REQ-SEC-9). `purpose` separates domains, so an email HMAC never equals an IP HMAC.
 */
export function lookupHmac(key: Buffer, purpose: string, value: string): string {
  return createHmac('sha256', key).update(`${purpose}\u0000${value}`, 'utf8').digest('hex');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** A random URL-safe token (session cookies, email links). 32 bytes = 256 bits by default. */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Constant-time comparison of two hex strings. */
export function hexEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
