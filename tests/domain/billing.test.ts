/**
 * Backend renewals against stored customer profiles (D46): billing dates, plan changes at the
 * next billing date, the day-3 retry and the 7-day fix window, renewal off, refunds and
 * chargebacks, duplicate and concurrent runs, lost answers, the ARB handover, and entries
 * computed from the payment rows. Fake Authorize.Net only; synthetic members only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import { members, memberships, payments, renewalAttempts, tiers } from '../../src/db/schema';
import {
  cancelPlanChange,
  fixPastDue,
  markRefundBillingError,
  recordChargeback,
  recordRefund,
  requestPlanChange,
  reverseChargeback,
  turnRenewalOff,
  turnRenewalOn,
} from '../../src/domain/billing/lifecycle';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  loadBillingPolicy,
  chargeTry,
  fixDeadline,
  fixWindowEnd,
  DEFAULT_BILLING_POLICY,
  resolveTry,
  RENEWAL_LEASE_MS,
  RENEWAL_LOOKUP_DELAY_MS,
  runBilling,
  type BillingDeps,
} from '../../src/domain/billing/renewals';
import { dueDate, nextRenewal, planName } from '../../src/domain/billing/schedule';
import { handOverToBackend, listArbMemberships } from '../../src/domain/billing/transition';
import { computeEntries } from '../../src/domain/entries/engine';
import { loadBillingFacts } from '../../src/domain/entries/facts';
import { DEFAULT_ENTRY_SETTINGS } from '../../src/domain/entries/settings';
import { planVariant } from '../../src/domain/plans';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { ctDate } from '../../src/lib/time';
import { createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { CLOSE, ct, Q2_2027, TIERS } from '../helpers/entries';
import { insertMember } from '../helpers/factories';
import { createSweepstakes } from '../../src/domain/sweepstakes/manage';

let t: TestApp;
let deps: BillingDeps;
let template: TestDb;

// Each test gets its own copy of one migrated database: the scheduler bills every due
// membership, so tests must not see each other's members.
beforeAll(async () => {
  template = await createTestDb();
});

afterAll(async () => {
  await template.pg.close();
});

beforeEach(async () => {
  t = await createTestApp({ now: '2027-04-01T15:00:00Z', testDb: await cloneTestDb(template) });
  deps = { db: t.db, clock: t.clock, gateway: t.gateway };
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await t.pg.close();
});

const at = (date: string, time = '09:00:00') => t.clock.set(ct(date, time));

type Tier = 'explorer' | 'patron' | 'ambassador';

/** A member who paid at checkout, exactly as the checkout records it (D46 billing fields). */
async function seed(
  opts: { tier?: Tier; period?: 'monthly' | 'annual'; joined?: string; time?: string } = {},
): Promise<{ memberId: string; membershipId: string; initialPaymentId: string }> {
  const tier = opts.tier ?? 'explorer';
  const period = opts.period ?? 'monthly';
  const joinedAt = ct(opts.joined ?? '2027-04-01', opts.time ?? '10:00:00');
  const member = await insertMember(t.db, t.config);
  await t.db
    .update(members)
    .set({
      anetCustomerProfileId: `CP${member.id.slice(0, 8)}`,
      anetPaymentProfileId: `PP${member.id.slice(0, 8)}`,
    })
    .where(eq(members.id, member.id));
  const price = planVariant((await findTier(t.db, tier))!, period).priceCents;
  const first = firstPeriod(joinedAt, period);
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: member.id,
      tierCode: tier,
      billingPeriod: period,
      status: 'active',
      priceCents: price,
      currentPeriodStartAt: joinedAt,
      currentPeriodEndAt: first.end,
      startedAt: joinedAt,
      billingOwner: 'backend',
      billingAnchorDate: ctDate(joinedAt),
      billingCyclesPaid: 1,
      nextBillingDate: first.nextBillingDate,
    })
    .returning({ id: memberships.id });
  const [pay] = await t.db
    .insert(payments)
    .values({
      membershipId: ms!.id,
      anetTransactionId: `T${member.id.slice(0, 12)}`,
      kind: 'initial',
      status: 'captured',
      amountCents: price,
      periodStartAt: joinedAt,
      periodEndAt: first.end,
      tierCode: tier,
      billingPeriod: period,
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    })
    .returning({ id: payments.id });
  return { memberId: member.id, membershipId: ms!.id, initialPaymentId: pay!.id };
}

async function membership(id: string) {
  const [m] = await t.db.select().from(memberships).where(eq(memberships.id, id));
  return m!;
}

async function paymentsOf(membershipId: string) {
  const rows = await t.db.select().from(payments).where(eq(payments.membershipId, membershipId));
  return rows
    .filter((p) => p.kind !== 'initial')
    .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime())
    .map((p) => ({
      kind: p.kind,
      status: p.status,
      dueDate: p.dueDate,
      amount: p.amountCents,
      tier: p.tierCode,
      period: p.billingPeriod,
    }));
}

async function triesOf(membershipId: string) {
  return t.db.select().from(renewalAttempts).where(eq(renewalAttempts.membershipId, membershipId));
}

