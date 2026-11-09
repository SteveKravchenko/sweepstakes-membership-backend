/**
 * Hosted database connection settings (staging deployment): Supabase session pooler with
 * verified TLS. Only the settings are checked; nothing connects. Placeholder URLs, no real host.
 */
import { describe, expect, it } from 'vitest';
import { postgresSettings } from '../../src/db/client';

const CA = '-----BEGIN CERTIFICATE-----\nplaceholder\n-----END CERTIFICATE-----\n';
const POOLER = 'postgresql://postgres.projectref:pass%40word@pooler.example.test:5432/postgres';

describe('postgresSettings', () => {
  it('pins the CA with full verification, no prepared statements, one connection (D73)', () => {
    const { url, options } = postgresSettings(POOLER, { caCertificate: CA });
    expect(url).toBe(POOLER);
    expect(options).toMatchObject({
      prepare: false,
      max: 1,
      // An idle instance gives its session-pooler slot back.
      idle_timeout: 20,
      ssl: { ca: CA, rejectUnauthorized: true },
    });
  });

  it('drops TLS settings from the URL (they would reach the server as session settings)', () => {
    const { url } = postgresSettings(`${POOLER}?sslmode=require&sslrootcert=C:/x.crt&ssl=true`, {
      caCertificate: CA,
    });
    expect(url).toBe(POOLER);
  });

  it('leaves a local URL alone and adds no TLS when no CA is given (local Postgres)', () => {
    const local = 'postgres://localhost:5432/dev?sslmode=disable';
    const { url, options } = postgresSettings(local);
    expect(url).toBe(local);
    expect(options).not.toHaveProperty('ssl');
    expect(options.prepare).toBe(false);
  });

  it('refuses the local PGlite database', () => {
    expect(() => postgresSettings('pglite://.data/dev-db')).toThrow(/local development/);
  });
});
