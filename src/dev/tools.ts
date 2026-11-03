/**
 * Sandbox test tools for staging (M2.7, 12 §3): see one member's billing and entries, preview
 * their entries as of any date, and make a renewal due today so it can be tested without
 * waiting a month. Mounted ONLY with the test pages (sandbox Authorize.Net; local development,
 * or staging behind the staging login: routes/dev.ts). Synthetic test members only.
 */
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { getCurrentSweepstakes } from '../db/queries/catalog.js';
import {
  billingEvents,
  members,
  memberships,
  outbox,
  payments,
  renewalAttempts,
} from '../db/schema.js';
import { dueDate, billingDay } from '../domain/billing/schedule.js';
import { computeEntries, sweepstakesEnd } from '../domain/entries/engine.js';
import { buildNscFiles, pickTier, type ExportResult } from '../domain/export/nsc.js';
import type { FieldKey } from '../lib/crypto.js';
import {
  latestRun,
  loadEntryInput,
  loadRules,
  toEntrySweepstakes,
  type LedgerDeps,
} from '../domain/entries/ledger.js';
import { normalizeEmail } from '../domain/members/contact.js';
import { ApiError } from '../lib/errors.js';
import { log, maskEmail } from '../lib/log.js';
import { addDays, addMonthsClamped, ctToInstant, type Clock } from '../lib/time.js';

async function memberByEmail(db: Db, email: string): Promise<{ id: string; email: string }> {
  const [m] = await db
    .select({ id: members.id, email: members.email })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)));
  if (!m) throw new ApiError(404, 'NOT_FOUND', 'No member with that email.');
  return m;
}

const iso = (d: Date | null) => d?.toISOString() ?? null;

/**
 * Everything about one member's billing, for checking a test (MT2 cases): memberships, payments,
 * renewal tries, the webhooks about their transactions, queued jobs and the latest entry run.
 * No address, phone, date of birth or full email.
 */
