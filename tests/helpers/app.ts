import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { createApp } from '../../src/create-app';
import { loadConfig, type AppConfig } from '../../src/config/env';
import { CLIENT_HEADER, CLIENT_HEADER_VALUE } from '../../src/http';
import { MemoryMailer } from '../../src/integrations/mail';
import { FakeClock } from '../../src/lib/time';
import { createTestDb, type TestDb } from './db';
import { ACTIVE_WEBHOOK_URL, FakeGateway } from './fake-gateway';

export const TEST_ORIGIN = 'https://voyageforgood.org';

/** Headers a browser on the site sends with a state-changing request (CORS + CSRF). */
export const BROWSER_HEADERS = {
  Origin: TEST_ORIGIN,
  [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
  'Content-Type': 'application/json',
} as const;

/** A valid config with throwaway keys and fake Authorize.Net values. Never real credentials. */
export function testConfig(overrides: Record<string, string> = {}): AppConfig {
  const key = () => randomBytes(32).toString('base64');
  return loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: 'postgres://localhost/unused-in-tests',
    FIELD_ENCRYPTION_KEYS: `1:${key()}`,
    LOOKUP_HMAC_KEY: key(),
    SESSION_SECRET: key(),
    ANET_ENV: 'sandbox',
    ANET_API_LOGIN_ID: 'test-api-login-id',
    ANET_TRANSACTION_KEY: 'test-transaction-key',
    ANET_PUBLIC_CLIENT_KEY: 'test-public-client-key',
    ALLOWED_ORIGINS: `${TEST_ORIGIN},https://www.voyageforgood.org`,
    ANET_WEBHOOK_URL: ACTIVE_WEBHOOK_URL,
    ...overrides,
  });
}

export interface TestApp extends TestDb {
  app: Hono;
  clock: FakeClock;
  config: AppConfig;
  mailer: MemoryMailer;
  gateway: FakeGateway;
}

export async function createTestApp(
  options: { now?: string; env?: Record<string, string>; testDb?: TestDb } = {},
): Promise<TestApp> {
  const testDb = options.testDb ?? (await createTestDb());
  const clock = new FakeClock(options.now ?? '2026-10-08T17:00:00Z');
  const config = testConfig(options.env);
  const mailer = new MemoryMailer();
  const gateway = new FakeGateway();
  return {
    ...testDb,
    clock,
    config,
    mailer,
    gateway,
    app: createApp({ db: testDb.db, clock, config, mailer, gateway }),
  };
}

/** POST JSON the way the Framer components will. */
export function postJson(
  app: Hono,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return Promise.resolve(
    app.request(path, {
      method: 'POST',
      headers: { ...BROWSER_HEADERS, ...headers },
      body: JSON.stringify(body),
    }),
  );
}
