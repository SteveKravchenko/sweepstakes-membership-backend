/**
 * Nightly reconciliation (M2.5, D28, REQ-SUB-6): planted mismatches between Authorize.Net's
 * lists (the fake gateway's ledger) and our records. Never charges. Synthetic members only.
 */
import { randomBytes } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  checkoutAttempts,
  members,
  memberships,
  payments,
  reconciliationRuns,
  renewalAttempts,
} from '../../src/db/schema';
import { reconcile } from '../../src/domain/billing/reconcile';
import { recordVoid } from '../../src/domain/billing/lifecycle';
import { fixWindowStart, loadBillingPolicy, runBilling } from '../../src/domain/billing/renewals';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { eventDepsFrom } from '../../src/routes/deps';
import { WEBHOOK_EVENT_TYPES } from '../../src/domain/billing/webhooks';
import { createTestApp, postJson, type TestApp } from '../helpers/app';
import { ACTIVE_WEBHOOK_URL } from '../helpers/fake-gateway';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const CRON = 'r'.repeat(40);
const KEY = randomBytes(64).toString('hex');
let template: TestDb;
let t: TestApp;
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

async function app(now = '2027-04-10T17:00:00Z', env: Record<string, string> = {}) {
  t = await createTestApp({
    now,
    env: { CRON_SECRET: CRON, ANET_SIGNATURE_KEY: KEY, ...env },
    testDb: await cloneTestDb(template),
  });
}

const deps = () =>
  eventDepsFrom({
    db: t.db,
    clock: t.clock,
    config: t.config,
    mailer: t.mailer,
    gateway: t.gateway,
  });
const run = () => reconcile(deps());
const kinds = (r: Awaited<ReturnType<typeof run>>) =>
  r.findings.map((f) => `${f.severity}:${f.kind}`);

function checkoutBody(email = `buyer.${++seq}@example.com`) {
  return {
    tier: 'patron',
    period: 'monthly',
    member: {
      email,
      firstName: 'Avery',
      lastName: 'Lane',
      dob: '1985-06-15',
      phone: '(512) 555-0142',
      addressLine1: '1 Test St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
    },
    consents: { version: 'v1', termsRulesRefund: true, ageResidency: true, recurringAuth: true },
    payment: {
      opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: `nonce-${seq}` },
    },
  };
}
const checkout = (body = checkoutBody()) =>
  postJson(t.app, '/v1/checkout', body, {
    'Idempotency-Key': `idem-${++seq}-${Math.random().toString(36).slice(2)}`,
    'x-real-ip': `198.51.100.${(seq % 200) + 1}`,
  });

/** A paid checkout that Authorize.Net lists with `status` (by default as we recorded it). */
async function paidCheckout(status = 'capturedPendingSettlement') {
  const body = checkoutBody();
  expect((await checkout(body)).status).toBe(201);
  // The newest first payment and its checkout attempt: the purchase just made.
  const [charge] = await t.db
    .select()
    .from(payments)
    .where(eq(payments.kind, 'initial'))
    .orderBy(desc(payments.createdAt))
    .limit(1);
  const [attempt] = await t.db
    .select()
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.anetTransactionId, charge!.anetTransactionId!));
  t.gateway.ledger.push({
    invoiceNumber: attempt!.invoiceNumber,
    transId: charge!.anetTransactionId!,
    status,
    profile: null,
    submittedAt: charge!.submittedAt,
    amountCents: charge!.amountCents,
  });
  return { body, charge: charge! };
}

async function membershipOf(email: string) {
  const [row] = await t.db
    .select({ membership: memberships })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(eq(members.emailNormalized, email.toLowerCase()));
  return row?.membership ?? null;
}

const later = (hours: number) => t.clock.advance(hours * 60 * 60 * 1000);

describe('reconciliation: our records match (REQ-SUB-6)', () => {
  it('a clean night: nothing fixed, no alert, the report is stored', async () => {
    await app();
    await paidCheckout();
    later(2);
    const report = await run();
    expect(report).toMatchObject({ seen: 1, fixed: 0, alerts: 0, error: null });
    const [stored] = await t.db.select().from(reconciliationRuns);
    expect(stored).toMatchObject({ error: null, findings: [] });
    expect(t.gateway.charges).toHaveLength(1); // never charges
  });

  it('a settled charge is marked settled', async () => {
    await app();
    const { charge } = await paidCheckout('settledSuccessfully');
    later(2);
    expect(await run()).toMatchObject({ settled: 1, alerts: 0 });
    const [p] = await t.db.select().from(payments).where(eq(payments.id, charge.id));
    expect(p?.status).toBe('settled');
  });
});

