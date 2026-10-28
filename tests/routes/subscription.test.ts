/**
 * The account page's subscription actions (M2.4): renewal off/on (REQ-SUB-2), plan changes at
 * the next billing date (REQ-SUB-4, A11), the card update (REQ-SUB-3) and, while past due, the
 * fix charge that pays the missed period (REQ-SUB-7, D39, D43). Fake Authorize.Net only;
 * synthetic members only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import { members, memberships, outbox, payments, renewalAttempts } from '../../src/db/schema';
import { firstPeriod } from '../../src/domain/billing/periods';
import { runBilling } from '../../src/domain/billing/renewals';
import { planVariant } from '../../src/domain/plans';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { paymentProfileUpdateRequest } from '../../src/integrations/authorizenet/gateway';
import { ctDate } from '../../src/lib/time';
import { BROWSER_HEADERS, createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const PASSWORD = 'correct horse battery';
const NONCE = { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value' };

let template: TestDb;
let t: TestApp;
let ip = 0;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.pg.close();
});

async function app(env: Record<string, string> = {}) {
  t = await createTestApp({
    now: ct('2027-04-10', '10:00:00').toISOString(),
    env,
    testDb: await cloneTestDb(template),
  });
}

/** A Patron monthly member who joined on Apr 10, with a password set (= email confirmed). */
async function member(opts: { owner?: 'backend' | 'arb'; status?: 'active' | 'expired' } = {}) {
  const m = await insertMember(t.db, t.config);
  await t.db
    .update(members)
    .set({
      anetCustomerProfileId: `CP${m.id.slice(0, 8)}`,
      anetPaymentProfileId: `PP${m.id.slice(0, 8)}`,
      cardBrand: 'Visa',
      cardLast4: '1111',
    })
    .where(eq(members.id, m.id));
  const joinedAt = t.clock.now();
  const price = planVariant((await findTier(t.db, 'patron'))!, 'monthly').priceCents;
  const first = firstPeriod(joinedAt, 'monthly');
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: m.id,
      tierCode: 'patron',
      billingPeriod: 'monthly',
      status: opts.status ?? 'active',
      priceCents: price,
      currentPeriodStartAt: joinedAt,
      currentPeriodEndAt: first.end,
      startedAt: joinedAt,
      billingOwner: opts.owner ?? 'backend',
      billingAnchorDate: ctDate(joinedAt),
      billingCyclesPaid: 1,
      nextBillingDate: first.nextBillingDate,
    })
    .returning({ id: memberships.id });
  await t.db.insert(payments).values({
    membershipId: ms!.id,
    anetTransactionId: `T${m.id.slice(0, 12)}`,
    kind: 'initial',
    status: 'captured',
    amountCents: price,
    periodStartAt: joinedAt,
    periodEndAt: first.end,
    tierCode: 'patron',
    billingPeriod: 'monthly',
    approvedAt: joinedAt,
    submittedAt: joinedAt,
  });

  // Set the password from the emailed link: that proves the email and logs in (D40).
  await postJson(t.app, '/v1/auth/password/forgot', { email: m.email }, fresh());
  const link = t.mailer.lastPasswordLink()!;
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('token')!;
  const res = await postJson(
    t.app,
    '/v1/auth/password/reset',
    { token, password: PASSWORD },
    fresh(),
  );
  expect(res.status).toBe(200);
  const cookie = /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
  return { memberId: m.id, membershipId: ms!.id, email: m.email, cookie };
}

const fresh = () => ({ 'x-real-ip': `198.51.100.${(++ip % 250) + 1}` });

