/**
 * The Framer components against the real API (M3.3): the components' own client (callApi,
 * submitCheckout, the request builders) talks to the Hono app through a stand-in browser that
 * adds the site's Origin and keeps the session cookie, as a browser on voyageforgood.org would.
 * Proves the CSRF header, cookies, bodies and answers fit the server (REQ-AUTH-3, REQ-CHK-1…9,
 * D40, D55, T26). Fake gateway, synthetic members only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  callApi,
  checkoutProblems,
  checkoutRequest,
  ctToday,
  dashboardTexts,
  EMPTY_CHECKOUT_FORM,
  errorField,
  readHashToken,
  submitCheckout,
  type ApiResult,
  type CheckoutForm,
  type CheckoutResponse,
  type Dashboard,
  type Entries,
  type Payment,
  type PlanChangePreview,
  type PlansResponse,
  type Profile,
  type PublicConfig,
  type Subscription,
} from '../../framer/components/VfgCore';
import { createTestApp, TEST_ORIGIN, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';

const API = 'https://api-staging.voyageforgood.org';
let template: TestDb;
let t: TestApp;
let ip = 0;
let seq = 0;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
afterEach(async () => {
  await t?.pg.close();
});

/** A browser tab on https://voyageforgood.org: Origin on every request, the session cookie kept. */
function browser() {
  let session: string | null = null;
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(input);
    expect(url.origin).toBe(API);
    expect(init.credentials).toBe('include');
    const headers = new Headers(init.headers);
    headers.set('Origin', TEST_ORIGIN);
    headers.set('x-real-ip', `203.0.113.${(++ip % 250) + 1}`);
    if (session) headers.set('Cookie', `__Host-vfg_session=${session}`);
    const res = await t.app.request(`${url.pathname}${url.search}`, {
      method: init.method,
      headers,
      body: init.body,
    });
    const set = /__Host-vfg_session=([^;]*)/.exec(res.headers.get('set-cookie') ?? '');
    if (set) session = set[1] || null;
    return res;
  }) as typeof fetch;
  return {
    get: <T>(path: string) => callApi<T>(API, 'GET', path, { fetchImpl }),
    send: <T>(
      method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
      path: string,
      body?: unknown,
      key?: string,
    ) =>
      callApi<T>(API, method, path, {
        fetchImpl,
        ...(body === undefined ? {} : { body }),
        ...(key ? { idempotencyKey: key } : {}),
      }),
    loggedIn: () => session !== null,
  };
}

async function app(now = ct('2027-04-10', '10:00:00')) {
  t = await createTestApp({ now: now.toISOString(), testDb: await cloneTestDb(template) });
}

function form(over: Partial<CheckoutForm> = {}): CheckoutForm {
  return {
    ...EMPTY_CHECKOUT_FORM,
    email: `framer.buyer.${++seq}@example.com`,
    firstName: 'Avery',
    lastName: 'Lane',
    dob: '06/15/1985',
    phone: '(512) 555-0142',
    addressLine1: '1 Test St',
    city: 'Austin',
    state: 'TX',
    zip: '78701',
    nameOnCard: 'Avery Lane',
    cardNumber: '4111 1111 1111 1111',
    expiry: '12 / 30',
    cvc: '123',
    termsRulesRefund: true,
    ageResidency: true,
    recurringAuth: true,
    ...over,
  };
}

/** What the Checkout component does on "BECOME A MEMBER" (Accept.js replaced by a test token). */
function pressBuy(
  b: ReturnType<typeof browser>,
  f: CheckoutForm,
  plan: { tier: string; period: 'monthly' | 'annual' },
  key: string,
) {
  const request = checkoutRequest(f, plan);
  return submitCheckout(
    {
      tokenize: () =>
        Promise.resolve({
          ok: true,
          opaqueData: {
            dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
            dataValue: `test-nonce-${++seq}`,
          },
        } as const),
      send: (opaqueData) =>
        b.send<CheckoutResponse>(
          'POST',
          '/v1/checkout',
          { ...request, payment: { opaqueData, nameOnCard: f.nameOnCard } },
          key,
        ),
      sleep: () => Promise.resolve(),
    },
    [],
  );
}

