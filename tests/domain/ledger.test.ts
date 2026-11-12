/**
 * Entry ledger (M2.2, REQ-ENT-8): runs written only on change, append-only, recalculated on
 * every billing fact (database triggers) and on time alone (nightly pass), frozen after the NSC
 * file. Synthetic members only; the engine's own rules are covered by entries.test.ts.
 */
import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  entryRuns,
  exports,
  members,
  memberships,
  outbox,
  payments,
  subscriberListUploads,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { recordChargeback, recordRefund, turnRenewalOff } from '../../src/domain/billing/lifecycle';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  addEntryCorrection,
  claimEntryJobs,
  completeEntryJob,
  emailLookupHmac,
  inputsHash,
  latestRun,
  loadEntryInput,
  markEntriesDirty,
  pendingEntryJobs,
  processEntryJobs,
  rearmAllEntries,
  recomputeEntries,
  type LedgerDeps,
} from '../../src/domain/entries/ledger';
import { planVariant } from '../../src/domain/plans';
import { FakeClock, ctDate } from '../../src/lib/time';
import { createTestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

let template: TestDb;
let t: TestDb;
let clock: FakeClock;
let deps: LedgerDeps;
let q2: typeof sweepstakes.$inferSelect;
const lookupKey = randomBytes(32);

beforeAll(async () => {
  template = await createTestDb();
});

afterAll(async () => {
  await template.pg.close();
});

beforeEach(async () => {
  t = await cloneTestDb(template);
  clock = new FakeClock(ct('2027-04-15', '12:00:00'));
  deps = { db: t.db, clock, lookupKey };
  const [row] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
  q2 = row!;
});

afterEach(async () => {
  await t.pg.close();
});

type Tier = 'explorer' | 'patron' | 'ambassador';

/** A member with a membership and its first charge, as the checkout records them. */
async function seed(
  opts: { tier?: Tier; period?: 'monthly' | 'annual'; joined?: string } = {},
): Promise<{ memberId: string; email: string; membershipId: string; chargeTransId: string }> {
  const tier = opts.tier ?? 'explorer';
  const period = opts.period ?? 'monthly';
  const joinedAt = ct(opts.joined ?? '2027-04-01', '10:00:00');
  const testConfig = { FIELD_ENCRYPTION_KEYS: [{ version: '1', key: randomBytes(32) }] };
  const member = await insertMember(t.db, testConfig as never);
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
  const chargeTransId = `T${member.id.slice(0, 12)}`;
  await t.db.insert(payments).values({
    membershipId: ms!.id,
    anetTransactionId: chargeTransId,
    kind: 'initial',
    status: 'captured',
    amountCents: price,
    periodStartAt: joinedAt,
    periodEndAt: first.end,
    tierCode: tier,
    billingPeriod: period,
    approvedAt: joinedAt,
    submittedAt: joinedAt,
  });
  return { memberId: member.id, email: member.email, membershipId: ms!.id, chargeTransId };
}

async function runsOf(memberId: string) {
  return t.db
    .select()
    .from(entryRuns)
    .where(and(eq(entryRuns.memberId, memberId), eq(entryRuns.sweepstakesId, q2.id)));
}

async function latest(memberId: string) {
  const found = await latestRun(t.db, q2.id, memberId);
  if (!found) throw new Error('no run');
  return {
    ...found.run,
    lines: found.lines
      .map((l) => ({ source: l.source, month: l.month, tierCode: l.tierCode, amount: l.amount }))
      .sort((a, b) => `${a.source}${a.month}`.localeCompare(`${b.source}${b.month}`)),
  };
}

async function jobFor(memberId: string) {
  const [job] = await t.db
    .select()
    .from(outbox)
    .where(eq(outbox.dedupeKey, `entries:${memberId}`));
  return job;
}

describe('entry ledger: runs (REQ-ENT-8)', () => {
  it('a checkout re-arms the member and the first run is provisional, with month lines and upcoming', async () => {
    const m = await seed();
    expect((await jobFor(m.memberId))?.doneAt).toBeNull();

    await processEntryJobs(deps, { memberId: m.memberId });
    const run = await latest(m.memberId);
    expect(run).toMatchObject({ status: 'provisional', total: 10, vipState: 'none' });
    expect(run.vipLostReason).toBeNull();
    expect(run.lines).toEqual([
      { source: 'monthly', month: '2027-04-01', tierCode: 'explorer', amount: 10 },
    ]);
    expect(run.rulesVersion).toBe('official-rules-draft-9-final+entries-v2.2');
    expect(run.settings).toMatchObject({ retention_model: 'paid_months' });
    const summary = run.summary as { upcoming: { month: string; amount: number }[] };
    expect(summary.upcoming[0]).toMatchObject({ month: '2027-05', amount: 10 });
    expect((await jobFor(m.memberId))?.doneAt).not.toBeNull();
  });

  it('writes nothing new when neither the facts nor the result changed', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    await markEntriesDirty(t.db, m.memberId);
    clock.advance(60 * 60 * 1000);
    await processEntryJobs(deps, { memberId: m.memberId });
    expect(await runsOf(m.memberId)).toHaveLength(1);
  });

  it('a new fact writes a new run and keeps the old one (append-only)', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    const first = await latest(m.memberId);

    clock.set(ct('2027-05-02', '09:00:00'));
    await t.db.insert(payments).values({
      membershipId: m.membershipId,
      anetTransactionId: `R${m.memberId.slice(0, 12)}`,
      kind: 'recurring',
      status: 'captured',
      amountCents: 1000,
      periodStartAt: ct('2027-05-01'),
      periodEndAt: ct('2027-06-01'),
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      dueDate: '2027-05-01',
      approvedAt: ct('2027-05-01', '09:00:00'),
      submittedAt: ct('2027-05-01', '09:00:00'),
    });
    await processEntryJobs(deps, {});

    const runs = await runsOf(m.memberId);
    expect(runs).toHaveLength(2);
    expect((await latest(m.memberId)).total).toBe(20);
    expect(runs.find((r) => r.id === first.id)?.total).toBe(10);
    const edit = await t.db
      .update(entryRuns)
      .set({ total: 999 })
      .where(eq(entryRuns.id, first.id))
      .then(() => null)
      .catch((error: unknown) => error as { cause?: { message?: string } });
    expect(edit?.cause?.message).toMatch(/append-only/);
  });

  it('a refund (lifecycle code path) removes the month and says why (T-refund, REQ-ENT-5)', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    clock.set(ct('2027-04-20', '12:00:00'));
    await recordRefund(deps, {
      chargeTransId: m.chargeTransId,
      refundTransId: `F${m.memberId.slice(0, 12)}`,
      amountCents: 1000,
      at: clock.now(),
    });
    await processEntryJobs(deps, {});
    const run = await latest(m.memberId);
    expect(run.total).toBe(0);
    const removed = (run.summary as { removed: { month: string; reason: string }[] }).removed;
    expect(removed).toEqual([expect.objectContaining({ month: '2027-04', reason: 'refund' })]);
  });

  it('turning renewal off re-arms the member (membership trigger) and drops the upcoming renewal', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    await turnRenewalOff(deps, m.membershipId);
    expect((await jobFor(m.memberId))?.doneAt).toBeNull();
    await processEntryJobs(deps, {});
    const run = await latest(m.memberId);
    expect(run.total).toBe(10);
    expect((run.summary as { upcoming: unknown[] }).upcoming).toEqual([]);
  });
});