async function entriesAtClose(memberId: string, asOf = CLOSE): Promise<number> {
  const billing = await loadBillingFacts(t.db, memberId);
  return computeEntries({
    sweepstakes: Q2_2027,
    tiers: TIERS,
    settings: DEFAULT_ENTRY_SETTINGS,
    facts: {
      emailVerifiedAt: null,
      ineligibleAt: null,
      waitlistEvents: [],
      subscriberListUploadedAt: ct('2027-07-01', '12:00:00'),
      subscriberListEntry: null,
      corrections: [],
      ...billing,
    },
    asOf,
  }).total;
}

describe('billing dates (D46)', () => {
  it('counts due dates from the anchor and clamps to the month end without drifting', () => {
    expect([1, 2, 3, 4, 8, 9].map((n) => dueDate('2027-05-31', 'monthly', n))).toEqual([
      '2027-06-30',
      '2027-07-31',
      '2027-08-31',
      '2027-09-30',
      '2028-01-31',
      '2028-02-29',
    ]);
    expect(dueDate('2028-02-29', 'annual', 1)).toBe('2029-02-28');
  });

  it('a monthly → annual switch starts a new anchor on the due date', () => {
    const terms = nextRenewal({
      tierCode: 'patron',
      billingPeriod: 'monthly',
      billingAnchorDate: '2027-05-31',
      billingCyclesPaid: 1,
      pending: { tierCode: 'patron', billingPeriod: 'annual' },
    });
    expect(terms.dueDate).toBe('2027-06-30');
    expect(terms.next).toEqual({
      billingAnchorDate: '2027-06-30',
      billingCyclesPaid: 1,
      nextBillingDate: '2028-06-30',
    });
  });
});

describe('the description sent to Authorize.Net', () => {
  it('uses only characters the Merchant Interface refund form accepts', () => {
    expect(planName({ name: 'Patron' }, 'monthly')).toBe('Voyage for Good Patron monthly');
    expect(planName({ name: 'Ambassador' }, 'annual')).toBe('Voyage for Good Ambassador annual');
    expect(planName({ name: 'Explorer (VIP) & co' }, 'monthly')).toBe(
      'Voyage for Good Explorer VIP  co monthly',
    );
    for (const name of ['Explorer', 'Patron', 'Ambassador']) {
      expect(`${planName({ name }, 'monthly')} renewal 2027-05-01`).toMatch(/^[A-Za-z0-9 .,_/-]+$/);
    }
  });
});

