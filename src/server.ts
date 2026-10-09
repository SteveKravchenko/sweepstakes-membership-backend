// Local development server. In production the app runs on Vercel Functions (M3.4/M4.6).
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { serve } from '@hono/node-server';
import { createApp } from './app';
import { loadConfig } from './config/env';
import { createDb, type Db } from './db/client';
import { AuthorizeNetGateway } from './integrations/authorizenet/gateway';
import { DevFileMailer, LogMailer } from './integrations/mail';
import { runDueJobs } from './jobs';
import { log } from './lib/log';
import { systemClock } from './lib/time';

const config = loadConfig();

/** `pglite://<folder>` = local PGlite database (no Docker on this device, A9). Dev only. */
async function openDb(url: string): Promise<Db> {
  if (!url.startsWith('pglite://')) return createDb(url);
  const { openPgliteDb } = await import('./dev/pglite-db');
  const { db } = await openPgliteDb(url.slice('pglite://'.length));
  return db;
}

const db = await openDb(config.DATABASE_URL);
// Real Authorize.Net calls (sandbox or production per ANET_ENV). Sandbox calls need the
// company admin's approval (A5) and are run by a human.
const gateway = new AuthorizeNetGateway({
  environment: config.ANET_ENV,
  apiLoginId: config.ANET_API_LOGIN_ID,
  transactionKey: config.ANET_TRANSACTION_KEY,
});

const app = createApp({
  db,
  clock: systemClock,
  config,
  // Postmark replaces these in M3 (after approval, A5/A8). In development, emails are written
  // to .data/dev-mail/ so a tester can log in locally (docs/09).
  mailer: config.APP_ENV === 'development' ? new DevFileMailer('.data/dev-mail') : new LogMailer(),
  gateway,
});

// The retry queue (D36): e.g. recurring billing that Authorize.Net wasn't ready for at
// checkout. Production calls runDueJobs from a cron route (M2.5); locally the server does it.
const JOB_INTERVAL_MS = 30_000;
if (config.APP_ENV === 'development') {
  let running = false;
  setInterval(() => {
    if (running) return;
    running = true;
    runDueJobs({ db, clock: systemClock, gateway })
      .catch((error: unknown) => log.error('Job run failed', { error }))
      .finally(() => {
        running = false;
      });
  }, JOB_INTERVAL_MS);
}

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
