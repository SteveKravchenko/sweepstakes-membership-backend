/**
 * The member pages (M3.1): GET /v1/me/dashboard, /v1/me/entries, /v1/me/payments and the
 * profile tab GET/PATCH /v1/me/profile. Numbers come from stored facts and the entry ledger,
 * never from the mockup (REQ-DASH-1…4, C4); only the member's own records; the state is
 * checked again on an address change (C7). Synthetic members only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  contentConfig,
  members,
  memberships,
  payments,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { recordChargeback, recordRefund } from '../../src/domain/billing/lifecycle';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  emailLookupHmac,
  markEntriesDirty,
  processEntryJobs,
} from '../../src/domain/entries/ledger';
import { planVariant } from '../../src/domain/plans';
import { FieldCipher } from '../../src/lib/crypto';
import { ctDate } from '../../src/lib/time';
import { ledgerDepsFrom } from '../../src/routes/deps';
import { BROWSER_HEADERS, createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const PASSWORD = 'correct horse battery staple 42';
let template: TestDb;
let t: TestApp;
let ip = 0;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
afterEach(async () => {
  await t?.pg.close();
});

async function app() {
  t = await createTestApp({
    now: ct('2027-04-10', '10:00:00').toISOString(),
    testDb: await cloneTestDb(template),
  });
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

/** Sets the password from the emailed link (confirms the email) and returns the session. */
async function login(email: string): Promise<string> {
  await postJson(t.app, '/v1/auth/password/forgot', { email }, fresh());
  const link = t.mailer.lastPasswordLink()!;
  const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('token')!;
  const res = await postJson(
    t.app,
    '/v1/auth/password/reset',
    { token, password: PASSWORD },
    fresh(),
  );
  expect(res.status).toBe(200);
  return /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
}

/** A Patron monthly member who joined on Apr 10, 2027 (initial payment captured). */
async function patron(seed: { firstName?: string } = {}) {
  const m = await insertMember(t.db, t.config, { firstName: seed.firstName ?? 'Avery' });
  const joinedAt = t.clock.now();
  const price = planVariant((await findTier(t.db, 'patron'))!, 'monthly').priceCents;
  const first = firstPeriod(joinedAt, 'monthly');
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: m.id,
      tierCode: 'patron',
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
  const initialTrans = `T${m.id.slice(0, 12)}`;
  await t.db.insert(payments).values({
    membershipId: ms!.id,
    anetTransactionId: initialTrans,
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
  return { ...m, membershipId: ms!.id, initialTrans, price };
}

/** The May 10 renewal, approved at 04:00 CT. */
async function mayRenewal(p: Awaited<ReturnType<typeof patron>>) {
  await t.db.insert(payments).values({
    membershipId: p.membershipId,
    anetTransactionId: `R${p.id.slice(0, 12)}`,
    kind: 'recurring',
    status: 'captured',
    amountCents: p.price,
    periodStartAt: ct('2027-05-10'),
    periodEndAt: ct('2027-06-10'),
    tierCode: 'patron',
    billingPeriod: 'monthly',
    dueDate: '2027-05-10',
    approvedAt: ct('2027-05-10', '04:00:00'),
    submittedAt: ct('2027-05-10', '04:00:00'),
  });
  await t.db
    .update(memberships)
    .set({ nextBillingDate: '2027-06-10', billingCyclesPaid: 2 })
    .where(eq(memberships.id, p.membershipId));
}

const ledger = () => processEntryJobs(ledgerDepsFrom(t), {});

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

interface Dashboard {
  welcome: {
    firstName: string;
    memberSince: string;
    membership: { tierCode: string } | null;
    vip: boolean;
  };
  thisMonth: {
    month: string;
    entries: number;
    drawingTotal: number;
    drawingStatus: string;
    stillToCome: number;
    monthsAsMember: number;
    totalContributedCents: number;
    totalContributed: string;
  };
  cause: { partnerName: string | null; impactUnit: string | null; impactAmount: number | null };
  drawing: {
    name: string;
    prize: string | null;
    tripUrl: string | null;
    drawDate: string;
    daysUntilDraw: number;
  };
  contributions: { month: string; amountCents: number; amount: string }[];
}
interface Entries {
  status: string;
  total: number;
  months: {
    month: string;
    tierCode: string | null;
    entries: number;
    earlyBird: number;
    earlyBirdKept: boolean;
  }[];
  upcoming: { month: string; entries: number; earlyBird: number }[];
  stillToCome: number;
  removed: { month: string | null; reason: string; entries: number }[];
  vip: { state: string; verified: boolean; message: string | null };
  sweepstakes: { code: string; name: string; drawDate: string; lastDay: string };
}
interface Payment {
  kind: string;
  status: string;
  amount: string;
  tierName: string | null;
  date: string;
}

describe('member pages need a session (REQ-AUTH-2)', () => {
  it('401 without a session, never another member’s data', async () => {
    await app();
    for (const path of [
      '/v1/me/dashboard',
      '/v1/me/entries',
      '/v1/me/payments',
      '/v1/me/profile',
    ]) {
      expect((await call('GET', path, null)).status, path).toBe(401);
    }
    expect((await call('PATCH', '/v1/me/profile', null, { phone: '5125550199' })).status).toBe(401);

    const a = await patron({ firstName: 'Avery' });
    const b = await patron({ firstName: 'Blake' });
    await mayRenewal(a);
    const cookie = await login(b.email);
    const payments = (
      await body<{ payments: Payment[] }>(await call('GET', '/v1/me/payments', cookie))
    ).payments;
    expect(payments).toHaveLength(1); // only Blake's own checkout
    const dash = await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie));
    expect(dash.welcome.firstName).toBe('Blake');
  });
});

