/**
 * Vercel entry (Hono zero-config). Vercel serves the default export of the first of app, index,
 * server (project root, then src/) whose source imports 'hono': this file. That is why the app
 * factory is in create-app.ts and why server.ts (the local dev server) doesn't import 'hono'.
 *
 * Hosted Postgres only: the Supabase transaction pooler with verified TLS (DATABASE_CA_CERT) and
 * no prepared statements. Renewal charges stay off unless BILLING_RUN_ENABLED=true.
 */
import type { Hono } from 'hono';
import { databaseCa, loadConfig } from './config/env.js';
import { createDb } from './db/client.js';
import { createRuntimeApp } from './runtime.js';

const config = loadConfig();
const db = createDb(config.DATABASE_URL, { caCertificate: databaseCa(config) });
const app: Hono = createRuntimeApp(config, db);

export default app;
