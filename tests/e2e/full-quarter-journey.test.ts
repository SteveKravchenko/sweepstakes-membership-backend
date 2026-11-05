/**
 * M4.5 full-quarter journey: the automated companion of the "full end-to-end sandbox test".
 *
 * One whole sweepstakes quarter (Jan–Jul 2027) through:
 * - the real HTTP routes: the waitlist, checkout, set password from the emailed link, login,
 *   renewal off, plan change, card update, and signed Authorize.Net refund webhooks;
 * - the real cron routes, day by day from Apr 1 to Jul 8 at the times vercel.json gives them
 *   (UTC): entries-nightly 06:30, reconcile 12:00, entries :05, billing-events :10, billing
 *   14:00, emails every 5 minutes (here: after the billing run, and after each member action);
 * - the admin domain functions (billing-error mark, July 1 list preview + store, privacy
 *   deletion, NSC export), which the admin page calls (its login and forms have their own tests).
 * In-memory PGlite, a fake clock, the fake Authorize.Net (it keeps a ledger, settles once a day
 * and lists transactions for the nightly reconciliation like the real one) and the in-memory
 * mailer. Synthetic people only.
 *
 * Proves, as of the close (Jul 8, 2027 00:00 CT, after the July 1 upload):
 * 1. every member's total and VIP state equal docs/03-entry-rules.md §5 (numbers hard-coded,
 *    never computed with the engine);
 * 2. nothing is charged twice: one approved charge per membership and due date, the retry, fix
 *    and end of the 7-day window behave, the Jul 1 renewals don't touch this quarter's totals;
 * 3. the NSC file made on Jul 8 holds exactly the members with entries, with their totals, the
 *    internal report lists everyone with a reason, and making it again gives the same bytes;
 * 4. the nightly reconciliation finds nothing to alert about;
 * 5. the emails: one receipt per approved charge, a set-password link to every new member.
 *
 * Scenarios: J1 T1 · J2 T2 · J3 T5 · J4 T19 · J5 T34 · J6 T66/T19b · J7 T65 · J8 T11 · J9 T36 ·
 * J10 T36 (billing error) · J11 T41 · J12 T41 (unsubscribe date) · J13 T14 · J14 T22/T50 ·
 * J15 T49 · J16 T32.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  billingEvents,
  members,
  memberships,
  payments,
  reconciliationRuns,
  renewalAttempts,
  sweepstakes,
} from '../../src/db/schema';
import { adminMarkBillingError } from '../../src/domain/admin/actions';
import { eraseMember } from '../../src/domain/admin/privacy';
import { latestRun } from '../../src/domain/entries/ledger';
import { createNscExport, NSC_COLUMNS, REPORT_COLUMNS } from '../../src/domain/export/nsc';
import {
  previewSubscriberList,
  storeSubscriberList,
  waitlistRecord,
  type SubscriberListPreview,
} from '../../src/domain/waitlist';
import { addDays, ctDate } from '../../src/lib/time';
import { BROWSER_HEADERS, createTestApp, postJson, type TestApp } from '../helpers/app';
import { ct } from '../helpers/entries';

// ---------------------------------------------------------------------------
// The people (synthetic) and what docs/03 §5 says they end with
// ---------------------------------------------------------------------------

type Tier = 'explorer' | 'patron' | 'ambassador';
type Period = 'monthly' | 'annual';

interface Journey {
  key: string;
  /** The docs/03 §5 scenario the expected total comes from. */
  rule: string;
  tier: Tier;
  period: Period;
  /** Website sign-ups (POST /v1/waitlist), CT date + time. */
  waitlist: [string, string][];
  /** Sets the password from the emailed link right after checkout (= email confirmed, D40). */
  verifies: boolean;
  /** On the July 1 list: `null` = subscribed; a CT date-time = listed as unsubscribed then. */
  list?: { unsubscribed: string | null };
  /** Declined tries per due date before one is approved (the fake Authorize.Net's script). */
  declines?: Record<string, number>;
  /** docs/03 §5, as of the close. */
  expected: number;
  status: 'final' | 'ineligible';
  /** The VIP state the rules give (null = not asserted). */
  vip: 'none' | 'kept' | 'lost' | null;
  /** Months that must carry a doubled (early_bird) line. */
  earlyBirdMonths: string[];
  /** Approved charges: due date (the checkout's: its CT date) → cents. Jul 1 = next quarter. */
  charges: Record<string, number>;
}

const MONTHLY_DUES = ['2027-04-01', '2027-05-01', '2027-06-01', '2027-07-01'];
const dues = (cents: number | number[], dates = MONTHLY_DUES): Record<string, number> =>
  Object.fromEntries(
    dates.map((d, i) => [d, Array.isArray(cents) ? cents[i]! : cents] as [string, number]),
  );