describe('GET /v1/me/dashboard (REQ-DASH-1/2/3)', () => {
  it('numbers from the facts: this month, the drawing total, still to come, months, money', async () => {
    await app();
    const p = await patron();
    await mayRenewal(p);
    t.clock.set(ct('2027-05-15', '12:00:00'));
    await ledger();
    const cookie = await login(p.email);

    const res = await call('GET', '/v1/me/dashboard', cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const d = await body<Dashboard>(res);
    expect(d.welcome).toMatchObject({
      firstName: 'Avery',
      membership: { tierCode: 'patron' },
      vip: false,
    });
    expect(d.thisMonth).toEqual({
      month: '2027-05',
      entries: 25,
      drawingTotal: 50,
      drawingStatus: 'provisional',
      stillToCome: 25, // the June renewal, if renewal stays on
      monthsAsMember: 2,
      totalContributedCents: 5000,
      totalContributed: '$50.00',
    });
    expect(d.drawing.prize).toContain('luxury travel');
    expect(d.drawing).toMatchObject({
      tripUrl: '/luxury-catalog',
      drawDate: '2027-07-14',
      daysUntilDraw: 60,
    });
    expect(d.cause).toEqual({
      partnerName: null,
      impactReportUrl: null,
      impactUnit: 'acres protected',
      impactAmount: null,
    });
    expect(d.contributions).toEqual([
      { month: '2027-04', amountCents: 2500, amount: '$25.00' },
      { month: '2027-05', amountCents: 2500, amount: '$25.00' },
    ]);
  });

  it('editable content (REQ-DASH-3): the impact appears once Elena sends the rule (Q11)', async () => {
    await app();
    const p = await patron();
    await t.db
      .update(contentConfig)
      .set({ value: { unit: 'acres protected', cents_per_unit: 500 } })
      .where(eq(contentConfig.key, 'impact_formula'));
    await t.db
      .update(contentConfig)
      .set({
        value: { name: 'Partner Trust (test)', impact_report_url: 'https://example.org/report' },
      })
      .where(eq(contentConfig.key, 'partner'));
    const cookie = await login(p.email);
    const d = await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie));
    expect(d.cause).toEqual({
      partnerName: 'Partner Trust (test)',
      impactReportUrl: 'https://example.org/report',
      impactUnit: 'acres protected',
      impactAmount: 5, // $25.00 / $5.00
    });
  });

  it('before the first run the entries are "not started", never a made-up number', async () => {
    await app();
    const p = await patron();
    const cookie = await login(p.email);
    const d = await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie));
    expect(d.thisMonth).toMatchObject({
      entries: 0,
      drawingTotal: 0,
      drawingStatus: 'not_started',
    });
  });
});

