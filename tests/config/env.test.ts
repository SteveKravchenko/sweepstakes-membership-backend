import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ANET_WEBHOOK_PATH,
  anetKeys,
  ConfigError,
  databaseCa,
  loadConfig,
  sitePage,
} from '../../src/config/env';

// A throwaway self-signed certificate (tests/fixtures), standing in for Supabase's root CA.
const CA_FILE = fileURLToPath(new URL('../fixtures/test-ca.pem', import.meta.url));
const CA_PEM = readFileSync(CA_FILE, 'utf8');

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

  it('WAITLIST_NOTICE_MODE: each (default), daily or off only (D87)', () => {
    expect(loadConfig(valid()).WAITLIST_NOTICE_MODE).toBe('each');
    expect(loadConfig({ ...valid(), WAITLIST_NOTICE_MODE: 'daily' }).WAITLIST_NOTICE_MODE).toBe(
      'daily',
    );
    // A script or a person may type it capitalized: never a reason for the server not to start.
    expect(loadConfig({ ...valid(), WAITLIST_NOTICE_MODE: ' Daily ' }).WAITLIST_NOTICE_MODE).toBe(
      'daily',
    );
    expect(() => loadConfig({ ...valid(), WAITLIST_NOTICE_MODE: 'weekly' })).toThrow(
      /WAITLIST_NOTICE_MODE/,
    );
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
    const staging = { ...valid(), APP_ENV: 'staging', DATABASE_CA_CERT: CA_PEM };
    expect(() => loadConfig(staging)).toThrow(/SITE_URL is required/);
    expect(() => loadConfig({ ...staging, SITE_URL: 'http://localhost:3000' })).toThrow(/SITE_URL/);
    expect(loadConfig({ ...staging, SITE_URL: 'https://voyageforgood.org' }).SITE_URL).toBe(
      'https://voyageforgood.org',
    );
    // Locally it is optional (links fall back to the first ALLOWED_ORIGINS entry).
    expect(loadConfig(valid()).SITE_URL).toBeUndefined();
  });
});