function call(method: string, path: string, cookie: string | null, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: {
      ...BROWSER_HEADERS,
      ...fresh(),
      ...(cookie ? { Cookie: `__Host-vfg_session=${cookie}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const putCard = (cookie: string, opaqueData: unknown = NONCE) =>
  call('PUT', '/v1/me/payment-method', cookie, { opaqueData });

interface Subscription extends Record<string, unknown> {
  status: string;
  card: unknown;
  pendingChange: unknown;
  selfService: boolean;
}

/** The answers' shapes, as far as these tests read them. */
interface Body {
  error: { code: string };
  subscription: Subscription;
  preview: unknown;
  fix: string | null;
}

async function json(res: Response): Promise<Body> {
  return (await res.json()) as Body;
}

async function outboxTypes() {
  return (await t.db.select({ type: outbox.type }).from(outbox)).map((r) => r.type);
}

async function membershipRow(id: string) {
  const [m] = await t.db.select().from(memberships).where(eq(memberships.id, id));
  return m!;
}

/**
 * The May 10 renewal is declined: past due from that day (the fix window, REQ-SUB-7). A month
 * later the April session has expired, so the member logs in again: returns the new session.
 */
async function pastDue(membershipId: string, email: string): Promise<string> {
  t.clock.set(ct('2027-05-10', '09:00:00'));
  t.gateway.onProfileCharge = () => t.gateway.decline();
  await runBilling({ db: t.db, clock: t.clock, gateway: t.gateway });
  expect((await membershipRow(membershipId)).status).toBe('past_due');
  t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
  t.clock.set(ct('2027-05-11', '18:00:00'));
  const res = await postJson(t.app, '/v1/auth/login', { email, password: PASSWORD }, fresh());
  expect(res.status).toBe(200);
  return /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
}

describe('session and confirmed email (D42)', () => {
  it('every route needs a session', async () => {
    await app();
    expect((await call('GET', '/v1/me/subscription', null)).status).toBe(401);
    expect((await call('POST', '/v1/me/subscription/cancel', null)).status).toBe(401);
    expect((await putCard('not-a-session')).status).toBe(401);
  });

  it('changes need a confirmed email; the summary does not', async () => {
    await app();
    const { memberId, cookie } = await member();
    await t.db.update(members).set({ emailVerifiedAt: null }).where(eq(members.id, memberId));
    expect((await call('GET', '/v1/me/subscription', cookie)).status).toBe(200);
    for (const res of [
      await call('POST', '/v1/me/subscription/cancel', cookie),
      await call('POST', '/v1/me/subscription/change', cookie, {
        tier: 'ambassador',
        period: 'monthly',
      }),
      await putCard(cookie),
    ]) {
      expect(res.status).toBe(403);
      expect((await json(res)).error.code).toBe('EMAIL_NOT_VERIFIED');
    }
    expect(t.gateway.cardUpdates).toEqual([]);
  });
});

describe('GET /v1/me/subscription', () => {
  it('shows the plan, the next billing date and the card on file', async () => {
    await app();
    const { cookie } = await member();
    const res = await call('GET', '/v1/me/subscription', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await json(res)).subscription).toEqual({
      status: 'active',
      tierCode: 'patron',
      tierName: 'Patron',
      billingPeriod: 'monthly',
      priceCents: 2500,
      price: '$25.00',
      cancelAtPeriodEnd: false,
      accessUntil: null,
      nextBillingDate: '2027-05-10',
      pendingChange: null,
      pastDue: null,
      card: { brand: 'Visa', last4: '1111' },
      selfService: true,
    });
  });

  it('an ended membership is shown, but nothing can be changed', async () => {
    await app();
    const { cookie } = await member({ status: 'expired' });
    const summary = (await json(await call('GET', '/v1/me/subscription', cookie))).subscription;
    expect(summary).toMatchObject({ status: 'expired', nextBillingDate: null });
    const res = await call('POST', '/v1/me/subscription/cancel', cookie);
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('NO_ACTIVE_MEMBERSHIP');
  });
});

describe('renewal off and on (REQ-SUB-2)', () => {
  it('cancel keeps access until the paid time ends and queues the email; resume undoes it', async () => {
    await app();
    const { cookie, membershipId } = await member();
    const off = await call('POST', '/v1/me/subscription/cancel', cookie);
    expect(off.status).toBe(200);
    expect((await json(off)).subscription).toMatchObject({
      cancelAtPeriodEnd: true,
      accessUntil: ct('2027-05-10').toISOString(),
      nextBillingDate: null,
    });
    expect(await outboxTypes()).toContain('email.cancellation');

    const on = await call('POST', '/v1/me/subscription/resume', cookie);
    expect((await json(on)).subscription).toMatchObject({
      cancelAtPeriodEnd: false,
      accessUntil: null,
      nextBillingDate: '2027-05-10',
    });
    expect((await membershipRow(membershipId)).cancelAtPeriodEnd).toBe(false);
  });

  it('a legacy ARB membership goes through support (D46)', async () => {
    await app();
    const { cookie } = await member({ owner: 'arb' });
    const res = await call('POST', '/v1/me/subscription/cancel', cookie);
    expect(res.status).toBe(409);
    expect((await json(res)).error.code).toBe('MEMBERSHIP_STATE');
    expect(
      (await json(await call('GET', '/v1/me/subscription', cookie))).subscription.selfService,
    ).toBe(false);
  });
});

describe('plan change at the next billing date (REQ-SUB-4, A11)', () => {
  it('preview, change and undo; nothing is charged now', async () => {
    await app();
    const { cookie } = await member();
    const plan = { tier: 'ambassador', period: 'annual' };
    const preview = await call('POST', '/v1/me/subscription/change/preview', cookie, plan);
    expect(preview.status).toBe(200);
    expect((await json(preview)).preview).toEqual({
      effectiveOn: '2027-05-10',
      direction: 'upgrade',
      from: { tierCode: 'patron', tierName: 'Patron', billingPeriod: 'monthly', priceCents: 2500 },
      to: {
        tierCode: 'ambassador',
        tierName: 'Ambassador',
        billingPeriod: 'annual',
        priceCents: 50000,
        priceLabel: '$500.00 / year',
        entriesPerMonth: 50,
        annualBonus: 50,
      },
    });
    // The preview stores nothing.
    expect(
      (await json(await call('GET', '/v1/me/subscription', cookie))).subscription.pendingChange,
    ).toBeNull();

    const changed = await call('POST', '/v1/me/subscription/change', cookie, plan);
    expect((await json(changed)).subscription.pendingChange).toEqual({
      tierCode: 'ambassador',
      tierName: 'Ambassador',
      billingPeriod: 'annual',
      priceCents: 50000,
      effectiveOn: '2027-05-10',
    });
    const undone = await call('DELETE', '/v1/me/subscription/change', cookie);
    expect((await json(undone)).subscription.pendingChange).toBeNull();
    expect(t.gateway.profileCharges).toEqual([]);
  });

  it('refuses the same plan, an unknown tier and a bad period', async () => {
    await app();
    const { cookie } = await member();
    const same = await call('POST', '/v1/me/subscription/change', cookie, {
      tier: 'patron',
      period: 'monthly',
    });
    expect(same.status).toBe(409);
    const tier = await call('POST', '/v1/me/subscription/change', cookie, {
      tier: 'gold',
      period: 'monthly',
    });
    expect(tier.status).toBe(422);
    const period = await call('POST', '/v1/me/subscription/change', cookie, {
      tier: 'patron',
      period: 'weekly',
    });
    expect(period.status).toBe(400);
  });
});

describe('card update (REQ-SUB-3)', () => {
  it('puts the new card on the stored profile with the address of record; resends what it read', async () => {
    await app();
    const { cookie, memberId } = await member();
    const res = await putCard(cookie);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toMatchObject({ card: { brand: 'MasterCard', last4: '0027' }, fix: null });
    expect(body.subscription.card).toEqual({ brand: 'MasterCard', last4: '0027' });

    expect(t.gateway.cardUpdates).toHaveLength(1);
    const sent = paymentProfileUpdateRequest(t.gateway.cardUpdates[0]!) as {
      customerProfileId: string;
      paymentProfile: Record<string, unknown> & { customerPaymentProfileId: string };
      validationMode: string;
    };
    expect(sent.customerProfileId).toBe(`CP${memberId.slice(0, 8)}`);
    expect(Object.keys(sent.paymentProfile)).toEqual([
      'customerType',
      'billTo',
      'payment',
      'defaultPaymentProfile',
      'customerPaymentProfileId',
    ]);
    // Our address of record replaces the old one; the phone we don't send is kept.
    expect(sent.paymentProfile.billTo).toEqual({
      firstName: 'Test',
      lastName: 'Member',
      address: '1 Test St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      country: 'US',
      phoneNumber: '(512) 555-0100',
    });
    expect(sent.paymentProfile.payment).toEqual({ opaqueData: NONCE });
    expect(sent.paymentProfile.customerPaymentProfileId).toBe(`PP${memberId.slice(0, 8)}`);
    expect(sent.validationMode).toBe('liveMode');

    expect(await outboxTypes()).toContain('email.card_updated');
    expect(t.gateway.profileCharges).toEqual([]); // nothing to fix: no charge
  });

  it('a declined card keeps the old one and sends nothing', async () => {
    await app();
    const { cookie } = await member();
    t.gateway.onUpdatePaymentProfile = () => ({ kind: 'declined', code: 'E00027' });
    const res = await putCard(cookie);
    expect(res.status).toBe(402);
    expect((await json(res)).error.code).toBe('CARD_DECLINED');
    expect(
      (await json(await call('GET', '/v1/me/subscription', cookie))).subscription.card,
    ).toEqual({
      brand: 'Visa',
      last4: '1111',
    });
    expect(await outboxTypes()).not.toContain('email.card_updated');
  });

  it('maps a bad nonce, a refusal and a lost answer to clear errors', async () => {
    await app();
    const { cookie } = await member();
    const cases: [() => void, number, string][] = [
      [
        () => (t.gateway.onUpdatePaymentProfile = () => ({ kind: 'error', code: 'E00114' })),
        400,
        'CARD_DATA_INVALID',
      ],
      [
        () => (t.gateway.onUpdatePaymentProfile = () => ({ kind: 'error', code: 'E00001' })),
        502,
        'PAYMENT_PROVIDER_ERROR',
      ],
      [
        () =>
          (t.gateway.onUpdatePaymentProfile = () => {
            throw new GatewayUnknownOutcomeError('updateCustomerPaymentProfile', 'timeout');
          }),
        503,
        'CARD_UPDATE_UNCONFIRMED',
      ],
    ];
    for (const [arrange, status, code] of cases) {
      arrange();
      const res = await putCard(cookie);
      expect(res.status).toBe(status);
      expect((await json(res)).error.code).toBe(code);
    }
  });

  it('refuses anything but an Accept.js nonce (card data never reaches us)', async () => {
    await app();
    const { cookie } = await member();
    const res = await putCard(cookie, { dataDescriptor: 'CARD', dataValue: '4111111111111111' });
    expect(res.status).toBe(400);
    expect(t.gateway.cardUpdates).toEqual([]);
  });

  it('at most 5 card updates an hour per member (each one is a check at the bank)', async () => {
    await app();
    const { cookie } = await member();
    for (let i = 0; i < 5; i++) expect((await putCard(cookie)).status).toBe(200);
    expect((await putCard(cookie)).status).toBe(429);
    expect(t.gateway.cardUpdates).toHaveLength(5);
  });
});

describe('card update while past due: the fix charge (REQ-SUB-7, D43)', () => {
  it('charges the missed month once and makes the membership active again', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    const before = (await json(await call('GET', '/v1/me/subscription', cookie))).subscription;
    expect(before).toMatchObject({ status: 'past_due', nextBillingDate: null });
    expect(before.pastDue).toEqual({
      dueDate: '2027-05-10',
      fixBefore: ct('2027-05-18').toISOString(), // the end of the CT day May 10 + 7
    });

    const res = await putCard(cookie);
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.fix).toBe('paid');
    expect(body.subscription).toMatchObject({
      status: 'active',
      pastDue: null,
      nextBillingDate: '2027-06-10',
    });
    // The declined May 10 charge, then the fix for the same month at the same price.
    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([2500, 2500]);
  });

  it('two card updates at the same time still charge the missed month only once', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    const [a, b] = await Promise.all([putCard(cookie), putCard(cookie)]);
    const fixes = [(await json(a)).fix, (await json(b)).fix];
    expect(fixes).toContain('paid');
    expect(t.gateway.profileCharges).toHaveLength(2); // the declined one + ONE fix
  });

  it('with renewal charges switched off, the card is updated but nothing is charged', async () => {
    await app();
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    const body = await json(await putCard(cookie));
    expect(body.fix).toBe('not_attempted');
    expect(body.subscription.status).toBe('past_due');
    expect(t.gateway.profileCharges).toHaveLength(1); // only the declined renewal
  });

  it('a new card that is refused for the fix leaves the membership past due', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    t.gateway.onProfileCharge = () => t.gateway.decline();
    const body = await json(await putCard(cookie));
    expect(body.fix).toBe('declined');
    expect(body.subscription.status).toBe('past_due');
  });
});

describe('review of D55: races, card testing, clear statuses', () => {
  it('a plan change or undo is refused while that billing date is being charged', async () => {
    await app();
    const { cookie, membershipId } = await member();
    expect(
      (
        await call('POST', '/v1/me/subscription/change', cookie, {
          tier: 'ambassador',
          period: 'monthly',
        })
      ).status,
    ).toBe(200);
    // The May 10 renewal is in flight (opened with the waiting terms).
    await t.db.insert(renewalAttempts).values({
      membershipId,
      dueDate: '2027-05-10',
      kind: 'due',
      tierCode: 'ambassador',
      billingPeriod: 'monthly',
      amountCents: 5000,
      periodStartAt: ct('2027-05-10'),
      periodEndAt: ct('2027-06-10'),
      invoiceNumber: 'VFRTESTINFLIGHT0001',
      state: 'charging',
    });
    for (const res of [
      await call('DELETE', '/v1/me/subscription/change', cookie),
      await call('POST', '/v1/me/subscription/change', cookie, {
        tier: 'explorer',
        period: 'monthly',
      }),
    ]) {
      expect(res.status).toBe(409);
      expect((await json(res)).error.code).toBe('MEMBERSHIP_STATE');
    }
    expect((await membershipRow(membershipId)).pendingTierCode).toBe('ambassador');
  });

  it('turning renewal off and on again sends one cancellation email a day', async () => {
    await app();
    const { cookie } = await member();
    for (let i = 0; i < 3; i++) {
      await call('POST', '/v1/me/subscription/cancel', cookie);
      await call('POST', '/v1/me/subscription/resume', cookie);
    }
    expect((await outboxTypes()).filter((x) => x === 'email.cancellation')).toHaveLength(1);
  });

  it('after 3 declined cards in a day, no more card updates that day (ALERT)', async () => {
    await app();
    const { cookie } = await member();
    t.gateway.onUpdatePaymentProfile = () => ({ kind: 'declined', code: 'E00027' });
    for (let i = 0; i < 3; i++) expect((await putCard(cookie)).status).toBe(402);
    t.clock.set(new Date(t.clock.now().getTime() + 2 * 60 * 60 * 1000)); // hourly limit is over
    const res = await putCard(cookie);
    expect(res.status).toBe(429);
    expect(t.gateway.cardUpdates).toHaveLength(3);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      'ALERT: card updates stopped',
    );
  });

  it('at most 10 card updates a day per member', async () => {
    await app();
    const { cookie } = await member();
    for (let i = 0; i < 10; i++) {
      if (i === 5) t.clock.set(new Date(t.clock.now().getTime() + 61 * 60 * 1000));
      expect((await putCard(cookie)).status).toBe(200);
    }
    t.clock.set(new Date(t.clock.now().getTime() + 61 * 60 * 1000));
    expect((await putCard(cookie)).status).toBe(429);
  });

  it('a refused request of ours is an ALERT and a provider error, not "enter the card again"', async () => {
    await app();
    const { cookie } = await member();
    t.gateway.onUpdatePaymentProfile = () => ({ kind: 'error', code: 'E00003' });
    const res = await putCard(cookie);
    expect(res.status).toBe(502);
    expect((await json(res)).error.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(
      'ALERT: card update request refused',
    );
  });

  it('while past due, a waiting plan change and renewal-off show no past dates', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email, cookie: first } = await member();
    await call('POST', '/v1/me/subscription/change', first, {
      tier: 'ambassador',
      period: 'monthly',
    });
    const cookie = await pastDue(membershipId, email);
    const sub = (await json(await call('GET', '/v1/me/subscription', cookie))).subscription;
    expect(sub.pendingChange).toMatchObject({ tierCode: 'ambassador', effectiveOn: null });
    expect(sub.accessUntil).toBeNull();
  });

  it('if the new card does not show yet, nothing is charged: retry_later, then "pay now" works', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    // Authorize.Net accepts the update, but the profile still shows the old card for a while.
    t.gateway.onUpdatePaymentProfile = () => ({ kind: 'updated' });
    const body = await json(await putCard(cookie));
    expect(body.fix).toBe('retry_later');
    expect(t.gateway.profileCharges).toHaveLength(1); // only the declined renewal

    const pay = await call('POST', '/v1/me/subscription/fix', cookie);
    expect(pay.status).toBe(200);
    const paid = await json(pay);
    expect(paid.fix).toBe('paid');
    expect(paid.subscription.status).toBe('active');
    expect(t.gateway.profileCharges).toHaveLength(2);
    // Nothing left to pay.
    expect((await call('POST', '/v1/me/subscription/fix', cookie)).status).toBe(409);
  }, 15_000);

  it('after the 7 days the fix says window_over (the daily run ends the membership)', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    await pastDue(membershipId, email);
    t.clock.set(ct('2027-05-18', '00:30:00'));
    const res = await postJson(t.app, '/v1/auth/login', { email, password: PASSWORD }, fresh());
    const cookie = /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
    expect((await json(await putCard(cookie))).fix).toBe('window_over');
    expect(t.gateway.profileCharges).toHaveLength(1);
  });
});

describe('the stored card is missing: the new card is stored instead (review of D55 → D62)', () => {
  const ids = async (memberId: string) => {
    const [row] = await t.db
      .select({
        customer: members.anetCustomerProfileId,
        payment: members.anetPaymentProfileId,
        last4: members.cardLast4,
      })
      .from(members)
      .where(eq(members.id, memberId));
    return row!;
  };

  it('deleted at Authorize.Net: a new card on the same customer profile, checked by the bank', async () => {
    await app();
    const { cookie, memberId } = await member();
    const customer = `CP${memberId.slice(0, 8)}`;
    t.gateway.onGetPaymentProfile = (p) =>
      p.paymentProfileId.startsWith('NEWPP')
        ? {
            customerType: 'individual',
            billTo: {},
            defaultPaymentProfile: true,
            ...t.gateway.storedCard,
          }
        : null;
    const res = await putCard(cookie);
    expect(res.status).toBe(200);
    expect((await json(res)).subscription.card).toEqual({ brand: 'MasterCard', last4: '0027' });
    expect(t.gateway.cardUpdates).toEqual([]);
    expect(t.gateway.addedPaymentProfiles).toHaveLength(1);
    const added = t.gateway.addedPaymentProfiles[0]!;
    expect(added.customerProfileId).toBe(customer);
    expect(added.card.opaqueData).toEqual(NONCE);
    expect(added.card.billTo).toMatchObject({ address: '1 Test St', state: 'TX' }); // of record
    expect(await ids(memberId)).toEqual({ customer, payment: 'NEWPP1', last4: '0027' });
    expect(await outboxTypes()).toContain('email.card_updated');
  });

  it('the customer profile is gone too, or nothing was stored at checkout: a whole new profile', async () => {
    await app();
    const { cookie, memberId } = await member();
    t.gateway.onGetPaymentProfile = () => null;
    t.gateway.onAddPaymentProfile = () => ({ kind: 'gone' });
    expect((await putCard(cookie)).status).toBe(200);
    expect(await ids(memberId)).toMatchObject({ customer: 'NEWCP1', payment: 'NEWPP1' });
    expect(t.gateway.createdCustomerProfiles[0]!.merchantCustomerId).toMatch(/^VFC[0-9A-F]{16}$/);

    // Never stored at checkout (no ids at all): straight to a new customer profile.
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: null, anetPaymentProfileId: null })
      .where(eq(members.id, memberId));
    t.gateway.onAddPaymentProfile = () => {
      throw new Error('must not be called');
    };
    expect((await putCard(cookie)).status).toBe(200);
    expect(await ids(memberId)).toMatchObject({ customer: 'NEWCP2', payment: 'NEWPP2' });
  });

  it('gone between the read and the update (E00040): stored as a new card', async () => {
    await app();
    const { cookie, memberId } = await member();
    t.gateway.onUpdatePaymentProfile = () => ({ kind: 'error', code: 'E00040' });
    expect((await putCard(cookie)).status).toBe(200);
    expect((await ids(memberId)).payment).toBe('NEWPP1');
  });

  it('the bank refuses the new card: nothing stored, the ids stay', async () => {
    await app();
    const { cookie, memberId } = await member();
    t.gateway.onGetPaymentProfile = () => null;
    t.gateway.onAddPaymentProfile = () => ({ kind: 'declined', code: 'E00027' });
    const res = await putCard(cookie);
    expect(res.status).toBe(402);
    expect((await json(res)).error.code).toBe('CARD_DECLINED');
    expect((await ids(memberId)).payment).toBe(`PP${memberId.slice(0, 8)}`);
  });

  it('past due with the stored card gone: the missed month is charged once, on the NEW card', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    t.gateway.onGetPaymentProfile = (p) =>
      p.paymentProfileId.startsWith('NEWPP')
        ? {
            customerType: 'individual',
            billTo: {},
            defaultPaymentProfile: true,
            ...t.gateway.storedCard,
          }
        : null;
    const body = await json(await putCard(cookie));
    expect(body.fix).toBe('paid');
    expect(t.gateway.profileCharges).toHaveLength(2); // the declined renewal + ONE fix
    expect(t.gateway.profileCharges[1]!.profile.paymentProfileId).toBe('NEWPP1');
  });
  it('the new card is not readable yet: nothing charged at once (retry_later), then pay now works', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { membershipId, email } = await member();
    const cookie = await pastDue(membershipId, email);
    t.gateway.onGetPaymentProfile = () => null; // the old card is gone; the new one not readable yet
    const body = await json(await putCard(cookie));
    expect(body.fix).toBe('retry_later');
    expect(t.gateway.profileCharges).toHaveLength(1); // only the declined renewal
    const pay = await json(await call('POST', '/v1/me/subscription/fix', cookie));
    expect(pay.fix).toBe('paid');
    expect(t.gateway.profileCharges[1]!.profile.paymentProfileId).toBe('NEWPP1');
  });
});

describe('card update: name on card (K10, D70)', () => {
  it('the name on the new card is its bill-to name; the member keeps their own name', async () => {
    await app();
    const { cookie } = await member();
    const res = await call('PUT', '/v1/me/payment-method', cookie, {
      opaqueData: NONCE,
      nameOnCard: 'Kay Cardholder',
    });
    expect(res.status).toBe(200);
    const sent = paymentProfileUpdateRequest(t.gateway.cardUpdates[0]!) as {
      paymentProfile: { billTo: Record<string, unknown> };
    };
    expect(sent.paymentProfile.billTo).toMatchObject({
      firstName: 'Kay',
      lastName: 'Cardholder',
      address: '1 Test St',
    });
  });
});

describe('card update: the name on the card, edge cases (K10 review)', () => {
  it('a bad name is refused (400) before Authorize.Net is called', async () => {
    await app();
    const { cookie } = await member();
    for (const nameOnCard of ['x'.repeat(65), 'Kay\tCardholder', '  ']) {
      const res = await call('PUT', '/v1/me/payment-method', cookie, {
        opaqueData: NONCE,
        nameOnCard,
      });
      expect(res.status, nameOnCard).toBe(400);
    }
    expect(t.gateway.paymentProfileReads).toEqual([]);
    expect(t.gateway.cardUpdates).toEqual([]);
  });

  it('a missing stored card is replaced with the name on the new card', async () => {
    await app();
    const { cookie } = await member();
    t.gateway.onGetPaymentProfile = (p) =>
      p.paymentProfileId.startsWith('NEWPP')
        ? {
            customerType: 'individual',
            billTo: {},
            defaultPaymentProfile: true,
            ...t.gateway.storedCard,
          }
        : null;
    const res = await call('PUT', '/v1/me/payment-method', cookie, {
      opaqueData: NONCE,
      nameOnCard: 'Kay Cardholder',
    });
    expect(res.status).toBe(200);
    expect(t.gateway.addedPaymentProfiles[0]!.card.billTo).toMatchObject({
      firstName: 'Kay',
      lastName: 'Cardholder',
      address: '1 Test St',
    });
  });
});
