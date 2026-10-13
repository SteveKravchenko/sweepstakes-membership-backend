/**
 * Read-only check of a HOSTED database (staging), run by a human:
 *
 *   pnpm db:check
 *
 * Reads only DATABASE_URL and DATABASE_CA_CERT / DATABASE_CA_CERT_FILE from .env.staging.local
 * (git-ignored; the human types the password there, the AI never reads it). Connects the way the
 * app does (verified TLS, no prepared statements), runs everything in a READ ONLY transaction and
 * prints no connection details and no member data: the server version, which migrations are
 * applied compared with supabase/migrations/, row-level security on every app table, the API
 * roles' access to the app schema, and the number of plans.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { parseCaCertificate } from '../src/config/env';
import { postgresSettings } from '../src/db/client';

const url = process.env.DATABASE_URL ?? '';
const caText = process.env.DATABASE_CA_CERT;
const caFile = process.env.DATABASE_CA_CERT_FILE;

function fail(message: string): never {
  console.error(`db:check refused: ${message}`);
  process.exit(1);
}

if (!/^postgres(ql)?:\/\//.test(url))
  fail('DATABASE_URL must be a postgresql:// connection string');
if (!caText && !caFile)
  fail('set DATABASE_CA_CERT_FILE (path to the Supabase .crt) or DATABASE_CA_CERT');

let ca: string;
try {
  ca = parseCaCertificate(caText ?? readFileSync(caFile!, 'utf8'));
} catch (error) {
  fail(`the CA certificate ${(error as Error).message}`);
}

const migrationsDir = fileURLToPath(new URL('../supabase/migrations/', import.meta.url));
const expected = readdirSync(migrationsDir)
  .filter((f) => /^\d{14}_.+\.sql$/.test(f))
  .sort()
  .map((f) => ({ version: f.slice(0, 14), file: f }));

let sql: ReturnType<typeof postgres>;
try {
  const settings = postgresSettings(url, { caCertificate: ca });
  sql = postgres(settings.url, settings.options);
} catch (error) {
  // postgresSettings' own message never contains the URL.
  fail((error as Error).message);
}

try {
  await sql.begin('read only', async (tx) => {
    const [server] = await tx<
      { version: string }[]
    >`select current_setting('server_version') as version`;
    console.log(`Connected with verified TLS. PostgreSQL ${server!.version}.`);

    const [{ exists: tracked } = { exists: false }] = await tx<{ exists: boolean }[]>`
      select to_regclass('supabase_migrations.schema_migrations') is not null as exists`;
    const applied = tracked
      ? (
          await tx<{ version: string }[]>`
          select version from supabase_migrations.schema_migrations order by version`
        ).map((r) => r.version)
      : [];
    const missing = expected.filter((m) => !applied.includes(m.version));
    const unknown = applied.filter((v) => !expected.some((m) => m.version === v));
    console.log(`Migrations: ${applied.length} applied, ${expected.length} in the repo.`);
    for (const m of missing) console.log(`  not applied: ${m.file}`);
    for (const v of unknown) console.log(`  applied but not in this branch: ${v}`);

    const [{ exists: hasApp } = { exists: false }] = await tx<{ exists: boolean }[]>`
      select exists(select 1 from pg_namespace where nspname = 'app') as exists`;
    if (!hasApp) {
      console.log('Schema "app" does not exist yet (run the migrations first).');
      return;
    }
    const noRls = await tx<{ table: string }[]>`
      select c.relname as table from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'app' and c.relkind = 'r' and not c.relrowsecurity order by 1`;
    console.log(
      noRls.length
        ? `Row-level security OFF on: ${noRls.map((r) => r.table).join(', ')}`
        : 'Row-level security is on for every app table.',
    );
    const [roles] = await tx<{ anon: boolean; authenticated: boolean }[]>`
      select has_schema_privilege('anon', 'app', 'USAGE') as anon,
             has_schema_privilege('authenticated', 'app', 'USAGE') as authenticated`;
    console.log(
      roles!.anon || roles!.authenticated
        ? 'WARNING: the Supabase API roles can use schema app.'
        : 'Supabase API roles (anon, authenticated) have no access to schema app.',
    );
    const [plans] = await tx<{ count: string }[]>`select count(*)::text as count from app.tiers`;
    console.log(`Tiers in app.tiers: ${plans!.count} (expected 3 tiers = 6 plans).`);
  });
} catch (error) {
  const e = error as { code?: string; message?: string };
  console.error(`db:check failed: ${e.code ?? 'error'} ${e.message ?? ''}`.trim());
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 });
}
