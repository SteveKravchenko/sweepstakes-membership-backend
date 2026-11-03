/**
 * Sandbox test tools for staging (M2.7): only behind the staging login (sandbox only), actions
 * only from the site itself, and they do what the manual tests need (MT2-03: make a renewal
 * due today, run the billing twice, exactly one charge). Synthetic members, fake Authorize.Net.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { desc, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import { entryRuns, exports, members, memberships, outbox, payments } from '../../src/db/schema';
import { firstPeriod } from '../../src/domain/billing/periods';
import { dueDate } from '../../src/domain/billing/schedule';
import { makeRenewalDue } from '../../src/dev/tools';
import { planVariant } from '../../src/domain/plans';
import { ctDate } from '../../src/lib/time';
import { processEmailJobs } from '../../src/domain/email/worker';
import { processEntryJobs, rearmAllEntries } from '../../src/domain/entries/ledger';
import { emailDepsFrom, ledgerDepsFrom } from '../../src/routes/deps';
import { BROWSER_HEADERS, createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const CA_PEM = readFileSync(
  fileURLToPath(new URL('../fixtures/test-ca.pem', import.meta.url)),
  'utf8',
);
const STAGING = {
  APP_ENV: 'staging',
  SITE_URL: 'https://voyageforgood.org',
  DATABASE_CA_CERT: CA_PEM,
  STAGING_ACCESS_PASSWORD: 'staging-test-password-0123456789',
};
const LOGIN = {
  Authorization: `Basic ${Buffer.from(`staging:${STAGING.STAGING_ACCESS_PASSWORD}`).toString('base64')}`,
};

let template: TestDb;
let t: TestApp;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.pg.close();
});

async function app(env: Record<string, string> = {}, now = ct('2027-04-10', '10:00:00')) {
  t = await createTestApp({
    now: now.toISOString(),
    env: { ...STAGING, ...env },
    testDb: await cloneTestDb(template),
  });
}

/** A Patron member (monthly by default) who paid at checkout today, with a stored profile. */
async function member(
  period: 'monthly' | 'annual' = 'monthly',
): Promise<{ email: string; membershipId: string }> {
  const m = await insertMember(t.db, t.config);
  await t.db
    .update(members)
    .set({
      anetCustomerProfileId: `CP${m.id.slice(0, 8)}`,
      anetPaymentProfileId: `PP${m.id.slice(0, 8)}`,
    })
    .where(eq(members.id, m.id));
  const joinedAt = t.clock.now();
  const price = planVariant((await findTier(t.db, 'patron'))!, period).priceCents;
  const first = firstPeriod(joinedAt, period);
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: m.id,
      tierCode: 'patron',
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
  await t.db.insert(payments).values({
    membershipId: ms!.id,
    anetTransactionId: `T${m.id.slice(0, 12)}`,
    kind: 'initial',
    status: 'captured',
    amountCents: price,
    periodStartAt: joinedAt,
    periodEndAt: first.end,
    tierCode: 'patron',
    billingPeriod: period,
    approvedAt: joinedAt,
    submittedAt: joinedAt,
  });
  return { email: m.email, membershipId: ms!.id };
}

const get = (path: string, headers: Record<string, string> = LOGIN) =>
  t.app.request(path, { headers });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(path, {
    method: 'POST',
    headers: { ...BROWSER_HEADERS, ...LOGIN, ...headers },
    body: JSON.stringify(body),
  });
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('access', () => {
  it('needs the staging login, and actions need the site Origin + client header (CSRF)', async () => {
    await app();
    const { email } = await member();
    expect((await get(`/dev/tools/inspect?email=${email}`, {})).status).toBe(401);
    const crossSite = await t.app.request('/dev/tools/make-due', {
      method: 'POST',
      headers: { ...LOGIN, 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ email }),
    });
    expect(crossSite.status).toBe(403);
  });

  it('the billing run exists only with BILLING_RUN_ENABLED (it charges the sandbox)', async () => {
    await app();
    const res = await post('/dev/tools/run-billing', {});
    expect(res.status).toBe(409);
    expect(t.gateway.profileCharges).toEqual([]);
  });
});

