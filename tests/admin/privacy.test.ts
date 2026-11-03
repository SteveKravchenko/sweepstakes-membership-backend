/**
 * M4.3 privacy requests (REQ-SEC-6, decision 6, MT4-06): the member's data as JSON; deletion
 * ends the membership, takes them out of the drawing and erases their personal details while
 * payment and entry records stay without the name; the checkout payload retention. Synthetic data.
 */
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  adminAuditLog,
  authTokens,
  checkoutAttempts,
  entryRuns,
  members,
  memberships,
  payments,
  sessions,
  subscriberListUploads,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import {
  eraseMember,
  exportMemberData,
  purgeCheckoutPayloads,
} from '../../src/domain/admin/privacy';
import { runBilling } from '../../src/domain/billing/renewals';
import { firstPeriod } from '../../src/domain/billing/periods';
import { latestRun, processEntryJobs, rearmAllEntries } from '../../src/domain/entries/ledger';
import { createNscExport } from '../../src/domain/export/nsc';
import { planVariant } from '../../src/domain/plans';
import { joinWaitlist } from '../../src/domain/waitlist';
import { ctDate } from '../../src/lib/time';
import { createTestApp, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

let template: TestDb;
let t: TestApp;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(async () => {
  t = await createTestApp({ now: '2027-04-15T17:00:00Z', testDb: await cloneTestDb(template) });
  for (const level of ['error', 'warn', 'info', 'log'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.pg.close();
});

const deps = () => ({
  db: t.db,
  clock: t.clock,
  fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
  lookupKey: t.config.LOOKUP_HMAC_KEY,
});
const ledger = () => ({ db: t.db, clock: t.clock, lookupKey: t.config.LOOKUP_HMAC_KEY });

/** A website sign-up who then joined (Explorer monthly), with a stored card and a session. */
async function member() {
  await joinWaitlist(
    { db: t.db, clock: t.clock, config: t.config },
    { email: 'ana.zeta@example.com', sourcePage: '/join', ip: '203.0.113.9', userAgent: null },
  );
  const m = await insertMember(t.db, t.config, {
    email: 'ana.zeta@example.com',
    firstName: 'Ana',
    lastName: 'Zeta',
    phone: '+12175550101',
    dob: '1990-01-02',
    addressLine1: '12 Elm St',
    city: 'Springfield',
    state: 'IL',
    zip: '62704',
  });
  await t.db
    .update(members)
    .set({
      anetCustomerProfileId: '900111',
      anetPaymentProfileId: '900222',
      cardLast4: '1111',
      cardBrand: 'Visa',
      cardExp: '2030-12',
      passwordHash: 'scrypt$1024$8$1$abc$def',
      emailVerifiedAt: t.clock.now(),
    })
    .where(eq(members.id, m.id));
  const joinedAt = ct('2027-04-01', '10:00:00');
  const price = planVariant((await findTier(t.db, 'explorer'))!, 'monthly').priceCents;
  const first = firstPeriod(joinedAt, 'monthly');
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: m.id,
      tierCode: 'explorer',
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
    anetTransactionId: '400000001',
    kind: 'initial',
    status: 'captured',
    amountCents: price,
    periodStartAt: joinedAt,
    periodEndAt: first.end,
    tierCode: 'explorer',
    billingPeriod: 'monthly',
    approvedAt: joinedAt,
    submittedAt: joinedAt,
  });
  await t.db.insert(sessions).values({
    memberId: m.id,
    tokenHash: 'h'.repeat(64),
    expiresAt: ct('2027-05-01'),
  });
  await t.db.insert(authTokens).values({
    memberId: m.id,
    purpose: 'password_reset',
    tokenHash: 't'.repeat(64),
    expiresAt: ct('2027-04-16'),
  });
  await t.db.insert(checkoutAttempts).values({
    idempotencyKey: `k-${m.id}`,
    requestHash: 'r'.repeat(64),
    emailNormalized: 'ana.zeta@example.com',
    tierCode: 'explorer',
    billingPeriod: 'monthly',
    amountCents: price,
    invoiceNumber: `VFR${m.id.slice(0, 16).replace(/-/g, '')}`,
    state: 'completed',
    payloadEnc: 'encrypted-payload',
    memberId: m.id,
    membershipId: ms!.id,
    completedAt: joinedAt,
  });
  await processEntryJobs(ledger(), {});
  return { memberId: m.id, membershipId: ms!.id };
}

describe('a copy of the data (REQ-SEC-6)', () => {
  it('one JSON file with the profile, memberships, payments, entries, waitlist and emails; audited without personal data', async () => {
    const { memberId } = await member();
    const { fileName, json } = await exportMemberData(deps(), 'admin:test', memberId);
    expect(fileName).toBe('voyage-member-data-2027-04-15.json');
    const data = JSON.parse(json) as {
      profile: unknown;
      memberships: unknown[];
      payments: unknown[];
      entries: unknown[];
      waitlist: { history: unknown[] };
    };
    expect(data.profile).toMatchObject({
      firstName: 'Ana',
      email: 'ana.zeta@example.com',
      phone: '(217) 555-0101',
      dateOfBirth: '1990-01-02',
      storedCard: { brand: 'Visa', last4: '1111' },
    });
    expect(data.memberships[0]).toMatchObject({ tier: 'explorer', status: 'active' });
    expect(data.payments[0]).toMatchObject({ kind: 'initial', amountCents: 1000 });
    expect(data.entries[0]).toMatchObject({ drawing: 'q2-2027', total: 10 });
    expect(data.waitlist.history[0]).toMatchObject({ source: 'website' });
    expect(json).not.toMatch(/900111|scrypt|encrypted-payload/);
    const audit = await t.db.select().from(adminAuditLog);
    expect(audit).toEqual([
      expect.objectContaining({ action: 'member.privacy_export', targetId: memberId }),
    ]);
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|Zeta/);
  });
});

