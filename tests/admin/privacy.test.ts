/**
 * M4.3 privacy requests (REQ-SEC-6, decision 6, MT4-06): the member's data as JSON; deletion
 * ends the membership, takes them out of the drawing and erases their personal details while
 * payment and entry records stay without the name; the checkout payload retention. Synthetic data.
 */
import { eq, inArray } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  adminAuditLog,
  authTokens,
  checkoutAttempts,
  consents,
  contentConfig,
  emailLog,
  entryAdjustments,
  entryLines,
  entryRuns,
  membershipChanges,
  members,
  memberships,
  payments,
  outbox,
  renewalAttempts,
  sessions,
  stagingMailbox,
  subscriberListEmails,
  subscriberListUploads,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import {
  eraseMember,
  eraseWaitlistPerson,
  exportMemberData,
  exportWaitlistData,
  findPerson,
  purgeCheckoutPayloads,
  purgeErasedMembers,
  retentionCutoff,
  retentionYears,
} from '../../src/domain/admin/privacy';
import { runBilling } from '../../src/domain/billing/renewals';
import { firstPeriod } from '../../src/domain/billing/periods';
import { latestRun, processEntryJobs, rearmAllEntries } from '../../src/domain/entries/ledger';
import { createNscExport } from '../../src/domain/export/nsc';
import { planVariant } from '../../src/domain/plans';
import { joinWaitlist } from '../../src/domain/waitlist';
import { ctDate } from '../../src/lib/time';
import { FieldCipher } from '../../src/lib/crypto';
import { TEST_PASSWORD_COST } from '../../src/lib/password';
import { sendWelcomePasswordLink } from '../../src/domain/auth';
import { emailLookupHmac } from '../../src/domain/entries/ledger';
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
    expect(audit!.after).toEqual({
      membershipsEnded: 1,
      emailsCancelled: 0,
      customerProfileToDelete: '900111',
    });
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