export async function inspectMember(deps: { db: Db; clock: Clock }, email: string) {
  const { db } = deps;
  const found = await memberByEmail(db, email);
  const [member] = await db
    .select({
      emailVerifiedAt: members.emailVerifiedAt,
      eligibilityStatus: members.eligibilityStatus,
      cardBrand: members.cardBrand,
      cardLast4: members.cardLast4,
      hasProfile: sql<boolean>`${members.anetCustomerProfileId} is not null`,
    })
    .from(members)
    .where(eq(members.id, found.id));
  const ms = await db
    .select()
    .from(memberships)
    .where(eq(memberships.memberId, found.id))
    .orderBy(desc(memberships.startedAt));
  const ids = ms.map((m) => m.id);
  const pays = ids.length
    ? await db
        .select()
        .from(payments)
        .where(inArray(payments.membershipId, ids))
        .orderBy(payments.createdAt)
    : [];
  const tries = ids.length
    ? await db
        .select()
        .from(renewalAttempts)
        .where(inArray(renewalAttempts.membershipId, ids))
        .orderBy(renewalAttempts.createdAt)
    : [];
  const transIds = pays.map((p) => p.anetTransactionId).filter((t): t is string => Boolean(t));
  const events = transIds.length
    ? await db
        .select()
        .from(billingEvents)
        .where(sql`${billingEvents.payload} -> 'payload' ->> 'id' in ${transIds}`)
        .orderBy(billingEvents.receivedAt)
    : [];
  const jobs = await db
    .select()
    .from(outbox)
    .where(
      or(
        sql`${outbox.payload} ->> 'memberId' = ${found.id}`,
        ...(ids.length ? [sql`${outbox.payload} ->> 'membershipId' in ${ids}`] : []),
      ),
    )
    .orderBy(outbox.createdAt);
  const s = await getCurrentSweepstakes(db, deps.clock.now());
  const run = await latestRun(db, s.id, found.id);

  return {
    member: {
      id: found.id,
      email: maskEmail(found.email),
      emailVerified: member?.emailVerifiedAt !== null,
      eligibilityStatus: member?.eligibilityStatus ?? null,
      card: { brand: member?.cardBrand ?? null, last4: member?.cardLast4 ?? null },
      storedProfile: Boolean(member?.hasProfile),
    },
    memberships: ms.map((m) => ({
      id: m.id,
      plan: `${m.tierCode} ${m.billingPeriod}`,
      status: m.status,
      priceCents: m.priceCents,
      billingOwner: m.billingOwner,
      renewalOff: m.cancelAtPeriodEnd,
      currentPeriod: [iso(m.currentPeriodStartAt), iso(m.currentPeriodEndAt)],
      billingAnchorDate: m.billingAnchorDate,
      billingCyclesPaid: m.billingCyclesPaid,
      nextBillingDate: m.nextBillingDate,
      pastDueDate: m.pastDueDate,
      pendingChange: m.pendingTierCode ? `${m.pendingTierCode} ${m.pendingBillingPeriod}` : null,
      ended: m.endedAt ? { at: iso(m.endedAt), reason: m.endReason } : null,
    })),
    payments: pays.map((p) => ({
      kind: p.kind,
      status: p.status,
      amountCents: p.amountCents,
      transId: p.anetTransactionId,
      plan: p.tierCode ? `${p.tierCode} ${p.billingPeriod}` : null,
      dueDate: p.dueDate,
      period: [iso(p.periodStartAt), iso(p.periodEndAt)],
      approvedAt: iso(p.approvedAt),
      voidedAt: iso(p.voidedAt),
      billingErrorAt: iso(p.billingErrorAt),
      reversedAt: iso(p.reversedAt),
    })),
    renewalTries: tries.map((t) => ({
      dueDate: t.dueDate,
      kind: t.kind,
      seq: t.seq,
      state: t.state,
      amountCents: t.amountCents,
      invoiceNumber: t.invoiceNumber,
      transId: t.anetTransactionId,
      errorCode: t.errorCode,
      chargedAt: iso(t.chargeAttemptedAt),
      completedAt: iso(t.completedAt),
    })),
    webhooks: events.map((e) => ({
      eventType: e.eventType,
      receivedAt: iso(e.receivedAt),
      processedAt: iso(e.processedAt),
      outcome: e.outcome,
      attempts: e.attempts,
    })),
    jobs: jobs.map((j) => ({ type: j.type, done: j.doneAt !== null, attempts: j.attempts })),
    entries: run
      ? {
          sweepstakes: s.code,
          status: run.run.status,
          total: run.run.total,
          vipState: run.run.vipState,
          computedAt: iso(run.run.computedAt),
          lines: run.lines.map((l) => ({
            month: l.month,
            source: l.source,
            amount: l.amount,
            reason: l.reason,
          })),
        }
      : null,
  };
}

/**
 * The entry engine for one member as of any moment (read-only, stores nothing): e.g. the
 * final result as of 2027-07-08 today (MT2-12).
 */
export async function previewEntries(deps: LedgerDeps, email: string, asOf: Date) {
  const found = await memberByEmail(deps.db, email);
  const s = await getCurrentSweepstakes(deps.db, deps.clock.now());
  const input = await loadEntryInput(deps.db, deps.lookupKey, s, found.id, asOf);
  return {
    member: maskEmail(found.email),
    sweepstakes: s.code,
    asOf,
    result: computeEntries(input),
  };
}

/**
 * Makes the member's renewal due today (CT), or `inDays` from today, so the billing run charges
 * it then (and, 5 days ahead, the renewal reminder is due now: M3 staging demo). Moves the
 * billing anchor so the schedule still adds up (an anchor and cycle count whose due date is the
 * target day; month ends need more than one cycle, e.g. Oct 31 = Aug 31 + 2 months), and ends
 * the paid period that day. Test only: refused while a renewal try is open.
 */
