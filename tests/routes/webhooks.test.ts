/**
 * Authorize.Net webhooks (M2.3, REQ-SUB-5, REQ-SEC-4): signature, storage before 200, duplicates,
 * order independence, and each event's effect through the code that owns that state. Fake
 * Authorize.Net only (it answers the read-backs); synthetic members only.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  billingEvents,
  members,
  memberships,
  payments,
  renewalAttempts,
} from '../../src/db/schema';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  fixWindowStart,
  loadBillingPolicy,
  resolveTry,
  runBilling,
} from '../../src/domain/billing/renewals';
import { planVariant } from '../../src/domain/plans';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { ctDate } from '../../src/lib/time';
import { createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { computeEntries } from '../../src/domain/entries/engine';
import { loadBillingFacts } from '../../src/domain/entries/facts';
import { DEFAULT_ENTRY_SETTINGS } from '../../src/domain/entries/settings';
import { CLOSE, ct, Q2_2027, TIERS } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

/** A throwaway Signature Key in Authorize.Net's format (128 hex characters). */
const KEY = randomBytes(64).toString('hex').toUpperCase();
const CRON = 'c'.repeat(40);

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
    env: { ANET_SIGNATURE_KEY: KEY, CRON_SECRET: CRON, ...env },
    testDb: await cloneTestDb(template),
  });
  return t;
}

const sign = (body: string, key: string | Buffer = KEY) =>
  `sha512=${createHmac('sha512', key).update(body).digest('hex').toUpperCase()}`;

function notification(eventType: string, payload: Record<string, unknown>, id = `N-${++seq}`) {
  return {
    notificationId: id,
    eventType: `net.authorize.${eventType}`,
    eventDate: '2027-04-10T17:00:00.000',
    webhookId: 'W-1',
    payload,
  };
}

function send(body: unknown, signature?: string | null) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const sig = signature === undefined ? sign(raw) : signature;
  if (sig !== null) headers['X-ANET-Signature'] = sig;
  return t.app.request('/v1/webhooks/authorize-net', { method: 'POST', headers, body: raw });
}

async function events() {
  return t.db.select().from(billingEvents);
}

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

const checkout = (body: ReturnType<typeof checkoutBody>) =>
  postJson(t.app, '/v1/checkout', body, {
    'Idempotency-Key': `idem-${++seq}-${Math.random().toString(36).slice(2)}`,
    'x-real-ip': `198.51.100.${(seq % 200) + 1}`,
  });

async function membershipOf(email: string) {
  const [row] = await t.db
    .select({ membership: memberships })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(eq(members.emailNormalized, email.toLowerCase()));
  return row?.membership ?? null;
}

describe('POST /v1/webhooks/authorize-net: signature and storage (REQ-SEC-4)', () => {
  it('does not exist without ANET_SIGNATURE_KEY', async () => {
    t = await createTestApp({ testDb: await cloneTestDb(template) });
    expect((await send(notification('payment.fraud.held', { id: '1' }))).status).toBe(404);
  });

  it('refuses a missing or wrong signature and stores nothing', async () => {
    await app();
    const body = notification('payment.fraud.held', { id: '1' });
    expect((await send(body, null)).status).toBe(401);
    expect((await send(body, sign(JSON.stringify(body), 'wrong-key'))).status).toBe(401);
    expect((await send(body, 'sha512=ZZZ')).status).toBe(401);
    expect(await events()).toEqual([]);
  });

  it('accepts the prefix or not, either hex case, and the key used as text or hex-decoded', async () => {
    await app();
    const forms = [
      (raw: string) => sign(raw),
      (raw: string) => sign(raw).replace('sha512=', '').toLowerCase(),
      (raw: string) => sign(raw, Buffer.from(KEY, 'hex')),
    ];
    for (const form of forms) {
      const raw = JSON.stringify(notification('payment.fraud.held', { id: '1' }));
      expect((await send(raw, form(raw))).status).toBe(200);
    }
    expect(await events()).toHaveLength(3);
  });

  it('a repeat delivery is answered 200 and stored once; an unknown event is stored as ignored', async () => {
    await app();
    const body = notification('customer.created', { id: 'CP1' }, 'N-same');
    expect((await send(body)).status).toBe(200);
    expect((await send(body)).status).toBe(200);
    const stored = await events();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      source: 'webhook',
      externalId: 'N-same',
      outcome: 'ignored',
    });
    expect(stored[0]!.processedAt).not.toBeNull();
  });

  it('a signed but unreadable notification is kept for review (ALERT) and answered 200', async () => {
    await app();
    expect((await send('{"notificationId": 1')).status).toBe(200);
    const [event] = await events();
    expect(event).toMatchObject({ eventType: 'unreadable', outcome: 'alert_unreadable' });
    expect(event!.processedAt).not.toBeNull();
  });

  it('a stored event that can no longer be read never blocks the others', async () => {
    await app();
    await t.pg.query(
      `insert into app.billing_events (source, external_id, event_type, payload, received_at, next_attempt_at)
       values ('webhook', 'N-broken', 'x', '{"bad": true}', now(), now() - interval '1 hour')`,
    );
    await send(notification('customer.created', { id: 'CP1' }, 'N-fine'));
    const res = await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(await res.json()).toMatchObject({ events: { gaveUp: 1 } });
    const outcomes = Object.fromEntries((await events()).map((e) => [e.externalId, e.outcome]));
    expect(outcomes).toEqual({ 'N-broken': 'gave_up:unreadable', 'N-fine': 'ignored' });
  });
});

