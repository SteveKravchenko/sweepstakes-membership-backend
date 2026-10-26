/**
 * Payments off (D68): the live server before the merchant account exists. Built exactly as on
 * Vercel (runtime.ts) with a production config and no Authorize.Net keys: the waitlist works,
 * nobody can buy, card changes are refused, the Authorize.Net jobs skip, and nothing ever calls
 * Authorize.Net. Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig, type AppConfig } from '../../src/config/env';
import { memberships, waitlistSubscribers } from '../../src/db/schema';
import { paymentsOffGateway, PaymentsOffError } from '../../src/integrations/authorizenet/disabled';
import { FakeClock } from '../../src/lib/time';
import { createRuntimeApp } from '../../src/runtime';
import { BROWSER_HEADERS, createTestApp, postJson, TEST_ORIGIN } from '../helpers/app';
import { createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const CA_PEM = readFileSync(
  fileURLToPath(new URL('../fixtures/test-ca.pem', import.meta.url)),
  'utf8',
);
const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64');
const CRON_SECRET = 'cron-secret-for-tests-0123456789abcdef';

/** A production configuration without any Authorize.Net key. */
function liveWithoutPayments(): AppConfig {
  return loadConfig({
    APP_ENV: 'production',
    DATABASE_URL: 'postgres://localhost/unused-in-tests',
    DATABASE_CA_CERT: CA_PEM,
    FIELD_ENCRYPTION_KEYS: `1:${key()}`,
    LOOKUP_HMAC_KEY: key(),
    SESSION_SECRET: key(),
    ANET_ENV: 'production',
    PAYMENTS_ENABLED: 'false',
    ALLOWED_ORIGINS: TEST_ORIGIN,
    SITE_URL: TEST_ORIGIN,
    POSTMARK_SERVER_TOKEN: 'fake-token',
    POSTMARK_FROM: 'support@voyageforgood.org',
    CRON_SECRET,
  });
}

let testDb: TestDb;
let clock: FakeClock;
let app: ReturnType<typeof createRuntimeApp>;
let ip = 0;
const fresh = () => ({ 'x-real-ip': `198.51.100.${(++ip % 250) + 1}` });
const cron = (path: string) =>
  app.request(path, { headers: { Authorization: `Bearer ${CRON_SECRET}` } });

function captureErrors(): string[] {
  const errors: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line));
  });
  return errors;
}

beforeAll(async () => {
  testDb = await createTestDb();
  clock = new FakeClock(ct('2027-02-10', '10:00:00').toISOString());
  app = createRuntimeApp(liveWithoutPayments(), testDb.db, clock);
});
afterAll(async () => {
  await testDb.pg.close();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('payments off (D68): the waitlist runs, nobody can buy', () => {
  it('the waitlist takes sign-ups (Early Bird window) on the live server', async () => {
    const res = await postJson(
      app,
      '/v1/waitlist',
      { email: 'payments.off@example.com', sourcePage: '/join', vfg_hp: '' },
      fresh(),
    );
    expect(res.status).toBe(202);
    expect(await testDb.db.select().from(waitlistSubscribers)).toHaveLength(1);
  });

  it('the public settings say: nothing to buy, no card form', async () => {
    const res = await app.request('/v1/config/public');
    const body = (await res.json()) as { enrollmentOpen: boolean; authorizeNet: unknown };
    expect(body.enrollmentOpen).toBe(false);
    expect(body.authorizeNet).toBeNull();
  });

  it('checkout is refused with a plain answer (no per-request alert)', async () => {
    const errors = captureErrors();
    const buy = () =>
      postJson(app, '/v1/checkout', {}, { ...fresh(), 'Idempotency-Key': 'k'.repeat(24) });
    const res = await buy();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: 'ENROLLMENT_CLOSED' } });
    clock.set(ct('2027-04-02', '10:00:00'));
    expect((await buy()).status).toBe(409);
    expect(errors.join('\n')).not.toContain('ALERT');
    clock.set(ct('2027-02-10', '10:00:00'));
  });

  it('the Authorize.Net jobs check instead: fine now, loud before and after April 1', async () => {
    const errors = captureErrors();
    for (const path of ['/v1/cron/reconcile', '/v1/cron/billing-events']) {
      const res = await cron(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        skipped: 'payments_off',
        paymentsOff: { liveMemberships: 0, enrollmentInDays: null },
      });
    }
    expect(errors.join('\n')).not.toContain('ALERT');

    clock.set(ct('2027-03-25', '10:00:00'));
    const soon = await cron('/v1/cron/billing-events');
    expect(soon.status).toBe(500);
    expect(await soon.json()).toMatchObject({ ok: false, paymentsOff: { enrollmentInDays: 7 } });
    expect(errors.join('\n')).toContain('ALERT: payments are off and enrollment opens soon');

    clock.set(ct('2027-04-02', '10:00:00'));
    expect((await cron('/v1/cron/reconcile')).status).toBe(500);
    expect(errors.join('\n')).toContain('ALERT: payments are off but enrollment is open');
    clock.set(ct('2027-02-10', '10:00:00'));

    expect((await cron('/v1/cron/billing')).status).toBe(404);
    expect((await cron('/v1/cron/entries')).status).toBe(200);
    expect((await cron('/v1/cron/emails')).status).toBe(200);
  });

  it('the stand-in gateway refuses every call', async () => {
    await expect(
      paymentsOffGateway.listTransactions(new Date(), new Date()),
    ).rejects.toBeInstanceOf(PaymentsOffError);
    await expect(paymentsOffGateway.chargeProfile({} as never)).rejects.toThrow(/Payments are off/);
  });
});