describe('reconciliation: safe gaps are fixed', () => {
  it('a missed void of a first payment: the membership ends', async () => {
    await app();
    const { body } = await paidCheckout('voided');
    later(2);
    expect(kinds(await run())).toEqual(['fixed:void_missed']);
    expect(await membershipOf(body.member.email)).toMatchObject({ status: 'terminated' });
  });

  it('T38: a renewal that failed to settle: past due, fix window from the day we learned it', async () => {
    await app('2027-05-01T14:00:00Z');
    const member = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: 'CP-S', anetPaymentProfileId: 'PP-S' })
      .where(eq(members.id, member.id));
    const joinedAt = ct('2027-04-01', '10:00:00');
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: member.id,
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        status: 'active',
        priceCents: 1000,
        currentPeriodStartAt: joinedAt,
        currentPeriodEndAt: ct('2027-05-01'),
        startedAt: joinedAt,
        billingOwner: 'backend',
        billingAnchorDate: '2027-04-01',
        billingCyclesPaid: 1,
        nextBillingDate: '2027-05-01',
      })
      .returning({ id: memberships.id });
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: 'T-S',
      kind: 'initial',
      status: 'settled',
      amountCents: 1000,
      periodStartAt: joinedAt,
      periodEndAt: ct('2027-05-01'),
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    });
    t.gateway.onProfileCharge = () => t.gateway.approve({ transId: 'RS-1', profile: null });
    await runBilling({
      db: t.db,
      clock: t.clock,
      gateway: t.gateway,
      policy: await loadBillingPolicy(t.db, t.clock.now()),
    });
    const [attempt] = await t.db.select().from(renewalAttempts);
    t.gateway.ledger.push({
      invoiceNumber: attempt!.invoiceNumber,
      transId: 'RS-1',
      status: 'settlementError',
      profile: null,
      submittedAt: t.clock.now(),
    });
    t.clock.set(ct('2027-05-02', '07:00:00')); // the nightly run, the next day
    // Only reported: Authorize.Net may reset the batch and settle it later.
    expect(kinds(await run())).toEqual(['alert:settlement_error']);
    let [after] = await t.db.select().from(memberships).where(eq(memberships.id, ms!.id));
    expect(after).toMatchObject({ status: 'active', nextBillingDate: '2027-06-01' });
    // …and nothing charges the member again meanwhile.
    for (const day of ['2027-05-04', '2027-05-05']) {
      t.clock.set(ct(day, '09:00:00'));
      await runBilling({
        db: t.db,
        clock: t.clock,
        gateway: t.gateway,
        policy: await loadBillingPolicy(t.db, t.clock.now()),
      });
    }
    expect(t.gateway.profileCharges).toHaveLength(1);

    // A person confirms the failure (admin, M4): then it is a failed charge, fix window from then.
    await recordVoid(t, { transId: 'RS-1', at: t.clock.now(), as: 'error' });
    [after] = await t.db.select().from(memberships).where(eq(memberships.id, ms!.id));
    expect(after).toMatchObject({ status: 'past_due', pastDueDate: '2027-05-01' });
    const [renewal] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, 'RS-1'));
    expect(renewal).toMatchObject({ status: 'error' });
    expect(await fixWindowStart(t.db, ms!.id, '2027-05-01')).toBe('2027-05-05');
  });

  it('a missed refund webhook: the refund is recorded', async () => {
    await app();
    const { charge } = await paidCheckout();
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'RF-9',
      status: 'refundSettledSuccessfully',
      profile: null,
      refTransId: charge.anetTransactionId,
      amountCents: 2500,
    });
    later(2);
    expect(kinds(await run())).toEqual(['fixed:refund_missed']);
    const refunds = await t.db.select().from(payments).where(eq(payments.kind, 'refund'));
    expect(refunds).toEqual([expect.objectContaining({ refersToPaymentId: charge.id })]);
  });

  it('a held first payment the review approved without a webhook reaching us: started', async () => {
    await app();
    t.gateway.onCharge = () => ({
      kind: 'held_for_review',
      transId: 'H-R',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    const body = checkoutBody();
    await checkout(body);
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-R',
      status: 'approvedReview',
      profile: null,
    });
    later(2);
    expect(kinds(await run())).toEqual(['fixed:held_approved']);
    expect(await membershipOf(body.member.email)).toMatchObject({ status: 'active' });
    expect(t.mailer.lastPasswordLink()?.to).toBe(body.member.email);
  });

  it('a checkout whose answer was lost is finished from the lookup (stuck resolver, D35)', async () => {
    await app();
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    expect((await checkout(body)).status).toBe(503);
    const [attempt] = await t.db.select().from(checkoutAttempts);
    t.gateway.ledger.push({
      invoiceNumber: attempt!.invoiceNumber,
      transId: 'L-R',
      status: 'capturedPendingSettlement',
      profile: { customerProfileId: 'CP-L', paymentProfileId: 'PP-L' },
      submittedAt: t.clock.now(),
    });
    later(1);
    const report = await run();
    expect(report.stuckCheckouts).toEqual({ checked: 1, finished: 1 });
    expect(report.alerts).toBe(0);
    expect(await membershipOf(body.member.email)).toMatchObject({ status: 'active' });
    expect(t.mailer.lastPasswordLink()?.to).toBe(body.member.email);
    expect(t.gateway.charges).toHaveLength(1); // never charged again
  });

  it('a checkout ended "not charged" that did charge is revived and recorded (D35, R10)', async () => {
    await app();
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    await checkout(body);
    later(1);
    await run(); // the lookup finds nothing (the search lags): ended failed, details kept
    const [ended] = await t.db.select().from(checkoutAttempts);
    expect(ended?.state).toBe('failed');

    t.gateway.ledger.push({
      invoiceNumber: ended!.invoiceNumber,
      transId: 'LATE-1',
      status: 'capturedPendingSettlement',
      profile: { customerProfileId: 'CP-LATE', paymentProfileId: 'PP-LATE' },
      submittedAt: ended!.chargeAttemptedAt,
    });
    later(24);
    expect(kinds(await run())).toContain('fixed:checkout_charge_recorded');
    expect(await membershipOf(body.member.email)).toMatchObject({ status: 'active' });
  });

  it('…but if the member bought again meanwhile, both may have charged: ALERT', async () => {
    await app();
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    await checkout(body);
    later(1);
    await run();
    const [ended] = await t.db.select().from(checkoutAttempts);

    t.gateway.onCharge = () => t.gateway.approve();
    const again = {
      ...body,
      payment: { opaqueData: { ...body.payment.opaqueData, dataValue: 'nonce-again' } },
    };
    expect((await checkout(again)).status).toBe(201);

    t.gateway.ledger.push({
      invoiceNumber: ended!.invoiceNumber,
      transId: 'LATE-2',
      status: 'capturedPendingSettlement',
      profile: null,
      submittedAt: ended!.chargeAttemptedAt,
    });
    later(24);
    expect(kinds(await run())).toContain('alert:double_charge_checkout');
    // Nothing is left half-way: the attempt is ended, holding the late transaction.
    let [attempt] = await t.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.invoiceNumber, ended!.invoiceNumber));
    expect(attempt).toMatchObject({
      state: 'failed',
      errorCode: 'DOUBLE_CHARGE',
      anetTransactionId: 'LATE-2',
    });

    // Even once the other membership ends, the late charge never becomes a membership.
    const live = await membershipOf(body.member.email);
    const now = t.clock.now();
    await t.db
      .update(memberships)
      .set({ status: 'terminated', endedAt: now, endKnownAt: now, endReason: 'terminated' })
      .where(eq(memberships.id, live!.id));
    later(24);
    expect(kinds(await run())).toContain('alert:double_charge_checkout');
    [attempt] = await t.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.invoiceNumber, ended!.invoiceNumber));
    expect(attempt).toMatchObject({ state: 'failed', errorCode: 'DOUBLE_CHARGE' });
    const all = await t.db.select().from(memberships);
    expect(all.filter((m) => m.status === 'active')).toEqual([]);
    expect(t.gateway.profileCharges).toHaveLength(0);
  });
});