const JOURNEYS: Journey[] = [
  {
    key: 'J1',
    rule: 'T1',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 30,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J2',
    rule: 'T2',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [['2027-02-10', '12:00:00']],
    verifies: true,
    list: { unsubscribed: null },
    expected: 60,
    status: 'final',
    vip: 'kept',
    earlyBirdMonths: ['2027-04', '2027-05', '2027-06'],
    charges: dues(1000),
  },
  {
    key: 'J3',
    rule: 'T5',
    tier: 'ambassador',
    period: 'annual',
    waitlist: [['2027-03-15', '12:00:00']],
    verifies: true,
    list: { unsubscribed: null },
    expected: 350,
    status: 'final',
    vip: 'kept',
    earlyBirdMonths: ['2027-04', '2027-05', '2027-06'],
    charges: { '2027-04-01': 50000 },
  },
  {
    key: 'J4',
    rule: 'T19',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    declines: { '2027-05-01': 1 },
    expected: 30,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J5',
    rule: 'T34',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    declines: { '2027-06-01': 2 },
    expected: 30,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J6',
    rule: 'T66',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    declines: { '2027-06-01': 99 },
    expected: 20,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000, ['2027-04-01', '2027-05-01']),
  },
  {
    key: 'J7',
    rule: 'T65',
    tier: 'patron',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 50,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(2500, ['2027-04-01', '2027-05-01']),
  },
  {
    key: 'J8',
    rule: 'T11',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 60,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues([1000, 2500, 2500, 2500]),
  },
  {
    key: 'J9',
    rule: 'T36',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 20,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J10',
    rule: 'T36 billing error',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 30,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J11',
    rule: 'T41',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [['2027-02-12', '12:00:00']],
    verifies: true,
    expected: 60,
    status: 'final',
    vip: 'lost',
    earlyBirdMonths: ['2027-04', '2027-05', '2027-06'],
    charges: dues(1000),
  },
  {
    key: 'J12',
    rule: 'T41 unsubscribe date',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [['2027-02-14', '12:00:00']],
    verifies: true,
    list: { unsubscribed: '2027-05-12 10:00:00' },
    expected: 50,
    status: 'final',
    vip: 'lost',
    earlyBirdMonths: ['2027-04', '2027-05'],
    charges: dues(1000),
  },
  {
    key: 'J13',
    rule: 'T14',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [
      ['2027-01-20', '12:00:00'],
      ['2027-02-10', '12:05:00'],
    ],
    verifies: true,
    list: { unsubscribed: null },
    expected: 30,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
  {
    key: 'J14',
    rule: 'T22',
    tier: 'explorer',
    period: 'annual',
    waitlist: [],
    verifies: true,
    expected: 0,
    status: 'final',
    vip: 'none',
    earlyBirdMonths: [],
    charges: { '2027-04-01': 10000 },
  },
  {
    key: 'J15',
    rule: 'T49',
    tier: 'patron',
    period: 'monthly',
    waitlist: [],
    verifies: true,
    expected: 0,
    status: 'ineligible',
    vip: null,
    earlyBirdMonths: [],
    charges: dues(2500, ['2027-04-01', '2027-05-01']),
  },
  {
    key: 'J16',
    rule: 'T32',
    tier: 'explorer',
    period: 'monthly',
    waitlist: [['2027-02-20', '12:00:00']],
    verifies: false,
    list: { unsubscribed: null },
    expected: 30,
    status: 'final',
    // Matched but never confirmed by the close: "lost" (03 §3 step 4), nothing doubled.
    vip: 'lost',
    earlyBirdMonths: [],
    charges: dues(1000),
  },
];

const FIRST_NAMES = [
  'Avery',
  'Blake',
  'Casey',
  'Devon',
  'Emery',
  'Finley',
  'Gray',
  'Harper',
  'Indy',
  'Jules',
  'Kendall',
  'Logan',
  'Morgan',
  'Noel',
  'Oakley',
  'Parker',
];

interface Person extends Journey {
  n: number;
  email: string;
  firstName: string;
  phone: string;
  ip: string;
}

const PEOPLE: Person[] = JOURNEYS.map((j, i) => {
  const n = i + 1;
  const two = String(n).padStart(2, '0');
  return {
    ...j,
    n,
    email: `journey.${j.key.toLowerCase()}@example.com`,
    firstName: FIRST_NAMES[i]!,
    phone: `(512) 555-01${two}`,
    ip: `198.51.100.${100 + n}`,
  };
});
const person = (key: string): Person => PEOPLE.find((p) => p.key === key)!;

// ---------------------------------------------------------------------------
// The world: app, fake Authorize.Net with a ledger, crons
// ---------------------------------------------------------------------------

const CRON = 'j'.repeat(40);
/** A throwaway Signature Key in Authorize.Net's format (never a real one). */
const SIGNATURE_KEY = randomBytes(64).toString('hex').toUpperCase();
const PASSWORD = 'journey horse battery staple';
const NONCE_TYPE = 'COMMON.ACCEPT.INAPP.PAYMENT';

let t: TestApp;
let q2Id = '';
const ids = new Map<string, { memberId: string; membershipId: string }>();
const profileOwner = new Map<string, string>();
const settledAt = new Map<string, Date>();
const triesPerDue = new Map<string, number>();
/** Every renewal/retry/fix call the fake Authorize.Net received. */
const profileCalls: { key: string; due: string; at: Date; cents: number; approved: boolean }[] = [];
const cronFailures: string[] = [];
/** Every error the code logged: ALERTs and the rest (e.g. a failed entry recompute). */
const errorLines: string[] = [];
let listPreview: SubscriberListPreview | null = null;
let exportFirst: Awaited<ReturnType<typeof createNscExport>> | null = null;
let exportAgain: Awaited<ReturnType<typeof createNscExport>> | null = null;

const idsOf = (key: string) => ids.get(key)!;