describe('renewals on the billing date', () => {
  it('charges the stored profile on the due date, not before, and moves the schedule on', async () => {
    const { membershipId, memberId } = await seed();
    at('2027-04-30', '23:59:00');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(0);

    at('2027-05-01', '09:00:00');
    const summary = await runBilling(deps);
    expect(summary).toMatchObject({ approved: 1, errors: 0 });
    const [charge] = t.gateway.profileCharges;
    expect(charge).toMatchObject({ amountCents: 1000 });
    expect(charge!.invoiceNumber).toMatch(/^VFR[0-9A-F]{16}$/);
    expect(charge!.refId).toBe(charge!.invoiceNumber);
    expect(charge!.profile.customerProfileId).toBe(`CP${memberId.slice(0, 8)}`);

    const m = await membership(membershipId);
    expect(m).toMatchObject({
      status: 'active',
      nextBillingDate: '2027-06-01',
      billingCyclesPaid: 2,
    });
    expect(m.currentPeriodStartAt).toEqual(ct('2027-05-01'));
    expect(m.currentPeriodEndAt).toEqual(ct('2027-06-01'));
    expect(await paymentsOf(membershipId)).toEqual([
      {
        kind: 'recurring',
        status: 'captured',
        dueDate: '2027-05-01',
        amount: 1000,
        tier: 'explorer',
        period: 'monthly',
      },
    ]);
  });

  it('renews an annual membership a year later', async () => {
    const { membershipId } = await seed({ period: 'annual', joined: '2027-04-10' });
    at('2028-04-10');
    await runBilling(deps);
    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([10000]);
    expect(await membership(membershipId)).toMatchObject({
      nextBillingDate: '2029-04-10',
      billingCyclesPaid: 2,
    });
  });

  it('a May 31 member pays on Jun 30, Jul 31, Aug 31 and Sep 30 (month end, T31)', async () => {
    const { membershipId } = await seed({ tier: 'patron', joined: '2027-05-31' });
    for (const day of ['2027-06-30', '2027-07-31', '2027-08-31', '2027-09-30']) {
      at(day);
      await runBilling(deps);
    }
    expect((await paymentsOf(membershipId)).map((p) => p.dueDate)).toEqual([
      '2027-06-30',
      '2027-07-31',
      '2027-08-31',
      '2027-09-30',
    ]);
    expect((await membership(membershipId)).nextBillingDate).toBe('2027-10-31');
  });

  it('a run missed on the due date charges once on a later day', async () => {
    const { membershipId } = await seed();
    at('2027-05-03');
    await runBilling(deps);
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect((await membership(membershipId)).nextBillingDate).toBe('2027-06-01');
  });

  it('two runs at the same time charge once (duplicate and concurrent jobs)', async () => {
    const { membershipId } = await seed();
    at('2027-05-01');
    const results = await Promise.all([
      runBilling(deps),
      runBilling(deps),
      chargeTry(deps, membershipId, 'due'),
    ]);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect(results[0].approved + results[1].approved).toBeLessThanOrEqual(1);
    expect(await triesOf(membershipId)).toHaveLength(1);
    expect(await paymentsOf(membershipId)).toHaveLength(1);
  });

  it('charges only memberships our scheduler owns (one billing owner, D46)', async () => {
    const arb = await seed();
    const review = await seed();
    await t.db
      .update(memberships)
      .set({ billingOwner: 'arb' })
      .where(eq(memberships.id, arb.membershipId));
    await t.db
      .update(memberships)
      .set({ billingOwner: 'review' })
      .where(eq(memberships.id, review.membershipId));
    at('2027-05-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(0);
    expect(await chargeTry(deps, arb.membershipId, 'due')).toEqual({
      kind: 'skipped',
      reason: 'owner_arb',
    });
  });

  it('keeps an existing member at the price they joined at', async () => {
    const { membershipId } = await seed();
    await t.db.update(tiers).set({ monthlyPriceCents: 1200 }).where(eq(tiers.code, 'explorer'));
    at('2027-05-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges[0]!.amountCents).toBe(1000);
    expect((await membership(membershipId)).priceCents).toBe(1000);
  });
});

describe('plan changes at the next billing date (A11)', () => {
  it('Explorer → Patron asked Apr 20 is charged and earned from the May 1 charge (T11)', async () => {
    const { membershipId, memberId } = await seed();
    at('2027-04-20');
    expect(
      await requestPlanChange(deps, membershipId, { tierCode: 'patron', billingPeriod: 'monthly' }),
    ).toEqual({
      effectiveOn: '2027-05-01',
    });
    expect((await membership(membershipId)).tierCode).toBe('explorer');

    at('2027-05-01');
    await runBilling(deps);
    at('2027-06-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([2500, 2500]);
    const m = await membership(membershipId);
    expect(m).toMatchObject({ tierCode: 'patron', priceCents: 2500, pendingTierCode: null });
    expect(await entriesAtClose(memberId)).toBe(60);
  });

  it('a try taken over after a gateway error charges today’s plan, not a cancelled change (review D47)', async () => {
    const { membershipId } = await seed();
    at('2027-04-20');
    await requestPlanChange(deps, membershipId, { tierCode: 'patron', billingPeriod: 'monthly' });
    t.gateway.onProfileCharge = () => ({ kind: 'error', code: 'E00007' });
    at('2027-05-01');
    await runBilling(deps);
    await cancelPlanChange(deps, membershipId);
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-02');
    await runBilling(deps);
    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([2500, 1000]);
    expect(await membership(membershipId)).toMatchObject({
      tierCode: 'explorer',
      priceCents: 1000,
    });
  });

  it('can be undone before the billing date', async () => {
    const { membershipId } = await seed();
    at('2027-04-20');
    await requestPlanChange(deps, membershipId, { tierCode: 'patron', billingPeriod: 'monthly' });
    await cancelPlanChange(deps, membershipId);
    at('2027-05-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges[0]!.amountCents).toBe(1000);
  });

  it('monthly → annual at the Jun 1 billing date: annual price, a new yearly schedule, the bonus once (T12)', async () => {
    const { membershipId, memberId } = await seed({ tier: 'patron' });
    at('2027-05-01');
    await runBilling(deps);
    at('2027-05-15');
    await requestPlanChange(deps, membershipId, { tierCode: 'patron', billingPeriod: 'annual' });
    at('2027-06-01');
    await runBilling(deps);

    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([2500, 25000]);
    expect(await membership(membershipId)).toMatchObject({
      billingPeriod: 'annual',
      billingAnchorDate: '2027-06-01',
      billingCyclesPaid: 1,
      nextBillingDate: '2028-06-01',
    });
    expect(await entriesAtClose(memberId)).toBe(100);
  });

  it('is refused while past due (a fix repeats the failed charge) or with renewal off', async () => {
    const pastDue = await seed();
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-05-01');
    await runBilling(deps);
    await expect(
      requestPlanChange(deps, pastDue.membershipId, {
        tierCode: 'patron',
        billingPeriod: 'monthly',
      }),
    ).rejects.toMatchObject({ code: 'MEMBERSHIP_STATE' });

    await expect(cancelPlanChange(deps, pastDue.membershipId)).rejects.toMatchObject({
      code: 'MEMBERSHIP_STATE',
    });

    const off = await seed({ joined: '2027-05-01' });
    await turnRenewalOff(deps, off.membershipId);
    await expect(
      requestPlanChange(deps, off.membershipId, { tierCode: 'patron', billingPeriod: 'monthly' }),
    ).rejects.toMatchObject({ code: 'MEMBERSHIP_STATE' });
  });
});

describe('failed payments: day-3 retry and the 7-day fix window (A10)', () => {
  async function declinedOnMay1() {
    const s = await seed();
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-05-01');
    await runBilling(deps);
    return s;
  }

  it('a declined renewal makes the membership past due and queues the failed-payment email', async () => {
    const { membershipId } = await declinedOnMay1();
    expect(await membership(membershipId)).toMatchObject({
      status: 'past_due',
      pastDueDate: '2027-05-01',
    });
    expect(await paymentsOf(membershipId)).toEqual([
      {
        kind: 'recurring',
        status: 'declined',
        dueDate: '2027-05-01',
        amount: 1000,
        tier: 'explorer',
        period: 'monthly',
      },
    ]);
    const emails = await t.pg.query(`select 1 from app.outbox where type = 'email.payment_failed'`);
    expect(emails.rows).toHaveLength(1);
  });

  it('retries once on day 3, not before; success keeps the billing day (T19)', async () => {
    const { membershipId, memberId } = await declinedOnMay1();
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-03', '23:00:00');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);

    at('2027-05-04');
    await runBilling(deps);
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(2);
    expect(await membership(membershipId)).toMatchObject({
      status: 'active',
      pastDueDate: null,
      nextBillingDate: '2027-06-01',
    });
    expect(
      (await paymentsOf(membershipId)).map((p) => `${p.kind}:${p.status}:${p.dueDate}`),
    ).toEqual(['recurring:declined:2027-05-01', 'recovery:captured:2027-05-01']);
    at('2027-06-01');
    await runBilling(deps);
    expect(await entriesAtClose(memberId)).toBe(30);
  });

  it('the member fixes it with a new card on May 6 after the retry also failed (T34)', async () => {
    const { membershipId } = await declinedOnMay1();
    at('2027-05-04');
    await runBilling(deps); // retry declined
    expect(t.gateway.profileCharges).toHaveLength(2);

    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-06');
    expect(await fixPastDue(deps, membershipId)).toMatchObject({ kind: 'approved' });
    expect(await membership(membershipId)).toMatchObject({
      status: 'active',
      nextBillingDate: '2027-06-01',
    });
    expect((await triesOf(membershipId)).map((a) => `${a.kind}:${a.state}`).sort()).toEqual([
      'due:declined',
      'fix:approved',
      'retry:declined',
    ]);
  });

  it('not fixed by the end of May 8: the membership ends, effective May 1, and is never charged again (T19b)', async () => {
    const { membershipId, memberId } = await declinedOnMay1();
    at('2027-05-08', '23:57:00'); // a late retry, just outside the 2-minute margin
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('past_due');

    at('2027-05-09', '00:00:01');
    expect((await runBilling(deps)).ended).toBe(1);
    const m = await membership(membershipId);
    expect(m).toMatchObject({ status: 'expired', endReason: 'not_fixed', nextBillingDate: null });
    expect(m.endedAt).toEqual(ct('2027-05-01'));
    expect(m.endKnownAt).toEqual(fixWindowEnd('2027-05-01', DEFAULT_BILLING_POLICY));

    at('2027-06-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(2); // the May 1 charge and the day-3 retry
    await expect(fixPastDue(deps, membershipId)).rejects.toMatchObject({
      code: 'MEMBERSHIP_STATE',
    });
    expect(await entriesAtClose(memberId)).toBe(10);
  });

  it('renewal turned off while past due: no automatic retry, but a fix still pays the missed month (T54)', async () => {
    const { membershipId } = await declinedOnMay1();
    at('2027-05-02');
    await turnRenewalOff(deps, membershipId);
    at('2027-05-04');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);

    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-05');
    await fixPastDue(deps, membershipId);
    expect(await membership(membershipId)).toMatchObject({
      status: 'active',
      cancelAtPeriodEnd: true,
    });
    at('2027-06-01', '00:00:01');
    await runBilling(deps);
    expect(await membership(membershipId)).toMatchObject({
      status: 'expired',
      endReason: 'renewal_off',
    });
    expect(t.gateway.profileCharges).toHaveLength(2);
  });

  const held = (transId: string) => () => ({
    kind: 'held_for_review' as const,
    transId,
    profile: null,
    accountNumber: null,
    accountType: null,
  });

  it('a renewal held for review is not retried, cannot be "fixed" twice, and is not ended while the hold is open', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = held('6050000001');
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: '6050000001',
      status: 'FDSPendingReview',
      profile: null,
    });
    at('2027-05-01');
    await runBilling(deps);
    expect(await membership(membershipId)).toMatchObject({ status: 'past_due' });
    at('2027-05-04');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    await expect(fixPastDue(deps, membershipId)).rejects.toMatchObject({
      code: 'PAYMENT_UNCONFIRMED',
    });

    at('2027-05-09', '00:00:01');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('past_due');
    expect(String(vi.mocked(console.error).mock.calls.flat())).toContain('held for review');
  });

  it('a held renewal approved later in Authorize.Net counts from its approval; refused → the member can fix it', async () => {
    const approved = await seed();
    t.gateway.onProfileCharge = held('6050000002');
    t.gateway.ledger.push({
      invoiceNumber: 'a',
      transId: '6050000002',
      status: 'FDSPendingReview',
      profile: null,
    });
    at('2027-05-01');
    await runBilling(deps);
    t.gateway.ledger[0]!.status = 'approvedReview';
    at('2027-05-02');
    expect((await runBilling(deps)).approved).toBe(1);
    expect(await membership(approved.membershipId)).toMatchObject({
      status: 'active',
      nextBillingDate: '2027-06-01',
    });
    const [paid] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, '6050000002'));
    expect(paid).toMatchObject({ status: 'captured', approvedAt: ct('2027-05-02', '09:00:00') });

    const refused = await seed({ joined: '2027-04-02' });
    t.gateway.onProfileCharge = held('6050000003');
    t.gateway.ledger.push({
      invoiceNumber: 'b',
      transId: '6050000003',
      status: 'FDSPendingReview',
      profile: null,
    });
    at('2027-05-02');
    await runBilling(deps);
    t.gateway.ledger[1]!.status = 'declined';
    at('2027-05-03');
    expect((await runBilling(deps)).declined).toBe(1);
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-04', '10:00:00');
    expect(await fixPastDue(deps, refused.membershipId)).toMatchObject({ kind: 'approved' });
  });

  it('a day-3 retry and a member fix at the same moment charge once (review D47)', async () => {
    const { membershipId } = await declinedOnMay1();
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-04');
    await Promise.allSettled([runBilling(deps), fixPastDue(deps, membershipId)]);
    expect(t.gateway.profileCharges).toHaveLength(2); // the May 1 decline + exactly one more
    const paid = (await triesOf(membershipId)).filter((a) => a.state === 'approved');
    expect(paid).toHaveLength(1);
  });

  it('two fix clicks at once charge once', async () => {
    const { membershipId } = await declinedOnMay1();
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-02');
    const results = await Promise.allSettled([
      fixPastDue(deps, membershipId),
      fixPastDue(deps, membershipId),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(t.gateway.profileCharges).toHaveLength(2);
  });

  it('a profile that is gone (E00040) counts as a decline: past due, the member must update the card', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => ({ kind: 'error', code: 'E00040' });
    at('2027-05-01');
    expect((await runBilling(deps)).declined).toBe(1);
    expect(await membership(membershipId)).toMatchObject({
      status: 'past_due',
      pastDueDate: '2027-05-01',
    });
  });

  it('a system error keeps retrying daily without blaming the member, and raises an ALERT once overdue', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => ({ kind: 'error', code: 'E00007' });
    at('2027-05-01');
    await runBilling(deps);
    at('2027-05-09');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('active');
    expect(String(vi.mocked(console.error).mock.calls.flat())).toContain('long after its due date');
  });

  it('a catch-up run after an outage gives the full fix window from the day the charge failed', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-05-09'); // the cron was down from May 1 to May 8
    const summary = await runBilling(deps);
    expect(summary).toMatchObject({ declined: 1, ended: 0 });
    expect(t.gateway.profileCharges).toHaveLength(1); // no same-run retry
    at('2027-05-12');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(2); // the retry on the failure's day 3
    at('2027-05-17', '00:00:01');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('expired');
  });

  it('a June charge whose window starts late can only be fixed until the close, Jul 8 (D62)', async () => {
    const { membershipId } = await seed({ joined: '2027-05-30' });
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-07-03'); // the cron was down from Jun 30 to Jul 2: the window starts Jul 3
    expect(await runBilling(deps)).toMatchObject({ declined: 1 });
    // Without the cap it would run to the end of Jul 10; a fix then would charge but earn nothing.
    expect(await fixDeadline(t.db, membershipId, '2027-06-30', DEFAULT_BILLING_POLICY)).toEqual(
      ct('2027-07-08'),
    );
    at('2027-07-08', '00:00:01');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('expired');
    expect(t.gateway.profileCharges).toHaveLength(1); // never charged after the close
  });

  it("a June charge keeps Q2's 7-day window when the next drawing is current and allows 14 (M4.0)", async () => {
    await createSweepstakes(
      t.db,
      {
        code: 'q3-2027',
        name: 'Q3 2027 test drawing',
        periodStartAt: ct('2027-07-01'),
        periodEndAt: ct('2027-10-01'),
        emailPeriodStartAt: ct('2027-07-01'),
        emailPeriodEndAt: ct('2027-08-01'),
        enrollmentStartAt: ct('2027-08-01'),
        enrollmentEndAt: ct('2027-10-01'),
        perPersonCap: 350,
        drawDate: '2027-10-14',
        rulesVersion: 'test',
        settings: { failed_payment_cure_days: 14 },
      },
      'admin:test',
      t.clock.now(),
    );
    const { membershipId } = await seed({ joined: '2027-05-28' });
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-06-28');
    expect(await runBilling(deps)).toMatchObject({ declined: 1 });
    at('2027-07-06', '00:00:01'); // Q3 is current: the policy says 14 days, Q2's own say 7
    const policy = await loadBillingPolicy(t.db, t.clock.now());
    expect(policy.cureDays).toBe(14);
    await runBilling({ ...deps, policy });
    expect((await membership(membershipId)).status).toBe('expired');
    expect(t.gateway.profileCharges).toHaveLength(1);
  });

  it('no fix starts in the last 2 minutes before the deadline (it could be approved after it)', async () => {
    const { membershipId } = await declinedOnMay1();
    const charges = t.gateway.profileCharges.length;
    at('2027-05-08', '23:58:30'); // the deadline is May 9 00:00 CT
    await expect(fixPastDue(deps, membershipId)).rejects.toThrow();
    expect(t.gateway.profileCharges).toHaveLength(charges);
  });

  it('renewal can go back on while past due (the fix still pays the month)', async () => {
    const { membershipId } = await declinedOnMay1();
    at('2027-05-02');
    await turnRenewalOff(deps, membershipId);
    await turnRenewalOn(deps, membershipId);
    expect((await membership(membershipId)).cancelAtPeriodEnd).toBe(false);
  });
});