describe('Framer components ↔ API', () => {
  it('public data: plans for the Plan Summary and the Accept.js settings (no secrets)', async () => {
    await app();
    const b = browser();
    const plans = await b.get<PlansResponse>('/v1/plans');
    expect(plans.ok && plans.data.tiers.map((x) => [x.code, x.plans.annual.price])).toEqual([
      ['explorer', '$100.00'],
      ['patron', '$250.00'],
      ['ambassador', '$500.00'],
    ]);
    const config = await b.get<PublicConfig>('/v1/config/public');
    expect(config.ok).toBe(true);
    if (!config.ok) return;
    expect(config.data.enrollmentOpen).toBe(true);
    expect(config.data.authorizeNet?.acceptJsUrl).toBe('https://jstest.authorize.net/v1/Accept.js');
    expect(JSON.stringify(config.data)).not.toContain(t.config.ANET_TRANSACTION_KEY);
  });

  it('WaitlistForm: the body it sends is accepted (202), the honeypot drops bots silently', async () => {
    await app(ct('2027-02-10', '10:00:00'));
    const b = browser();
    const res = await b.send('POST', '/v1/waitlist', {
      email: 'framer.waitlist@example.com',
      sourcePage: '/join',
      vfg_hp: '',
    });
    expect(res).toMatchObject({ ok: true, status: 202 });
    const bot = await b.send('POST', '/v1/waitlist', {
      email: 'bot@example.com',
      sourcePage: '/join',
      vfg_hp: 'filled',
    });
    expect(bot).toMatchObject({ ok: true, status: 202 });
  });

  it('checkout → logged in → dashboard, entries, payments, subscription (the member pages)', async () => {
    await app();
    const b = browser();
    const f = form({ nameOnCard: 'Kay Cardholder' });
    expect(checkoutProblems(f, ctToday(t.clock.now()))).toEqual({});
    const outcome = await pressBuy(
      b,
      f,
      { tier: 'patron', period: 'monthly' },
      `framer-key-${++seq}-0000000000`,
    );
    expect(outcome).toMatchObject({ kind: 'active', response: { membership: { tier: 'patron' } } });
    expect(b.loggedIn()).toBe(true);
    // The name on the card is Authorize.Net's bill-to name (K10); the member keeps theirs.
    expect(t.gateway.charges[0]!.billTo).toMatchObject({
      firstName: 'Kay',
      lastName: 'Cardholder',
    });
    // The card number never reached our API: only the token did.
    expect(t.gateway.charges[0]!.opaqueData.dataValue).toMatch(/^test-nonce-/);

    const dash = await b.get<Dashboard>('/v1/me/dashboard');
    expect(dash.ok).toBe(true);
    if (!dash.ok) return;
    const texts = dashboardTexts(dash.data);
    expect(texts).toMatchObject({
      firstName: 'Avery',
      plan: 'Patron · Monthly',
      totalContributed: '$25.00',
    });
    const entries = await b.get<{ entries: Entries }>('/v1/me/entries');
    expect(entries.ok && entries.data.entries.months.map((m) => m.month)).toEqual(['2027-04']);
    const pays = await b.get<{ payments: Payment[] }>('/v1/me/payments');
    expect(pays.ok && pays.data.payments.map((p) => [p.kind, p.status, p.amount])).toEqual([
      ['initial', 'completed', '$25.00'],
    ]);
    const sub = await b.get<{ subscription: Subscription }>('/v1/me/subscription');
    expect(sub.ok && sub.data.subscription).toMatchObject({
      status: 'active',
      tierName: 'Patron',
      nextBillingDate: '2027-05-10',
      selfService: true,
    });
  });

  it('double press with the same key: one charge, the same answer (T26)', async () => {
    await app();
    const b = browser();
    const f = form();
    const key = `framer-key-${++seq}-1111111111`;
    const [one, two] = [
      await pressBuy(b, f, { tier: 'explorer', period: 'monthly' }, key),
      await pressBuy(b, f, { tier: 'explorer', period: 'monthly' }, key),
    ];
    expect(one.kind).toBe('active');
    expect(two).toEqual(one);
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('server refusals land on the right field; a final answer means a new key', async () => {
    await app();
    const b = browser();
    // The page's own check would stop these; the server checks again regardless.
    const young = await pressBuy(
      b,
      form({ dob: '04/11/2006' }),
      { tier: 'explorer', period: 'monthly' },
      `framer-key-${++seq}-2222222222`,
    );
    expect(young.kind).toBe('failed');
    if (young.kind === 'failed') {
      expect(young.error.code).toBe('UNDER_21');
      expect(errorField(young.error)).toBe('dob');
    }
    const florida = await pressBuy(
      b,
      form({ state: 'FL' }),
      { tier: 'explorer', period: 'monthly' },
      `framer-key-${++seq}-3333333333`,
    );
    expect(florida.kind === 'failed' && [florida.error.code, errorField(florida.error)]).toEqual([
      'STATE_NOT_ELIGIBLE',
      'state',
    ]);
    t.gateway.onCharge = () => t.gateway.decline();
    const declined = await pressBuy(
      b,
      form(),
      { tier: 'explorer', period: 'monthly' },
      `framer-key-${++seq}-4444444444`,
    );
    expect(declined.kind === 'failed' && declined.error.code).toBe('CARD_DECLINED');
    expect(t.gateway.charges).toHaveLength(1);
  });

  it('password link → ResetPassword → logged in; LoginForm; logout (D40)', async () => {
    await app();
    const buyer = browser();
    const f = form();
    await pressBuy(
      buyer,
      f,
      { tier: 'explorer', period: 'monthly' },
      `framer-key-${++seq}-5555555555`,
    );
    const link = t.mailer.lastPasswordLink()!;
    const token = readHashToken(new URL(link.url).hash);
    expect(token).not.toBeNull();
    const phone = browser();
    const set = await phone.send('POST', '/v1/auth/password/reset', {
      token,
      password: 'a long new password 42',
    });
    expect(set.ok && phone.loggedIn()).toBe(true);
    expect(
      await phone.send('POST', '/v1/auth/password/reset', {
        token,
        password: 'another password 4242',
      }),
    ).toMatchObject({
      ok: false,
      error: { code: 'INVALID_LINK' },
    });

    const other = browser();
    const wrong = await other.send('POST', '/v1/auth/login', {
      email: f.email,
      password: 'not the password',
    });
    expect(wrong).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } });
    const right = await other.send('POST', '/v1/auth/login', {
      email: f.email.toUpperCase(),
      password: 'a long new password 42',
    });
    expect(right.ok && other.loggedIn()).toBe(true);
    expect((await other.get('/v1/me')).ok).toBe(true);
    await other.send('POST', '/v1/auth/logout');
    expect(other.loggedIn()).toBe(false);
    expect(await other.get('/v1/me')).toMatchObject({
      ok: false,
      status: 401,
      error: { code: 'UNAUTHORIZED' },
    });

    // ForgotPassword says the same for anyone.
    const forgot = await other.send('POST', '/v1/auth/password/forgot', {
      email: 'nobody@example.com',
    });
    expect(forgot).toMatchObject({ ok: true, status: 202 });
  });

  it('account page: confirmed email required, then profile, plan change, renewal off/on, password', async () => {
    await app();
    const b = browser();
    const f = form();
    await pressBuy(b, f, { tier: 'patron', period: 'monthly' }, `framer-key-${++seq}-6666666666`);
    // Before the emailed link is used, account changes ask for a confirmed email (D42).
    const early = await b.send<{ subscription: Subscription }>(
      'POST',
      '/v1/me/subscription/cancel',
    );
    expect(early).toMatchObject({ ok: false, status: 403, error: { code: 'EMAIL_NOT_VERIFIED' } });

    const token = readHashToken(new URL(t.mailer.lastPasswordLink()!.url).hash);
    expect(
      (
        await b.send('POST', '/v1/auth/password/reset', {
          token,
          password: 'a long new password 42',
        })
      ).ok,
    ).toBe(true);

    const profile = await b.send<{ profile: Profile }>('PATCH', '/v1/me/profile', {
      phone: '+15125550199',
      address: { addressLine1: '2 Moved Ave', city: 'Dallas', state: 'TX', zip: '75201' },
    });
    expect(profile.ok && profile.data.profile).toMatchObject({
      phone: '(512) 555-0199',
      address: { city: 'Dallas' },
    });
    const ny = await b.send('PATCH', '/v1/me/profile', {
      phone: '+15125550199',
      address: { addressLine1: '3 Away St', city: 'Albany', state: 'NY', zip: '12207' },
    });
    expect(ny).toMatchObject({
      ok: false,
      error: { code: 'STATE_NOT_ELIGIBLE', field: 'address.state' },
    });

    const preview = await b.send<{ preview: PlanChangePreview }>(
      'POST',
      '/v1/me/subscription/change/preview',
      { tier: 'ambassador', period: 'monthly' },
    );
    expect(preview.ok && preview.data.preview).toMatchObject({
      effectiveOn: '2027-05-10',
      to: { tierName: 'Ambassador', priceLabel: '$50.00 / month' },
    });
    const change = await b.send<{ subscription: Subscription }>(
      'POST',
      '/v1/me/subscription/change',
      { tier: 'ambassador', period: 'monthly' },
    );
    expect(change.ok && change.data.subscription.pendingChange).toMatchObject({
      tierName: 'Ambassador',
      effectiveOn: '2027-05-10',
    });
    const undo = await b.send<{ subscription: Subscription }>(
      'DELETE',
      '/v1/me/subscription/change',
    );
    expect(undo.ok && undo.data.subscription.pendingChange).toBeNull();

    const off = await b.send<{ subscription: Subscription }>('POST', '/v1/me/subscription/cancel');
    expect(off.ok && off.data.subscription).toMatchObject({
      cancelAtPeriodEnd: true,
      nextBillingDate: null,
    });
    const on = await b.send<{ subscription: Subscription }>('POST', '/v1/me/subscription/resume');
    expect(on.ok && on.data.subscription).toMatchObject({
      cancelAtPeriodEnd: false,
      nextBillingDate: '2027-05-10',
    });

    const badCurrent = await b.send('POST', '/v1/me/password', {
      currentPassword: 'wrong one here',
      newPassword: 'brand new password 7',
    });
    expect(badCurrent).toMatchObject({ ok: false, error: { code: 'INVALID_CREDENTIALS' } });
    const changed: ApiResult<unknown> = await b.send('POST', '/v1/me/password', {
      currentPassword: 'a long new password 42',
      newPassword: 'brand new password 7',
    });
    expect(changed).toMatchObject({ ok: true, status: 204 });
  });

  it('card update on the account page: the token goes to PUT /v1/me/payment-method', async () => {
    await app();
    const b = browser();
    await pressBuy(
      b,
      form(),
      { tier: 'explorer', period: 'monthly' },
      `framer-key-${++seq}-7777777777`,
    );
    const token = readHashToken(new URL(t.mailer.lastPasswordLink()!.url).hash);
    await b.send('POST', '/v1/auth/password/reset', { token, password: 'a long new password 42' });
    const res = await b.send<{
      card: { brand: string | null; last4: string | null };
      fix: string | null;
      subscription: Subscription;
    }>('PUT', '/v1/me/payment-method', {
      opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'test-nonce-card' },
    });
    expect(res.ok && res.data).toMatchObject({
      card: { last4: '0027' },
      fix: null,
      subscription: { card: { last4: '0027' } },
    });
  });

  it('a logged-out page gets 401 (the components send the member to the login page)', async () => {
    await app();
    const b = browser();
    for (const path of [
      '/v1/me/dashboard',
      '/v1/me/entries',
      '/v1/me/payments',
      '/v1/me/profile',
      '/v1/me/subscription',
    ]) {
      expect(await b.get(path)).toMatchObject({
        ok: false,
        status: 401,
        error: { code: 'UNAUTHORIZED' },
      });
    }
  });
});