describe('refunds (REQ-SUB-8), out of order and retried', () => {
  async function chargedMember() {
    const res = await checkout(checkoutBody());
    expect(res.status).toBe(201);
    const [charge] = await t.db.select().from(payments);
    return charge!;
  }

  it('records the refund against the charge it refers to; a second notice changes nothing', async () => {
    await app();
    const charge = await chargedMember();
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'R-1',
      status: 'refundSettledSuccessfully',
      profile: null,
      refTransId: charge.anetTransactionId,
      amountCents: 2500,
    });
    expect((await send(notification('payment.refund.created', { id: 'R-1' }))).status).toBe(200);
    const refunds = await t.db.select().from(payments).where(eq(payments.kind, 'refund'));
    expect(refunds).toEqual([
      expect.objectContaining({
        refersToPaymentId: charge.id,
        amountCents: 2500,
        status: 'captured',
      }),
    ]);
    expect((await events())[0]).toMatchObject({ outcome: 'refund_recorded' });

    await send(notification('payment.refund.created', { id: 'R-1' }));
    expect(await t.db.select().from(payments).where(eq(payments.kind, 'refund'))).toHaveLength(1);
    expect((await events()).map((e) => e.outcome).sort()).toEqual([
      'refund_already_recorded',
      'refund_recorded',
    ]);
  });

  it('a refund for a charge not recorded yet waits and applies on the hourly pass', async () => {
    await app();
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'R-2',
      status: 'refundSettledSuccessfully',
      profile: null,
      refTransId: 'NOT-YET',
      amountCents: 2500,
    });
    expect((await send(notification('payment.refund.created', { id: 'R-2' }))).status).toBe(200);
    let [event] = await events();
    expect(event).toMatchObject({ processedAt: null, attempts: 1, error: 'charge_not_recorded' });

    // The charge arrives; the retry is due.
    const charge = await chargedMember();
    t.gateway.ledger[0]!.refTransId = charge.anetTransactionId;
    await t.pg.query(`update app.billing_events set next_attempt_at = now() - interval '1 second'`);
    const res = await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ events: { processed: 1, retry: 0 } });
    [event] = await events();
    expect(event).toMatchObject({ outcome: 'refund_recorded', attempts: 2 });
  });

  it('gives up with an ALERT after the last try', async () => {
    await app();
    await send(notification('payment.refund.created', { id: 'R-never' }));
    await t.pg.query(
      `update app.billing_events set attempts = 11, next_attempt_at = now() - interval '1 second'`,
    );
    await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    const [event] = await events();
    expect(event).toMatchObject({ outcome: 'gave_up:refund_details_unavailable', attempts: 12 });
    expect(event!.processedAt).not.toBeNull();
  });
});