describe('GET /v1/me/entries (REQ-DASH-4)', () => {
  it('month by month from the ledger, still to come, and removed entries with the reason', async () => {
    await app();
    const p = await patron();
    await mayRenewal(p);
    t.clock.set(ct('2027-05-15', '12:00:00'));
    await ledger();
    const cookie = await login(p.email);

    let e = (await body<{ entries: Entries }>(await call('GET', '/v1/me/entries', cookie))).entries;
    expect(e).toMatchObject({ status: 'provisional', total: 50, stillToCome: 25 });
    expect(e.sweepstakes).toMatchObject({
      code: 'q2-2027',
      drawDate: '2027-07-14',
      lastDay: '2027-06-30',
    });
    expect(e.sweepstakes.name.length).toBeGreaterThan(0);
    expect(e.months.map((m) => [m.month, m.tierCode, m.entries, m.earlyBird])).toEqual([
      ['2027-04', 'patron', 25, 0],
      ['2027-05', 'patron', 25, 0],
    ]);
    expect(e.upcoming).toEqual([
      { month: '2027-06', tierCode: 'patron', entries: 25, earlyBird: 0, source: 'renewal' },
    ]);
    expect(e.vip).toMatchObject({ state: 'none', message: null });

    // The April payment is refunded: April goes, with the reason; the payment list shows it.
    await recordRefund(
      { db: t.db, clock: t.clock },
      {
        chargeTransId: p.initialTrans,
        refundTransId: `F${p.id.slice(0, 12)}`,
        amountCents: p.price,
        at: t.clock.now(),
      },
    );
    await ledger();
    e = (await body<{ entries: Entries }>(await call('GET', '/v1/me/entries', cookie))).entries;
    expect(e.total).toBe(25);
    expect(e.months.map((m) => m.month)).toEqual(['2027-05']);
    expect(e.removed).toEqual([
      { month: '2027-04', source: 'monthly', tierCode: 'patron', entries: 25, reason: 'refund' },
    ]);
    const d = await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie));
    expect(d.thisMonth).toMatchObject({ totalContributed: '$25.00', monthsAsMember: 2 });
  });

  it('VIP: doubled months, the "stay through June 30" message; kept doubles after leaving early (D64)', async () => {
    await app();
    const p = await patron();
    await mayRenewal(p);
    const [sub] = await t.db
      .insert(waitlistSubscribers)
      .values({
        emailHmac: emailLookupHmac(t.config.LOOKUP_HMAC_KEY, p.email),
        emailEnc: 'enc',
        firstSubscribedAt: ct('2027-02-15', '12:00:00'),
        status: 'subscribed',
      })
      .returning({ id: waitlistSubscribers.id });
    await t.db.insert(waitlistEvents).values({
      subscriberId: sub!.id,
      type: 'subscribe',
      source: 'website',
      occurredAt: ct('2027-02-15', '12:00:00'),
    });
    t.clock.set(ct('2027-05-15', '12:00:00'));
    const cookie = await login(p.email); // confirms the email
    await markEntriesDirty(t.db, p.id);
    await ledger();

    let e = (await body<{ entries: Entries }>(await call('GET', '/v1/me/entries', cookie))).entries;
    expect(e.total).toBe(100);
    expect(e.months.map((m) => [m.month, m.entries, m.earlyBird])).toEqual([
      ['2027-04', 25, 25],
      ['2027-05', 25, 25],
    ]);
    expect(e.upcoming[0]).toMatchObject({ month: '2027-06', entries: 25, earlyBird: 25 });
    expect(e.vip).toMatchObject({ state: 'pending', verified: true });
    expect(e.vip.message).toContain('June 30, 2027');
    expect((await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie))).welcome.vip).toBe(
      true,
    );

    // Unsubscribes May 20: VIP lost, the doubled April and May stay and say so.
    await t.db.insert(waitlistEvents).values({
      subscriberId: sub!.id,
      type: 'unsubscribe',
      source: 'emailtool_webhook',
      occurredAt: ct('2027-05-20', '09:00:00'),
    });
    t.clock.set(ct('2027-05-21', '12:00:00'));
    await markEntriesDirty(t.db, p.id);
    await ledger();
    e = (await body<{ entries: Entries }>(await call('GET', '/v1/me/entries', cookie))).entries;
    expect(e.total).toBe(100);
    expect(e.months.every((m) => m.earlyBirdKept)).toBe(true);
    expect(e.upcoming[0]).toMatchObject({ month: '2027-06', earlyBird: 0 });
    expect(e.vip).toMatchObject({ state: 'lost' });
    expect(e.vip.message).toContain('unsubscribed');
  });
});