describe('payments off with members (switched off after launch): loud, never silent', () => {
  it('a live membership makes the check fail with an ALERT', async () => {
    const t = await createTestApp({
      now: ct('2027-02-10', '10:00:00').toISOString(),
      env: { PAYMENTS_ENABLED: 'false', CRON_SECRET },
    });
    try {
      const errors = captureErrors();
      const m = await insertMember(t.db, t.config, {});
      await t.db.insert(memberships).values({
        memberId: m.id,
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        status: 'active',
        priceCents: 1000,
        startedAt: t.clock.now(),
      });
      const res = await t.app.request('/v1/cron/reconcile', {
        headers: { Authorization: `Bearer ${CRON_SECRET}` },
      });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ ok: false, paymentsOff: { liveMemberships: 1 } });
      expect(errors.join('\n')).toContain('ALERT: payments are off but members or payments exist');
    } finally {
      await t.pg.close();
    }
  });

  it('webhooks are refused (nothing could process them)', async () => {
    const t = await createTestApp({
      env: { PAYMENTS_ENABLED: 'false', ANET_SIGNATURE_KEY: 'A'.repeat(128) },
    });
    try {
      const res = await t.app.request('/v1/webhooks/authorize-net', { method: 'POST', body: '{}' });
      expect(res.status).toBe(404);
    } finally {
      await t.pg.close();
    }
  });
});

describe('payments off: card changes and "pay now" are refused', () => {
  it('a logged-in member gets a clear answer, and nothing reaches Authorize.Net', async () => {
    const t = await createTestApp({
      now: ct('2027-04-10', '10:00:00').toISOString(),
      env: { PAYMENTS_ENABLED: 'false' },
    });
    try {
      const m = await insertMember(t.db, t.config, {});
      await postJson(t.app, '/v1/auth/password/forgot', { email: m.email }, fresh());
      const link = new URL(t.mailer.lastPasswordLink()!.url);
      const token = new URLSearchParams(link.hash.slice(1)).get('token')!;
      const reset = await postJson(
        t.app,
        '/v1/auth/password/reset',
        { token, password: 'a long new password 42' },
        fresh(),
      );
      const cookie = /__Host-vfg_session=([^;]+)/.exec(reset.headers.get('set-cookie') ?? '')![1]!;
      const headers = { ...BROWSER_HEADERS, ...fresh(), Cookie: `__Host-vfg_session=${cookie}` };
      const card = await t.app.request('/v1/me/payment-method', {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'x' },
        }),
      });
      expect(card.status).toBe(409);
      expect(await card.json()).toMatchObject({ error: { code: 'MEMBERSHIP_STATE' } });
      const fix = await t.app.request('/v1/me/subscription/fix', { method: 'POST', headers });
      expect(fix.status).toBe(409);
      expect(t.gateway.cardUpdates).toEqual([]);
      expect(t.gateway.profileCharges).toEqual([]);
    } finally {
      await t.pg.close();
    }
  });
});