describe('held checkouts: the fraud review decides (D27, T33)', () => {
  const held = () => ({
    kind: 'held_for_review' as const,
    transId: 'H-1',
    profile: null,
    accountNumber: 'XXXX1111',
    accountType: 'Visa',
  });

  it('the decision time counts only between the charge and now; a later signed time corrects it (D64)', async () => {
    await app('2027-04-10T17:00:00Z');
    t.gateway.onCharge = held;
    t.gateway.onProfileRecovery = () => ({ customerProfileId: 'CP-H', paymentProfileId: 'PP-H' });
    expect((await checkout(checkoutBody())).status).toBe(202);
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'approvedReview',
      profile: null,
    });
    t.clock.set(new Date('2027-04-10T19:00:00Z'));
    const approved = (eventDate: string) => ({
      ...notification('payment.fraud.approved', { id: 'H-1' }),
      eventDate,
    });

    // Dated before the charge: not trusted, the time we learned it.
    expect((await send(approved('2027-04-10T16:00:00.000'))).status).toBe(200);
    const stored = async () => (await t.db.select().from(payments))[0]!;
    expect(await stored()).toMatchObject({
      status: 'captured',
      approvedAt: new Date('2027-04-10T19:00:00Z'),
    });
    // Another signed approval between the charge and now: the time moves earlier, nothing else.
    expect((await send(approved('2027-04-10T18:00:00.000'))).status).toBe(200);
    expect((await stored()).approvedAt).toEqual(new Date('2027-04-10T18:00:00Z'));
    expect((await events()).map((x) => x.outcome)).toEqual([
      'checkout_approved',
      'checkout_approval_time_corrected',
    ]);
    expect(await t.db.select().from(payments)).toHaveLength(1);
  });

  it('approved: the membership starts, the card profile is stored, the set-password link is sent', async () => {
    await app();
    t.gateway.onCharge = held;
    t.gateway.onProfileRecovery = () => ({ customerProfileId: 'CP-H', paymentProfileId: 'PP-H' });
    const body = checkoutBody();
    expect((await checkout(body)).status).toBe(202);
    expect((await membershipOf(body.member.email))?.status).toBe('pending_review');

    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'approvedReview',
      profile: null,
    });
    expect((await send(notification('payment.fraud.approved', { id: 'H-1' }))).status).toBe(200);

    const membership = await membershipOf(body.member.email);
    expect(membership?.status).toBe('active');
    const [payment] = await t.db.select().from(payments);
    expect(payment).toMatchObject({ status: 'captured' });
    expect(payment!.approvedAt).not.toBeNull();
    const [member] = await t.db.select().from(members);
    expect(member).toMatchObject({ anetCustomerProfileId: 'CP-H', anetPaymentProfileId: 'PP-H' });
    expect(t.mailer.lastPasswordLink()?.to).toBe(body.member.email);
    expect((await events())[0]).toMatchObject({ outcome: 'checkout_approved' });
    // Entries right away: 0 while held (the checkout's run), April's 25 once approved.
    const runs = await t.pg.query<{ total: number }>(
      `select total from app.entry_runs where member_id = $1 order by computed_at, created_at`,
      [member!.id],
    );
    expect(runs.rows.map((r) => r.total)).toEqual([0, 25]);
  });

  it('refused: the membership ends unpaid (fraud_declined); no email', async () => {
    await app();
    t.gateway.onCharge = held;
    const body = checkoutBody();
    await checkout(body);
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'declined',
      profile: null,
    });
    await send(notification('payment.fraud.declined', { id: 'H-1' }));

    const membership = await membershipOf(body.member.email);
    expect(membership).toMatchObject({ status: 'canceled', endReason: 'fraud_declined' });
    const [payment] = await t.db.select().from(payments);
    expect(payment).toMatchObject({ status: 'declined', approvedAt: null });
    expect(t.mailer.passwordLinks).toHaveLength(0);
  });

  it('a decision Authorize.Net does not show yet waits for a retry', async () => {
    await app();
    t.gateway.onCharge = held;
    await checkout(checkoutBody());
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'FDSPendingReview',
      profile: null,
    });
    await send(notification('payment.fraud.approved', { id: 'H-1' }));
    expect((await events())[0]).toMatchObject({ processedAt: null, error: 'review_not_final' });
  });

  it('a decision that never arrives as a webhook is picked up by the hourly sweep', async () => {
    await app();
    t.gateway.onCharge = held;
    const body = checkoutBody();
    await checkout(body);
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'approvedReview',
      profile: null,
    });
    t.clock.advance(2 * 60 * 60 * 1000);
    const res = await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(await res.json()).toMatchObject({ held: { checked: 1, settled: 1 } });
    expect((await membershipOf(body.member.email))?.status).toBe('active');
    expect(t.mailer.lastPasswordLink()?.to).toBe(body.member.email);
  });

  it('approved after the membership was ended meanwhile: the payment counts, a person decides (ALERT)', async () => {
    await app();
    t.gateway.onCharge = held;
    const body = checkoutBody();
    await checkout(body);
    const ms = await membershipOf(body.member.email);
    const now = t.clock.now();
    await t.db
      .update(memberships)
      .set({ status: 'terminated', endedAt: now, endKnownAt: now, endReason: 'terminated' })
      .where(eq(memberships.id, ms!.id));
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'H-1',
      status: 'approvedReview',
      profile: null,
    });
    await send(notification('payment.fraud.approved', { id: 'H-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'alert_approved_needs_review' });
    const [payment] = await t.db.select().from(payments);
    expect(payment).toMatchObject({ status: 'captured' });
    expect(t.mailer.passwordLinks).toHaveLength(0);
  });
});

describe('a checkout whose answer was lost (D35)', () => {
  it('is finished from the webhook once the request that charged has let go', async () => {
    await app();
    t.gateway.onCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    const body = checkoutBody();
    expect((await checkout(body)).status).toBe(503);
    const [attempt] = (
      await t.pg.query<{ invoice_number: string; state: string }>(
        `select invoice_number, state from app.checkout_attempts`,
      )
    ).rows;
    expect(attempt?.state).toBe('charging');
    t.gateway.ledger.push({
      invoiceNumber: attempt!.invoice_number,
      transId: 'L-1',
      status: 'capturedPendingSettlement',
      profile: { customerProfileId: 'CP-L', paymentProfileId: 'PP-L' },
    });
    const webhook = notification('payment.authcapture.created', {
      id: 'L-1',
      merchantReferenceId: attempt!.invoice_number,
      responseCode: 1,
    });

    // Still inside the charging request's lease: left for a retry.
    await send(webhook);
    expect((await events())[0]).toMatchObject({ processedAt: null, error: 'checkout_open' });

    t.clock.advance(3 * 60 * 1000);
    await t.pg.query(`update app.billing_events set next_attempt_at = now() - interval '1 second'`);
    await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect((await events())[0]).toMatchObject({ outcome: 'checkout_completed' });
    expect((await membershipOf(body.member.email))?.status).toBe('active');
    expect(t.mailer.lastPasswordLink()?.to).toBe(body.member.email);
    expect(t.gateway.charges).toHaveLength(1); // never charged again
  });
});