describe('MT2-03: make a renewal due today, run the billing twice, one charge', () => {
  it('charges the stored profile once and moves the billing date a month on', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { email, membershipId } = await member();

    const due = await post('/dev/tools/make-due', { email });
    expect(due.status).toBe(200);
    expect(await json(due)).toEqual({ membershipId, nextBillingDate: '2027-04-10' });

    expect((await post('/dev/tools/run-billing', {})).status).toBe(200);
    expect((await post('/dev/tools/run-billing', {})).status).toBe(200);
    expect(t.gateway.profileCharges.map((c) => c.amountCents)).toEqual([2500]);

    const view = (await json(await get(`/dev/tools/inspect?email=${email}`))) as {
      member: { email: string };
      memberships: { nextBillingDate: string; status: string }[];
      payments: { kind: string; status: string }[];
      renewalTries: { kind: string; state: string }[];
    };
    expect(view.member.email).toMatch(/^.\*\*\*@example\.com$/); // masked
    expect(view.memberships[0]).toMatchObject({ status: 'active', nextBillingDate: '2027-05-10' });
    expect(view.payments.map((p) => p.kind)).toEqual(['initial', 'recurring']);
    expect(view.renewalTries).toEqual([
      expect.objectContaining({ kind: 'due', state: 'approved' }),
    ]);
  });

  it('on a month end the schedule still adds up (Oct 31 = Aug 31 + 2 months)', async () => {
    await app({}, ct('2026-10-31', '10:00:00'));
    const { email, membershipId } = await member();
    t.clock.set(ct('2026-10-31', '15:00:00'));
    await makeRenewalDue(t, email);
    const [m] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(m).toMatchObject({ nextBillingDate: '2026-10-31' });
    expect(dueDate(m!.billingAnchorDate!, 'monthly', m!.billingCyclesPaid)).toBe('2026-10-31');
  });
});

describe('M3 staging demo: the renewal reminder (due in 5 days)', () => {
  it('moves the date 5 days ahead and the email job sends the reminder once', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { email, membershipId } = await member();
    const due = await post('/dev/tools/make-due', { email, inDays: 5 });
    expect(due.status).toBe(200);
    expect(await json(due)).toEqual({
      membershipId,
      nextBillingDate: '2027-04-15',
      reminder: 'queued',
    });
    expect(await processEmailJobs(emailDepsFrom(t))).toMatchObject({ sent: 1 });
    const reminders = t.mailer.ofTemplate('renewal_reminder');
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.email.text).toContain('renews on April 15, 2027');
    // Nothing is charged before the new date.
    expect((await post('/dev/tools/run-billing', {})).status).toBe(200);
    expect(t.gateway.profileCharges).toEqual([]);
  });

  it('with renewal charges off, no reminder is queued (it would promise a charge)', async () => {
    await app();
    const { email } = await member();
    const due = await post('/dev/tools/make-due', { email, inDays: 5 });
    expect(await json(due)).toMatchObject({ nextBillingDate: '2027-04-15', reminder: 'off' });
    const jobs = await t.db.select().from(outbox).where(eq(outbox.type, 'email.renewal_reminder'));
    expect(jobs).toEqual([]);
    expect((await post('/dev/tools/make-due', { email, inDays: 40 })).status).toBe(400);
  });

  it('only 5 days ahead or less queues a reminder; a repeat says it was already queued', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { email } = await member();
    expect(await json(await post('/dev/tools/make-due', { email, inDays: 9 }))).toMatchObject({
      nextBillingDate: '2027-04-19',
      reminder: 'not_in_window',
    });
    expect(await json(await post('/dev/tools/make-due', { email, inDays: 5 }))).toMatchObject({
      reminder: 'queued',
    });
    expect(await json(await post('/dev/tools/make-due', { email, inDays: 5 }))).toMatchObject({
      reminder: 'already_queued',
    });
  });

  it('annual memberships: the reminder is due 30 days ahead, not 31 (D69)', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const { email } = await member('annual');
    expect(await json(await post('/dev/tools/make-due', { email, inDays: 31 }))).toMatchObject({
      nextBillingDate: '2027-05-11',
      reminder: 'not_in_window',
    });
    expect(await json(await post('/dev/tools/make-due', { email, inDays: 30 }))).toMatchObject({
      nextBillingDate: '2027-05-10',
      reminder: 'queued',
    });
  });

  it('a month-end target works for monthly and annual memberships (Mar 26 + 5 = Mar 31)', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' }, ct('2027-03-26', '10:00:00'));
    for (const period of ['monthly', 'annual'] as const) {
      const { email, membershipId } = await member(period);
      const due = await post('/dev/tools/make-due', { email, inDays: 5 });
      expect(await json(due)).toMatchObject({ nextBillingDate: '2027-03-31', reminder: 'queued' });
      const [m] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
      expect(dueDate(m!.billingAnchorDate!, period, m!.billingCyclesPaid)).toBe('2027-03-31');
    }
  });
});