describe('deletion: the review cases (M4.3)', () => {
  const EMAIL = 'ana.zeta@example.com';

  it('is refused while a payment is open: a held first payment, a held renewal, a checkout in progress', async () => {
    const { memberId, membershipId } = await member();
    const refused = /still open/;

    await t.db
      .update(memberships)
      .set({ status: 'pending_review' })
      .where(eq(memberships.id, membershipId));
    await expect(eraseMember(deps(), 'admin:test', memberId)).rejects.toThrow(refused);
    await t.db
      .update(memberships)
      .set({ status: 'active' })
      .where(eq(memberships.id, membershipId));

    const [held] = await t.db
      .insert(renewalAttempts)
      .values({
        membershipId,
        dueDate: '2027-05-01',
        kind: 'due',
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        amountCents: 1000,
        periodStartAt: ct('2027-05-01'),
        periodEndAt: ct('2027-06-01'),
        invoiceNumber: 'VFRTESTHELD000001',
        state: 'held',
      })
      .returning({ id: renewalAttempts.id });
    await expect(eraseMember(deps(), 'admin:test', memberId)).rejects.toThrow(refused);
    await t.db
      .update(renewalAttempts)
      .set({ state: 'declined' })
      .where(eq(renewalAttempts.id, held!.id));

    // A new checkout for the same email (no member id yet) still charging.
    await t.db.insert(checkoutAttempts).values({
      idempotencyKey: 'k-open-same-email',
      requestHash: 'r'.repeat(64),
      emailNormalized: EMAIL,
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      amountCents: 1000,
      invoiceNumber: 'VFRTESTOPEN000002',
      state: 'charging',
    });
    await expect(eraseMember(deps(), 'admin:test', memberId)).rejects.toThrow(refused);
    await t.db
      .update(checkoutAttempts)
      .set({ state: 'failed' })
      .where(eq(checkoutAttempts.idempotencyKey, 'k-open-same-email'));
    // Nothing was changed by the refusals.
    const [m] = await t.db.select().from(members).where(eq(members.id, memberId));
    expect(m!.erasedAt).toBeNull();
    await eraseMember(deps(), 'admin:test', memberId);
    const [attempt] = await t.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.idempotencyKey, 'k-open-same-email'));
    expect(attempt!.emailNormalized).toBe(`erased-${memberId}@erased.invalid`);
  });

  it('cancels queued emails and sends nothing (no new set-password link) to the erased member', async () => {
    const { memberId, membershipId } = await member();
    const [pay] = await t.db.select().from(payments).where(eq(payments.membershipId, membershipId));
    await t.db.insert(outbox).values([
      { type: 'email.receipt', payload: { paymentId: pay!.id }, dedupeKey: 'test:receipt' },
      { type: 'email.welcome', payload: { memberId }, dedupeKey: 'test:welcome' },
      { type: 'entries.recompute', payload: { memberId }, dedupeKey: 'test:not-an-email' },
    ]);
    await eraseMember(deps(), 'admin:test', memberId);
    const jobs = await t.db.select().from(outbox);
    const byKey = (k: string) => jobs.find((j) => j.dedupeKey === k)!;
    expect(byKey('test:receipt')).toMatchObject({ lastError: 'skipped:erased' });
    expect(byKey('test:welcome')).toMatchObject({ lastError: 'skipped:erased' });
    expect(byKey('test:receipt').doneAt).not.toBeNull();
    expect(byKey('test:not-an-email').lastError).toBeNull();
    const sent = await sendWelcomePasswordLink(
      {
        db: t.db,
        mailer: t.mailer,
        sessionSecret: t.config.SESSION_SECRET,
        resetPageUrl: 'https://voyageforgood.org/reset-password',
        passwordCost: TEST_PASSWORD_COST,
      },
      memberId,
      t.clock.now(),
    );
    expect(sent).toBe(false);
    expect(await t.db.select().from(authTokens)).toHaveLength(0);
  });

  it('consents: the IP and browser are in the copy, then erased; the wording and time stay', async () => {
    const { memberId } = await member();
    const cipher = new FieldCipher(t.config.FIELD_ENCRYPTION_KEYS);
    const [attempt] = await t.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.memberId, memberId));
    await t.db.insert(consents).values({
      checkoutAttemptId: attempt!.id,
      memberId,
      kind: 'age_residency',
      text: 'I am 21 or older and live in an eligible state.',
      textVersion: 'v1',
      acceptedAt: ct('2027-04-01', '10:00:00'),
      ipEnc: cipher.encrypt('203.0.113.9', 'consents.ip'),
      userAgent: 'Mozilla/5.0 (test)',
    });
    const copy = JSON.parse((await exportMemberData(deps(), 'admin:test', memberId)).json) as {
      consents: { ipAddress: string; browser: string; wording: string }[];
    };
    expect(copy.consents[0]).toMatchObject({
      ipAddress: '203.0.113.9',
      browser: 'Mozilla/5.0 (test)',
    });
    await eraseMember(deps(), 'admin:test', memberId);
    const [c] = await t.db.select().from(consents).where(eq(consents.memberId, memberId));
    expect(c).toMatchObject({ ipEnc: null, userAgent: null, textVersion: 'v1' });
    expect(c!.acceptedAt).toEqual(ct('2027-04-01', '10:00:00'));
    // Still append-only otherwise: the wording of a consent can never change.
    await expect(
      t.db.update(consents).set({ text: 'something else' }).where(eq(consents.memberId, memberId)),
    ).rejects.toThrow();
  });

  it('removes the July 1 list hash and the staging mailbox copies, erases notes, and the email can join again', async () => {
    const { memberId, membershipId } = await member();
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    const [upload] = await t.db
      .insert(subscriberListUploads)
      .values({
        sweepstakesId: q2!.id,
        fileSha256: 'd'.repeat(64),
        rowCount: 1,
        uploadedAt: ct('2027-07-01', '12:00:00'),
        uploadedBy: 'admin:test',
      })
      .returning({ id: subscriberListUploads.id });
    await t.db.insert(subscriberListEmails).values({
      uploadId: upload!.id,
      emailHmac: emailLookupHmac(t.config.LOOKUP_HMAC_KEY, EMAIL),
    });
    await t.db.insert(stagingMailbox).values({
      toEmail: EMAIL,
      template: 'receipt',
      subject: 'Your receipt',
      body: 'Hi Ana',
    });
    await t.db
      .update(members)
      .set({
        eligibilityStatus: 'disqualified',
        disqualifiedCode: 'other',
        disqualifiedNote: 'Ana Zeta, second account',
        disqualifiedAt: ct('2027-04-10'),
      })
      .where(eq(members.id, memberId));
    const [pay] = await t.db.select().from(payments).where(eq(payments.membershipId, membershipId));
    await t.db
      .update(payments)
      .set({ billingErrorReason: 'Ana asked twice' })
      .where(eq(payments.id, pay!.id));

    await eraseMember(deps(), 'admin:test', memberId);
    expect(await t.db.select().from(subscriberListEmails)).toHaveLength(0);
    expect(await t.db.select().from(stagingMailbox)).toHaveLength(0);
    const [m] = await t.db.select().from(members).where(eq(members.id, memberId));
    expect(m).toMatchObject({ disqualifiedCode: 'other', disqualifiedNote: null });
    const [p] = await t.db.select().from(payments).where(eq(payments.id, pay!.id));
    expect(p!.billingErrorReason).toBe('(erased)');
    // The address is free again: the same person can join later.
    const again = await insertMember(t.db, t.config, { email: EMAIL });
    expect(again.id).not.toBe(memberId);
  });
});