async function cron(path: string): Promise<void> {
  const res = await t.app.request(`/v1/cron/${path}`, {
    headers: { Authorization: `Bearer ${CRON}` },
  });
  const text = await res.text();
  // A 200 can still carry a problem: a failed billing step, entry job or email, or an alert.
  const body = (res.status === 200 ? JSON.parse(text) : {}) as {
    ok?: boolean;
    summary?: { errors?: number };
    entries?: { failed?: number; remaining?: boolean } | null;
    emails?: { failed?: number; retry?: number; remaining?: boolean } | null;
    report?: { alerts?: number };
  };
  const problem =
    res.status !== 200 ||
    body.ok !== true ||
    (body.summary?.errors ?? 0) > 0 ||
    body.entries === null ||
    (body.entries?.failed ?? 0) > 0 ||
    body.entries?.remaining === true ||
    body.emails === null ||
    (body.emails?.failed ?? 0) > 0 ||
    (body.emails?.retry ?? 0) > 0 ||
    (body.report?.alerts ?? 0) > 0;
  if (problem) {
    cronFailures.push(`${t.clock.now().toISOString()} ${path} → ${res.status} ${text}`);
  }
}

/** Authorize.Net's daily batch: yesterday's charges and refunds settle. */
function settleBatch(): void {
  const now = t.clock.now();
  for (const tx of t.gateway.ledger) {
    if (settledAt.has(tx.transId) || (tx.submittedAt && tx.submittedAt >= now)) continue;
    if (tx.status === 'capturedPendingSettlement') tx.status = 'settledSuccessfully';
    else if (tx.status === 'refundPendingSettlement') tx.status = 'refundSettledSuccessfully';
    settledAt.set(tx.transId, now);
  }
}

function scriptGateway(): void {
  const gw = t.gateway;
  gw.onCharge = (input) => {
    const outcome = gw.approve();
    const key = PEOPLE.find((p) => p.email === input.email.toLowerCase())?.key;
    if (outcome.kind === 'approved' && outcome.profile && key) {
      profileOwner.set(outcome.profile.customerProfileId, key);
    }
    gw.ledger.push({
      invoiceNumber: input.invoiceNumber,
      transId: outcome.kind === 'approved' ? outcome.transId : '',
      status: 'capturedPendingSettlement',
      profile: outcome.kind === 'approved' ? outcome.profile : null,
      amountCents: input.amountCents,
      submittedAt: t.clock.now(),
    });
    return outcome;
  };
  gw.onProfileCharge = (input) => {
    const key = profileOwner.get(input.profile.customerProfileId) ?? '?';
    const due = /renewal (\d{4}-\d{2}-\d{2})$/.exec(input.description)?.[1] ?? '?';
    const tries = (triesPerDue.get(`${key}:${due}`) ?? 0) + 1;
    triesPerDue.set(`${key}:${due}`, tries);
    const declineFirst = PEOPLE.find((p) => p.key === key)?.declines?.[due] ?? 0;
    const outcome = tries <= declineFirst ? gw.decline() : gw.approve({ profile: null });
    const approved = outcome.kind === 'approved';
    profileCalls.push({ key, due, at: t.clock.now(), cents: input.amountCents, approved });
    gw.ledger.push({
      invoiceNumber: input.invoiceNumber,
      transId: outcome.kind === 'approved' || outcome.kind === 'declined' ? outcome.transId! : '',
      status: approved ? 'capturedPendingSettlement' : 'declined',
      profile: input.profile,
      amountCents: input.amountCents,
      submittedAt: t.clock.now(),
    });
    return outcome;
  };
  // Like transaction reporting: everything unsettled, plus the batches settled since `settledFrom`.
  gw.onListTransactions = ({ settledFrom }) =>
    gw.listLedger().filter((x) => {
      const at = settledAt.get(x.transId);
      return !at || at >= settledFrom;
    });
}

// ---------------------------------------------------------------------------
// What the people do
// ---------------------------------------------------------------------------

const withIp = (p: Person) => ({ 'x-real-ip': p.ip });

async function joinWaitlist(p: Person): Promise<void> {
  const res = await postJson(
    t.app,
    '/v1/waitlist',
    { email: p.email, sourcePage: '/join' },
    withIp(p),
  );
  expect(res.status, `${p.key} waitlist`).toBe(202);
}

async function checkout(p: Person): Promise<void> {
  const res = await postJson(
    t.app,
    '/v1/checkout',
    {
      tier: p.tier,
      period: p.period,
      member: {
        email: p.email,
        firstName: p.firstName,
        lastName: 'Journey',
        dob: '1985-06-15',
        phone: p.phone,
        addressLine1: `${p.n} Journey Way`,
        city: 'Austin',
        state: 'TX',
        zip: '78701',
      },
      consents: { version: 'v1', termsRulesRefund: true, ageResidency: true, recurringAuth: true },
      payment: { opaqueData: { dataDescriptor: NONCE_TYPE, dataValue: `journey-nonce-${p.n}` } },
    },
    {
      'Idempotency-Key': `journey-${p.key.toLowerCase()}-${randomBytes(8).toString('hex')}`,
      ...withIp(p),
    },
  );
  expect(res.status, `${p.key} checkout`).toBe(201);
  const [row] = await t.db
    .select({ memberId: members.id, membershipId: memberships.id })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .where(eq(members.emailNormalized, p.email));
  ids.set(p.key, row!);
}