describe('hosted database TLS (staging deployment)', () => {
  const staging = () => ({
    ...valid(),
    APP_ENV: 'staging',
    SITE_URL: 'https://staging.example.test',
  });

  it('requires the database root certificate in staging and production', () => {
    expect(() => loadConfig(staging())).toThrow(/DATABASE_CA_CERT is required/);
    expect(databaseCa(loadConfig({ ...staging(), DATABASE_CA_CERT: CA_PEM }))).toContain(
      '-----BEGIN CERTIFICATE-----',
    );
    // Locally (development, test) it stays optional.
    expect(databaseCa(loadConfig(valid()))).toBeUndefined();
  });

  it('accepts the PEM with real line breaks, with literal \\n, or from a file', () => {
    const pem = `${CA_PEM.trim().replace(/\r\n/g, '\n')}\n`;
    const escaped = pem.trim().replace(/\n/g, '\\n');
    const fromLines = databaseCa(loadConfig({ ...staging(), DATABASE_CA_CERT: CA_PEM }));
    const fromEscaped = databaseCa(loadConfig({ ...staging(), DATABASE_CA_CERT: escaped }));
    const fromFile = databaseCa(loadConfig({ ...staging(), DATABASE_CA_CERT_FILE: CA_FILE }));
    expect(fromLines).toBe(pem);
    expect(fromEscaped).toBe(pem);
    expect(fromFile).toBe(pem);
  });

  it('refuses a bad certificate without echoing it, an unreadable file, and both at once', () => {
    let message = '';
    try {
      loadConfig({ ...staging(), DATABASE_CA_CERT: 'not-a-cert-value-123' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/DATABASE_CA_CERT must be a PEM certificate/);
    expect(message).not.toContain('not-a-cert-value-123');
    expect(() =>
      loadConfig({
        ...staging(),
        DATABASE_CA_CERT: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
      }),
    ).toThrow(/not a readable PEM certificate/);
    expect(() =>
      loadConfig({ ...staging(), DATABASE_CA_CERT_FILE: 'C:/does/not/exist.crt' }),
    ).toThrow(/DATABASE_CA_CERT_FILE cannot be read/);
    expect(() =>
      loadConfig({ ...staging(), DATABASE_CA_CERT: CA_PEM, DATABASE_CA_CERT_FILE: CA_FILE }),
    ).toThrow(/not both/);
  });
});

describe('staging demo switches', () => {
  it('keeps renewal charges off unless BILLING_RUN_ENABLED=true', () => {
    expect(loadConfig(valid()).BILLING_RUN_ENABLED).toBe(false);
    expect(loadConfig({ ...valid(), BILLING_RUN_ENABLED: 'true' }).BILLING_RUN_ENABLED).toBe(true);
  });

  it('STAGING_ACCESS_PASSWORD: at least 20 characters, never in production', () => {
    expect(() => loadConfig({ ...valid(), STAGING_ACCESS_PASSWORD: 'short' })).toThrow(
      /STAGING_ACCESS_PASSWORD/,
    );
    expect(() =>
      loadConfig({
        ...valid(),
        APP_ENV: 'production',
        ANET_ENV: 'production',
        SITE_URL: 'https://voyageforgood.org',
        DATABASE_CA_CERT: CA_PEM,
        STAGING_ACCESS_PASSWORD: 'x'.repeat(32),
      }),
    ).toThrow(/STAGING_ACCESS_PASSWORD must not be set in production/);
  });
});

describe('fail closed on hosted deployments (security review, D49)', () => {
  it('refuses development or test on Vercel (a forgotten APP_ENV would open the test pages)', () => {
    expect(() => loadConfig({ ...valid(), VERCEL: '1' })).toThrow(
      /APP_ENV must be staging or production on Vercel/,
    );
    // Not set at all (empty counts as missing): it would default to development.
    expect(() => loadConfig({ ...valid(), APP_ENV: '', VERCEL: '1' })).toThrow(
      /APP_ENV must be staging/,
    );
  });

  it('refuses a malformed DATABASE_URL without repeating it', () => {
    let message = '';
    try {
      loadConfig({ ...valid(), DATABASE_URL: 'postgresql://user:p#ss/word@host:6543/postgres' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DATABASE_URL is not a valid postgresql:// URL');
    expect(message).not.toContain('p#ss');
  });

  it('requires verified TLS for any database that is not on this machine', () => {
    expect(() =>
      loadConfig({ ...valid(), DATABASE_URL: 'postgresql://u:p@db.example.test:6543/postgres' }),
    ).toThrow(/DATABASE_CA_CERT is required for a database that is not on this machine/);
    expect(
      loadConfig({
        ...valid(),
        DATABASE_URL: 'postgresql://u:p@db.example.test:6543/postgres',
        DATABASE_CA_CERT: CA_PEM,
      }).DATABASE_URL,
    ).toContain('db.example.test');
  });

  it('allows production Authorize.Net only in a production app', () => {
    expect(() => loadConfig({ ...valid(), ANET_ENV: 'production' })).toThrow(
      /ANET_ENV can be production only when APP_ENV is production/,
    );
  });
});

describe('webhook signature key (M2.3)', () => {
  it('must be the 128-character hex key, and is never echoed', () => {
    const key = randomBytes(64).toString('hex').toUpperCase();
    expect(loadConfig({ ...valid(), ANET_SIGNATURE_KEY: key }).ANET_SIGNATURE_KEY).toBe(key);
    let message = '';
    try {
      loadConfig({ ...valid(), ANET_SIGNATURE_KEY: 'not-a-signature-key' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/ANET_SIGNATURE_KEY must be the 128-character hex Signature Key/);
    expect(message).not.toContain('not-a-signature-key');
  });

  it("ANET_WEBHOOK_URL (this environment's endpoint, D64) is optional, https and exactly the webhook route", () => {
    expect(loadConfig(valid()).ANET_WEBHOOK_URL).toBeUndefined();
    const url = `https://api-staging.example.test${ANET_WEBHOOK_PATH}`;
    expect(loadConfig({ ...valid(), ANET_WEBHOOK_URL: url }).ANET_WEBHOOK_URL).toBe(url);
    for (const bad of [
      `http://api-staging.example.test${ANET_WEBHOOK_PATH}`,
      `${url}/`,
      `${url}?x=1`,
      'https://api-staging.example.test/v1/webhooks/other',
      'https://api-staging.example.test/',
      'not a url',
    ]) {
      expect(() => loadConfig({ ...valid(), ANET_WEBHOOK_URL: bad }), bad).toThrow(
        /ANET_WEBHOOK_URL must be https:\/\/<this API host>\/v1\/webhooks\/authorize-net, exactly/,
      );
    }
  });
});

describe('email tool (M2.6, E1)', () => {
  it('only the no-op adapter until the tool is built: a named tool fails at start', () => {
    expect(loadConfig(valid()).EMAILTOOL_PROVIDER).toBe('noop');
    expect(() => loadConfig({ ...valid(), EMAILTOOL_PROVIDER: 'mailchimp' })).toThrow(
      /EMAILTOOL_PROVIDER/,
    );
  });
});

describe('website pages in emails (M3.3)', () => {
  it('default to /reset-password, /account, /dashboard on SITE_URL', () => {
    const config = loadConfig({ ...valid(), SITE_URL: 'https://voyageforgood.org' });
    expect(sitePage(config, 'resetPassword')).toBe('https://voyageforgood.org/reset-password');
    expect(sitePage(config, 'account')).toBe('https://voyageforgood.org/account');
    expect(sitePage(config, 'dashboard')).toBe('https://voyageforgood.org/dashboard');
  });

  it("staging can point them at Kirill's test copies; only page paths of this site", () => {
    const config = loadConfig({
      ...valid(),
      SITE_URL: 'https://voyageforgood.org',
      RESET_PASSWORD_PATH: '/reset-password-test',
      ACCOUNT_PATH: '/account-test',
      DASHBOARD_PATH: '/dashboard-test',
    });
    expect(sitePage(config, 'resetPassword')).toBe('https://voyageforgood.org/reset-password-test');
    expect(sitePage(config, 'account')).toBe('https://voyageforgood.org/account-test');
    for (const bad of ['//evil.example', 'https://evil.example/x', 'reset', '/a b', '/x?y=1']) {
      expect(() => loadConfig({ ...valid(), RESET_PASSWORD_PATH: bad }), bad).toThrow(
        /RESET_PASSWORD_PATH must be a page path/,
      );
    }
  });
});

describe('payments off (D68): the live server before the merchant account', () => {
  const live = () => ({
    ...valid(),
    APP_ENV: 'production',
    ANET_ENV: 'production',
    SITE_URL: 'https://voyageforgood.org',
    DATABASE_CA_CERT: CA_PEM,
    POSTMARK_SERVER_TOKEN: 'fake-token',
    POSTMARK_FROM: 'support@voyageforgood.org',
    ANET_API_LOGIN_ID: '',
    ANET_TRANSACTION_KEY: '',
    ANET_PUBLIC_CLIENT_KEY: '',
  });

  it('starts without Authorize.Net keys only when PAYMENTS_ENABLED=false', () => {
    expect(() => loadConfig(live())).toThrow(
      /ANET_API_LOGIN_ID is required while PAYMENTS_ENABLED is on/,
    );
    const config = loadConfig({ ...live(), PAYMENTS_ENABLED: 'false' });
    expect(config.PAYMENTS_ENABLED).toBe(false);
    expect(() => anetKeys(config)).toThrow(/Payments are off/);
    expect(loadConfig(valid()).PAYMENTS_ENABLED).toBe(true);
    expect(anetKeys(loadConfig(valid()))).toEqual({
      apiLoginId: 'test-login',
      transactionKey: 'test-transaction-key',
      publicClientKey: 'test-client-key',
    });
  });

  it('renewal charges can not be on while payments are off', () => {
    expect(() =>
      loadConfig({ ...live(), PAYMENTS_ENABLED: 'false', BILLING_RUN_ENABLED: 'true' }),
    ).toThrow(/BILLING_RUN_ENABLED must be off while PAYMENTS_ENABLED is false/);
  });
});