describe('entry ledger: time alone changes results (nightly pass)', () => {
  it('annual members earn the next month on the 1st; the close + July 1 upload make runs final (T41)', async () => {
    const m = await seed({ period: 'annual' });
    await processEntryJobs(deps, { memberId: m.memberId });
    expect((await latest(m.memberId)).total).toBe(20); // April 10 + bonus 10

    clock.set(ct('2027-05-01', '01:30:00'));
    expect(await rearmAllEntries(t.db)).toBe(1);
    await processEntryJobs(deps, {});
    expect((await latest(m.memberId)).total).toBe(30);

    clock.set(ct('2027-07-08', '01:30:00'));
    await rearmAllEntries(t.db);
    await processEntryJobs(deps, {});
    // Without the client's July 1 list the result can't be final yet (T41).
    expect(await latest(m.memberId)).toMatchObject({ status: 'provisional', total: 40 });

    await t.db.insert(subscriberListUploads).values({
      sweepstakesId: q2.id,
      fileSha256: 'a'.repeat(64),
      rowCount: 0,
      uploadedAt: ct('2027-07-01', '12:00:00'),
      uploadedBy: 'admin:test',
    });
    await markEntriesDirty(t.db, m.memberId); // uploads: the app marks (no trigger)
    await processEntryJobs(deps, {});
    expect(await latest(m.memberId)).toMatchObject({ status: 'final', total: 40 });
    expect(await runsOf(m.memberId)).toHaveLength(4);
  });

  it('the nightly re-arm leaves pending jobs in place and skips nobody', async () => {
    const a = await seed();
    const b = await seed({ tier: 'patron' });
    expect(await pendingEntryJobs(t.db)).toBe(2);
    expect(await rearmAllEntries(t.db)).toBe(0); // both still pending
    await processEntryJobs(deps, {});
    expect(await pendingEntryJobs(t.db)).toBe(0);
    expect(await rearmAllEntries(t.db)).toBe(2);
    expect((await latest(a.memberId)).total).toBe(10);
    expect((await latest(b.memberId)).total).toBe(25);
  });
});