describe('a waitlist-only person (no membership)', () => {
  it('is found by email; gets a copy; is deleted with the list hashes; a member is sent to the member page', async () => {
    const waitlist = { db: t.db, clock: t.clock, config: t.config };
    await joinWaitlist(waitlist, {
      email: 'wl.only@example.com',
      sourcePage: '/join',
      ip: '203.0.113.20',
      userAgent: 'Mozilla/5.0 (test)',
    });
    expect(await findPerson(deps(), 'nobody@example.com')).toEqual({ kind: 'none' });
    expect(await findPerson(deps(), 'WL.Only@example.com')).toMatchObject({
      kind: 'subscriber',
      status: 'subscribed',
    });
    const copy = JSON.parse(
      (await exportWaitlistData(deps(), 'admin:test', 'wl.only@example.com')).json,
    ) as {
      email: string;
      waitlist: { history: { source: string }[] };
    };
    expect(copy.email).toBe('wl.only@example.com');
    expect(copy.waitlist.history[0]).toMatchObject({ source: 'website' });
    await eraseWaitlistPerson(deps(), 'admin:test', 'wl.only@example.com');
    expect(await findPerson(deps(), 'wl.only@example.com')).toEqual({ kind: 'none' });
    expect(await t.db.select().from(waitlistEvents)).toHaveLength(0);
    const audit = await t.db.select().from(adminAuditLog);
    expect(audit.map((a) => a.action)).toEqual([
      'waitlist.privacy_export',
      'waitlist.privacy_delete',
    ]);
    expect(JSON.stringify(audit)).not.toContain('wl.only');

    const { memberId } = await member();
    expect(await findPerson(deps(), 'ana.zeta@example.com')).toEqual({ kind: 'member', memberId });
    await expect(eraseWaitlistPerson(deps(), 'admin:test', 'ana.zeta@example.com')).rejects.toThrow(
      /member page/,
    );
  });
});