describe('reconciliation: what needs a person is reported (ALERT)', () => {
  it('charges no code of ours made; a legacy ARB charge; our charge missing in Authorize.Net', async () => {
    await app();
    const { charge } = await paidCheckout();
    t.gateway.ledger = t.gateway.ledger.filter((x) => x.transId !== charge.anetTransactionId);
    t.gateway.ledger.push(
      { invoiceNumber: 'MANUAL-1', transId: 'U-1', status: 'settledSuccessfully', profile: null },
      {
        invoiceNumber: '',
        transId: 'ARB-1',
        status: 'settledSuccessfully',
        profile: null,
        subscriptionId: 'SUB-7',
      },
    );
    later(2);
    expect(kinds(await run()).sort()).toEqual([
      'alert:legacy_arb_charge',
      'alert:missing_in_authorize_net',
      'alert:unknown_charge',
    ]);
  });

  it('a failed read compares nothing and says so (never "all missing")', async () => {
    await app();
    await paidCheckout();
    t.gateway.onListTransactions = () => {
      throw new GatewayUnknownOutcomeError('getSettledBatchList', 'timeout');
    };
    later(2);
    const report = await run();
    expect(report.error).toMatch(/listTransactions/);
    expect(kinds(report)).toEqual([]);
    const [stored] = await t.db.select().from(reconciliationRuns);
    expect(stored?.error).toMatch(/listTransactions/);
  });
});