describe('lost answers (uncertain outcomes)', () => {
  it('a lost answer is looked up after 10 minutes and the charge it finds is recorded, never charged twice', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = (input) => {
      t.gateway.ledger.push({
        invoiceNumber: input.invoiceNumber,
        transId: '6070000001',
        status: 'capturedPendingSettlement',
        profile: null,
      });
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    at('2027-05-01', '09:00:00');
    expect((await runBilling(deps)).unknown).toBe(1);
    expect((await triesOf(membershipId))[0]!.state).toBe('charging');

    t.clock.advance(RENEWAL_LOOKUP_DELAY_MS - 60_000);
    await runBilling(deps);
    expect(t.gateway.lookups).toHaveLength(0);
    expect(t.gateway.profileCharges).toHaveLength(1);

    t.clock.advance(120_000);
    await runBilling(deps);
    expect(t.gateway.lookups).toHaveLength(1);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect(await membership(membershipId)).toMatchObject({
      status: 'active',
      nextBillingDate: '2027-06-01',
    });
    expect(await paymentsOf(membershipId)).toEqual([
      {
        kind: 'recurring',
        status: 'captured',
        dueDate: '2027-05-01',
        amount: 1000,
        tier: 'explorer',
        period: 'monthly',
      },
    ]);
  });

  it('a lookup that finds nothing ends the try as "not charged"; the next run charges again with a new invoice', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    at('2027-05-01', '09:00:00');
    await runBilling(deps);
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    t.clock.advance(RENEWAL_LOOKUP_DELAY_MS + 60_000);
    const summary = await runBilling(deps);
    expect(summary).toMatchObject({ failed: 1, approved: 1 });
    const invoices = t.gateway.profileCharges.map((c) => c.invoiceNumber);
    expect(invoices).toHaveLength(2);
    expect(invoices[0]).not.toBe(invoices[1]);
    expect(await paymentsOf(membershipId)).toHaveLength(1);
  });

  it('a charge found by a later lookup counts from when it was made, not when we found it (review D47)', async () => {
    const { membershipId } = await seed({ joined: '2027-05-30' });
    t.gateway.onProfileCharge = (input) => {
      t.gateway.ledger.push({
        invoiceNumber: input.invoiceNumber,
        transId: '6070000077',
        status: 'capturedPendingSettlement',
        profile: null,
      });
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    at('2027-06-30', '09:00:00');
    await runBilling(deps);
    at('2027-07-01', '09:00:00'); // the next daily run finds it, after the end (E)
    await runBilling(deps);
    const [paid] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, '6070000077'));
    expect(paid!.approvedAt).toEqual(ct('2027-06-30', '09:00:00'));
    expect((await membership(membershipId)).nextBillingDate).toBe('2027-07-30');
  });

  it('renewal off does not expire a membership while a renewal answer is still unknown', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    t.gateway.onLookup = () => {
      throw new GatewayUnknownOutcomeError('getUnsettledTransactionList', 'lookup failed');
    };
    at('2027-05-01', '09:00:00');
    await runBilling(deps);
    at('2027-05-01', '12:00:00');
    await turnRenewalOff(deps, membershipId);
    at('2027-06-02');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('active');
  });

  it('a failed lookup proves nothing: the try stays open and nothing is charged', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    t.gateway.onLookup = () => {
      throw new GatewayUnknownOutcomeError('getUnsettledTransactionList', 'lookup failed');
    };
    at('2027-05-01', '09:00:00');
    await runBilling(deps);
    t.clock.advance(RENEWAL_LOOKUP_DELAY_MS + 60_000);
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect((await triesOf(membershipId))[0]!.state).toBe('charging');
  });

  it('a duplicate answer (reason 11) is treated as unknown, not as "not charged"', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => ({
      kind: 'unknown',
      transId: '6070000009',
      reason: 'duplicate',
    });
    at('2027-05-01');
    await runBilling(deps);
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect((await triesOf(membershipId))[0]!.state).toBe('charging');
  });

  it('a request rejected by the gateway charged nothing: the try fails and is retried on the next run', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => ({ kind: 'error', code: 'E00007' });
    at('2027-05-01');
    expect((await runBilling(deps)).failed).toBe(1);
    expect((await membership(membershipId)).status).toBe('active');
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-02');
    expect((await runBilling(deps)).approved).toBe(1);
    expect(await triesOf(membershipId)).toHaveLength(1); // the same try, taken over
  });

  it('the fix window waits while an answer is unknown', async () => {
    const { membershipId } = await seed();
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-05-01');
    await runBilling(deps);
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    t.gateway.onLookup = () => {
      throw new GatewayUnknownOutcomeError('getUnsettledTransactionList', 'lookup failed');
    };
    at('2027-05-04');
    await runBilling(deps);
    at('2027-05-09', '00:00:01');
    await runBilling(deps);
    expect((await membership(membershipId)).status).toBe('past_due');
  });

  it('a worker that lost its lease writes nothing; the charge is recorded once', async () => {
    const { membershipId } = await seed();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    t.gateway.onProfileCharge = async (input) => {
      t.gateway.ledger.push({
        invoiceNumber: input.invoiceNumber,
        transId: '6080000001',
        status: 'capturedPendingSettlement',
        profile: null,
      });
      await gate;
      return t.gateway.approve({ transId: '6080000001', profile: null });
    };
    at('2027-05-01', '09:00:00');
    const slow = chargeTry(deps, membershipId, 'due');
    for (let i = 0; i < 200 && t.gateway.profileCharges.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Another worker, much later, finds the charge by its invoice and records it.
    t.clock.advance(RENEWAL_LEASE_MS + RENEWAL_LOOKUP_DELAY_MS);
    const [open] = await triesOf(membershipId);
    expect(await resolveTry(deps, open!.id)).toMatchObject({ kind: 'approved' });
    release();
    expect(await slow).toEqual({ kind: 'skipped', reason: 'lease_lost' });
    expect(await paymentsOf(membershipId)).toHaveLength(1);
    expect((await membership(membershipId)).nextBillingDate).toBe('2027-06-01');
  });
});