describe('GET /v1/me/payments', () => {
  it('newest first, with plain statuses: completed, declined, a chargeback and its reversal', async () => {
    await app();
    const p = await patron();
    await mayRenewal(p);
    await t.db.insert(payments).values({
      membershipId: p.membershipId,
      anetTransactionId: `D${p.id.slice(0, 12)}`,
      kind: 'recurring',
      status: 'declined',
      amountCents: p.price,
      periodStartAt: ct('2027-06-10'),
      periodEndAt: ct('2027-07-10'),
      tierCode: 'patron',
      billingPeriod: 'monthly',
      dueDate: '2027-06-10',
      submittedAt: ct('2027-06-10', '04:00:00'),
      createdAt: ct('2027-06-10', '04:00:00'),
    });
    t.clock.set(ct('2027-06-12', '12:00:00'));
    await recordChargeback(
      { db: t.db, clock: t.clock },
      {
        chargeTransId: `R${p.id.slice(0, 12)}`,
        at: ct('2027-06-11', '12:00:00'),
        actor: 'admin:test',
      },
    );
    const cookie = await login(p.email);
    const read = async () =>
      (await body<{ payments: Payment[] }>(await call('GET', '/v1/me/payments', cookie))).payments;
    let list = await read();
    expect(list.map((x) => x.date)).toEqual([...list.map((x) => x.date)].sort().reverse());
    expect(list.map((x) => [x.kind, x.status])).toEqual([
      ['chargeback', 'completed'],
      ['recurring', 'declined'],
      ['recurring', 'completed'],
      ['initial', 'completed'],
    ]);
    expect(list.find((x) => x.kind === 'initial')).toMatchObject({
      amount: '$25.00',
      tierName: 'Patron',
    });

    // The chargeback is reversed in our favour: shown as reversed, the money counts again.
    await t.db
      .update(payments)
      .set({ reversedAt: t.clock.now() })
      .where(eq(payments.kind, 'chargeback'));
    list = await read();
    expect(list[0]).toMatchObject({ kind: 'chargeback', status: 'reversed' });
    const d = await body<Dashboard>(await call('GET', '/v1/me/dashboard', cookie));
    expect(d.thisMonth.totalContributed).toBe('$50.00');
  });
});

