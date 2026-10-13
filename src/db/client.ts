import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema';

export type Schema = typeof schema;
/** Works with both the production driver (postgres.js) and the test driver (PGlite, D31). */
export type Db = PgDatabase<PgQueryResultHKT, Schema>;

export function createDb(databaseUrl: string): Db {
  // prepare: false is required behind Supabase's transaction pooler, which serverless uses.
  const client = postgres(databaseUrl, { prepare: false });
  return drizzle(client, { schema });
}