describe('renewal off and on (REQ-SUB-2)', () => {
  it('renewal off: never charged again, ends when the paid time runs out (T65)', async () => {
    const { membershipId, memberId } = await seed({ tier: 'patron' });
    at('2027-05-01');
    await runBilling(deps);
    at('2027-05-20');
    await turnRenewalOff(deps, membershipId);
    at('2027-06-01', '09:00:00');
    expect(await runBilling(deps)).toMatchObject({ expired: 1, approved: 0 });
    const m = await membership(membershipId);
    expect(m).toMatchObject({ status: 'expired', endReason: 'renewal_off' });
    expect(m.endedAt).toEqual(ct('2027-06-01'));
    expect(m.cancelRequestedAt).toEqual(ct('2027-05-20', '09:00:00'));
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect(await entriesAtClose(memberId)).toBe(50);
  });

  it('renewal back on before the paid time runs out: billed as usual', async () => {
    const { membershipId } = await seed();
    at('2027-04-20');
    await turnRenewalOff(deps, membershipId);
    at('2027-04-25');
    await turnRenewalOn(deps, membershipId);
    at('2027-05-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect((await membership(membershipId)).cancelRequestedAt).toBeNull();
  });
});

describe('refunds and chargebacks (A12)', () => {
  it('a refund removes that charge’s entries; the billing-error mark brings them back; recording twice is harmless (T36)', async () => {
    const { membershipId, memberId } = await seed();
    at('2027-05-01');
    await runBilling(deps);
    at('2027-06-01');
    await runBilling(deps);
    const may = (
      await t.db.select().from(payments).where(eq(payments.membershipId, membershipId))
    ).find((p) => p.dueDate === '2027-05-01')!;
    const input = {
      chargeTransId: may.anetTransactionId!,
      refundTransId: '6090000100',
      amountCents: 1000,
      at: ct('2027-05-10', '10:00:00'),
    };
    const refundId = await recordRefund(deps, input);
    expect(await recordRefund(deps, input)).toBe(refundId);
    expect(await entriesAtClose(memberId)).toBe(20);

    await markRefundBillingError(deps, refundId, {
      by: 'admin:test',
      reason: 'Charged twice by mistake',
    });
    expect(await entriesAtClose(memberId)).toBe(30);
  });

  it('a chargeback ends the membership at once and stops renewals; a reversal brings the entries back (T37, T56)', async () => {
    const { membershipId, memberId } = await seed({ tier: 'patron' });
    at('2027-05-01');
    await runBilling(deps);
    const [initial] = (
      await t.db.select().from(payments).where(eq(payments.membershipId, membershipId))
    ).filter((p) => p.kind === 'initial');
    at('2027-05-20');
    const cb = await recordChargeback(deps, {
      chargeTransId: initial!.anetTransactionId!,
      at: ct('2027-05-20', '10:00:00'),
      actor: 'webhook',
    });
    expect(
      await recordChargeback(deps, {
        chargeTransId: initial!.anetTransactionId!,
        at: ct('2027-05-20', '11:00:00'),
        actor: 'admin:test',
      }),
    ).toBe(cb);
    expect(await membership(membershipId)).toMatchObject({
      status: 'terminated',
      endReason: 'chargeback',
      nextBillingDate: null,
    });

    at('2027-06-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
    expect(await entriesAtClose(memberId)).toBe(25);

    at('2027-06-10');
    await reverseChargeback(deps, cb);
    expect(await entriesAtClose(memberId)).toBe(50);
  });
});

describe('entries come from the payment facts (D46, 03 v2.1)', () => {
  it('a member who joins at checkout and renews through our scheduler earns April–June: 30', async () => {
    at('2027-04-01', '10:00:00');
    const res = await postJson(
      t.app,
      '/v1/checkout',
      {
        tier: 'explorer',
        period: 'monthly',
        member: {
          email: 'renewal.flow@example.com',
          firstName: 'Avery',
          lastName: 'Lane',
          dob: '1985-06-15',
          phone: '(512) 555-0142',
          addressLine1: '1 Test St',
          city: 'Austin',
          state: 'TX',
          zip: '78701',
        },
        consents: {
          version: 'v1',
          termsRulesRefund: true,
          ageResidency: true,
          recurringAuth: true,
        },
        payment: {
          opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-1' },
        },
      },
      { 'Idempotency-Key': 'renewal-flow-key-0001', 'x-real-ip': '203.0.113.50' },
    );
    expect(res.status).toBe(201);
    const [member] = await t.db
      .select()
      .from(members)
      .where(eq(members.emailNormalized, 'renewal.flow@example.com'));

    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-05-01');
    await runBilling(deps);
    t.gateway.onProfileCharge = () => t.gateway.decline();
    at('2027-06-01');
    await runBilling(deps);
    expect(await entriesAtClose(member!.id, ct('2027-06-02'))).toBe(20);
    t.gateway.onProfileCharge = () => t.gateway.approve({ profile: null });
    at('2027-06-04');
    await runBilling(deps);
    expect(await entriesAtClose(member!.id)).toBe(30);
  });
});

describe('ARB → backend handover (D46)', () => {
  async function arbMembership(owner: 'arb' | 'review', subscription: string | null) {
    const s = await seed();
    await t.db
      .update(memberships)
      .set({ billingOwner: owner, anetSubscriptionId: subscription })
      .where(eq(memberships.id, s.membershipId));
    const [member] = await t.db.select().from(members).where(eq(members.id, s.memberId));
    const profile = {
      customerProfileId: member!.anetCustomerProfileId!,
      paymentProfileId: member!.anetPaymentProfileId!,
    };
    return { ...s, profile };
  }

  it('lists memberships not billed by the backend yet', async () => {
    await arbMembership('arb', 'SUB-1');
    await seed();
    expect((await listArbMemberships(t.db)).map((r) => r.billingOwner)).toEqual(['arb']);
  });

  it('read-only plan first; hands over only after ARB is confirmed cancelled', async () => {
    const s = await arbMembership('arb', 'SUB-1');
    t.gateway.addProfileSubscription(s.profile, 'SUB-1');
    at('2027-04-20');
    expect(
      await handOverToBackend(deps, s.membershipId, { cancelArb: false, actor: 'admin:test' }),
    ).toEqual({
      kind: 'needs_cancel',
      live: ['SUB-1'],
    });
    expect(t.gateway.cancelledSubscriptions).toHaveLength(0);
    expect((await membership(s.membershipId)).billingOwner).toBe('arb');

    expect(
      await handOverToBackend(deps, s.membershipId, { cancelArb: true, actor: 'admin:test' }),
    ).toEqual({
      kind: 'handed_over',
      cancelled: ['SUB-1'],
    });
    expect((await membership(s.membershipId)).billingOwner).toBe('backend');
    at('2027-05-01');
    await runBilling(deps);
    expect(t.gateway.profileCharges).toHaveLength(1);
  });

  it('refuses when ARB may already have charged, or when a status is unclear or a cancel is not confirmed', async () => {
    const late = await arbMembership('arb', 'SUB-2');
    at('2027-05-01');
    expect(
      await handOverToBackend(deps, late.membershipId, { cancelArb: true, actor: 'admin:test' }),
    ).toEqual({
      kind: 'refused',
      reason: 'ARB_MAY_HAVE_CHARGED',
    });

    const unclear = await arbMembership('arb', 'SUB-3');
    at('2027-04-20');
    t.gateway.onSubscriptionStatus = () => null;
    expect(
      await handOverToBackend(deps, unclear.membershipId, { cancelArb: true, actor: 'admin:test' }),
    ).toMatchObject({
      kind: 'refused',
      reason: 'STATUS_UNKNOWN',
    });

    t.gateway.reset();
    const stuck = await arbMembership('arb', 'SUB-4');
    t.gateway.onCancelSubscription = () => ({ ok: true, code: null }); // says ok, but stays active
    expect(
      await handOverToBackend(deps, stuck.membershipId, { cancelArb: true, actor: 'admin:test' }),
    ).toMatchObject({
      kind: 'refused',
      reason: 'CANCEL_NOT_CONFIRMED',
    });
    expect((await membership(stuck.membershipId)).billingOwner).toBe('arb');
  });

  it('"plan" is read-only: it never changes the owner', async () => {
    const s = await arbMembership('review', null);
    at('2027-04-20');
    expect(
      await handOverToBackend(deps, s.membershipId, {
        cancelArb: false,
        readOnly: true,
        actor: 'admin:test',
      }),
    ).toEqual({ kind: 'ready', notLive: [] });
    expect((await membership(s.membershipId)).billingOwner).toBe('review');
  });

  it('a "review" membership whose profile has no subscription is handed over without a cancel', async () => {
    const s = await arbMembership('review', null);
    at('2027-04-20');
    expect(
      await handOverToBackend(deps, s.membershipId, { cancelArb: false, actor: 'admin:test' }),
    ).toEqual({
      kind: 'handed_over',
      cancelled: [],
    });
  });
});

describe('cron route', () => {
  it('needs BILLING_RUN_ENABLED and CRON_SECRET: 404 without either, 401 with a wrong header, 200 and a run with the right one', async () => {
    const noSecret = await t.app.request('/v1/cron/billing');
    expect(noSecret.status).toBe(404);

    const secret = 'x'.repeat(40);
    // The M1 staging demo: a secret is set but billing is off (the default) → no route.
    const billingOff = await createTestApp({
      now: '2027-05-01T14:00:00Z',
      env: { CRON_SECRET: secret },
      testDb: await cloneTestDb(template),
    });
    try {
      const off = await billingOff.app.request('/v1/cron/billing', {
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(off.status).toBe(404);
      expect(billingOff.gateway.profileCharges).toHaveLength(0);
    } finally {
      await billingOff.pg.close();
    }

    const withSecret = await createTestApp({
      now: '2027-05-01T14:00:00Z',
      env: { CRON_SECRET: secret, BILLING_RUN_ENABLED: 'true' },
      testDb: await cloneTestDb(template),
    });
    try {
      const wrong = await withSecret.app.request('/v1/cron/billing', {
        headers: { Authorization: 'Bearer nope' },
      });
      expect(wrong.status).toBe(401);
      const ok = await withSecret.app.request('/v1/cron/billing', {
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(ok.status).toBe(200);
      // The run also works the entry jobs its charges re-armed (M2.2).
      expect(await ok.json()).toMatchObject({
        ok: true,
        summary: { errors: 0 },
        entries: { failed: 0, remaining: false },
      });
    } finally {
      await withSecret.pg.close();
    }
  });
});