describe('renewals: a lost answer and a held charge (D46)', () => {
  type Tier = 'explorer' | 'patron' | 'ambassador';
  async function renewingMember(tier: Tier = 'explorer') {
    const joinedAt = ct('2027-04-01', '10:00:00');
    const member = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: `CP${seq}`, anetPaymentProfileId: `PP${seq}` })
      .where(eq(members.id, member.id));
    const price = planVariant((await findTier(t.db, tier))!, 'monthly').priceCents;
    const first = firstPeriod(joinedAt, 'monthly');
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: member.id,
        tierCode: tier,
        billingPeriod: 'monthly',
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
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: `T-${seq++}`,
      kind: 'initial',
      status: 'captured',
      amountCents: price,
      periodStartAt: joinedAt,
      periodEndAt: first.end,
      tierCode: tier,
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    });
    return ms!.id;
  }
  const bill = async () =>
    runBilling({
      db: t.db,
      clock: t.clock,
      gateway: t.gateway,
      policy: await loadBillingPolicy(t.db, t.clock.now()),
    });

  it('a lost renewal answer is resolved from the webhook without waiting for the search', async () => {
    await app('2027-05-01T14:00:00Z');
    const membershipId = await renewingMember();
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    await bill();
    const [attempt] = await t.db.select().from(renewalAttempts);
    expect(attempt?.state).toBe('charging');

    t.clock.advance(3 * 60 * 1000); // the lease has passed; the 10-minute search delay has not
    t.gateway.ledger.push({
      invoiceNumber: attempt!.invoiceNumber,
      transId: 'RN-1',
      status: 'capturedPendingSettlement',
      profile: null,
    });
    await send(
      notification('payment.authcapture.created', {
        id: 'RN-1',
        merchantReferenceId: attempt!.invoiceNumber,
      }),
    );
    expect((await events())[0]).toMatchObject({ outcome: 'renewal_approved' });
    const [after] = await t.db.select().from(renewalAttempts);
    expect(after).toMatchObject({ state: 'approved', anetTransactionId: 'RN-1' });
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({ status: 'active', nextBillingDate: '2027-06-01' });
    expect(t.gateway.profileCharges).toHaveLength(1); // never charged again
  });

  it('a held renewal approved by the fraud review is paid', async () => {
    await app('2027-05-01T14:00:00Z');
    await renewingMember();
    t.gateway.onProfileCharge = () => ({
      kind: 'held_for_review',
      transId: 'RH-1',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    await bill();
    expect((await t.db.select().from(renewalAttempts))[0]?.state).toBe('held');
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: 'RH-1',
      status: 'approvedReview',
      profile: null,
    });
    await send(notification('payment.fraud.approved', { id: 'RH-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'renewal_approved' });
    expect((await t.db.select().from(renewalAttempts))[0]?.state).toBe('approved');
  });

  it('a try the lookup wrongly ended "failed" is revived by the proof, before anything charges that date again', async () => {
    await app('2027-05-01T14:00:00Z');
    const membershipId = await renewingMember();
    t.gateway.onProfileCharge = () => {
      throw new GatewayUnknownOutcomeError('createTransaction', 'timeout');
    };
    await bill();
    // 11 minutes later the invoice search finds nothing (it lags): the try ends "failed". (In
    // the daily run the same pass would take the date over at once; a webhook that comes after
    // that is the "untracked charge" ALERT. Here the webhook lands in between.)
    t.clock.advance(11 * 60 * 1000);
    const [charging] = await t.db.select().from(renewalAttempts);
    await resolveTry({ db: t.db, clock: t.clock, gateway: t.gateway }, charging!.id);
    const [failed] = await t.db.select().from(renewalAttempts);
    expect(failed).toMatchObject({ state: 'failed', errorCode: 'NOT_FOUND' });

    t.gateway.ledger.push({
      invoiceNumber: failed!.invoiceNumber,
      transId: 'RX-1',
      status: 'capturedPendingSettlement',
      profile: null,
    });
    await send(
      notification('payment.authcapture.created', {
        id: 'RX-1',
        merchantReferenceId: failed!.invoiceNumber,
      }),
    );
    expect((await events())[0]).toMatchObject({ outcome: 'renewal_revived_approved' });
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({ status: 'active', nextBillingDate: '2027-06-01' });

    // The next run has nothing to charge for May 1.
    t.clock.advance(60 * 60 * 1000);
    await bill();
    expect(t.gateway.profileCharges).toHaveLength(1);
  });
});

describe('voids (03 §2: a voided paid renewal is a failed charge)', () => {
  type Tier = 'explorer' | 'patron' | 'ambassador';
  const bill = async () =>
    runBilling({
      db: t.db,
      clock: t.clock,
      gateway: t.gateway,
      policy: await loadBillingPolicy(t.db, t.clock.now()),
    });

  /** Authorize.Net shows the transaction as voided (the handler confirms every void). */
  function voidedInGateway(transId: string) {
    const found = t.gateway.ledger.find((x) => x.transId === transId);
    if (found) found.status = 'voided';
    else t.gateway.ledger.push({ invoiceNumber: '', transId, status: 'voided', profile: null });
  }

  /** A monthly member whose May 1 renewal (transaction RV-1) was charged and recorded. */
  async function paidRenewal(tier: Tier = 'explorer') {
    const joinedAt = ct('2027-04-01', '10:00:00');
    const member = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: `CP${seq}`, anetPaymentProfileId: `PP${seq}` })
      .where(eq(members.id, member.id));
    const price = planVariant((await findTier(t.db, tier))!, 'monthly').priceCents;
    const first = firstPeriod(joinedAt, 'monthly');
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: member.id,
        tierCode: tier,
        billingPeriod: 'monthly',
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
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: `T-${seq++}`,
      kind: 'initial',
      status: 'captured',
      amountCents: price,
      periodStartAt: joinedAt,
      periodEndAt: first.end,
      tierCode: tier,
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    });
    t.gateway.onProfileCharge = () => t.gateway.approve({ transId: 'RV-1', profile: null });
    await bill();
    const [after] = await t.db.select().from(memberships).where(eq(memberships.id, ms!.id));
    expect(after).toMatchObject({ nextBillingDate: '2027-06-01', billingCyclesPaid: 2 });
    return { membershipId: ms!.id };
  }

  it('a voided renewal: past due on its due date, one cycle less, fix window and day-3 retry from the day we learned it', async () => {
    await app('2027-05-01T14:00:00Z');
    const { membershipId } = await paidRenewal();
    t.clock.set(ct('2027-05-02', '09:00:00')); // learned the next day
    voidedInGateway('RV-1');
    await send({ ...notification('payment.void.created', { id: 'RV-1' }), eventDate: undefined });
    expect((await events())[0]).toMatchObject({ outcome: 'void_past_due' });

    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({
      status: 'past_due',
      pastDueDate: '2027-05-01',
      nextBillingDate: '2027-05-01',
      billingCyclesPaid: 1,
    });
    const [attempt] = await t.db.select().from(renewalAttempts);
    expect(attempt).toMatchObject({ state: 'declined', errorCode: 'VOIDED' });
    const [renewal] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, 'RV-1'));
    expect(renewal).toMatchObject({ status: 'voided' });
    expect(await fixWindowStart(t.db, membershipId, '2027-05-01')).toBe('2027-05-02');

    // Day 3 counts from May 2: no retry on May 4, the retry on May 5.
    t.gateway.onProfileCharge = () => t.gateway.approve({ transId: 'RV-2', profile: null });
    t.clock.set(ct('2027-05-04', '09:00:00'));
    await bill();
    expect(t.gateway.profileCharges).toHaveLength(1);
    t.clock.set(ct('2027-05-05', '09:00:00'));
    await bill();
    expect(t.gateway.profileCharges).toHaveLength(2);
    const [fixed] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(fixed).toMatchObject({
      status: 'active',
      nextBillingDate: '2027-06-01',
      billingCyclesPaid: 2,
    });
  });

  it('a voided renewal on a membership that has moved on is left to a person (ALERT)', async () => {
    await app('2027-05-01T14:00:00Z');
    const { membershipId } = await paidRenewal();
    const now = t.clock.now();
    await t.db
      .update(memberships)
      .set({ status: 'terminated', endedAt: now, endKnownAt: now, endReason: 'terminated' })
      .where(eq(memberships.id, membershipId));
    voidedInGateway('RV-1');
    await send(notification('payment.void.created', { id: 'RV-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'alert_void_needs_review' });
    const [renewal] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, 'RV-1'));
    expect(renewal).toMatchObject({ status: 'voided' });
  });

  it('a voided first payment ends the membership at once, so the card is never charged again', async () => {
    await app();
    const body = checkoutBody();
    expect((await checkout(body)).status).toBe(201);
    const [charge] = await t.db.select().from(payments);
    voidedInGateway(charge!.anetTransactionId!);
    await send(notification('payment.void.created', { id: charge!.anetTransactionId }));
    expect((await events())[0]).toMatchObject({ outcome: 'void_membership_ended' });
    expect(await membershipOf(body.member.email)).toMatchObject({
      status: 'terminated',
      endReason: 'terminated',
    });
    const [voided] = await t.db.select().from(payments);
    expect(voided).toMatchObject({ status: 'voided' });
    expect(voided!.voidedAt).not.toBeNull();
  });

  it('a voided held first payment is the fraud review refusing it', async () => {
    await app();
    t.gateway.onCharge = () => ({
      kind: 'held_for_review',
      transId: 'HV-1',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    const body = checkoutBody();
    await checkout(body);
    t.gateway.ledger.push({ invoiceNumber: 'x', transId: 'HV-1', status: 'voided', profile: null });
    await send(notification('payment.void.created', { id: 'HV-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'checkout_declined' });
    expect(await membershipOf(body.member.email)).toMatchObject({
      status: 'canceled',
      endReason: 'fraud_declined',
    });
  });

  it('a voided refund gives the entries back', async () => {
    await app();
    await checkout(checkoutBody());
    const [charge] = await t.db.select().from(payments);
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'RF-1',
      status: 'refundPendingSettlement',
      profile: null,
      refTransId: charge!.anetTransactionId,
      amountCents: 2500,
    });
    await send(notification('payment.refund.created', { id: 'RF-1' }));
    voidedInGateway('RF-1');
    await send(notification('payment.void.created', { id: 'RF-1' }));
    const [refund] = await t.db.select().from(payments).where(eq(payments.kind, 'refund'));
    expect(refund).toMatchObject({ status: 'voided' });
    const totals = await t.pg.query<{ total: number }>(
      `select total from app.entry_runs order by computed_at, created_at`,
    );
    expect(totals.rows.map((r) => r.total)).toEqual([25, 0, 25]);
  });

  it('a void notice Authorize.Net does not confirm changes nothing (it would free a due date)', async () => {
    await app('2027-05-01T14:00:00Z');
    const { membershipId } = await paidRenewal();
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'RV-1',
      status: 'capturedPendingSettlement',
      profile: null,
    });
    await send(notification('payment.void.created', { id: 'RV-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'void_not_confirmed' });
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({ status: 'active', nextBillingDate: '2027-06-01' });
    expect((await t.db.select().from(renewalAttempts))[0]?.state).toBe('approved');
  });

  it('a voided held renewal is the fraud review refusing it: declined, the member can fix it', async () => {
    await app('2027-05-01T14:00:00Z');
    await paidRenewal();
    // A second member whose renewal is held.
    t.gateway.onProfileCharge = () => ({
      kind: 'held_for_review',
      transId: 'RHV-1',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    const member = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: 'CP-HV', anetPaymentProfileId: 'PP-HV' })
      .where(eq(members.id, member.id));
    const joinedAt = ct('2027-04-01', '10:00:00');
    const first = firstPeriod(joinedAt, 'monthly');
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: member.id,
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        status: 'active',
        priceCents: 1000,
        currentPeriodStartAt: joinedAt,
        currentPeriodEndAt: first.end,
        startedAt: joinedAt,
        billingOwner: 'backend',
        billingAnchorDate: ctDate(joinedAt),
        billingCyclesPaid: 1,
        nextBillingDate: first.nextBillingDate,
      })
      .returning({ id: memberships.id });
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: 'T-HV',
      kind: 'initial',
      status: 'captured',
      amountCents: 1000,
      periodStartAt: joinedAt,
      periodEndAt: first.end,
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    });
    await bill();
    voidedInGateway('RHV-1');
    await send(notification('payment.void.created', { id: 'RHV-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'renewal_declined' });
    const [held] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, 'RHV-1'));
    expect(held).toMatchObject({ status: 'declined', voidedAt: null });
  });

  it('a voided first payment while past due: the membership ends cleanly (no past-due date left)', async () => {
    await app('2027-05-01T14:00:00Z');
    const { membershipId } = await paidRenewal();
    // Make the member past due: the May renewal is voided first, then the first payment.
    voidedInGateway('RV-1');
    await send(notification('payment.void.created', { id: 'RV-1' }));
    const [initial] = await t.db.select().from(payments).where(eq(payments.kind, 'initial'));
    voidedInGateway(initial!.anetTransactionId!);
    await send(notification('payment.void.created', { id: initial!.anetTransactionId }));
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({ status: 'terminated', pastDueDate: null, endReason: 'terminated' });
  });
});