describe('deletion (decision 6)', () => {
  it('ends the membership, leaves the drawing, erases the personal details; payments and entries stay without the name', async () => {
    const { memberId, membershipId } = await member();
    const { customerProfileId } = await eraseMember(deps(), 'admin:test', memberId);
    expect(customerProfileId).toBe('900111');

    const [m] = await t.db.select().from(members).where(eq(members.id, memberId));
    expect(m).toMatchObject({
      firstName: 'Erased',
      lastName: 'Member',
      email: `erased-${memberId}@erased.invalid`,
      passwordHash: null,
      anetCustomerProfileId: null,
      cardLast4: null,
      addressLine1: 'Erased',
      zip: '00000',
      eligibilityStatus: 'disqualified',
      disqualifiedCode: 'privacy_request',
    });
    expect(m!.erasedAt).not.toBeNull();
    expect(JSON.stringify(m)).not.toMatch(/Zeta|Elm St|ana\.zeta/);
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, membershipId));
    expect(ms).toMatchObject({ status: 'terminated', endReason: 'deleted' });
    expect(await t.db.select().from(sessions)).toHaveLength(0);
    expect(await t.db.select().from(authTokens)).toHaveLength(0);
    expect(await t.db.select().from(waitlistSubscribers)).toHaveLength(0);
    expect(await t.db.select().from(waitlistEvents)).toHaveLength(0);
    const [attempt] = await t.db.select().from(checkoutAttempts);
    expect(attempt).toMatchObject({
      payloadEnc: null,
      emailNormalized: `erased-${memberId}@erased.invalid`,
    });
    // Kept without the name.
    expect(await t.db.select().from(payments)).toHaveLength(1);
    await processEntryJobs(ledger(), {});
    const run = await latestRun(t.db, (await t.db.select().from(sweepstakes))[0]!.id, memberId);
    expect(run!.run).toMatchObject({ status: 'ineligible', total: 0 });
    expect(
      (await t.db.select().from(entryRuns).where(eq(entryRuns.memberId, memberId))).length,
    ).toBeGreaterThan(1);
    // Audited without personal data; the stored card's profile id to delete at Authorize.Net.
    const [audit] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'member.privacy_delete'));
    expect(audit!.after).toEqual({ membershipsEnded: 1, customerProfileToDelete: '900111' });
    // Once only; no copy of erased data.
    await expect(eraseMember(deps(), 'admin:test', memberId)).rejects.toThrow(/already erased/);
    await expect(exportMemberData(deps(), 'admin:test', memberId)).rejects.toThrow(/erased/);
  });

  it('no charge after the deletion', async () => {
    const { memberId } = await member();
    await eraseMember(deps(), 'admin:test', memberId);
    t.clock.set(ct('2027-05-01', '09:00:00'));
    await runBilling({ db: t.db, clock: t.clock, gateway: t.gateway });
    expect(t.gateway.profileCharges).toHaveLength(0);
  });

  it('an erased member is left out of the NSC file, also on a re-export after the first one', async () => {
    const { memberId } = await member();
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    const finalize = async () => {
      await t.db.insert(subscriberListUploads).values({
        sweepstakesId: q2!.id,
        fileSha256: 'c'.repeat(64),
        rowCount: 0,
        uploadedAt: ct('2027-07-01', '12:00:00'),
        uploadedBy: 'admin:test',
      });
      t.clock.set(ct('2027-07-08', '01:30:00'));
      await rearmAllEntries(t.db);
      await processEntryJobs(ledger(), {});
    };
    await finalize();
    const exportDeps = { ...ledger(), fieldKeys: t.config.FIELD_ENCRYPTION_KEYS };
    const first = await createNscExport(exportDeps, q2!.id, 'admin:test');
    expect(first.csv).toContain(memberId);
    await eraseMember(deps(), 'admin:test', memberId);
    const again = await createNscExport(exportDeps, q2!.id, 'admin:test');
    expect(again.csv).not.toContain(memberId);
    expect(again.csv).not.toContain('Erased');
    expect(again.reportCsv).toContain(`${memberId},Erased,Member,final,10,no,no,erased`);
    expect(again.sameAsFirst).toBe(false);
  });
});

describe('checkout payload retention (D35)', () => {
  it('erases a finished attempt’s payload 30 days after it finished, nothing earlier or unfinished', async () => {
    const { memberId } = await member();
    await t.db.insert(checkoutAttempts).values({
      idempotencyKey: 'k-open',
      requestHash: 'r'.repeat(64),
      emailNormalized: 'open@example.com',
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      amountCents: 1000,
      invoiceNumber: 'VFROPEN0000000001',
      payloadEnc: 'still-needed',
    });
    expect(await purgeCheckoutPayloads(t.db, ct('2027-04-30'))).toBe(0);
    expect(await purgeCheckoutPayloads(t.db, ct('2027-05-02'))).toBe(1);
    const rows = await t.db.select().from(checkoutAttempts);
    expect(rows.find((r) => r.memberId === memberId)!.payloadEnc).toBeNull();
    expect(rows.find((r) => r.idempotencyKey === 'k-open')!.payloadEnc).toBe('still-needed');
  });
});