const sessionOf = (res: Response) =>
  /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;

/** Sets the password from the emailed link: that confirms the email (D40). */
async function setPassword(p: Person): Promise<void> {
  const link = t.mailer.passwordLinks.find((l) => l.to === p.email && l.kind === 'set');
  expect(link, `${p.key} set-password link`).toBeDefined();
  const token = new URLSearchParams(new URL(link!.url).hash.slice(1)).get('token');
  const res = await postJson(
    t.app,
    '/v1/auth/password/reset',
    { token, password: PASSWORD },
    withIp(p),
  );
  expect(res.status, `${p.key} set password`).toBe(200);
}

async function login(p: Person): Promise<string> {
  const res = await postJson(
    t.app,
    '/v1/auth/login',
    { email: p.email, password: PASSWORD },
    withIp(p),
  );
  expect(res.status, `${p.key} login`).toBe(200);
  return sessionOf(res);
}

async function memberCall(
  p: Person,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  const cookie = await login(p);
  return t.app.request(path, {
    method,
    headers: { ...BROWSER_HEADERS, ...withIp(p), Cookie: `__Host-vfg_session=${cookie}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

let notificationSeq = 0;
let refundSeq = 0;

/** A signed Authorize.Net notification, as their webhook sends it. */
async function webhook(eventType: string, payload: Record<string, unknown>): Promise<string> {
  const notificationId = `journey-notice-${++notificationSeq}`;
  const body = JSON.stringify({
    notificationId,
    eventType: `net.authorize.${eventType}`,
    eventDate: t.clock.now().toISOString(),
    webhookId: 'journey-webhook',
    payload,
  });
  const signature = createHmac('sha512', SIGNATURE_KEY).update(body).digest('hex').toUpperCase();
  const res = await t.app.request('/v1/webhooks/authorize-net', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ANET-Signature': `sha512=${signature}` },
    body,
  });
  expect(res.status, `webhook ${eventType}`).toBe(200);
  return notificationId;
}

type PaymentRow = typeof payments.$inferSelect;
const CHARGE_KINDS = new Set(['initial', 'recurring', 'recovery']);
const dueOf = (row: PaymentRow) => row.dueDate ?? ctDate(row.periodStartAt!);
const isApproved = (row: PaymentRow) =>
  CHARGE_KINDS.has(row.kind) &&
  (row.status === 'captured' || row.status === 'settled') &&
  row.approvedAt !== null;

async function paymentsOf(key: string): Promise<PaymentRow[]> {
  return t.db
    .select()
    .from(payments)
    .where(eq(payments.membershipId, idsOf(key).membershipId))
    .orderBy(asc(payments.submittedAt));
}

/** Elena refunds a charge in the Merchant Interface; Authorize.Net sends the notice. */
async function refundAtAuthorizeNet(p: Person, due: string): Promise<void> {
  const charge = (await paymentsOf(p.key)).find((r) => isApproved(r) && dueOf(r) === due)!;
  const transId = `6070${String(++refundSeq).padStart(7, '0')}`;
  t.gateway.ledger.push({
    invoiceNumber: '',
    transId,
    status: 'refundPendingSettlement',
    profile: null,
    refTransId: charge.anetTransactionId,
    amountCents: charge.amountCents,
    submittedAt: t.clock.now(),
  });
  const notice = await webhook('payment.refund.created', {
    responseCode: 1,
    entityName: 'transaction',
    id: transId,
    authAmount: charge.amountCents / 100,
  });
  const [event] = await t.db
    .select()
    .from(billingEvents)
    .where(eq(billingEvents.externalId, notice));
  expect(event?.outcome, `${p.key} refund notice`).toBe('refund_recorded');
}

const ACTIONS: Record<string, [string, () => Promise<void>][]> = {
  '2027-04-01': [
    // Enrollment opens: everyone buys in the morning (CT), after the day's billing run.
    ...PEOPLE.map((p): [string, () => Promise<void>] => [
      `10:${String(p.n).padStart(2, '0')}:00`,
      () => checkout(p),
    ]),
    ...PEOPLE.filter((p) => p.verifies).map((p): [string, () => Promise<void>] => [
      `10:${String(30 + p.n).padStart(2, '0')}:00`,
      () => setPassword(p),
    ]),
  ],
  // J8 (T11): Patron from the next billing date (A11).
  '2027-04-20': [
    [
      '12:00:00',
      async () => {
        const res = await memberCall(person('J8'), 'POST', '/v1/me/subscription/change', {
          tier: 'patron',
          period: 'monthly',
        });
        expect(res.status, 'J8 plan change').toBe(200);
        const body = (await res.json()) as {
          subscription: { pendingChange: { tierCode: string; effectiveOn: string } };
        };
        expect(body.subscription.pendingChange).toMatchObject({
          tierCode: 'patron',
          effectiveOn: '2027-05-01',
        });
      },
    ],
  ],
  // J14 (T22): the annual charge refunded (not a billing error).
  '2027-05-03': [['12:00:00', () => refundAtAuthorizeNet(person('J14'), '2027-04-01')]],
  '2027-05-10': [
    // J7 (T65): renewal off, paid through May 31.
    [
      '12:00:00',
      async () => {
        const res = await memberCall(person('J7'), 'POST', '/v1/me/subscription/cancel');
        expect(res.status, 'J7 renewal off').toBe(200);
        const body = (await res.json()) as {
          subscription: { cancelAtPeriodEnd: boolean; nextBillingDate: string | null };
        };
        expect(body.subscription).toMatchObject({ cancelAtPeriodEnd: true, nextBillingDate: null });
      },
    ],
    // J9, J10 (T36): the May charge refunded; the membership continues.
    ['12:30:00', () => refundAtAuthorizeNet(person('J9'), '2027-05-01')],
    ['12:35:00', () => refundAtAuthorizeNet(person('J10'), '2027-05-01')],
  ],
  // J15 (T49): deleted on a privacy request (admin page → eraseMember).
  '2027-05-15': [
    [
      '12:00:00',
      async () => {
        await eraseMember(
          {
            db: t.db,
            clock: t.clock,
            fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
            lookupKey: t.config.LOOKUP_HMAC_KEY,
          },
          'admin:journey',
          idsOf('J15').memberId,
        );
      },
    ],
  ],
  // J10 (T36 variant): the admin marks that refund as our billing error.
  '2027-05-20': [
    [
      '12:00:00',
      async () => {
        const may = (await paymentsOf('J10')).find(
          (r) => isApproved(r) && dueOf(r) === '2027-05-01',
        )!;
        const [refund] = await t.db
          .select()
          .from(payments)
          .where(eq(payments.refersToPaymentId, may.id));
        await adminMarkBillingError(
          { db: t.db, clock: t.clock },
          'admin:journey',
          refund!.id,
          'Charged by mistake (journey test)',
        );
      },
    ],
  ],
  // J5 (T34): after the Jun 1 decline and the Jun 4 retry decline, a new card.
  '2027-06-06': [
    [
      '12:00:00',
      async () => {
        const res = await memberCall(person('J5'), 'PUT', '/v1/me/payment-method', {
          opaqueData: { dataDescriptor: NONCE_TYPE, dataValue: 'journey-nonce-j5-new-card' },
        });
        expect(res.status, 'J5 card update').toBe(200);
        const body = (await res.json()) as {
          fix: string | null;
          subscription: { status: string; nextBillingDate: string | null };
        };
        expect(body.fix, 'J5 fix charge').toBe('paid');
        expect(body.subscription).toMatchObject({
          status: 'active',
          nextBillingDate: '2027-07-01',
        });
      },
    ],
  ],
  // The July 1 subscriber list (after E), previewed then stored (E4).
  '2027-07-01': [
    [
      '12:00:00',
      async () => {
        const rows = PEOPLE.filter((p) => p.list).map((p) =>
          p.list!.unsubscribed
            ? `${p.email},unsubscribed,${p.list!.unsubscribed}`
            : `${p.email},subscribed,`,
        );
        const csv = [
          'Email Address,Status,UNSUB_TIME',
          ...rows,
          'waitlist.only@example.com,subscribed,',
        ].join('\n');
        const deps = { db: t.db, clock: t.clock, config: t.config };
        listPreview = await previewSubscriberList(deps, q2Id, csv);
        await storeSubscriberList(deps, {
          sweepstakesId: q2Id,
          csvText: csv,
          uploadedBy: 'admin:journey',
          previewSha256: listPreview.sha256,
        });
      },
    ],
  ],
  // The NSC file, made after the close; then made again.
  '2027-07-08': [
    [
      '10:00:00',
      async () => {
        const deps = {
          db: t.db,
          clock: t.clock,
          lookupKey: t.config.LOOKUP_HMAC_KEY,
          fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
        };
        exportFirst = await createNscExport(deps, q2Id, 'admin:journey');
        t.clock.set(ct('2027-07-08', '10:30:00'));
        exportAgain = await createNscExport(deps, q2Id, 'admin:journey');
      },
    ],
  ],
};

/** Vercel's cron times (vercel.json, UTC). Apr–Jul is CDT, so all fall on the same CT date. */
const DAILY: [string, () => Promise<void>][] = [
  ['06:30', () => cron('entries-nightly')],
  ['07:00', () => Promise.resolve(settleBatch())],
  ['12:00', () => cron('reconcile')],
  ['12:05', () => cron('entries')],
  ['12:10', () => cron('billing-events')],
  ['14:00', () => cron('billing')],
  ['14:05', () => cron('emails')],
];

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errorLines.push(String(line));
  });
  for (const level of ['warn', 'info', 'log'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
  t = await createTestApp({
    now: ct('2027-01-20', '09:00:00').toISOString(),
    env: {
      CRON_SECRET: CRON,
      BILLING_RUN_ENABLED: 'true',
      ANET_SIGNATURE_KEY: SIGNATURE_KEY,
    },
  });
  const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
  q2Id = q2!.id;
  scriptGateway();

  // Jan–Mar: the website sign-ups (single jumps), each followed by the 5-minute email cron.
  const signups = PEOPLE.flatMap((p) => p.waitlist.map(([d, time]) => ({ at: ct(d, time), p })));
  signups.sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const { at, p } of signups) {
    t.clock.set(at);
    await joinWaitlist(p);
    t.clock.set(new Date(at.getTime() + 5 * 60_000));
    await cron('emails');
  }

  // Apr 1 – Jul 8: every day the crons at their times, the people's actions in between.
  for (let day = '2027-04-01'; day <= '2027-07-08'; day = addDays(day, 1)) {
    const events: { at: Date; run: () => Promise<void> }[] = DAILY.map(([utc, run]) => ({
      at: new Date(`${day}T${utc}:00Z`),
      run,
    }));
    const actions = ACTIONS[day] ?? [];
    for (const [time, run] of actions) events.push({ at: ct(day, time), run });
    if (actions.length) {
      // The hourly entries job and the 5-minute email job after the actions.
      events.push({ at: ct(day, '13:05:00'), run: () => cron('entries') });
      events.push({ at: ct(day, '13:10:00'), run: () => cron('emails') });
    }
    events.sort((a, b) => a.at.getTime() - b.at.getTime());
    for (const event of events) {
      t.clock.set(event.at);
      await event.run();
    }
  }
  // The whole quarter takes ~40 s alone here; the limit leaves room for a loaded CI run.
}, 240_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await t?.pg.close();
});

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

async function finalRun(key: string) {
  return (await latestRun(t.db, q2Id, idsOf(key).memberId))!;
}

async function membershipOf(key: string) {
  const [m] = await t.db
    .select()
    .from(memberships)
    .where(eq(memberships.id, idsOf(key).membershipId));
  return m!;
}

/** RFC 4180 reader for the export files (quotes, CRLF). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

type CsvRecord = Partial<Record<string, string>>;

/** The file's rows as records, keyed by one column. */
function keyed(text: string, column: string): Map<string, CsvRecord> {
  const [header, ...rows] = parseCsv(text);
  const out = new Map<string, CsvRecord>();
  for (const r of rows) {
    const record: CsvRecord = {};
    header!.forEach((h, i) => (record[h] = r[i] ?? ''));
    out.set(record[column] ?? '', record);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

describe('M4.5 full-quarter journey: the simulation ran', () => {
  it('every cron call answered 200, every member bought on Apr 1', () => {
    expect(cronFailures).toEqual([]);
    expect([...ids.keys()]).toEqual(PEOPLE.map((p) => p.key));
    // One checkout charge per member (T26: never a second one).
    expect(t.gateway.charges).toHaveLength(PEOPLE.length);
  });
});

describe('1. totals as of the close (docs/03 §5)', () => {
  it.each(PEOPLE)('$key ($rule): $expected entries, status $status', async (p) => {
    const { run } = await finalRun(p.key);
    // A final result is computed at or after the close; an ineligible one (J15) doesn't change
    // after the deletion, so its run from May 15 stays the latest (runs are written on changes).
    const since = p.status === 'final' ? ct('2027-07-08') : ct('2027-05-15');
    expect(run.computedAt.getTime()).toBeGreaterThanOrEqual(since.getTime());
    expect({ total: run.total, status: run.status }).toEqual({
      total: p.expected,
      status: p.status,
    });
  });

  it.each(PEOPLE.filter((p) => p.vip !== null))('$key ($rule): VIP $vip', async (p) => {
    const { run, lines } = await finalRun(p.key);
    expect(run.vipState).toBe(p.vip);
    const doubled = lines
      .filter((l) => l.source === 'early_bird')
      .map((l) => l.month!.slice(0, 7))
      .sort();
    expect(doubled).toEqual(p.earlyBirdMonths);
  });

  it('J11 (T41) lost VIP because missing from the list; J12 because of the May 12 date; J16 (T32) never confirmed', async () => {
    expect((await finalRun('J11')).run.vipLostReason).toBe('not_on_list');
    expect((await finalRun('J12')).run.vipLostReason).toBe('not_on_list');
    expect((await finalRun('J16')).run.vipLostReason).toBe('not_verified');
  });

  it('J13 (T14): the January sign-up stays the official first one; Feb 10 added nothing', async () => {
    const record = await waitlistRecord(t, person('J13').email);
    expect(record!.events.map((e) => [e.type, e.occurredAt])).toEqual([
      ['subscribe', ct('2027-01-20', '12:00:00')],
    ]);
  });

  it('no line for July: the Jul 1 renewals belong to the next quarter', async () => {
    for (const p of PEOPLE) {
      const { lines } = await finalRun(p.key);
      const months = lines.map((l) => l.month).filter((m): m is string => m !== null);
      expect(
        months.every((m) => m < '2027-07'),
        p.key,
      ).toBe(true);
    }
  });
});

describe('2. never charge twice', () => {
  it.each(PEOPLE)(
    '$key ($rule): exactly the expected approved charges, one per due date',
    async (p) => {
      const approved = (await paymentsOf(p.key)).filter(isApproved);
      const perDue = new Map<string, PaymentRow[]>();
      for (const row of approved) perDue.set(dueOf(row), [...(perDue.get(dueOf(row)) ?? []), row]);
      for (const [due, rows] of perDue) expect(rows.length, `${p.key} ${due}`).toBe(1);
      expect(
        Object.fromEntries([...perDue].map(([due, rows]) => [due, rows[0]!.amountCents])),
      ).toEqual(p.charges);
    },
  );

  it('Authorize.Net approved at most one renewal per member and due date', () => {
    const approvedPerDue = new Map<string, number>();
    for (const c of profileCalls.filter((x) => x.approved)) {
      const k = `${c.key}:${c.due}`;
      approvedPerDue.set(k, (approvedPerDue.get(k) ?? 0) + 1);
    }
    expect([...approvedPerDue].filter(([, n]) => n > 1)).toEqual([]);
    expect(profileCalls.every((c) => c.key !== '?')).toBe(true);
  });

  it('J4 (T19): May 1 declined, the day-3 retry (May 4) approved once; next charge Jun 1', async () => {
    const calls = profileCalls.filter((c) => c.key === 'J4' && c.due === '2027-05-01');
    expect(calls.map((c) => [ctDate(c.at), c.approved])).toEqual([
      ['2027-05-01', false],
      ['2027-05-04', true],
    ]);
    const tries = await t.db
      .select({ kind: renewalAttempts.kind, state: renewalAttempts.state })
      .from(renewalAttempts)
      .where(eq(renewalAttempts.membershipId, idsOf('J4').membershipId))
      .orderBy(asc(renewalAttempts.createdAt));
    expect(tries.slice(0, 3)).toEqual([
      { kind: 'due', state: 'declined' },
      { kind: 'retry', state: 'approved' },
      { kind: 'due', state: 'approved' }, // Jun 1: the billing day did not move (D43)
    ]);
    const june = profileCalls.find((c) => c.key === 'J4' && c.due === '2027-06-01');
    expect(ctDate(june!.at)).toBe('2027-06-01');
  });

  it('J5 (T34): Jun 1 and its Jun 4 retry declined; the Jun 6 card update made exactly one fix charge', async () => {
    const calls = profileCalls.filter((c) => c.key === 'J5' && c.due === '2027-06-01');
    expect(calls.map((c) => [ctDate(c.at), c.approved])).toEqual([
      ['2027-06-01', false],
      ['2027-06-04', false],
      ['2027-06-06', true],
    ]);
    const june = await t.db
      .select({ kind: renewalAttempts.kind, state: renewalAttempts.state })
      .from(renewalAttempts)
      .where(eq(renewalAttempts.membershipId, idsOf('J5').membershipId))
      .orderBy(asc(renewalAttempts.createdAt));
    expect(june.slice(1, 4)).toEqual([
      { kind: 'due', state: 'declined' },
      { kind: 'retry', state: 'declined' },
      { kind: 'fix', state: 'approved' },
    ]);
    const fix = (await paymentsOf('J5')).filter((r) => isApproved(r) && dueOf(r) === '2027-06-01');
    expect(fix.map((r) => r.kind)).toEqual(['recovery']);
    expect(t.gateway.cardUpdates).toHaveLength(1);
  });

  it('J6 (T66/T19b): Jun 1 + retry declined, never fixed: ended effective Jun 1 on Jun 9, never charged again', async () => {
    const calls = profileCalls.filter((c) => c.key === 'J6');
    expect(calls.map((c) => [c.due, ctDate(c.at), c.approved])).toEqual([
      ['2027-05-01', '2027-05-01', true],
      ['2027-06-01', '2027-06-01', false],
      ['2027-06-01', '2027-06-04', false],
    ]);
    const m = await membershipOf('J6');
    expect(m).toMatchObject({
      status: 'expired',
      endReason: 'not_fixed',
      endedAt: ct('2027-06-01'),
    });
    // Known once the window was over: the Jun 9 billing run (Jun 1 + 7 days, to the end of Jun 8).
    expect(ctDate(m.endKnownAt!)).toBe('2027-06-09');
  });

  it('J7 (T65): renewal off May 10 → no June charge; the membership ended Jun 1', async () => {
    expect(profileCalls.filter((c) => c.key === 'J7').map((c) => c.due)).toEqual(['2027-05-01']);
    expect(await membershipOf('J7')).toMatchObject({
      status: 'expired',
      endReason: 'renewal_off',
      endedAt: ct('2027-06-01'),
    });
  });

  it('J8 (T11): from May 1 the charges are Patron monthly at $25', async () => {
    const plans = (await paymentsOf('J8'))
      .filter(isApproved)
      .map((r) => [dueOf(r), r.tierCode, r.amountCents]);
    expect(plans).toEqual([
      ['2027-04-01', 'explorer', 1000],
      ['2027-05-01', 'patron', 2500],
      ['2027-06-01', 'patron', 2500],
      ['2027-07-01', 'patron', 2500],
    ]);
  });

  it('J9, J10, J14: a refund does not end the membership; J15 (T49): deleted, never charged after May 15', async () => {
    for (const key of ['J9', 'J10', 'J14']) {
      expect((await membershipOf(key)).status, key).toBe('active');
    }
    expect(await membershipOf('J15')).toMatchObject({ status: 'terminated', endReason: 'deleted' });
    expect(profileCalls.filter((c) => c.key === 'J15' && c.at >= ct('2027-05-15'))).toEqual([]);
  });

  it('J10 (T36 variant): the refund carries the billing-error mark; J9 and J14 refunds do not', async () => {
    const refunds = await t.db.select().from(payments).where(eq(payments.kind, 'refund'));
    const owner = new Map([...ids].map(([key, v]) => [v.membershipId, key]));
    expect(
      refunds
        .map((r) => [owner.get(r.membershipId), r.billingErrorAt !== null])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['J10', true],
      ['J14', false],
      ['J9', false],
    ]);
  });
});

describe('3. the NSC file (made Jul 8, after the close)', () => {
  it('has exactly the members with entries (all but J14 and J15), each with the expected total (T50, T49)', () => {
    expect(exportFirst).not.toBeNull();
    const [header] = parseCsv(exportFirst!.csv);
    expect(header).toEqual([...NSC_COLUMNS]);
    const byEmail = keyed(exportFirst!.csv, 'email');
    const expected = PEOPLE.filter((p) => p.expected > 0);
    expect([...byEmail.keys()].sort()).toEqual(expected.map((p) => p.email).sort());
    expect(exportFirst!.rowCount).toBe(expected.length);
    for (const p of expected) {
      const row = byEmail.get(p.email)!;
      expect(
        { total: Number(row.total_entries), earlyBird: row.early_bird, id: row.member_id },
        p.key,
      ).toEqual({
        total: p.expected,
        earlyBird: p.vip === 'kept' ? 'yes' : p.vip === 'lost' ? 'lost' : 'no',
        id: idsOf(p.key).memberId,
      });
    }
    expect(byEmail.has(person('J14').email)).toBe(false);
    expect(byEmail.has(person('J15').email)).toBe(false);
    expect(exportFirst!.csv).not.toContain(idsOf('J15').memberId);
  });

  it('the internal report lists everyone with a reason (J14: no entries, J15: erased)', () => {
    const [header] = parseCsv(exportFirst!.reportCsv);
    expect(header).toEqual([...REPORT_COLUMNS]);
    const rows = keyed(exportFirst!.reportCsv, 'member_id');
    expect(rows.size).toBe(PEOPLE.length);
    for (const p of PEOPLE) {
      const row = rows.get(idsOf(p.key).memberId)!;
      const out =
        p.key === 'J14'
          ? { in: 'no', reason: 'no entries' }
          : p.key === 'J15'
            ? { in: 'no', reason: 'erased' }
            : { in: 'yes', reason: '' };
      expect(
        {
          in: row.in_nsc_file,
          reason: row.reason,
          total: Number(row.total_entries),
          status: row.status,
        },
        p.key,
      ).toEqual({ ...out, total: p.expected, status: p.status });
      expect(row.possible_duplicate, p.key).toBe('');
    }
  });

  it('made again: the identical file (same SHA-256), from the frozen results', () => {
    expect(exportAgain!.sha256).toBe(exportFirst!.sha256);
    expect(exportAgain!.csv).toBe(exportFirst!.csv);
    expect(exportAgain!.sameAsFirst).toBe(true);
    expect(exportFirst!.sameAsFirst).toBeNull();
  });

  it('the July 1 preview warned about the two VIPs who would lose it (J11, J12)', () => {
    // J2, J3, J13, J16 and one waitlist-only subscriber are on it at the end; J12 left May 12.
    expect(listPreview).toMatchObject({ rows: 6, onList: 5, unsubscribedBeforeEnd: 1 });
    expect(listPreview!.vipMissing.map((m) => m.memberId).sort()).toEqual(
      [idsOf('J11').memberId, idsOf('J12').memberId].sort(),
    );
  });
});

describe('4. reconciliation', () => {
  it('ran every day from Apr 1 to Jul 8 and raised no ALERT finding', async () => {
    const runs = await t.db.select().from(reconciliationRuns);
    expect(runs).toHaveLength(99);
    expect(runs.every((r) => r.error === null)).toBe(true);
    const alerts = runs.flatMap((r) =>
      (r.findings as { kind: string; severity: string }[]).filter((f) => f.severity === 'alert'),
    );
    expect(alerts).toEqual([]);
    // The settled charges were brought in line with Authorize.Net's batches.
    const counted = (await t.db.select().from(payments)).filter(isApproved);
    expect(counted.every((r) => r.status === 'settled')).toBe(true);
  });

  it('no ALERT (in particular no double charge) and no other error logged all quarter', () => {
    expect(errorLines.filter((l) => /double/i.test(l))).toEqual([]);
    expect(errorLines.filter((l) => l.includes('ALERT'))).toEqual([]);
    expect(errorLines).toEqual([]);
  });
});

describe('5. emails', () => {
  it('a set-password link went to every new member (D40)', () => {
    for (const p of PEOPLE) {
      expect(
        t.mailer.passwordLinks.some((l) => l.to === p.email && l.kind === 'set'),
        p.key,
      ).toBe(true);
    }
  });

  it('one receipt per approved charge, for every member', async () => {
    for (const p of PEOPLE) {
      const approved = (await paymentsOf(p.key)).filter(isApproved).length;
      expect(t.mailer.ofTemplate('receipt').filter((m) => m.to === p.email).length, p.key).toBe(
        approved,
      );
    }
  });

  it('J4, J5, J6 got one failed-payment email each; J7, J8, J5 the cancellation, plan-change and card emails', () => {
    const to = (template: Parameters<typeof t.mailer.ofTemplate>[0]) =>
      t.mailer
        .ofTemplate(template)
        .map((m) => PEOPLE.find((p) => p.email === m.to)?.key)
        .sort();
    expect(to('payment_failed')).toEqual(['J4', 'J5', 'J6']);
    expect(to('cancellation')).toEqual(['J7']);
    expect(to('plan_changed')).toEqual(['J8']);
    expect(to('card_updated')).toEqual(['J5']);
    // VIP confirmed (REQ-MAIL-5): matched website sign-ups who confirmed the email before E.
    expect(to('vip_confirmed')).toEqual(['J11', 'J12', 'J2', 'J3']);
  });
});