describe('charges and events that are not ours', () => {
  /** Lets the stored retries run now, as if the backoff had passed after N tries. */
  async function retryAfter(attempts: number) {
    await t.pg.query(
      `update app.billing_events set attempts = $1, next_attempt_at = now() - interval '1 second'
       where processed_at is null`,
      [attempts],
    );
    await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
  }

  it('a charge no code of ours made: waits for our record a few tries, then an ALERT', async () => {
    await app();
    t.gateway.ledger.push({
      invoiceNumber: 'OTHER-1',
      transId: 'X-1',
      status: 'settledSuccessfully',
      profile: null,
    });
    await send(notification('payment.authcapture.created', { id: 'X-1' }));
    expect((await events())[0]).toMatchObject({ processedAt: null, error: 'charge_not_recorded' });
    await retryAfter(3);
    expect((await events())[0]).toMatchObject({ outcome: 'alert_untracked_charge' });

    await send(notification('customer.subscription.created', { id: 'SUB-9' }));
    expect((await events()).map((e) => e.outcome).sort()).toEqual([
      'alert_legacy_subscription',
      'alert_untracked_charge',
    ]);
  });

  it('a finished checkout and another charge on its invoice: never dropped silently (ALERT)', async () => {
    await app();
    await checkout(checkoutBody());
    const [attempt] = (
      await t.pg.query<{ invoice_number: string }>(
        `select invoice_number from app.checkout_attempts`,
      )
    ).rows;
    t.gateway.ledger.push({
      invoiceNumber: attempt!.invoice_number,
      transId: 'DUP-1',
      status: 'capturedPendingSettlement',
      profile: null,
    });
    await send(
      notification('payment.authcapture.created', {
        id: 'DUP-1',
        merchantReferenceId: attempt!.invoice_number,
      }),
    );
    await retryAfter(3);
    expect((await events())[0]).toMatchObject({ outcome: 'alert_untracked_charge' });
  });

  it('a refund Authorize.Net declined is not recorded', async () => {
    await app();
    await checkout(checkoutBody());
    const [charge] = await t.db.select().from(payments);
    t.gateway.ledger.push({
      invoiceNumber: '',
      transId: 'RD-1',
      status: 'declined',
      profile: null,
      refTransId: charge!.anetTransactionId,
      amountCents: 2500,
    });
    await send(notification('payment.refund.created', { id: 'RD-1' }));
    expect((await events())[0]).toMatchObject({ outcome: 'refund_not_completed' });
    expect(await t.db.select().from(payments).where(eq(payments.kind, 'refund'))).toEqual([]);
  });
});