describe('entry ledger: freeze, corrections, VIP, robustness', () => {
  it('after the NSC file the sweepstakes is frozen: later facts write no run', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    await t.db.insert(exports).values({
      sweepstakesId: q2.id,
      createdBy: 'admin:test',
      rowCount: 1,
      sha256: 'x'.repeat(64),
    });
    await recordRefund(deps, {
      chargeTransId: m.chargeTransId,
      refundTransId: `F${m.memberId.slice(0, 12)}`,
      amountCents: 1000,
      at: clock.now(),
    });
    expect((await recomputeEntries(deps, q2, m.memberId)).outcome).toBe('frozen');
    await processEntryJobs(deps, {});
    expect((await jobFor(m.memberId))?.doneAt).not.toBeNull();
    expect(await runsOf(m.memberId)).toHaveLength(1);
    expect((await latest(m.memberId)).total).toBe(10);
    await expect(
      addEntryCorrection(deps, {
        memberId: m.memberId,
        sweepstakesId: q2.id,
        amount: 5,
        reason: 'late fix',
        actor: 'dev:steve',
      }),
    ).rejects.toThrow(/NSC file was already made/);
  });

  it('T57: a chargeback recorded after the NSC file leaves the frozen run as it was sent (N6, D91)', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    await t.db.insert(exports).values({
      sweepstakesId: q2.id,
      createdBy: 'admin:test',
      rowCount: 1,
      sha256: 'y'.repeat(64),
    });
    await recordChargeback(deps, {
      chargeTransId: m.chargeTransId,
      at: clock.now(),
      actor: 'webhook',
    });
    expect((await recomputeEntries(deps, q2, m.memberId)).outcome).toBe('frozen');
    await processEntryJobs(deps, {});
    expect(await runsOf(m.memberId)).toHaveLength(1);
    expect((await latest(m.memberId)).total).toBe(10);
  });

  it('a developer correction is an input fact with an adjustment line (admins cannot edit, D39)', async () => {
    const m = await seed();
    await processEntryJobs(deps, { memberId: m.memberId });
    await addEntryCorrection(deps, {
      memberId: m.memberId,
      sweepstakesId: q2.id,
      amount: 5,
      reason: 'Ticket 12: entries missing after a gateway outage',
      actor: 'dev:steve',
    });
    const run = await latest(m.memberId);
    expect(run.total).toBe(15);
    expect(run.lines).toContainEqual(
      expect.objectContaining({ source: 'adjustment', amount: 5, month: null }),
    );
    await expect(
      addEntryCorrection(deps, {
        memberId: m.memberId,
        sweepstakesId: q2.id,
        amount: 0,
        reason: 'x',
        actor: 'dev',
      }),
    ).rejects.toThrow(/non-zero/);
  });

  it('VIP: the waitlist record is matched by email HMAC; verification re-arms the member (trigger)', async () => {
    const m = await seed();
    const signup = ct('2027-02-10', '09:00:00');
    const [sub] = await t.db
      .insert(waitlistSubscribers)
      .values({
        emailHmac: emailLookupHmac(lookupKey, `  ${m.email.toUpperCase()} `),
        emailEnc: 'enc',
        firstSubscribedAt: signup,
        status: 'subscribed',
      })
      .returning({ id: waitlistSubscribers.id });
    await t.db
      .insert(waitlistEvents)
      .values({ subscriberId: sub!.id, type: 'subscribe', source: 'website', occurredAt: signup });
    await markEntriesDirty(t.db, m.memberId); // waitlist facts: the app marks (no trigger)
    await processEntryJobs(deps, {});
    // Not verified yet: VIP pending, no doubled lines until the email is proven (D24).
    expect(await latest(m.memberId)).toMatchObject({ vipState: 'pending', total: 10 });

    await t.db
      .update(members)
      .set({ emailVerifiedAt: clock.now() })
      .where(eq(members.id, m.memberId));
    expect((await jobFor(m.memberId))?.doneAt).toBeNull(); // member trigger
    await processEntryJobs(deps, {});
    const run = await latest(m.memberId);
    expect(run).toMatchObject({ vipState: 'pending', total: 20 });
    expect(run.lines).toContainEqual(
      expect.objectContaining({ source: 'early_bird', month: '2027-04-01', amount: 10 }),
    );
  });

  it('VIP lost by an unsubscribe: the new run keeps the doubled months already earned, says why, and recomputing writes nothing (D64)', async () => {
    const m = await seed();
    const signup = ct('2027-02-10', '09:00:00');
    const [sub] = await t.db
      .insert(waitlistSubscribers)
      .values({
        emailHmac: emailLookupHmac(lookupKey, m.email),
        emailEnc: 'enc',
        firstSubscribedAt: signup,
        status: 'subscribed',
      })
      .returning({ id: waitlistSubscribers.id });
    await t.db
      .insert(waitlistEvents)
      .values({ subscriberId: sub!.id, type: 'subscribe', source: 'website', occurredAt: signup });
    await t.db
      .update(members)
      .set({ emailVerifiedAt: ct('2027-04-01', '12:00:00') })
      .where(eq(members.id, m.memberId));
    const renewal = async (month: string) =>
      t.db.insert(payments).values({
        membershipId: m.membershipId,
        anetTransactionId: `R${month}${m.memberId.slice(0, 8)}`,
        kind: 'recurring',
        status: 'captured',
        amountCents: 1000,
        periodStartAt: ct(`2027-${month}-01`),
        periodEndAt: ct(`2027-${month === '05' ? '06' : '07'}-01`),
        tierCode: 'explorer',
        billingPeriod: 'monthly',
        dueDate: `2027-${month}-01`,
        approvedAt: ct(`2027-${month}-01`, '09:00:00'),
        submittedAt: ct(`2027-${month}-01`, '09:00:00'),
      });

    clock.set(ct('2027-05-02', '09:00:00'));
    await renewal('05');
    await processEntryJobs(deps, {});
    expect(await latest(m.memberId)).toMatchObject({ vipState: 'pending', total: 40 });

    clock.set(ct('2027-05-12', '10:00:00'));
    await t.db.insert(waitlistEvents).values({
      subscriberId: sub!.id,
      type: 'unsubscribe',
      source: 'emailtool_webhook',
      occurredAt: ct('2027-05-12', '09:00:00'),
    });
    await markEntriesDirty(t.db, m.memberId); // waitlist facts: the app marks (no trigger)
    await processEntryJobs(deps, {});
    const lost = await latestRun(t.db, q2.id, m.memberId);
    expect(lost?.run).toMatchObject({
      vipState: 'lost',
      vipLostReason: 'unsubscribed',
      total: 40,
    });
    expect(
      lost?.lines
        .filter((x) => x.source === 'early_bird')
        .map((x) => ({ month: x.month, amount: x.amount, reason: x.reason }))
        .sort((a, b) => String(a.month).localeCompare(String(b.month))),
    ).toEqual([
      { month: '2027-04-01', amount: 10, reason: 'earned_before_vip_lost' },
      { month: '2027-05-01', amount: 10, reason: 'earned_before_vip_lost' },
    ]);
    expect(lost?.run.settings).toMatchObject({ eb_lost_doubling: 'keep_earned' });

    clock.set(ct('2027-06-02', '09:00:00'));
    await renewal('06');
    await processEntryJobs(deps, {});
    const june = await latest(m.memberId);
    expect(june.total).toBe(50); // June earned after the unsubscribe: not doubled
    expect(june.lines.filter((x) => x.source === 'early_bird')).toHaveLength(2);

    // Recomputing the same facts writes nothing new; the earlier runs are kept as they were.
    const before = (await runsOf(m.memberId)).length;
    await markEntriesDirty(t.db, m.memberId);
    await processEntryJobs(deps, {});
    await rearmAllEntries(t.db);
    await processEntryJobs(deps, {});
    const runs = await runsOf(m.memberId);
    expect(runs).toHaveLength(before);
    expect(runs.map((r) => r.total).sort((a, b) => a - b)).toEqual([40, 40, 50]);
  });

  it('the inputs hash ignores the order facts were loaded in and the time', async () => {
    const m = await seed();
    await t.db.insert(payments).values({
      membershipId: m.membershipId,
      anetTransactionId: `R${m.memberId.slice(0, 12)}`,
      kind: 'recurring',
      status: 'captured',
      amountCents: 1000,
      periodStartAt: ct('2027-05-01'),
      periodEndAt: ct('2027-06-01'),
      tierCode: 'explorer',
      billingPeriod: 'monthly',
      dueDate: '2027-05-01',
      approvedAt: ct('2027-05-01', '09:00:00'),
      submittedAt: ct('2027-05-01', '09:00:00'),
    });
    const input = await loadEntryInput(t.db, lookupKey, q2, m.memberId, clock.now());
    const shuffled = {
      ...input,
      asOf: ct('2027-06-01'),
      tiers: [...input.tiers].reverse(),
      facts: { ...input.facts, charges: [...input.facts.charges].reverse() },
    };
    expect(input.facts.charges).toHaveLength(2);
    const rules = q2.rulesVersion;
    expect(inputsHash(shuffled, rules)).toBe(inputsHash(input, rules));
    expect(
      inputsHash({ ...input, facts: { ...input.facts, emailVerifiedAt: clock.now() } }, rules),
    ).not.toBe(inputsHash(input, rules));
    // A new Official Rules version is recorded even if the numbers stay the same.
    expect(inputsHash(input, 'official-rules-final-v10')).not.toBe(inputsHash(input, rules));
  });

  it('a failing recompute is retried later with backoff and never loses the job', async () => {
    const missing = '00000000-0000-4000-8000-000000000001';
    await markEntriesDirty(t.db, missing);
    const summary = await processEntryJobs(deps, {});
    expect(summary).toMatchObject({ processed: 0, failed: 1 });
    const job = await jobFor(missing);
    expect(job).toMatchObject({ attempts: 1, lastError: 'Error' });
    expect(job?.doneAt).toBeNull();
    // Not due again yet (5 minutes, database clock).
    expect((await processEntryJobs(deps, {})).failed).toBe(0);
  });

  it('a job re-armed while it was being worked stays pending (no lost change)', async () => {
    const m = await seed();
    const [claimed] = await claimEntryJobs(t.db, undefined, 10);
    expect(claimed?.member_id).toBe(m.memberId);
    // A refund lands while the worker is recomputing: the payment trigger re-arms the job.
    await recordRefund(deps, {
      chargeTransId: m.chargeTransId,
      refundTransId: `F${m.memberId.slice(0, 12)}`,
      amountCents: 1000,
      at: clock.now(),
    });
    expect(await completeEntryJob(t.db, claimed!)).toBe(false);
    expect((await jobFor(m.memberId))?.doneAt).toBeNull();
    await processEntryJobs(deps, {});
    expect((await latest(m.memberId)).total).toBe(0);
    expect((await jobFor(m.memberId))?.doneAt).not.toBeNull();
  });

  it('two workers at once never do the same job twice (claims)', async () => {
    const a = await seed();
    const b = await seed({ tier: 'ambassador' });
    const [x, y] = await Promise.all([processEntryJobs(deps, {}), processEntryJobs(deps, {})]);
    expect(x.processed + y.processed).toBe(2);
    expect(await runsOf(a.memberId)).toHaveLength(1);
    expect(await runsOf(b.memberId)).toHaveLength(1);
  });

  it('a payment update (void) and a disqualification re-arm the member through the triggers', async () => {
    const m = await seed();
    await processEntryJobs(deps, {});
    await t.db
      .update(payments)
      .set({ status: 'voided', voidedAt: clock.now() })
      .where(eq(payments.anetTransactionId, m.chargeTransId));
    expect((await jobFor(m.memberId))?.doneAt).toBeNull();
    await processEntryJobs(deps, {});
    expect((await latest(m.memberId)).total).toBe(0);

    await t.db
      .update(members)
      .set({
        eligibilityStatus: 'disqualified',
        disqualifiedCode: 'duplicate_account',
        disqualifiedAt: clock.now(),
      })
      .where(eq(members.id, m.memberId));
    expect((await jobFor(m.memberId))?.doneAt).toBeNull();
    await processEntryJobs(deps, {});
    expect((await latest(m.memberId)).status).toBe('ineligible');
  });

  it('a member update that changes none of the entry facts does not re-arm', async () => {
    const m = await seed();
    await processEntryJobs(deps, {});
    await t.db
      .update(members)
      .set({ emailVerifiedAt: null, passwordHash: 'scrypt$placeholder' })
      .where(eq(members.id, m.memberId));
    expect((await jobFor(m.memberId))?.doneAt).not.toBeNull();
  });

  it('a clock behind the latest run never makes a new fact look old', async () => {
    const m = await seed();
    clock.set(ct('2027-04-20', '12:00:00'));
    await processEntryJobs(deps, {});
    const first = await latest(m.memberId);
    clock.set(ct('2027-04-20', '11:59:00')); // another instance, one minute behind
    await recordRefund(deps, {
      chargeTransId: m.chargeTransId,
      refundTransId: `F${m.memberId.slice(0, 12)}`,
      amountCents: 1000,
      at: clock.now(),
    });
    await processEntryJobs(deps, {});
    const second = await latest(m.memberId);
    expect(second.total).toBe(0);
    expect(second.computedAt.getTime()).toBe(first.computedAt.getTime());
    expect(await runsOf(m.memberId)).toHaveLength(2);
  });
});