describe('entries preview and reconciliation', () => {
  it('previews the entries as of any day, read-only; refuses a bad date', async () => {
    await app();
    const { email } = await member();
    const res = await get(`/dev/tools/entries-preview?email=${email}&asOf=2027-07-08`);
    expect(res.status).toBe(200);
    const body = (await json(res)) as { sweepstakes: string; result: { total: number } };
    expect(body.sweepstakes).toBe('q2-2027');
    expect(body.result.total).toBe(25); // April, paid at checkout
    expect((await get(`/dev/tools/entries-preview?email=${email}&asOf=07/08/2027`)).status).toBe(
      400,
    );
  });

  it('rehearses the NSC file and the report as of a date, in memory: nothing recorded or frozen (M4.5)', async () => {
    await app();
    const { email } = await member();
    const runsBefore = await t.db.select().from(entryRuns);
    const res = await get('/dev/tools/export-rehearsal?asOf=2027-07-08');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/csv');
    expect(res.headers.get('content-disposition')).toContain(
      'rehearsal-nsc-q2-2027-2027-07-08.csv',
    );
    const csv = await res.text();
    expect(csv).toMatch(
      /^first_name,last_name,address,city,state,zip,email,telephone,date_of_birth,total_entries/,
    );
    expect(csv).toContain(`,${email},`);
    expect(csv).toContain(',25,'); // April, paid at checkout
    const report = await (await get('/dev/tools/export-rehearsal?asOf=2027-07-08&report=1')).text();
    expect(report).toMatch(/^member_id,first_name,last_name,status,total_entries/);
    expect(await t.db.select().from(exports)).toHaveLength(0);
    expect(await t.db.select().from(entryRuns)).toEqual(runsBefore);
    expect((await get('/dev/tools/export-rehearsal?asOf=soon')).status).toBe(400);
  });

  it('runs the reconciliation now (never charges)', async () => {
    await app();
    const res = await post('/dev/tools/run-reconcile', {});
    expect(res.status).toBe(200);
    expect(((await json(res)) as { report: { runId: string } }).report.runId).toBeTruthy();
    expect(t.gateway.profileCharges).toEqual([]);
  });
});

describe('demo member for the member pages (M3)', () => {
  const login = async (email: string): Promise<string> => {
    const ip = { 'x-real-ip': '198.51.100.77' };
    await postJson(t.app, '/v1/auth/password/forgot', { email }, ip);
    const link = t.mailer.lastPasswordLink()!;
    const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('token')!;
    const res = await postJson(
      t.app,
      '/v1/auth/password/reset',
      { token, password: 'correct horse battery staple 42' },
      ip,
    );
    expect(res.status).toBe(200);
    return /__Host-vfg_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1]!;
  };

  it('today (Oct 2026), a VIP Patron paid Apr–Jun 2027 shows real numbers that stay', async () => {
    await app({}, new Date('2026-10-20T15:00:00Z'));
    const email = 'demo.one@example.com';
    const res = await post('/dev/tools/demo-member', {
      email,
      tier: 'patron',
      period: 'monthly',
      vip: true,
      asOf: '2027-06-15',
    });
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({
      sweepstakes: 'q2-2027',
      charges: 3,
      entries: { status: 'provisional', total: 150, vip: 'pending' },
    });

    // The member pages after logging in (no card, no charge, no member email queued).
    const cookie = await login(email);
    const entries = await t.app.request('/v1/me/entries', {
      headers: { ...BROWSER_HEADERS, Cookie: `__Host-vfg_session=${cookie}` },
    });
    const e = ((await entries.json()) as { entries: { total: number; months: unknown[] } }).entries;
    expect(e.total).toBe(150);
    expect(e.months).toHaveLength(3);
    const queued = await t.db.select({ type: outbox.type }).from(outbox);
    expect(queued.map((q) => q.type).filter((x) => x.startsWith('email.'))).toEqual([
      'email.vip_confirmed',
    ]);
    expect(t.gateway.profileCharges).toEqual([]);

    // The nightly pass with today's clock keeps the 2027 view (the ledger never goes back).
    await rearmAllEntries(t.db);
    await processEntryJobs(ledgerDepsFrom(t), {});
    const [run] = await t.db
      .select({ total: entryRuns.total, computedAt: entryRuns.computedAt })
      .from(entryRuns)
      .orderBy(desc(entryRuns.createdAt))
      .limit(1);
    expect(run).toMatchObject({ total: 150 });
    expect(run!.computedAt.toISOString()).toBe(ct('2027-06-15', '12:00:00').toISOString());
  });

  it('annual without VIP: the join month and the bonus up to the date; refusals', async () => {
    await app({}, new Date('2026-10-20T15:00:00Z'));
    const body = {
      email: 'demo.two@example.com',
      tier: 'explorer',
      period: 'annual',
      vip: false,
      asOf: '2027-05-15',
    };
    let res = await post('/dev/tools/demo-member', body);
    expect(await json(res)).toMatchObject({ charges: 1, entries: { total: 30, vip: 'none' } });

    expect((await post('/dev/tools/demo-member', body)).status).toBe(409); // same email
    res = await post('/dev/tools/demo-member', {
      ...body,
      email: 'demo.three@example.com',
      asOf: '2026-12-01',
    });
    expect(res.status).toBe(400); // before enrollment opens
    res = await post('/dev/tools/demo-member', {
      ...body,
      email: 'demo.three@example.com',
      tier: 'gold',
    });
    expect(res.status).toBe(400);
    // Behind the staging login, and only from the site itself.
    const noLogin = await t.app.request('/dev/tools/demo-member', {
      method: 'POST',
      headers: BROWSER_HEADERS,
      body: JSON.stringify({ ...body, email: 'demo.four@example.com' }),
    });
    expect(noLogin.status).toBe(401);
    const crossSite = await post(
      '/dev/tools/demo-member',
      { ...body, email: 'demo.four@example.com' },
      { Origin: 'https://evil.example' },
    );
    expect(crossSite.status).toBe(403);
  });
});