describe('retention after a deletion (decision 6, D85)', () => {
  /** Ana with a renewal (a renewal attempt pointing at its payment), a consent and an email log. */
  async function erasedWithHistory() {
    const { memberId, membershipId } = await member();
    t.clock.set(ct('2027-05-01', '09:00:00'));
    await runBilling({ db: t.db, clock: t.clock, gateway: t.gateway });
    const [attempt] = await t.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.memberId, memberId));
    await t.db.insert(consents).values({
      checkoutAttemptId: attempt!.id,
      memberId,
      kind: 'age_residency',
      text: 'I am 21 or older and live in an eligible state.',
      textVersion: 'v1',
      acceptedAt: ct('2027-04-01', '10:00:00'),
    });
    await t.db.insert(emailLog).values({ memberId, template: 'receipt', status: 'sent' });
    t.clock.set('2027-05-10T17:00:00Z');
    await eraseMember(deps(), 'admin:test', memberId);
    return { memberId, membershipId };
  }

  /** Bo: a member who never asked for anything, with the same kinds of records. */
  async function keptMember() {
    const m = await insertMember(t.db, t.config, { email: 'bo.kept@example.com', firstName: 'Bo' });
    const [ms] = await t.db
      .insert(memberships)
      .values({
        memberId: m.id,
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        status: 'active',
        priceCents: 1000,
        currentPeriodStartAt: ct('2027-04-02'),
        currentPeriodEndAt: ct('2027-05-02'),
        startedAt: ct('2027-04-02'),
        billingOwner: 'backend',
        billingAnchorDate: '2027-04-02',
        billingCyclesPaid: 1,
        nextBillingDate: '2027-05-02',
      })
      .returning({ id: memberships.id });
    await t.db.insert(payments).values({
      membershipId: ms!.id,
      anetTransactionId: '400000099',
      kind: 'initial',
      status: 'captured',
      amountCents: 1000,
      periodStartAt: ct('2027-04-02'),
      periodEndAt: ct('2027-05-02'),
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      approvedAt: ct('2027-04-02'),
      submittedAt: ct('2027-04-02'),
    });
    await t.db.insert(emailLog).values({ memberId: m.id, template: 'receipt', status: 'sent' });
    return { memberId: m.id, membershipId: ms!.id };
  }

  const purge = () => purgeErasedMembers({ db: t.db, clock: t.clock });
  const rowsOf = async (memberId: string, membershipId: string) => ({
    members: (await t.db.select().from(members).where(eq(members.id, memberId))).length,
    memberships: (await t.db.select().from(memberships).where(eq(memberships.memberId, memberId)))
      .length,
    payments: (await t.db.select().from(payments).where(eq(payments.membershipId, membershipId)))
      .length,
    renewals: (
      await t.db
        .select()
        .from(renewalAttempts)
        .where(eq(renewalAttempts.membershipId, membershipId))
    ).length,
    changes: (
      await t.db
        .select()
        .from(membershipChanges)
        .where(eq(membershipChanges.membershipId, membershipId))
    ).length,
    checkouts: (
      await t.db
        .select()
        .from(checkoutAttempts)
        .where(eq(checkoutAttempts.membershipId, membershipId))
    ).length,
    consents: (await t.db.select().from(consents).where(eq(consents.memberId, memberId))).length,
    runs: (await t.db.select().from(entryRuns).where(eq(entryRuns.memberId, memberId))).length,
    emails: (await t.db.select().from(emailLog).where(eq(emailLog.memberId, memberId))).length,
  });

  it('removes an erased member and everything kept about them only after 4 years; never anyone else', async () => {
    const ana = await erasedWithHistory();
    const bo = await keptMember();
    await processEntryJobs(ledger(), {});
    const before = await rowsOf(ana.memberId, ana.membershipId);
    expect(before).toMatchObject({ members: 1, memberships: 1, payments: 2, renewals: 1 });
    expect(before.changes).toBeGreaterThan(0);
    expect(before.consents + before.runs + before.emails + before.checkouts).toBeGreaterThan(3);
    const boBefore = await rowsOf(bo.memberId, bo.membershipId);
    // More rows naming Ana: a developer correction, a session made since, queue rows; and Bo's.
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    await t.db.insert(entryAdjustments).values({
      memberId: ana.memberId,
      sweepstakesId: q2!.id,
      amount: 5,
      reason: 'test correction',
      actor: 'dev:test',
    });
    await t.db
      .insert(sessions)
      .values({ memberId: ana.memberId, tokenHash: 'z'.repeat(64), expiresAt: ct('2031-06-01') });
    await t.db.insert(outbox).values([
      { type: 'email.receipt', payload: { memberId: ana.memberId }, doneAt: ct('2027-05-01') },
      {
        type: 'email.receipt',
        payload: { membershipId: ana.membershipId },
        doneAt: ct('2027-05-01'),
      },
      { type: 'email.receipt', payload: { memberId: bo.memberId }, doneAt: ct('2027-05-01') },
    ]);
    const anaRuns = (
      await t.db.select().from(entryRuns).where(eq(entryRuns.memberId, ana.memberId))
    ).map((r) => r.id);
    expect(
      await t.db.select().from(entryLines).where(inArray(entryLines.runId, anaRuns)),
    ).not.toHaveLength(0);

    // Erased 2027-05-10 17:00 UTC: one second short of 4 years, nothing goes.
    t.clock.set('2031-05-10T16:59:59Z');
    expect(await purge()).toEqual({ purged: 0, failed: 0, years: 4, invalidSetting: false });
    t.clock.set('2031-05-10T17:00:01Z');
    expect(await purge()).toEqual({ purged: 1, failed: 0, years: 4, invalidSetting: false });

    expect(await rowsOf(ana.memberId, ana.membershipId)).toEqual({
      members: 0,
      memberships: 0,
      payments: 0,
      renewals: 0,
      changes: 0,
      checkouts: 0,
      consents: 0,
      runs: 0,
      emails: 0,
    });
    expect(await rowsOf(bo.memberId, bo.membershipId)).toEqual(boBefore);
    expect(await t.db.select().from(entryLines).where(inArray(entryLines.runId, anaRuns))).toEqual(
      [],
    );
    expect(
      await t.db.select().from(entryAdjustments).where(eq(entryAdjustments.memberId, ana.memberId)),
    ).toEqual([]);
    expect(await t.db.select().from(sessions).where(eq(sessions.memberId, ana.memberId))).toEqual(
      [],
    );
    const queue = (await t.db.select().from(outbox)).map((r) => JSON.stringify(r.payload));
    expect(queue.some((p) => p.includes(ana.memberId) || p.includes(ana.membershipId))).toBe(false);
    expect(queue.some((p) => p.includes(bo.memberId))).toBe(true);
    const [audit] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'member.retention_purge'));
    expect(audit).toMatchObject({
      actor: 'system:retention',
      targetId: ana.memberId,
      after: { years: 4, erasedOn: '2027-05-10' },
    });
    expect(JSON.stringify(audit)).not.toMatch(/example\.com|Zeta|Ana/);
    // The deletion's own audit row stays (ids only).
    expect(
      await t.db
        .select()
        .from(adminAuditLog)
        .where(eq(adminAuditLog.action, 'member.privacy_delete')),
    ).toHaveLength(1);
    expect(await purge()).toEqual({ purged: 0, failed: 0, years: 4, invalidSetting: false });
  });

  it('follows the admin setting; an invalid stored value removes nothing and fails the nightly cron', async () => {
    const ana = await erasedWithHistory();
    t.clock.set('2028-06-01T12:00:00Z');
    expect((await purge()).purged).toBe(0);
    await t.db.insert(contentConfig).values({ key: 'privacy_retention', value: { years: 1 } });
    expect(await retentionYears(t.db)).toEqual({ years: 1, valid: true });
    expect(await purge()).toEqual({ purged: 1, failed: 0, years: 1, invalidSetting: false });
    expect((await rowsOf(ana.memberId, ana.membershipId)).members).toBe(0);

    await t.db
      .update(contentConfig)
      .set({ value: { years: 0 } })
      .where(eq(contentConfig.key, 'privacy_retention'));
    expect(await retentionYears(t.db)).toEqual({ years: 4, valid: false });
    expect(await purge()).toEqual({ purged: 0, failed: 0, years: 4, invalidSetting: true });
    const secret = 'cron-secret-for-tests-0123456789';
    const app = await createTestApp({
      now: '2028-06-01T12:00:00Z',
      env: { CRON_SECRET: secret },
      testDb: { db: t.db, pg: t.pg },
    });
    const res = await app.app.request('/v1/cron/entries-nightly', {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ ok: false, purgedErasedMembers: 0 });
    // A hand-edited value is never coerced into a valid one (review L1).
    for (const value of [{ years: true }, { years: '1e1' }, { years: [2] }, { years: 2.5 }]) {
      await t.db
        .update(contentConfig)
        .set({ value })
        .where(eq(contentConfig.key, 'privacy_retention'));
      expect(await retentionYears(t.db), JSON.stringify(value)).toEqual({
        years: 4,
        valid: false,
      });
    }
  });

  it('one member that cannot be removed is counted and skipped: the others and the nightly entries still run', async () => {
    const ana = await erasedWithHistory();
    const bo = await keptMember();
    // A row the clean-up doesn't own points at Ana's payment: her removal fails and rolls back.
    const [anaPayment] = await t.db
      .select()
      .from(payments)
      .where(eq(payments.membershipId, ana.membershipId));
    await t.db.insert(payments).values({
      membershipId: bo.membershipId,
      anetTransactionId: '400000777',
      kind: 'refund',
      status: 'settled',
      amountCents: 1000,
      refersToPaymentId: anaPayment!.id,
      submittedAt: ct('2027-05-20'),
    });
    const cy = await insertMember(t.db, t.config, {
      email: 'cy.gone@example.com',
      firstName: 'Cy',
    });
    await eraseMember(deps(), 'admin:test', cy.id);
    t.clock.set('2031-06-01T12:00:00Z');
    const secret = 'cron-secret-for-tests-0123456789';
    const app = await createTestApp({
      now: '2031-06-01T12:00:00Z',
      env: { CRON_SECRET: secret },
      testDb: { db: t.db, pg: t.pg },
    });
    const res = await app.app.request('/v1/cron/entries-nightly', {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: false, purgedErasedMembers: 1, purgeFailures: 1 });
    expect(body.entries).toMatchObject({ failed: 0 });
    expect((await rowsOf(ana.memberId, ana.membershipId)).members).toBe(1);
    expect((await rowsOf(ana.memberId, ana.membershipId)).payments).toBeGreaterThan(0);
    expect(await t.db.select().from(members).where(eq(members.id, cy.id))).toEqual([]);
  });

  it('the cut-off is whole calendar years back from now (UTC)', () => {
    expect(retentionCutoff(new Date('2031-05-10T17:00:00Z'), 4).toISOString()).toBe(
      '2027-05-10T17:00:00.000Z',
    );
    expect(retentionCutoff(new Date('2032-02-29T00:00:00Z'), 4).toISOString()).toBe(
      '2028-02-29T00:00:00.000Z',
    );
  });
});
