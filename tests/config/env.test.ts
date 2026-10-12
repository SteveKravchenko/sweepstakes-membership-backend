import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env';

// Throwaway values for tests only.
const key = () => randomBytes(32).toString('base64');
const valid = () => ({
  APP_ENV: 'development',
  DATABASE_URL: 'postgres://localhost:5432/test',
  FIELD_ENCRYPTION_KEYS: `1:${key()}`,
  LOOKUP_HMAC_KEY: key(),
  SESSION_SECRET: key(),
  ANET_ENV: 'sandbox',
  ANET_API_LOGIN_ID: 'test-login',
  ANET_TRANSACTION_KEY: 'test-transaction-key',
  ANET_PUBLIC_CLIENT_KEY: 'test-client-key',
  ALLOWED_ORIGINS: 'https://voyageforgood.org, https://www.voyageforgood.org',
});

describe('loadConfig', () => {
  it('parses a valid environment', () => {
    const config = loadConfig(valid());
    expect(config.ALLOWED_ORIGINS).toEqual([
      'https://voyageforgood.org',
      'https://www.voyageforgood.org',
    ]);
    expect(config.ENROLLMENT_FORCE_OPEN).toBe(false);
    expect(config.PORT).toBe(3000);
    expect(config.FIELD_ENCRYPTION_KEYS[0]!.version).toBe('1');
  });

  it('treats empty values as missing and names them', () => {
    expect(() => loadConfig({ ...valid(), DATABASE_URL: '' })).toThrow(/DATABASE_URL is required/);
  });

  it('never puts a secret value in the error', () => {
    const shortSecret = 'c2hvcnQtc2VjcmV0';
    try {
      loadConfig({ ...valid(), SESSION_SECRET: shortSecret });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toMatch(/SESSION_SECRET must be at least 32 bytes/);
      expect((error as Error).message).not.toContain(shortSecret);
    }
  });

  it('rejects origins that are not exact https origins', () => {
    expect(() => loadConfig({ ...valid(), ALLOWED_ORIGINS: 'http://voyageforgood.org' })).toThrow(
      /ALLOWED_ORIGINS/,
    );
    expect(() =>
      loadConfig({ ...valid(), ALLOWED_ORIGINS: 'https://voyageforgood.org/path' }),
    ).toThrow(/ALLOWED_ORIGINS/);
    expect(
      loadConfig({ ...valid(), ALLOWED_ORIGINS: 'http://localhost:5173' }).ALLOWED_ORIGINS,
    ).toEqual(['http://localhost:5173']);
  });

  it('refuses ENROLLMENT_FORCE_OPEN in production (REQ-ELIG-5)', () => {
    expect(() =>
      loadConfig({ ...valid(), ANET_ENV: 'production', ENROLLMENT_FORCE_OPEN: 'true' }),
    ).toThrow(/ENROLLMENT_FORCE_OPEN is for sandbox testing only/);
    expect(loadConfig({ ...valid(), ENROLLMENT_FORCE_OPEN: 'true' }).ENROLLMENT_FORCE_OPEN).toBe(
      true,
    );
  });

  it('refuses the Authorize.Net sandbox in a production app', () => {
    expect(() => loadConfig({ ...valid(), APP_ENV: 'production' })).toThrow(
      /ANET_ENV must be production/,
    );
  });

  it('D40: needs an https SITE_URL (not localhost) in staging and production', () => {
    expect(() => loadConfig({ ...valid(), APP_ENV: 'staging' })).toThrow(/SITE_URL is required/);
    expect(() =>
      loadConfig({ ...valid(), APP_ENV: 'staging', SITE_URL: 'http://localhost:3000' }),
    ).toThrow(/SITE_URL/);
    expect(
      loadConfig({ ...valid(), APP_ENV: 'staging', SITE_URL: 'https://voyageforgood.org' })
        .SITE_URL,
    ).toBe('https://voyageforgood.org');
    // Locally it is optional (links fall back to the first ALLOWED_ORIGINS entry).
    expect(loadConfig(valid()).SITE_URL).toBeUndefined();
  });
});