describe('stored-card notices (REQ-SUB-5, D59, D62): never charge, show the card as stored now', () => {
  async function withStoredCard() {
    const m = await insertMember(t.db, t.config);
    await t.db
      .update(members)
      .set({
        anetCustomerProfileId: '500',
        anetPaymentProfileId: '600',
        cardBrand: 'Visa',
        cardLast4: '1111',
      })
      .where(eq(members.id, m.id));
    return m.id;
  }
  const card = async (memberId: string) => {
    const [row] = await t.db
      .select({ brand: members.cardBrand, last4: members.cardLast4 })
      .from(members)
      .where(eq(members.id, memberId));
    return row;
  };
  // Authorize.Net's sample payloads send the customer profile id as a NUMBER.
  const profileNotice = (type: string, id = 'N-card') =>
    notification(
      `customer.paymentProfile.${type}`,
      { customerProfileId: 500, entityName: 'customerPaymentProfile', id: '600' },
      id,
    );
  /** The hourly job, once the 5-minute wait of a first retry is over (database clock). */
  async function hourlyJob() {
    await t.pg.query("update app.billing_events set next_attempt_at = now() - interval '1 second'");
    const res = await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(res.status).toBe(200);
  }
  const byId = async () => new Map((await events()).map((e) => [e.externalId, e]));

  it('updated: read on the first retry (no stale card), shown as stored; a repeat changes nothing', async () => {
    await app();
    const memberId = await withStoredCard();
    t.gateway.storedCard = { accountNumber: 'XXXX0015', accountType: 'MasterCard' };
    expect((await send(profileNotice('updated'))).status).toBe(200);
    expect((await send(profileNotice('updated'))).status).toBe(200);
    expect(t.gateway.paymentProfileReads).toEqual([]); // not read at once
    await hourlyJob();
    expect(await card(memberId)).toEqual({ brand: 'MasterCard', last4: '0015' });
    expect((await events()).map((e) => e.outcome)).toEqual(['card_refreshed']);
    expect(t.gateway.paymentProfileReads).toEqual([
      { customerProfileId: '500', paymentProfileId: '600' },
    ]);
    expect(t.gateway.profileCharges).toEqual([]);
  });

  it('a card that is not ours is ignored at once; a failed read waits for the next retry', async () => {
    await app();
    await withStoredCard();
    await send(
      notification(
        'customer.paymentProfile.updated',
        { customerProfileId: 999, id: '999' },
        'N-other',
      ),
    );
    t.gateway.onGetPaymentProfile = () => {
      throw new GatewayUnknownOutcomeError('getCustomerPaymentProfile', 'timeout');
    };
    await send(profileNotice('updated', 'N-later'));
    await hourlyJob();
    const events = await byId();
    expect(events.get('N-other')).toMatchObject({ outcome: 'ignored_unknown_profile' });
    expect(events.get('N-later')).toMatchObject({ processedAt: null });
  });

  it('updated, but the profile is gone by the time we read it: treated as deleted', async () => {
    await app();
    const memberId = await withStoredCard();
    t.gateway.onGetPaymentProfile = () => null;
    await send(profileNotice('updated'));
    await hourlyJob();
    expect(await card(memberId)).toEqual({ brand: null, last4: null });
    expect((await events())[0]).toMatchObject({ outcome: 'alert_card_deleted' });
  });

  it('a deleted card or customer profile: the card shown is cleared at once (ALERT), nothing charged', async () => {
    await app();
    const memberId = await withStoredCard();
    await send(profileNotice('deleted'));
    expect(await card(memberId)).toEqual({ brand: null, last4: null });
    expect((await events())[0]).toMatchObject({ outcome: 'alert_card_deleted' });

    await t.db
      .update(members)
      .set({ cardBrand: 'Visa', cardLast4: '1111' })
      .where(eq(members.id, memberId));
    await send(notification('customer.deleted', { entityName: 'customerProfile', id: '500' }));
    expect(await card(memberId)).toEqual({ brand: null, last4: null });
    expect(t.gateway.profileCharges).toEqual([]);
  });
});

