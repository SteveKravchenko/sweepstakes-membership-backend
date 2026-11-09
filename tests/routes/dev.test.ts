import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/config/env';
import { createApp } from '../../src/create-app';
import type { Db } from '../../src/db/client';
import { stagingMailbox } from '../../src/db/schema';
import { passwordLinkIn } from '../../src/dev/mailbox';
import { MemoryMailer, StagingMailbox } from '../../src/integrations/mail';
import { FakeClock } from '../../src/lib/time';
import { createRuntimeApp } from '../../src/runtime';
import { postJson, testConfig } from '../helpers/app';
import { createTestDb, type TestDb } from '../helpers/db';
import { insertMember } from '../helpers/factories';
import { FakeGateway } from '../helpers/fake-gateway';

const CA_PEM = readFileSync(
  fileURLToPath(new URL('../fixtures/test-ca.pem', import.meta.url)),
  'utf8',
);
const STAGING_PASSWORD = 'staging-test-password-0123456789';
const STAGING = {
  APP_ENV: 'staging',
  SITE_URL: 'https://staging.example.test',
  DATABASE_CA_CERT: CA_PEM,
  STAGING_ACCESS_PASSWORD: STAGING_PASSWORD,
};
const basic = (password: string, user = 'staging') => ({
  Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
});

const appWith = (env: Record<string, string>) =>
  createApp({
    db: {} as Db,
    clock: new FakeClock('2026-10-08T17:00:00Z'),
    config: testConfig({ SITE_URL: 'https://voyageforgood.org', ...env }),
    mailer: new MemoryMailer(),
    gateway: new FakeGateway(),
  });

describe('sandbox checkout kit (M1.9), local development', () => {
  it('is served in development with the Authorize.Net sandbox, without a login', async () => {
    const res = await appWith({ APP_ENV: 'development' }).request('/dev/checkout-kit');
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('Accept.dispatchData');
    expect(html).toContain('BECOME A MEMBER');
    expect(html).toContain('/\\s/g');
    // Both card fields strip spaces: no template escape turned the \s into a plain "s".
    expect(html.split('.replace(/\\s/g').length - 1).toBe(2);
    expect(html).not.toContain('.replace(/s/g');
    // M2.7: account actions, the waitlist and the test tools.
    expect(html).toContain("'/v1/me/payment-method'");
    expect(html).toContain("'/dev/tools/make-due'");
    expect(html).toContain("'/v1/waitlist'");
    // K10: the name on the card goes inside Accept.js's card data, on both card forms.
    expect(html).toContain('id="cardName"');
    expect(html).toContain('id="newCardName"');
    expect(html.split('withName({').length - 1).toBe(2);
    // The page never posts card data to our API: only the nonce and the name on the card (K10,
    // Authorize.Net's bill-to name). No number, expiry or code in what goes to /v1.
    expect(html).toContain(
      "payment: { opaqueData: response.opaqueData, ...($('cardName').value.trim() ? { nameOnCard: $('cardName').value.trim() } : {}) }",
    );
    expect(html).toContain(
      "{ opaqueData: response.opaqueData, ...($('newCardName').value.trim() ? { nameOnCard: $('newCardName').value.trim() } : {}) }",
    );
    // The login section uses the real endpoints (D40) and reads the token from the #fragment.
    expect(html).toContain("'/v1/auth/login'");
    expect(html).toContain("'/v1/auth/password/reset'");
    expect(html).toContain("'/v1/auth/password/forgot'");
    expect(html).toContain("'/v1/me/password'");
    expect(html).toContain('location.hash');
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('.data/dev-mail/');
    expect(html).not.toContain('STAGING');
  });

  it('sends an emailed /reset-password link to the kit (the #token stays in the browser)', async () => {
    const res = await appWith({ APP_ENV: 'development' }).request('/reset-password');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/dev/checkout-kit');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('has no test mailbox locally (emails are files in .data/dev-mail)', async () => {
    const res = await appWith({ APP_ENV: 'development' }).request('/dev/mailbox');
    expect(res.status).toBe(404);
  });

  it.each([
    ['test', 'sandbox', {}],
    ['staging', 'sandbox', { DATABASE_CA_CERT: CA_PEM }], // staging without STAGING_ACCESS_PASSWORD
    [
      'production',
      'production',
      // Production needs Postmark (D66); nothing is sent here.
      {
        DATABASE_CA_CERT: CA_PEM,
        POSTMARK_SERVER_TOKEN: 'fake-token',
        POSTMARK_FROM: 'support@voyageforgood.org',
      },
    ],
  ])('does not exist with APP_ENV=%s, ANET_ENV=%s', async (APP_ENV, ANET_ENV, extra) => {
    const app = appWith({ APP_ENV, ANET_ENV, ...extra });
    expect((await app.request('/dev/checkout-kit')).status).toBe(404);
    expect((await app.request('/reset-password')).status).toBe(404);
    // The M2.7 test tools (one of them charges sandbox renewals) don't exist either.
    expect((await app.request('/dev/tools/inspect?email=a@example.com')).status).toBe(404);
    expect((await postJson(app, '/dev/tools/run-billing', {})).status).toBe(404);
    expect((await postJson(app, '/dev/tools/make-due', { email: 'a@example.com' })).status).toBe(
      404,
    );
  });

  it('staging can never run with production Authorize.Net (the config refuses it)', () => {
    expect(() => testConfig({ ...STAGING, ANET_ENV: 'production' })).toThrow(
      /ANET_ENV can be production only when APP_ENV is production/,
    );
  });
});

