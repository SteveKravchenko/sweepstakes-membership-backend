/**
 * Local development database without Docker (A9, D31): PGlite (Postgres in WASM), in memory or
 * in a local folder, with the same migrations Supabase runs. Used by the dev server when
 * DATABASE_URL is `pglite://<folder>` and by the tests. Never used in production.
 */
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import type { Db } from '../db/client.js';
import * as schema from '../db/schema.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));

/** The roles every Supabase project has; the migrations revoke privileges from them. */
const SUPABASE_ROLES = `
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
  end $$;
  create schema if not exists supabase_migrations;
  create table if not exists supabase_migrations.schema_migrations (
    version text primary key, name text not null, applied_at timestamptz not null default now());
`;

/** The migration files in the order the Supabase CLI applies them. */
export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((name) => /^\d{14}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
}

/**
 * Applies the migrations not applied yet, tracked like the Supabase CLI does
 * (supabase_migrations.schema_migrations, keyed by the timestamp version).
 */
export async function migrate(pg: PGlite): Promise<string[]> {
  await pg.exec(SUPABASE_ROLES);
  const { rows } = await pg.query<{ version: string }>(
    'select version from supabase_migrations.schema_migrations',
  );
  const done = new Set(rows.map((r) => r.version));
  const applied: string[] = [];
  for (const file of migrationFiles()) {
    const [version, ...rest] = file.replace(/\.sql$/, '').split('_');
    if (!version || done.has(version)) continue;
    await pg.transaction(async (tx) => {
      await tx.exec(readFileSync(MIGRATIONS_DIR + file, 'utf8'));
      await tx.query(
        'insert into supabase_migrations.schema_migrations (version, name) values ($1, $2)',
        [version, rest.join('_')],
      );
    });
    applied.push(file);
  }
  return applied;
}

export interface PgliteDb {
  pg: PGlite;
  db: Db;
}

/** `dataDir` undefined = in memory. */
export async function openPgliteDb(dataDir?: string): Promise<PgliteDb> {
  // PGlite creates only the last folder itself, so make sure its parents exist
  // (e.g. `.data/` on a fresh checkout).
  if (dataDir) mkdirSync(dirname(resolve(dataDir)), { recursive: true });
  const pg = dataDir ? new PGlite(dataDir) : new PGlite();
  await migrate(pg);
  return { pg, db: drizzle(pg, { schema }) };
}