export async function makeRenewalDue(
  deps: { db: Db; clock: Clock },
  email: string,
  inDays = 0,
): Promise<{ membershipId: string; nextBillingDate: string }> {
  const found = await memberByEmail(deps.db, email);
  const today = addDays(billingDay(deps.clock.now()), inDays);
  return deps.db.transaction(async (tx) => {
    const [m] = await tx
      .select()
      .from(memberships)
      .where(
        and(
          eq(memberships.memberId, found.id),
          eq(memberships.status, 'active'),
          eq(memberships.billingOwner, 'backend'),
          eq(memberships.cancelAtPeriodEnd, false),
        ),
      )
      .orderBy(desc(memberships.startedAt))
      .limit(1);
    if (!m) {
      throw new ApiError(409, 'MEMBERSHIP_STATE', 'No active, renewing membership to make due.');
    }
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${m.id}`}))`);
    const [open] = await tx
      .select({ id: renewalAttempts.id })
      .from(renewalAttempts)
      .where(
        and(
          eq(renewalAttempts.membershipId, m.id),
          inArray(renewalAttempts.state, ['charging', 'held']),
        ),
      )
      .limit(1);
    if (open) throw new ApiError(409, 'MEMBERSHIP_STATE', 'A renewal try is still open.');

    const months = m.billingPeriod === 'annual' ? 12 : 1;
    let schedule: { anchor: string; cycles: number } | null = null;
    for (let n = 1; n <= 48 && !schedule; n++) {
      const anchor = addMonthsClamped(today, -months * n);
      if (dueDate(anchor, m.billingPeriod, n) === today) schedule = { anchor, cycles: n };
    }
    if (!schedule) throw new Error('No billing anchor lands on today');
    // The paid period now ends today at 00:00 CT, unless it only started after that (a member
    // who joined today): a period can't end before it starts.
    const end = ctToInstant(today);
    await tx
      .update(memberships)
      .set({
        billingAnchorDate: schedule.anchor,
        billingCyclesPaid: schedule.cycles,
        nextBillingDate: today,
        currentPeriodEndAt:
          m.currentPeriodStartAt && end <= m.currentPeriodStartAt ? m.currentPeriodEndAt : end,
      })
      .where(eq(memberships.id, m.id));
    log.warn('TEST TOOL: renewal date moved', { membershipId: m.id, nextBillingDate: today });
    return { membershipId: m.id, nextBillingDate: today };
  });
}

/**
 * Staging rehearsal of the NSC file (M4.5): the file and the internal report as they would be on
 * `asOf`, computed in memory from today's facts with the real file builder. Nothing is recorded,
 * nothing is frozen, the entry ledger is not touched. Provisional results count (nothing is
 * final before the close and the July 1 list). Test only (the staging test-page password).
 */
export async function rehearseNscExport(
  deps: LedgerDeps & { fieldKeys: FieldKey[] },
  asOf: Date,
): Promise<{ sweepstakes: string; asOf: string; rows: number; csv: string; reportCsv: string }> {
  const s = await getCurrentSweepstakes(deps.db, asOf);
  const rules = await loadRules(deps.db, s.id);
  const end = sweepstakesEnd(toEntrySweepstakes(s)).toISOString();
  const ids = (
    await deps.db
      .selectDistinct({ id: members.id })
      .from(members)
      .where(
        sql`exists (select 1 from app.memberships ms where ms.member_id = ${members.id}
          and ms.started_at < ${end}::timestamptz)`,
      )
  ).map((r) => r.id);
  const results: ExportResult[] = [];
  for (const id of ids) {
    const [member] = await deps.db.select().from(members).where(eq(members.id, id));
    const input = await loadEntryInput(deps.db, deps.lookupKey, s, id, asOf, rules);
    const result = computeEntries(input);
    results.push({
      member: member!,
      status: result.status,
      total: result.total,
      vipState: result.vip.state,
      tier: pickTier(
        result.lines.map((l) => ({ source: l.source, month: l.month, tier: l.tierCode })),
      ),
    });
  }
  const files = buildNscFiles(results, {
    includeZero: rules.settings.export_include_zero_entries,
    perPersonCap: s.perPersonCap,
    fieldKeys: deps.fieldKeys,
    rehearsal: true,
  });
  return {
    sweepstakes: s.code,
    asOf: asOf.toISOString(),
    rows: files.rowCount,
    csv: files.csv,
    reportCsv: files.reportCsv,
  };
}