describe('staging test pages (protected, M1 staging demo)', () => {
  let testDb: TestDb;
  let clock: FakeClock;
  let config: AppConfig;
  let app: ReturnType<typeof createRuntimeApp>;
  let ipCounter = 0;
  const freshIp = () => ({ 'x-real-ip': `203.0.113.${++ipCounter}` });

  beforeAll(async () => {
    testDb = await createTestDb();
    clock = new FakeClock('2026-10-13T15:00:00Z');
    config = testConfig(STAGING);
    // The real composition (runtime.ts): staging + password → the test mailbox, nothing sent.
    app = createRuntimeApp(config, testDb.db, clock);
  });

  afterAll(async () => {
    await testDb.pg.close();
  });

  it('asks for the staging login, refuses a wrong one, and opens with the right one', async () => {
    const none = await app.request('/dev/checkout-kit', { headers: freshIp() });
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Basic realm="Voyage for Good staging"/);
    expect(none.headers.get('cache-control')).toBe('no-store');

    const wrong = await app.request('/dev/checkout-kit', {
      headers: { ...freshIp(), ...basic('not-the-password-000000') },
    });
    expect(wrong.status).toBe(401);
    const wrongUser = await app.request('/dev/checkout-kit', {
      headers: { ...freshIp(), ...basic(STAGING_PASSWORD, 'admin') },
    });
    expect(wrongUser.status).toBe(401);

    const ok = await app.request('/dev/checkout-kit', {
      headers: { ...freshIp(), ...basic(STAGING_PASSWORD) },
    });
    const html = await ok.text();
    expect(ok.status).toBe(200);
    expect(html).toContain('STAGING · internal backend test page');
    expect(html).toContain('href="/dev/mailbox"');
    expect(html).not.toContain('.data/dev-mail/');
    expect(ok.headers.get('x-frame-options')).toBe('DENY');
    expect(ok.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('locks an IP out after 10 wrong passwords, even for the right one', async () => {
    const ip = freshIp();
    for (let i = 0; i < 10; i++) {
      const res = await app.request('/dev/mailbox', {
        headers: { ...ip, ...basic(`wrong-password-attempt-${i}`) },
      });
      expect(res.status).toBe(401);
    }
    const locked = await app.request('/dev/mailbox', {
      headers: { ...ip, ...basic(STAGING_PASSWORD) },
    });
    expect(locked.status).toBe(429);
    // Another IP is not affected.
    const other = await app.request('/dev/mailbox', {
      headers: { ...freshIp(), ...basic(STAGING_PASSWORD) },
    });
    expect(other.status).toBe(200);
  });

  it('keeps the login and page headers off the /v1 API and /health', async () => {
    const plans = await app.request('/v1/plans');
    expect(plans.status).toBe(200);
    expect(plans.headers.get('www-authenticate')).toBeNull();
    expect(plans.headers.get('x-frame-options')).toBeNull();
    expect((await app.request('/health')).status).toBe(200);
  });

  it('password link end to end: forgot → test mailbox → /reset-password → new password works', async () => {
    const member = await insertMember(testDb.db, config, { firstName: 'Sandbox' });
    const forgot = await postJson(
      app,
      '/v1/auth/password/forgot',
      { email: member.email },
      freshIp(),
    );
    expect(forgot.status).toBe(202);

    const mailbox = await app.request('/dev/mailbox', {
      headers: { ...freshIp(), ...basic(STAGING_PASSWORD) },
    });
    const html = await mailbox.text();
    expect(mailbox.status).toBe(200);
    expect(html).toContain('Reset your Voyage for Good password');
    expect(html).toContain(member.email);

    const [captured] = await new StagingMailbox(testDb.db, clock).recent(1);
    const link = passwordLinkIn(captured!.body, `${STAGING.SITE_URL}/reset-password`)!;
    expect(link.startsWith('https://staging.example.test/reset-password#token=')).toBe(true);
    expect(html).toContain(`href="${link}"`);

    // The landing page: the server redirects; the browser keeps the #token for the kit.
    const landing = await app.request(new URL(link).pathname);
    expect(landing.status).toBe(302);
    expect(landing.headers.get('location')).toBe('/dev/checkout-kit');

    const token = new URLSearchParams(new URL(link).hash.slice(1)).get('token')!;
    const reset = await postJson(
      app,
      '/v1/auth/password/reset',
      { token, password: 'a brand new password' },
      freshIp(),
    );
    expect(reset.status).toBe(200);
    const login = await postJson(
      app,
      '/v1/auth/login',
      { email: member.email, password: 'a brand new password' },
      freshIp(),
    );
    expect(login.status).toBe(200);
    // The link works once.
    const again = await postJson(
      app,
      '/v1/auth/password/reset',
      { token, password: 'another new password' },
      freshIp(),
    );
    expect(again.status).toBeGreaterThanOrEqual(400);
  });

  it('escapes what testers typed and forgets emails after a day', async () => {
    const mailbox = new StagingMailbox(testDb.db, clock);
    await mailbox.sendPasswordLink({
      to: 'x"><script>alert(1)</script>@example.com',
      firstName: '<b>Eve</b>',
      kind: 'set',
      url: 'https://staging.example.test/reset-password#token=abc',
      expiresIn: '7 days',
    });
    const page = await (
      await app.request('/dev/mailbox', { headers: { ...freshIp(), ...basic(STAGING_PASSWORD) } })
    ).text();
    expect(page).not.toContain('<script>alert(1)</script>');
    expect(page).toContain('&lt;script&gt;');
    expect(page).not.toContain('<b>Eve</b>');

    clock.advance(25 * 60 * 60 * 1000);
    await mailbox.sendPasswordLink({
      to: 'later@example.com',
      firstName: 'Later',
      kind: 'reset',
      url: 'https://staging.example.test/reset-password#token=def',
      expiresIn: '60 minutes',
    });
    const rows = await testDb.db.select().from(stagingMailbox);
    expect(rows.map((r) => r.toEmail)).toEqual(['later@example.com']);

    // Reading the mailbox also deletes old emails (their links could still work).
    clock.advance(25 * 60 * 60 * 1000);
    expect(await mailbox.recent()).toEqual([]);
    expect(await testDb.db.select().from(stagingMailbox)).toEqual([]);
  });

  it('links only to our own SITE_URL, even when a tester types a URL as the first name', async () => {
    const mailbox = new StagingMailbox(testDb.db, clock);
    await mailbox.sendPasswordLink({
      to: 'trap@example.com',
      firstName: 'https://evil.example/reset-password#token=x',
      kind: 'set',
      url: 'https://staging.example.test/reset-password#token=real-token',
      expiresIn: '7 days',
    });
    const res = await app.request('/dev/mailbox', {
      headers: { ...freshIp(), ...basic(STAGING_PASSWORD) },
    });
    const page = await res.text();
    expect(page).toContain('href="https://staging.example.test/reset-password#token=real-token"');
    expect(page).not.toContain('href="https://evil.example');
    // The mailbox runs no scripts at all.
    expect(res.headers.get('content-security-policy')).toMatch(/^default-src 'none'/);
  });
});