describe('held renewal: the signed approval time is kept (audit 2026-10-19, D64)', () => {
  const HELD = 'HELD-JUNE-30';
  /** Patron monthly from May 30; the Jun 30 renewal is held for review. */
  async function heldJuneRenewal() {
    await app(ct('2027-05-30', '10:00:00').toISOString());
    const res = await checkout(checkoutBody());
    expect(res.status).toBe(201);
    t.clock.set(ct('2027-06-30', '10:00:00'));
    t.gateway.onProfileCharge = () => ({
      kind: 'held_for_review',
      transId: HELD,
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    await runBilling({ db: t.db, clock: t.clock, gateway: t.gateway });
    const [attempt] = await t.db.select().from(renewalAttempts);
    expect(attempt?.state).toBe('held');
  }
  const approve = () =>
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: HELD,
      status: 'approvedReview',
      profile: null,
    });
  const approval = (eventDate: Date, id?: string) => ({
    ...notification('payment.fraud.approved', { id: HELD }, id),
    eventDate: eventDate.toISOString(),
  });
  const heldPayment = async () =>
    (await t.db.select().from(payments)).find((p) => p.anetTransactionId === HELD)!;
  /** The member's entries at the close, from the stored payments (engine defaults). */
  async function entriesAtClose() {
    const [m] = await t.db.select().from(members);
    const billing = await loadBillingFacts(t.db, m!.id);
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
      asOf: CLOSE,
    }).total;
  }

  it('approved Jul 7 20:00 CT, delivered Jul 8 10:00 CT (after the close): June still counts, 50', async () => {
    await heldJuneRenewal();
    approve();
    t.clock.set(ct('2027-07-08', '10:00:00'));
    expect((await send(approval(ct('2027-07-07', '20:00:00')))).status).toBe(200);
    expect((await heldPayment()).approvedAt).toEqual(new Date('2027-07-08T01:00:00Z'));
    expect(await entriesAtClose()).toBe(50);
    expect(t.gateway.profileCharges).toHaveLength(1); // never charged again
  });

  it('really approved after the close (Jul 8 08:00 CT): June does not count, 25', async () => {
    await heldJuneRenewal();
    approve();
    t.clock.set(ct('2027-07-08', '10:00:00'));
    await send(approval(ct('2027-07-08', '08:00:00')));
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-08', '08:00:00'));
    expect(await entriesAtClose()).toBe(25);
  });

  it('the daily run approves first (no decision time); the signed time arriving later corrects it, earlier only', async () => {
    await heldJuneRenewal();
    approve();
    t.clock.set(ct('2027-07-08', '09:00:00')); // the daily run's lookup, after the close
    await runBilling({ db: t.db, clock: t.clock, gateway: t.gateway });
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-08', '09:00:00'));
    expect(await entriesAtClose()).toBe(25);

    t.clock.set(ct('2027-07-08', '10:00:00'));
    // A notice dated AFTER what we have changes nothing (never later).
    await send(approval(ct('2027-07-08', '09:30:00'), 'N-later'));
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-08', '09:00:00'));
    // The real decision time, earlier: corrected; a duplicate of it changes nothing more.
    await send(approval(ct('2027-07-07', '20:00:00'), 'N-real'));
    await send(approval(ct('2027-07-07', '20:00:00'), 'N-real'));
    await send(approval(ct('2027-07-07', '20:00:00'), 'N-again'));
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-07', '20:00:00'));
    expect(await entriesAtClose()).toBe(50);
    expect(
      (await t.db.select().from(payments)).filter((p) => p.anetTransactionId === HELD),
    ).toHaveLength(1);
    const outcomes = (await events()).map((e) => e.outcome).sort();
    expect(outcomes).toEqual([
      'renewal_already_approved',
      'renewal_already_approved',
      'renewal_approval_time_corrected',
    ]);
    expect(t.gateway.profileCharges).toHaveLength(1);
  });

  it('notice while the review is still open: retried later by the hourly job with its own signed time', async () => {
    await heldJuneRenewal();
    t.gateway.ledger.push({
      invoiceNumber: 'x',
      transId: HELD,
      status: 'FDSPendingReview',
      profile: null,
    });
    t.clock.set(ct('2027-07-07', '21:00:00'));
    await send(approval(ct('2027-07-07', '20:00:00')));
    expect((await heldPayment()).status).toBe('held_for_review');
    // Authorize.Net finishes; the stored notice is retried after the close.
    t.gateway.ledger = t.gateway.ledger.map((e) =>
      e.transId === HELD ? { ...e, status: 'approvedReview' } : e,
    );
    t.clock.set(ct('2027-07-08', '11:00:00'));
    await t.pg.query(`update app.billing_events set next_attempt_at = now() - interval '1 second'`);
    const cron = await t.app.request('/v1/cron/billing-events', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(cron.status).toBe(200);
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-07', '20:00:00'));
    expect(await entriesAtClose()).toBe(50);
  });

  it('a decision time in the future is not trusted: the time we learned it is used', async () => {
    await heldJuneRenewal();
    approve();
    t.clock.set(ct('2027-07-02', '10:00:00'));
    await send(approval(ct('2027-07-09', '10:00:00')));
    expect((await heldPayment()).approvedAt).toEqual(ct('2027-07-02', '10:00:00'));
  });
});
