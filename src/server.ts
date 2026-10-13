// Local development server (pnpm dev). On Vercel the app runs from src/index.ts instead.
// Keep the Hono package out of this file's imports, or Vercel could pick it as the entry.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { serve } from '@hono/node-server';
import { databaseCa, loadConfig } from './config/env.js';
import { createDb, type Db } from './db/client.js';
import { log } from './lib/log.js';
import { createRuntimeApp } from './runtime.js';

const config = loadConfig();

/** `pglite://<folder>` = local PGlite database (no Docker on this device, A9). Dev only. */
async function openDb(url: string): Promise<Db> {
  if (!url.startsWith('pglite://')) return createDb(url, { caCertificate: databaseCa(config) });
  const { openPgliteDb } = await import('./dev/pglite-db.js');
  const { db } = await openPgliteDb(url.slice('pglite://'.length));
  return db;
}

const db = await openDb(config.DATABASE_URL);
// Real Authorize.Net calls (sandbox or production per ANET_ENV). Sandbox calls need the
// company admin's approval (A5) and are run by a human. In development, password emails are
// written to .data/dev-mail/ so a tester can log in locally (docs/09; runtime.ts).
const app = createRuntimeApp(config, db);

// Renewals (D46) run from the cron route `GET /v1/cron/billing`, never on a timer here: every
// local run charges the Authorize.Net sandbox, so a person starts it (with the user's OK).

// Accept.js only works on HTTPS pages, so the sandbox kit needs local HTTPS: point these two
// variables at a self-signed certificate (docs/09-sandbox-checkout-test.md). Local only.
const keyFile = process.env.DEV_HTTPS_KEY_FILE;
const certFile = process.env.DEV_HTTPS_CERT_FILE;
const https = config.APP_ENV === 'development' && keyFile && certFile;

serve(
  {
    fetch: app.fetch,
    port: config.PORT,
    ...(https
      ? {
          createServer,
          serverOptions: { key: readFileSync(keyFile), cert: readFileSync(certFile) },
        }
      : {}),
  },
  (info) => {
    log.info('API listening', {
      url: `${https ? 'https' : 'http'}://localhost:${info.port}`,
      env: config.APP_ENV,
      anet: config.ANET_ENV,
    });
  },
);
