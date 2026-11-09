/**
 * Admin accounts for the admin page (M4.2, decision 1). Run by a HUMAN (company policy: the AI
 * doesn't write to a hosted database):
 *
 *   pnpm admin:staging invite --email <address> --name "<name>" --base https://api-staging.voyageforgood.org
 *   pnpm admin:staging disable --email <address>
 *
 * `invite` makes the account, or resets it (lost phone or password: both are cleared and every
 * session ends), and prints a one-time setup link (24 hours) to give to that person. The link is
 * shown once and never stored (only its hash). `admin:staging` reads DATABASE_URL and the CA
 * certificate from .env.staging.local, like `pnpm db:check`; `admin:local` uses .env.local.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { parseCaCertificate } from '../src/config/env';
import type { Db } from '../src/db/client';
import { postgresSettings } from '../src/db/client';
import * as schema from '../src/db/schema';
import { disableAdmin, inviteAdmin } from '../src/domain/admin/auth';
import { systemClock } from '../src/lib/time';

function fail(message: string): never {
  console.error(`admin: ${message}`);
  process.exit(1);
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    base: { type: 'string' },
  },
});
const [command] = positionals;
if (command !== 'invite' && command !== 'disable') fail('use "invite" or "disable"');
if (!values.email) fail('--email is required');

const url = process.env.DATABASE_URL ?? '';
async function openDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  if (url.startsWith('pglite://')) {
    const { openPgliteDb } = await import('../src/dev/pglite-db');
    const { pg, db } = await openPgliteDb(url.slice('pglite://'.length));
    return { db, close: () => pg.close() };
  }
  if (!/^postgres(ql)?:\/\//.test(url))
    fail('DATABASE_URL must be a postgresql:// connection string');
  const caText = process.env.DATABASE_CA_CERT;
  const caFile = process.env.DATABASE_CA_CERT_FILE;
  if (!caText && !caFile) fail('set DATABASE_CA_CERT_FILE (the Supabase .crt) or DATABASE_CA_CERT');
  let ca: string;
  try {
    ca = parseCaCertificate(caText ?? readFileSync(caFile!, 'utf8'));
  } catch (error) {
    fail(`the CA certificate ${(error as Error).message}`);
  }
  const settings = postgresSettings(url, { caCertificate: ca });
  const client = postgres(settings.url, settings.options);
  return { db: drizzle(client, { schema }) as unknown as Db, close: () => client.end() };
}

const { db, close } = await openDb();
try {
  const deps = { db, clock: systemClock };
  if (command === 'invite') {
    if (!values.name) fail('--name is required');
    const base = (values.base ?? '').replace(/\/+$/, '');
    if (
      !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(base) &&
      !/^http:\/\/localhost(:\d+)?$/.test(base)
    ) {
      fail('--base must be the API address, e.g. https://api-staging.voyageforgood.org');
    }
    const { token, expiresAt, reset } = await inviteAdmin(deps, {
      email: values.email,
      name: values.name,
    });
    console.log(reset ? 'Account reset (password and authenticator cleared).' : 'Account created.');
    console.log(
      `One-time setup link (valid until ${expiresAt.toISOString()}), give it only to that person:`,
    );
    console.log(`${base}/admin/setup#${token}`);
  } else {
    console.log(
      (await disableAdmin(deps, values.email)) ? 'Account turned off.' : 'No such account.',
    );
  }
} finally {
  await close();
}