describe("reconciliation: THIS environment's webhook (audit 2026-10-19, D64)", () => {
  const ALL = [...WEBHOOK_EVENT_TYPES];
  const OTHER = 'https://unrelated.example.test/webhook';
  const runWith = (config: Partial<TestApp['config']>) =>
    reconcile(
      eventDepsFrom({
        db: t.db,
        clock: t.clock,
        config: { ...t.config, ...config },
        mailer: t.mailer,
        gateway: t.gateway,
      }),
    );

  it('the intended endpoint is active with every event: no finding', async () => {
    await app();
    t.gateway.webhooks = [
      { url: OTHER, status: 'inactive', eventTypes: [] },
      { url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: ALL },
    ];
    expect(kinds(await run())).toEqual([]);
  });

  it('no endpoint registered at all: missing', async () => {
    await app();
    t.gateway.webhooks = [];
    expect(kinds(await run())).toEqual(['alert:webhook_missing']);
  });

  it('only another (wrong) endpoint is active: missing, not "fine"', async () => {
    await app();
    t.gateway.webhooks = [{ url: OTHER, status: 'active', eventTypes: ALL }];
    expect(kinds(await run())).toEqual(['alert:webhook_missing']);
  });

  it('the audit case: ours inactive while an unrelated endpoint is active', async () => {
    await app();
    t.gateway.webhooks = [
      { url: ACTIVE_WEBHOOK_URL, status: 'inactive', eventTypes: ALL },
      { url: OTHER, status: 'active', eventTypes: ALL },
    ];
    const report = await run();
    expect(kinds(report)).toEqual(['alert:webhook_inactive']);
    expect(report.findings[0]?.detail).toBe('inactive');
  });

  it('the address is matched without host case; a trailing slash, another path or scheme is not ours', async () => {
    await app();
    t.gateway.webhooks = [
      {
        url: 'https://STAGING.example.test/v1/webhooks/authorize-net',
        status: 'active',
        eventTypes: ALL,
      },
    ];
    expect(kinds(await run())).toEqual([]);
    t.gateway.webhooks = [
      { url: `${ACTIVE_WEBHOOK_URL}/`, status: 'active', eventTypes: ALL },
      { url: 'https://staging.example.test/v1/webhooks/other', status: 'active', eventTypes: ALL },
      { url: 'https://staging.example.test/v1/webhooks/other', status: 'active', eventTypes: ALL },
      {
        url: 'http://staging.example.test/v1/webhooks/authorize-net',
        status: 'active',
        eventTypes: ALL,
      },
    ];
    expect(kinds(await run())).toEqual(['alert:webhook_missing']);
  });

  it('the check accepts an address exactly when our router serves the webhook there (check 2026-10-19)', async () => {
    await app();
    const candidates = [
      ACTIVE_WEBHOOK_URL,
      `${ACTIVE_WEBHOOK_URL}/`,
      `${ACTIVE_WEBHOOK_URL}//`,
      'https://STAGING.EXAMPLE.TEST/v1/webhooks/authorize-net',
      'https://staging.example.test:443/v1/webhooks/authorize-net',
      'https://staging.example.test/V1/webhooks/authorize-net',
      'https://staging.example.test/v1//webhooks/authorize-net',
      'https://staging.example.test/v1/webhooks/authorize-net?x=1',
      'https://staging.example.test/v1/webhooks/authorize-net/x',
    ];
    const accepted: string[] = [];
    const routed: string[] = [];
    for (const url of candidates) {
      t.gateway.webhooks = [{ url, status: 'active', eventTypes: ALL }];
      const ok = !kinds(await run()).includes('alert:webhook_missing');
      // Unsigned: 401 where the webhook handler is, 404 where there is no route.
      const u = new URL(url);
      const res = await t.app.request(`${u.pathname}${u.search}`, { method: 'POST', body: '{}' });
      if (res.status !== 404) routed.push(url);
      // Accepted by the check ⇒ the handler is really there (never a "healthy" 404).
      if (ok) expect(res.status, url).toBe(401);
      if (ok) accepted.push(url);
    }
    expect(accepted).toEqual([
      ACTIVE_WEBHOOK_URL,
      'https://STAGING.EXAMPLE.TEST/v1/webhooks/authorize-net',
      'https://staging.example.test:443/v1/webhooks/authorize-net',
      'https://staging.example.test/v1/webhooks/authorize-net?x=1',
    ]);
    // The check may be stricter than the router, never looser: an odd spelling the router
    // still serves (a doubled inner slash) is reported, so the registration gets the exact URL.
    expect(routed.filter((url) => !accepted.includes(url))).toEqual([
      'https://staging.example.test/v1//webhooks/authorize-net',
    ]);
  });

  it('an event we handle is not registered: reported by name', async () => {
    await app();
    t.gateway.webhooks = [
      {
        url: ACTIVE_WEBHOOK_URL,
        status: 'active',
        eventTypes: ALL.filter((e) => e !== 'net.authorize.payment.fraud.approved'),
      },
    ];
    const report = await run();
    expect(kinds(report)).toEqual(['alert:webhook_events_missing']);
    expect(report.findings[0]?.detail).toBe('net.authorize.payment.fraud.approved');
  });

  it('two active registrations of our address: their events together count (review L1)', async () => {
    await app();
    t.gateway.webhooks = [
      { url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: ALL.slice(0, 4) },
      { url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: ALL.slice(4) },
    ];
    expect(kinds(await run())).toEqual([]);
  });

  it('a listing with no event types (or an empty list) is not judged: no false alert', async () => {
    await app();
    t.gateway.webhooks = [{ url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: [] }];
    expect(kinds(await run())).toEqual([]);
    t.gateway.webhooks = [{ url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: null }];
    expect(kinds(await run())).toEqual([]);
  });

  it('the listing fails: check failed (never "fine", never "missing")', async () => {
    await app();
    t.gateway.listWebhooks = () =>
      Promise.reject(new GatewayUnknownOutcomeError('listWebhooks', 'timeout'));
    expect(kinds(await run())).toEqual(['alert:webhook_check_failed']);
  });

  it('webhooks set up (Signature Key) but no ANET_WEBHOOK_URL: not configured', async () => {
    await app();
    expect(kinds(await runWith({ ANET_WEBHOOK_URL: undefined }))).toEqual([
      'alert:webhook_url_not_configured',
    ]);
  });

  it('no Signature Key: skipped if webhooks are not set up here; with an address, every notice would get a 401 (review L2)', async () => {
    await app();
    t.gateway.webhooks = [];
    expect(
      kinds(await runWith({ ANET_SIGNATURE_KEY: undefined, ANET_WEBHOOK_URL: undefined })),
    ).toEqual([]);
    expect(kinds(await runWith({ ANET_SIGNATURE_KEY: undefined }))).toEqual([
      'alert:webhook_key_not_configured',
    ]);
  });
});

