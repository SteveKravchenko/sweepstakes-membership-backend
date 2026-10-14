/**
 * Sandbox test tools for staging (M2.7): only behind the staging login (sandbox only), actions
 * only from the site itself, and they do what the manual tests need (MT2-03: make a renewal
 * due today, run the billing twice, exactly one charge). Synthetic members, fake Authorize.Net.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import { members, memberships, payments } from '../../src/db/schema';
import { firstPeriod } from '../../src/domain/billing/periods';
import { dueDate } from '../../src/domain/billing/schedule';
import { makeRenewalDueToday } from '../../src/dev/tools';
import { planVariant } from '../../src/domain/plans';
import { ctDate } from '../../src/lib/time';
import { BROWSER_HEADERS, createTestApp, type TestApp } from '../helpers/app';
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

/** A Patron monthly member who paid at checkout today, with a stored profile. */
async function member(): Promise<{ email: string; membershipId: string }> {
  const m = await insertMember(t.db, t.config);
  await t.db
    .update(members)
    .set({
      anetCustomerProfileId: `CP${m.id.slice(0, 8)}`,
      anetPaymentProfileId: `PP${m.id.slice(0, 8)}`,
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
    billingPeriod: 'monthly',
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
    await makeRenewalDueToday(t, email);
    const [m] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(m).toMatchObject({ nextBillingDate: '2026-10-31' });
    expect(dueDate(m!.billingAnchorDate!, 'monthly', m!.billingCyclesPaid)).toBe('2026-10-31');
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

  it('runs the reconciliation now (never charges)', async () => {
    await app();
    const res = await post('/dev/tools/run-reconcile', {});
    expect(res.status).toBe(200);
    expect(((await json(res)) as { report: { runId: string } }).report.runId).toBeTruthy();
    expect(t.gateway.profileCharges).toEqual([]);
  });
});
