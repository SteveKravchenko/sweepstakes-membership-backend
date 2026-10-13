import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema.js';

export type Schema = typeof schema;
/** Works with both the production driver (postgres.js) and the test driver (PGlite, D31). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

export interface DbOptions {
  /**
   * Root CA (PEM) the server certificate must chain to. Set → TLS with full verification:
   * the chain AND the host name (Supabase's `sslmode=verify-full` with `sslrootcert`).
   */
  caCertificate?: string;
  /** Connections per instance. Supabase's serverless guidance: 1 behind the transaction pooler. */
  maxConnections?: number;
}

/** TLS settings in the URL would be sent to the server as session settings; the code owns TLS. */
const URL_TLS_PARAMS = ['ssl', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword'];

/** The postgres.js settings for a database URL (exported for tests; never logs the URL). */
export function postgresSettings(
  databaseUrl: string,
  options: DbOptions = {},
): { url: string; options: NonNullable<Parameters<typeof postgres>[1]> } {
  if (databaseUrl.startsWith('pglite://')) {
    throw new Error('pglite:// is a local development database; open it with openPgliteDb');
  }
  let url = databaseUrl;
  if (options.caCertificate) {
    let parsed: URL;
    try {
      parsed = new URL(databaseUrl);
    } catch {
      // Node's URL error carries the input, password included: never let it reach a log.
      throw new Error(
        'DATABASE_URL is not a valid URL (percent-encode special characters in the password)',
      );
    }
    for (const param of URL_TLS_PARAMS) parsed.searchParams.delete(param);
    url = parsed.toString();
  }
  return {
    url,
    options: {
      // Supabase's transaction pooler (port 6543) doesn't support prepared statements.
      prepare: false,
      max: options.maxConnections ?? 1,
      connect_timeout: 10,
      ...(options.caCertificate
        ? { ssl: { ca: options.caCertificate, rejectUnauthorized: true } }
        : {}),
    },
  };
}

export function createDb(databaseUrl: string, options: DbOptions = {}): Db {
  const settings = postgresSettings(databaseUrl, options);
  const client = postgres(settings.url, settings.options);
  return drizzle(client, { schema });
}