describe('reconciliation: statuses that disagree, robustness', () => {
  it('reports chargebacks, unknown statuses and mismatches without changing anything', async () => {
    await app();
    const a = await paidCheckout('chargeback');
    const b = await paidCheckout('communicationError');
    const c = await paidCheckout('declined');
    later(2);
    const report = await run();
    expect(kinds(report).sort()).toEqual([
      'alert:chargeback_to_record',
      'alert:status_mismatch',
      'alert:status_unrecognised',
    ]);
    for (const { charge } of [a, b, c]) {
      const [p] = await t.db.select().from(payments).where(eq(payments.id, charge.id));
      expect(p?.status).toBe('captured');
    }
  });

  it('a payment we hold as not charged that Authorize.Net shows charged is reported', async () => {
    await app();
    const { charge } = await paidCheckout('settledSuccessfully');
    await t.db
      .update(payments)
      .set({ status: 'declined', approvedAt: null })
      .where(eq(payments.id, charge.id));
    later(2);
    expect(kinds(await run())).toEqual(['alert:charged_but_recorded_as_not']);
  });

  it('one failing transaction never stops the others; a second night fixes nothing twice', async () => {
    await app();
    const { charge } = await paidCheckout('settledSuccessfully');
    const broken = await paidCheckout('voided');
    // Reading this refund's details blows up (not just "unavailable"): its step fails alone.
    const original = t.gateway.getTransactionDetails.bind(t.gateway);
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'RF-X',
      status: 'refundSettledSuccessfully',
      profile: null,
    });
    t.gateway.getTransactionDetails = (id: string) => {
      if (id === 'RF-X') throw new Error('read failed');
      return original(id);
    };
    later(2);
    const first = await run();
    expect(kinds(first).sort()).toEqual(['alert:error', 'fixed:void_missed']);
    expect(first.findings.find((f) => f.kind === 'error')).toMatchObject({ transId: 'RF-X' });
    expect(first.settled).toBe(1);
    const [p] = await t.db.select().from(payments).where(eq(payments.id, charge.id));
    expect(p?.status).toBe('settled');
    expect(await membershipOf(broken.body.member.email)).toMatchObject({ status: 'terminated' });

    const second = await run();
    expect(second.settled).toBe(0);
    expect(kinds(second)).toEqual(['alert:error']);
  });

  it('stops at the time budget and says how far it got', async () => {
    await app();
    await paidCheckout();
    later(2);
    const report = await reconcile(deps(), { budgetMs: -1 });
    expect(report.compared).toBe(0);
    expect(kinds(report)).toEqual(['alert:incomplete']);
  });

  it('a renewal answer unknown for more than a day is reported', async () => {
    await app('2027-05-01T14:00:00Z');
    const member = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: 'CP-U', anetPaymentProfileId: 'PP-U' })
      .where(eq(members.id, member.id));
    const joinedAt = ct('2027-04-01', '10:00:00');
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: member.id,
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        status: 'active',
        priceCents: 1000,
        currentPeriodStartAt: joinedAt,
        currentPeriodEndAt: ct('2027-05-01'),
        startedAt: joinedAt,
        billingOwner: 'backend',
        billingAnchorDate: '2027-04-01',
        billingCyclesPaid: 1,
        nextBillingDate: '2027-05-01',
      })
      .returning({ id: memberships.id });
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: 'T-U',
      kind: 'initial',
      status: 'settled',
      amountCents: 1000,
      periodStartAt: joinedAt,
      periodEndAt: ct('2027-05-01'),
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    });
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    await runBilling({
      db: t.db,
      clock: t.clock,
      gateway: t.gateway,
      policy: await loadBillingPolicy(t.db, t.clock.now()),
    });
    t.gateway.onLookup = () => {
      throw new GatewayUnknownOutcomeError('getUnsettledTransactionList', 'timeout');
    };
    later(30);
    expect(kinds(await run())).toEqual(['alert:renewal_answer_unknown']);
  });
});

describe('cron route /v1/cron/reconcile', () => {
  it('answers 502 when Authorize.Net could not be read', async () => {
    await app();
    t.gateway.onListTransactions = () => {
      throw new GatewayUnknownOutcomeError('getSettledBatchList', 'timeout');
    };
    const res = await t.app.request('/v1/cron/reconcile', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false });
  });

  it('needs CRON_SECRET; answers the counts and stores the report', async () => {
    await app();
    const off = await createTestApp({ testDb: await cloneTestDb(template) });
    try {
      expect((await off.app.request('/v1/cron/reconcile')).status).toBe(404);
    } finally {
      await off.pg.close();
    }
    const res = await t.app.request('/v1/cron/reconcile', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, report: { seen: 0, alerts: 0 } });
    expect(await t.db.select().from(reconciliationRuns)).toHaveLength(1);
  });
});