describe('GET/PATCH /v1/me/profile (K13, C7)', () => {
  interface Profile {
    phone: string;
    address: { addressLine1: string; city: string; state: string; zip: string };
    email: string;
  }
  const getProfile = async (cookie: string) =>
    (
      await body<{ profile: Profile & Record<string, unknown> }>(
        await call('GET', '/v1/me/profile', cookie),
      )
    ).profile;

  it('shows the phone and address, never the date of birth', async () => {
    await app();
    const p = await patron();
    const cookie = await login(p.email);
    const profile = await getProfile(cookie);
    expect(profile).toMatchObject({
      firstName: 'Avery',
      email: p.email,
      emailVerified: true,
      phone: '(512) 555-0100',
      address: { addressLine1: '1 Test St', city: 'Austin', state: 'TX', zip: '78701' },
    });
    expect(JSON.stringify(profile)).not.toMatch(/dob|1985/);
  });

  it('changes the phone (stored encrypted) and the address; the state is checked again', async () => {
    await app();
    const p = await patron();
    const cookie = await login(p.email);

    let res = await call('PATCH', '/v1/me/profile', cookie, { phone: '512.555.0199' });
    expect(res.status).toBe(200);
    expect((await body<{ profile: Profile }>(res)).profile.phone).toBe('(512) 555-0199');
    const [row] = await t.db.select().from(members).where(eq(members.id, p.id));
    expect(row!.phoneEnc).not.toContain('0199');
    expect(
      new FieldCipher(t.config.FIELD_ENCRYPTION_KEYS).decrypt(row!.phoneEnc, 'members.phone'),
    ).toBe('+15125550199');

    const address = { addressLine1: '9 Sample Rd', city: 'Denver', state: 'co', zip: '80202' };
    res = await call('PATCH', '/v1/me/profile', cookie, { address });
    expect(res.status).toBe(200);
    expect((await body<{ profile: Profile }>(res)).profile.address).toEqual({
      ...address,
      state: 'CO',
    });

    for (const state of ['NY', 'FL', 'PR']) {
      res = await call('PATCH', '/v1/me/profile', cookie, { address: { ...address, state } });
      expect(res.status, state).toBe(422);
      expect(await body<{ error: { code: string; field: string } }>(res)).toMatchObject({
        error: { code: 'STATE_NOT_ELIGIBLE', field: 'address.state' },
      });
    }
    expect((await getProfile(cookie)).address.state).toBe('CO'); // unchanged by the refusals
    res = await call('PATCH', '/v1/me/profile', cookie, { address: { ...address, state: 'DC' } });
    expect(res.status).toBe(200);
  });

  it('refuses half an address, an empty change and a bad phone; needs a confirmed email; rate limited', async () => {
    await app();
    const p = await patron();
    const cookie = await login(p.email);
    for (const bad of [
      {},
      { address: { addressLine1: '9 Sample Rd', city: 'Denver', state: 'CO' } },
      { phone: '123' },
    ]) {
      expect((await call('PATCH', '/v1/me/profile', cookie, bad)).status, JSON.stringify(bad)).toBe(
        400,
      );
    }

    await t.db.update(members).set({ emailVerifiedAt: null }).where(eq(members.id, p.id));
    const res = await call('PATCH', '/v1/me/profile', cookie, { phone: '5125550199' });
    expect(res.status).toBe(403);
    expect(await body<{ error: { code: string } }>(res)).toMatchObject({
      error: { code: 'EMAIL_NOT_VERIFIED' },
    });
    await t.db.update(members).set({ emailVerifiedAt: t.clock.now() }).where(eq(members.id, p.id));

    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push(
        (await call('PATCH', '/v1/me/profile', cookie, { phone: '5125550199' })).status,
      );
    }
    // 10 per hour: the three refused bodies above counted (the limit runs before validation),
    // the 403 did not (the confirmed-email check runs first).
    expect(statuses.filter((s) => s === 200)).toHaveLength(7);
    expect(statuses.slice(7)).toEqual([429, 429, 429, 429]);
  });
});