describe('cron routes /v1/cron/entries and /v1/cron/entries-nightly', () => {
  it('need CRON_SECRET (404 without, 401 wrong), not the billing switch; only the nightly one re-arms', async () => {
    const secret = 'y'.repeat(40);
    const app = await createTestApp({
      now: '2027-04-15T17:00:00Z',
      env: { CRON_SECRET: secret },
      testDb: await cloneTestDb(template),
    });
    const off = await createTestApp({
      now: '2027-04-15T17:00:00Z',
      testDb: await cloneTestDb(template),
    });
    try {
      expect((await off.app.request('/v1/cron/entries')).status).toBe(404);
      const wrong = await app.app.request('/v1/cron/entries', {
        headers: { Authorization: 'Bearer nope' },
      });
      expect(wrong.status).toBe(401);
      const ok = await app.app.request('/v1/cron/entries', {
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        ok: true,
        entries: { processed: 0, failed: 0, remaining: false },
      });
      expect((await off.app.request('/v1/cron/entries-nightly')).status).toBe(404);
      const nightly = await app.app.request('/v1/cron/entries-nightly', {
        headers: { Authorization: `Bearer ${secret}` },
      });
      expect(nightly.status).toBe(200);
      expect(await nightly.json()).toMatchObject({ ok: true, rearmed: 0, entries: { failed: 0 } });
    } finally {
      await app.pg.close();
      await off.pg.close();
    }
  });
});
