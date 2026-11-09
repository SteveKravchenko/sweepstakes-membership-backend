/**
 * Renewals run from our backend against the customer profile stored at checkout (D46,
 * docs/source/slack-steve-kirill-billing.md). No ARB.
 *
 * The rules this file exists to keep (the same as the checkout, D34/D35):
 * 1. NEVER CHARGE TWICE. A try is opened under a per-membership lock, after re-reading the
 *    membership, and the database allows at most ONE try per membership and due date that may
 *    have charged or still can (`charging`, `held`, `approved`), whatever its kind: a day-3
 *    retry and a member's fix can never both charge. A try is worked on under a lease whose
 *    token every write checks. A charge whose answer is lost stays `charging` and is looked up
 *    by invoice number after a delay; only a SUCCESSFUL lookup that finds nothing allows
 *    another charge. A held charge is checked again until Authorize.Net decides it.
 * 2. ONE BILLING OWNER. Only memberships with billing_owner = 'backend' are charged; legacy
 *    ARB memberships are handed over explicitly (transition.ts).
 * 3. PAYMENT FACTS DRIVE ENTRIES. Every approved, held or declined charge is a `payments` row
 *    with its plan, due date, period and approval time: exactly what the entry engine reads.
 *
 * The daily run (cron, D28): resolve lost and held answers, expire memberships whose renewal
 * is off, charge what is due, retry once on day 3, end memberships not fixed in 7 days (A10).
 * Hardened after an independent review (D47).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { findTier, getCurrentSweepstakes } from '../../db/queries/catalog.js';
import {
  members,
  membershipChanges,
  memberships,
  outbox,
  payments,
  renewalAttempts,
  ruleSettings,
  sweepstakes,
  tiers,
} from '../../db/schema.js';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client.js';
import {
  MAX_LOOKUP_AGE_MS,
  type ChargeOutcome,
  type PaymentGateway,
} from '../../integrations/authorizenet/gateway.js';
import { log } from '../../lib/log.js';
import { addDays, ctDate, ctToInstant, type Clock } from '../../lib/time.js';
import { DEFAULT_ENTRY_SETTINGS, parseEntrySettings } from '../entries/settings.js';
import { planVariant } from '../plans/index.js';
import { sweepstakesCureDays } from '../sweepstakes/manage.js';
import type { BillingPeriod } from './periods.js';
import { billingDay, nextRenewal, planName, type Plan } from './schedule.js';

/** A try is worked on under this lease; every gateway call is bounded by the 25 s timeout. */
export const RENEWAL_LEASE_MS = 120_000;
/** Look up a lost answer only this long after the call STARTED (R3, 08 §13). */
export const RENEWAL_LOOKUP_DELAY_MS = 10 * 60_000;
/**
 * No retry or fix starts this close to its deadline: the approval is stamped when the answer
 * comes, so a charge started at 23:59:59 could be approved after the close and earn nothing
 * (review of D62).
 */
export const FIX_DEADLINE_MARGIN_MS = 2 * 60_000;
/**
 * Gateway refusals that mean the stored card/profile can't be charged any more: the member has
 * to update the card, so they count as a decline (past due), not as a system error.
 */
export const PROFILE_GONE_CODES = new Set(['E00040', 'E00121']);

export interface BillingPolicy {
  /** Days after the failed charge for the automatic retry (A10: one retry, on day 3). */
  retryDays: readonly number[];
  /** The fix window: a failed charge can be fixed until the end of the CT day it + this. */
  cureDays: number;
}

export const DEFAULT_BILLING_POLICY: BillingPolicy = {
  retryDays: DEFAULT_ENTRY_SETTINGS.failed_payment_retry_days,
  cureDays: DEFAULT_ENTRY_SETTINGS.failed_payment_cure_days,
};

/** The retry and fix-window days from the current sweepstakes' rule settings (03 §4). */
export async function loadBillingPolicy(db: Db, now: Date): Promise<BillingPolicy> {
  const current = await getCurrentSweepstakes(db, now);
  const rows = await db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, current.id));
  const settings = parseEntrySettings(rows);
  return {
    retryDays: settings.failed_payment_retry_days,
    cureDays: settings.failed_payment_cure_days,
  };
}

export interface BillingDeps {
  db: Db;
  clock: Clock;
  gateway: PaymentGateway;
  policy?: BillingPolicy;
}

type Membership = typeof memberships.$inferSelect;
type Attempt = typeof renewalAttempts.$inferSelect;
type AttemptKind = Attempt['kind'];
type AttemptState = Attempt['state'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Tries that may have charged or still can: at most one per membership and due date. */
const OPEN_OR_PAID: AttemptState[] = ['charging', 'held', 'approved'];

export type TryResult =
  | { kind: 'approved'; attemptId: string; paymentId: string }
  | { kind: 'held'; attemptId: string }
  | { kind: 'declined'; attemptId: string }
  /** Provably nothing charged (request rejected, or a lookup found nothing). */
  | { kind: 'failed'; attemptId: string; code: string }
  /** The answer was lost (or the hold is still open): looked at again later, never re-charged. */
  | { kind: 'unknown'; attemptId: string }
  | { kind: 'skipped'; reason: string };

export interface BillingRunSummary {
  approved: number;
  held: number;
  declined: number;
  failed: number;
  unknown: number;
  skipped: number;
  ended: number;
  expired: number;
  errors: number;
}

/** This worker no longer holds the try's lease: stop, write nothing more. */
class LeaseLostError extends Error {
  override name = 'LeaseLostError';
}

// ---------------------------------------------------------------------------
// The daily run
// ---------------------------------------------------------------------------

export async function runBilling(deps: BillingDeps): Promise<BillingRunSummary> {
  const policy = deps.policy ?? DEFAULT_BILLING_POLICY;
  const summary: BillingRunSummary = {
    approved: 0,
    held: 0,
    declined: 0,
    failed: 0,
    unknown: 0,
    skipped: 0,
    ended: 0,
    expired: 0,
    errors: 0,
  };
  const count = (r: TryResult): void => {
    summary[r.kind] += 1;
  };
  const guarded = async (what: string, id: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      summary.errors += 1;
      log.error(`ALERT: billing ${what} failed`, { id, error });
    }
  };

  // 1. Lost answers and open holds first: a membership with an open try is never charged again.
  for (const a of await staleTries(deps, 'charging')) {
    await guarded('lookup', a.id, async () => count(await resolveTry(deps, a.id)));
  }
  for (const a of await staleTries(deps, 'held')) {
    await guarded('hold check', a.id, async () => count(await resolveHeldTry(deps, a.id)));
  }

  const now = deps.clock.now();
  const today = billingDay(now);
  const backend = eq(memberships.billingOwner, 'backend');

  // 2. Renewal turned off and the paid time is over.
  const expiring = await deps.db
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        backend,
        eq(memberships.status, 'active'),
        eq(memberships.cancelAtPeriodEnd, true),
        lte(memberships.currentPeriodEndAt, now),
      ),
    );
  for (const { id } of expiring) {
    await guarded('expiry', id, async () => {
      if (await expireRenewalOff(deps, id)) summary.expired += 1;
    });
  }

  // 3. Renewals due today (or missed on an earlier day).
  const due = await deps.db
    .select({ id: memberships.id, nextBillingDate: memberships.nextBillingDate })
    .from(memberships)
    .where(
      and(
        backend,
        eq(memberships.status, 'active'),
        eq(memberships.cancelAtPeriodEnd, false),
        lte(memberships.nextBillingDate, today),
      ),
    );
  for (const m of due) {
    await guarded('renewal', m.id, async () => {
      const result = await chargeTry(deps, m.id, 'due');
      count(result);
      if (
        result.kind === 'failed' &&
        m.nextBillingDate &&
        today > addDays(m.nextBillingDate, policy.cureDays)
      ) {
        // A system problem (not the member's card) has kept this renewal from being charged.
        log.error('ALERT: renewal still not charged long after its due date', {
          membershipId: m.id,
          dueDate: m.nextBillingDate,
        });
      }
    });
  }

  // 4. Past due: the automatic retry, or the end when the fix window is over.
  const pastDue = await deps.db
    .select()
    .from(memberships)
    .where(and(backend, eq(memberships.status, 'past_due')));
  for (const m of pastDue) {
    await guarded('past-due step', m.id, async () => {
      const start = await fixWindowStart(deps.db, m.id, m.pastDueDate!);
      if (now >= (await fixDeadline(deps.db, m.id, m.pastDueDate!, policy))) {
        if (await endNotFixed(deps, m.id)) summary.ended += 1;
        return;
      }
      const retryDue = policy.retryDays.some((d) => today >= addDays(start, d));
      if (retryDue && !m.cancelAtPeriodEnd) count(await chargeTry(deps, m.id, 'retry'));
    });
  }

  log.info('Billing run finished', { ...summary });
  return summary;
}

/** The first moment after the fix window: 00:00 CT the day after the window's start + cure days. */
export function fixWindowEnd(windowStartDate: string, policy: BillingPolicy): Date {
  return ctToInstant(addDays(windowStartDate, policy.cureDays + 1));
}

/**
 * When a missed charge can no longer be fixed: the end of its fix window, but never after the
 * close of the sweepstakes the charge belongs to (00:00 CT the day after its last day + cure
 * days, as the entry engine's close). Normally they are the same moment; only a window that
 * started late (a void learned in July, an outage) is cut, so nobody is charged after the close
 * for a month that could no longer earn entries (decision 5, review of D55 → D62).
 */
export async function fixDeadline(
  db: Db | Tx,
  membershipId: string,
  dueDate: string,
  policy: BillingPolicy,
): Promise<Date> {
  const windowStart = await fixWindowStart(db, membershipId, dueDate);
  const due = ctToInstant(dueDate);
  const ends = await db
    .select({
      id: sweepstakes.id,
      start: sweepstakes.periodStartAt,
      end: sweepstakes.periodEndAt,
      early: sweepstakes.effectiveEndAt,
    })
    .from(sweepstakes)
    .orderBy(asc(sweepstakes.periodStartAt)); // deterministic, even if two overlapped by mistake
  for (const s of ends) {
    const end = s.early && s.early < s.end ? s.early : s.end;
    if (due < s.start || due >= end) continue;
    // The window and the close use the cure days of the sweepstakes this charge belongs to, not
    // the current one's (M4.0): a later drawing with other settings doesn't change an old charge.
    const cureDays = await sweepstakesCureDays(db, s.id);
    const windowEnd = fixWindowEnd(windowStart, { ...policy, cureDays });
    const lastDay = ctDate(new Date(end.getTime() - 1));
    const close = ctToInstant(addDays(lastDay, cureDays + 1));
    return close < windowEnd ? close : windowEnd;
  }
  return fixWindowEnd(windowStart, policy);
}

/**
 * The fix window starts on the day of the first failed charge (A10). Normally that is the due
 * date; if our daily run was late, it is the later day the charge actually failed, so a member
 * never loses days of the window to an outage; for a paid charge voided later, the day we
 * learned it (03 §2, D47).
 */
export async function fixWindowStart(
  db: Db | Tx,
  membershipId: string,
  dueDate: string,
): Promise<string> {
  const [first] = await db
    .select({ at: renewalAttempts.chargeAttemptedAt, done: renewalAttempts.completedAt })
    .from(renewalAttempts)
    .where(
      and(
        eq(renewalAttempts.membershipId, membershipId),
        eq(renewalAttempts.dueDate, dueDate),
        eq(renewalAttempts.kind, 'due'),
      ),
    );
  const failedAt = first?.at ?? first?.done;
  const voided = await db
    .select({ at: payments.voidedAt })
    .from(payments)
    .where(
      and(
        eq(payments.membershipId, membershipId),
        eq(payments.dueDate, dueDate),
        isNotNull(payments.voidedAt),
      ),
    );
  const days = [dueDate, ...(failedAt ? [ctDate(failedAt)] : [])];
  for (const v of voided) if (v.at) days.push(ctDate(v.at));
  return days.sort().at(-1)!;
}

// ---------------------------------------------------------------------------
// One try
// ---------------------------------------------------------------------------

/**
 * Starts one charge try for a membership: `due` on the billing date, `retry` (day 3) or `fix`
 * (the member updated the card). Returns `skipped` when there is nothing to do or another
 * try for that billing date is open or paid.
 */
export async function chargeTry(
  deps: BillingDeps,
  membershipId: string,
  kind: AttemptKind,
): Promise<TryResult> {
  try {
    return await startTry(deps, membershipId, kind);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    // Another worker took the try over (e.g. the lookup after a lost answer): it finishes it.
    log.warn('Renewal try lost its lease; another worker is finishing it', { membershipId });
    return { kind: 'skipped', reason: 'lease_lost' };
  }
}

async function startTry(
  deps: BillingDeps,
  membershipId: string,
  kind: AttemptKind,
): Promise<TryResult> {
  const opened = await openTry(deps, membershipId, kind);
  if ('skip' in opened) return { kind: 'skipped', reason: opened.skip };
  const { attempt, memberId } = opened;

  const [member] = await deps.db
    .select({
      customerProfileId: members.anetCustomerProfileId,
      paymentProfileId: members.anetPaymentProfileId,
    })
    .from(members)
    .where(eq(members.id, memberId));
  if (!member?.customerProfileId || !member.paymentProfileId) {
    log.error('ALERT: no stored payment profile for a renewal', { membershipId });
    return applyOutcome(deps, attempt, {
      kind: 'declined',
      transId: null,
      reasonCode: 'NO_PROFILE',
      cardProblem: true,
    });
  }

  const tier = await findTier(deps.db, attempt.tierCode);
  const started = await guardedUpdate(deps.db, attempt, {
    chargeAttemptedAt: deps.clock.now(),
    lockedUntil: new Date(deps.clock.now().getTime() + RENEWAL_LEASE_MS),
  });

  let outcome: ChargeOutcome;
  try {
    outcome = await deps.gateway.chargeProfile({
      refId: started.invoiceNumber,
      invoiceNumber: started.invoiceNumber,
      description: `${planName(tier ?? { name: started.tierCode }, started.billingPeriod)} renewal ${started.dueDate}`,
      amountCents: started.amountCents,
      profile: {
        customerProfileId: member.customerProfileId,
        paymentProfileId: member.paymentProfileId,
      },
    });
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    return leaveUnknown(deps, started, error.message);
  }
  log.info('Renewal charge answered', { attemptId: started.id, kind, outcome: outcome.kind });
  return applyOutcome(deps, started, outcome);
}

interface TrySpec {
  kind: AttemptKind;
  dueDate: string;
  plan: Plan;
  amountCents: number;
  periodStart: Date;
  periodEnd: Date;
}

/**
 * Opens a try under a per-membership lock: re-reads the membership, works out what to charge,
 * and inserts the try (or takes over a `failed` one with the current terms). The partial unique
 * index makes a second open try for the same billing date impossible even without the lock.
 */
async function openTry(
  deps: BillingDeps,
  membershipId: string,
  kind: AttemptKind,
): Promise<{ attempt: Attempt; memberId: string } | { skip: string }> {
  const policy = deps.policy ?? DEFAULT_BILLING_POLICY;
  const now = deps.clock.now();
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${membershipId}`}))`);
    const [m] = await tx.select().from(memberships).where(eq(memberships.id, membershipId));
    if (!m) return { skip: 'no_membership' };
    if (m.billingOwner !== 'backend') return { skip: `owner_${m.billingOwner}` };

    const spec = await trySpec(tx, m, kind, now, policy);
    if ('skip' in spec) return spec;

    const lease = {
      state: 'charging' as const,
      invoiceNumber: newInvoiceNumber(),
      leaseToken: randomUUID(),
      lockedUntil: new Date(now.getTime() + RENEWAL_LEASE_MS),
      chargeAttemptedAt: null,
      errorCode: null,
      completedAt: null,
      tierCode: spec.plan.tierCode,
      billingPeriod: spec.plan.billingPeriod,
      amountCents: spec.amountCents,
      periodStartAt: spec.periodStart,
      periodEndAt: spec.periodEnd,
    };
    let seq = 1;
    if (kind === 'fix') {
      const [row] = await tx
        .select({ max: sql<number>`coalesce(max(${renewalAttempts.seq}), 0)` })
        .from(renewalAttempts)
        .where(
          and(
            eq(renewalAttempts.membershipId, m.id),
            eq(renewalAttempts.dueDate, spec.dueDate),
            eq(renewalAttempts.kind, 'fix'),
          ),
        );
      seq = Number(row?.max ?? 0) + 1;
    }
    const [created] = await tx
      .insert(renewalAttempts)
      .values({ membershipId: m.id, dueDate: spec.dueDate, kind, seq, ...lease })
      .onConflictDoNothing()
      .returning();
    if (created) return { attempt: created, memberId: m.memberId };

    // Take over a try that provably charged nothing, with today's terms (e.g. a cancelled
    // plan change is not charged).
    const [reclaimed] = await tx
      .update(renewalAttempts)
      .set(lease)
      .where(
        and(
          eq(renewalAttempts.membershipId, m.id),
          eq(renewalAttempts.dueDate, spec.dueDate),
          eq(renewalAttempts.kind, kind),
          eq(renewalAttempts.seq, seq),
          eq(renewalAttempts.state, 'failed'),
        ),
      )
      .returning();
    return reclaimed ? { attempt: reclaimed, memberId: m.memberId } : { skip: 'try_exists' };
  });
}

/** What a try charges, or why there is nothing to charge. Runs under the membership lock. */
async function trySpec(
  tx: Tx,
  m: Membership,
  kind: AttemptKind,
  now: Date,
  policy: BillingPolicy,
): Promise<TrySpec | { skip: string }> {
  const openOrPaid = async (dueDate: string): Promise<boolean> => {
    const rows = await tx
      .select({ id: renewalAttempts.id })
      .from(renewalAttempts)
      .where(
        and(
          eq(renewalAttempts.membershipId, m.id),
          eq(renewalAttempts.dueDate, dueDate),
          inArray(renewalAttempts.state, OPEN_OR_PAID),
        ),
      );
    return rows.length > 0;
  };

  if (kind === 'due') {
    if (m.status !== 'active' || m.cancelAtPeriodEnd) return { skip: 'not_renewing' };
    if (!m.nextBillingDate || !m.billingAnchorDate) return { skip: 'no_schedule' };
    if (m.nextBillingDate > billingDay(now)) return { skip: 'not_due' };
    if (await openOrPaid(m.nextBillingDate)) return { skip: 'open_or_done' };
    const terms = nextRenewal({
      tierCode: m.tierCode,
      billingPeriod: m.billingPeriod,
      billingAnchorDate: m.billingAnchorDate,
      billingCyclesPaid: m.billingCyclesPaid,
      pending:
        m.pendingTierCode && m.pendingBillingPeriod
          ? { tierCode: m.pendingTierCode, billingPeriod: m.pendingBillingPeriod }
          : null,
    });
    if (terms.dueDate !== m.nextBillingDate) {
      log.error('ALERT: billing schedule mismatch', {
        membershipId: m.id,
        nextBillingDate: m.nextBillingDate,
        computed: terms.dueDate,
      });
      return { skip: 'schedule_mismatch' };
    }
    const samePlan =
      terms.plan.tierCode === m.tierCode && terms.plan.billingPeriod === m.billingPeriod;
    // Existing members keep their price; a plan change takes the new plan's current price.
    const amountCents = samePlan
      ? m.priceCents
      : await priceOf(tx, terms.plan.tierCode, terms.plan.billingPeriod);
    return {
      kind,
      dueDate: terms.dueDate,
      plan: terms.plan,
      amountCents,
      periodStart: terms.periodStart,
      periodEnd: terms.periodEnd,
    };
  }

  // A retry or fix repeats the failed charge: same due date, plan, price and period (03 §2).
  if (m.status !== 'past_due' || !m.pastDueDate) return { skip: 'not_past_due' };
  const deadline = await fixDeadline(tx, m.id, m.pastDueDate, policy);
  if (now.getTime() >= deadline.getTime() - FIX_DEADLINE_MARGIN_MS) {
    return { skip: 'fix_window_over' };
  }
  if (kind === 'retry' && m.cancelAtPeriodEnd) return { skip: 'renewal_off' };
  if (await openOrPaid(m.pastDueDate)) return { skip: 'open_or_done' };
  const [failed] = await tx
    .select()
    .from(renewalAttempts)
    .where(
      and(
        eq(renewalAttempts.membershipId, m.id),
        eq(renewalAttempts.dueDate, m.pastDueDate),
        eq(renewalAttempts.kind, 'due'),
      ),
    );
  if (!failed) return { skip: 'no_failed_charge' };
  return {
    kind,
    dueDate: failed.dueDate,
    plan: { tierCode: failed.tierCode, billingPeriod: failed.billingPeriod },
    amountCents: failed.amountCents,
    periodStart: failed.periodStartAt,
    periodEnd: failed.periodEndAt,
  };
}

async function priceOf(tx: Tx, tierCode: string, period: BillingPeriod): Promise<number> {
  const [tier] = await tx.select().from(tiers).where(eq(tiers.code, tierCode));
  if (!tier) throw new Error(`Unknown tier: ${tierCode}`);
  return planVariant(tier, period).priceCents;
}

/** `VFR` + 16 hex = 19 alphanumeric chars (≤ 20 for invoiceNumber and refId). */
function newInvoiceNumber(): string {
  return `VFR${randomBytes(8).toString('hex').toUpperCase()}`;
}

/** Writes to a try only while this worker holds its lease and it is still in `expected`. */
async function guardedUpdate(
  db: Db | Tx,
  attempt: Attempt,
  set: Partial<typeof renewalAttempts.$inferInsert>,
  expected: AttemptState = 'charging',
): Promise<Attempt> {
  const [row] = await db
    .update(renewalAttempts)
    .set(set)
    .where(
      and(
        eq(renewalAttempts.id, attempt.id),
        eq(renewalAttempts.state, expected),
        attempt.leaseToken
          ? eq(renewalAttempts.leaseToken, attempt.leaseToken)
          : isNull(renewalAttempts.leaseToken),
      ),
    )
    .returning();
  if (!row) throw new LeaseLostError(`Lease lost on renewal try ${attempt.id}`);
  return row;
}

async function leaveUnknown(
  deps: BillingDeps,
  attempt: Attempt,
  reason: string,
): Promise<TryResult> {
  // Released, still `charging`: the lookup after the delay decides (never charged again here).
  await guardedUpdate(deps.db, attempt, { lockedUntil: null });
  log.error('ALERT: renewal charge outcome unknown; it will be looked up', {
    attemptId: attempt.id,
    reason,
  });
  return { kind: 'unknown', attemptId: attempt.id };
}

// ---------------------------------------------------------------------------
// Outcomes
// ---------------------------------------------------------------------------

/**
 * Records a charge's outcome. `approvedAt` is when the money moved: for a charge found later
 * by a lookup, the time the call was made, not the time we found out (entries compare it with
 * the end and the close, 03 §2).
 */
async function applyOutcome(
  deps: BillingDeps,
  attempt: Attempt,
  outcome: ChargeOutcome,
  options: { approvedAt?: Date } = {},
): Promise<TryResult> {
  const at = deps.clock.now();
  if (outcome.kind === 'error' && PROFILE_GONE_CODES.has(outcome.code)) {
    log.error(
      'ALERT: stored payment profile can no longer be charged; member must update the card',
      {
        attemptId: attempt.id,
        code: outcome.code,
      },
    );
    return applyOutcome(deps, attempt, {
      kind: 'declined',
      transId: null,
      reasonCode: outcome.code,
      cardProblem: true,
    });
  }
  switch (outcome.kind) {
    case 'unknown':
      return leaveUnknown(deps, attempt, outcome.reason);
    case 'error':
      await guardedUpdate(deps.db, attempt, {
        state: 'failed',
        errorCode: outcome.code,
        lockedUntil: null,
        completedAt: at,
      });
      log.error('ALERT: renewal charge rejected by the gateway; nothing charged', {
        attemptId: attempt.id,
        code: outcome.code,
      });
      return { kind: 'failed', attemptId: attempt.id, code: outcome.code };
    case 'declined':
      await deps.db.transaction(async (tx) => {
        const paymentId = outcome.transId
          ? await insertPayment(tx, attempt, 'declined', outcome.transId, null)
          : null;
        await guardedUpdate(tx, attempt, {
          state: 'declined',
          anetTransactionId: outcome.transId,
          paymentId,
          errorCode: outcome.reasonCode,
          lockedUntil: null,
          completedAt: at,
        });
        await markPastDue(tx, attempt, at);
      });
      return { kind: 'declined', attemptId: attempt.id };
    case 'held_for_review':
      // Held = failed until approved (03 §2); checked again every run until decided.
      await deps.db.transaction(async (tx) => {
        const paymentId = await insertPayment(
          tx,
          attempt,
          'held_for_review',
          outcome.transId,
          null,
        );
        await guardedUpdate(tx, attempt, {
          state: 'held',
          anetTransactionId: outcome.transId,
          paymentId,
          lockedUntil: null,
        });
        await markPastDue(tx, attempt, at);
      });
      log.warn('Renewal held for review', { attemptId: attempt.id });
      return { kind: 'held', attemptId: attempt.id };
    case 'approved': {
      const approvedAt = options.approvedAt ?? at;
      const paymentId = await deps.db.transaction(async (tx) => {
        const id = await insertPayment(tx, attempt, 'captured', outcome.transId, approvedAt);
        await guardedUpdate(tx, attempt, {
          state: 'approved',
          anetTransactionId: outcome.transId,
          paymentId: id,
          lockedUntil: null,
          completedAt: at,
        });
        await advanceMembership(tx, attempt, at);
        return id;
      });
      return { kind: 'approved', attemptId: attempt.id, paymentId };
    }
  }
}

/** The payment fact the entry engine reads (03 §2 "Charge"). Idempotent per transaction id. */
async function insertPayment(
  tx: Tx,
  attempt: Attempt,
  status: 'captured' | 'declined' | 'held_for_review',
  transId: string,
  approvedAt: Date | null,
): Promise<string> {
  const [row] = await tx
    .insert(payments)
    .values({
      membershipId: attempt.membershipId,
      anetTransactionId: transId,
      kind: attempt.kind === 'due' ? 'recurring' : 'recovery',
      status,
      amountCents: attempt.amountCents,
      periodStartAt: attempt.periodStartAt,
      periodEndAt: attempt.periodEndAt,
      tierCode: attempt.tierCode,
      billingPeriod: attempt.billingPeriod,
      dueDate: attempt.dueDate,
      approvedAt,
      submittedAt: attempt.chargeAttemptedAt ?? approvedAt ?? new Date(),
    })
    .onConflictDoNothing({ target: payments.anetTransactionId })
    .returning({ id: payments.id });
  if (row) return row.id;
  const [existing] = await tx
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.anetTransactionId, transId));
  return existing!.id;
}

/** A failed charge on the billing date: past due, the fix window starts (A10). */
async function markPastDue(tx: Tx, attempt: Attempt, at: Date): Promise<void> {
  if (attempt.kind !== 'due') return; // a failed retry or fix leaves it past due as it is
  const [moved] = await tx
    .update(memberships)
    .set({ status: 'past_due', pastDueDate: attempt.dueDate })
    .where(
      and(
        eq(memberships.id, attempt.membershipId),
        eq(memberships.status, 'active'),
        eq(memberships.nextBillingDate, attempt.dueDate),
      ),
    )
    .returning({ id: memberships.id });
  if (!moved) return;
  await tx.insert(membershipChanges).values({
    membershipId: attempt.membershipId,
    type: 'status',
    fromValue: { status: 'active' },
    toValue: { status: 'past_due', pastDueDate: attempt.dueDate },
    effectiveAt: at,
    actor: 'system',
    reason: 'renewal declined',
  });
  // The failed-payment email with the card-update link goes out the same day (M3, REQ-MAIL-4).
  await tx
    .insert(outbox)
    .values({
      type: 'email.payment_failed',
      payload: { membershipId: attempt.membershipId, dueDate: attempt.dueDate },
      dedupeKey: `email.payment_failed:${attempt.membershipId}:${attempt.dueDate}`,
    })
    .onConflictDoNothing();
}

/**
 * A paid renewal moves the schedule on, applies a waiting plan change and ends past due. The
 * row is locked, and the update only applies while the membership still expects this charge,
 * so a chargeback or an end that landed meanwhile is never overwritten.
 */
async function advanceMembership(tx: Tx, attempt: Attempt, at: Date): Promise<void> {
  const [m] = await tx
    .select()
    .from(memberships)
    .where(eq(memberships.id, attempt.membershipId))
    .for('update');
  if (!m) throw new Error(`Renewal for a missing membership ${attempt.membershipId}`);

  const switching = attempt.billingPeriod !== m.billingPeriod;
  const schedule = switching
    ? { billingAnchorDate: attempt.dueDate, billingCyclesPaid: 1 }
    : { billingAnchorDate: m.billingAnchorDate, billingCyclesPaid: m.billingCyclesPaid + 1 };
  const changedPlan = attempt.tierCode !== m.tierCode || switching;
  const pendingApplied =
    m.pendingTierCode === attempt.tierCode && m.pendingBillingPeriod === attempt.billingPeriod;

  const [moved] = await tx
    .update(memberships)
    .set({
      status: 'active',
      pastDueDate: null,
      tierCode: attempt.tierCode,
      billingPeriod: attempt.billingPeriod,
      priceCents: attempt.amountCents,
      currentPeriodStartAt: attempt.periodStartAt,
      currentPeriodEndAt: attempt.periodEndAt,
      nextBillingDate: ctDate(attempt.periodEndAt),
      ...schedule,
      ...(pendingApplied
        ? { pendingTierCode: null, pendingBillingPeriod: null, pendingChangeRequestedAt: null }
        : {}),
    })
    .where(
      and(
        eq(memberships.id, m.id),
        eq(memberships.billingOwner, 'backend'),
        or(
          and(eq(memberships.status, 'active'), eq(memberships.nextBillingDate, attempt.dueDate)),
          and(eq(memberships.status, 'past_due'), eq(memberships.pastDueDate, attempt.dueDate)),
        ),
      ),
    )
    .returning({ id: memberships.id });
  if (!moved) {
    // Money moved but the membership has moved on (e.g. ended meanwhile): keep the payment
    // record, a human decides (refund) — never silently drop a charge.
    log.error('ALERT: renewal approved but the membership no longer expects it', {
      membershipId: m.id,
      attemptId: attempt.id,
      status: m.status,
    });
    return;
  }

  if (m.status === 'past_due') {
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'status',
      fromValue: { status: 'past_due' },
      toValue: { status: 'active' },
      effectiveAt: at,
      actor: 'system',
      reason: `fixed (${attempt.kind})`,
    });
  }
  if (changedPlan) {
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: switching ? 'switch' : await changeDirection(tx, m.tierCode, attempt.tierCode),
      fromValue: { tierCode: m.tierCode, billingPeriod: m.billingPeriod, priceCents: m.priceCents },
      toValue: {
        tierCode: attempt.tierCode,
        billingPeriod: attempt.billingPeriod,
        priceCents: attempt.amountCents,
      },
      effectiveAt: attempt.periodStartAt,
      actor: 'system',
      reason: 'plan change at the billing date (A11)',
    });
  }
  await tx
    .insert(outbox)
    .values({
      type: 'email.receipt',
      payload: { membershipId: m.id, attemptId: attempt.id },
      dedupeKey: `email.receipt:renewal:${attempt.id}`,
    })
    .onConflictDoNothing();
}

/** Inside the caller's transaction: a query on another connection could wait on it. */
async function changeDirection(tx: Tx, from: string, to: string): Promise<'upgrade' | 'downgrade'> {
  const rows = await tx
    .select({ code: tiers.code, entries: tiers.entriesPerMonth })
    .from(tiers)
    .where(inArray(tiers.code, [from, to]));
  const entries = (code: string) => rows.find((r) => r.code === code)?.entries ?? 0;
  return entries(to) >= entries(from) ? 'upgrade' : 'downgrade';
}

// ---------------------------------------------------------------------------
// Lost answers and holds
// ---------------------------------------------------------------------------

/** Tries in `state` whose lease has run out (or was released): looked at again now. */
async function staleTries(
  deps: BillingDeps,
  state: 'charging' | 'held',
): Promise<Array<{ id: string }>> {
  const now = deps.clock.now();
  return deps.db
    .select({ id: renewalAttempts.id })
    .from(renewalAttempts)
    .where(
      and(
        eq(renewalAttempts.state, state),
        or(isNull(renewalAttempts.lockedUntil), lt(renewalAttempts.lockedUntil, now)),
      ),
    );
}

/** Takes the lease of a try in `state` if nobody holds it. */
async function claimTry(
  deps: BillingDeps,
  attemptId: string,
  state: AttemptState,
): Promise<Attempt | null> {
  const now = deps.clock.now();
  const [claimed] = await deps.db
    .update(renewalAttempts)
    .set({ leaseToken: randomUUID(), lockedUntil: new Date(now.getTime() + RENEWAL_LEASE_MS) })
    .where(
      and(
        eq(renewalAttempts.id, attemptId),
        eq(renewalAttempts.state, state),
        or(isNull(renewalAttempts.lockedUntil), lt(renewalAttempts.lockedUntil, now)),
      ),
    )
    .returning();
  return claimed ?? null;
}

/**
 * Finds out what happened to a try whose answer was lost. Only a successful lookup, made long
 * enough after the call, that finds nothing, ends it as `failed` (nothing charged) so it may be
 * charged again; anything unclear stays open and raises an ALERT.
 */
export async function resolveTry(deps: BillingDeps, attemptId: string): Promise<TryResult> {
  try {
    return await lookUpTry(deps, attemptId);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    return { kind: 'skipped', reason: 'lease_lost' };
  }
}

/**
 * Resolves a try whose answer was lost, when Authorize.Net names the transaction (webhook,
 * M2.3): no need to wait for the invoice search. The transaction is read back by id and must
 * carry this try's invoice; anything unclear leaves the try to the daily lookup. Never charges.
 */
export async function resolveTryWithTransaction(
  deps: BillingDeps,
  attemptId: string,
  transId: string,
): Promise<TryResult> {
  try {
    const claimed = await claimTry(deps, attemptId, 'charging');
    if (!claimed) return { kind: 'skipped', reason: 'busy_or_done' };
    const release = async (): Promise<TryResult> => {
      await guardedUpdate(deps.db, claimed, { lockedUntil: null });
      return { kind: 'unknown', attemptId: claimed.id };
    };
    // Never called: nothing was charged, and the daily run ends it.
    if (!claimed.chargeAttemptedAt) return release();
    const details = await deps.gateway.getTransactionDetails(transId).catch(() => null);
    if (!details || details.invoiceNumber !== claimed.invoiceNumber) return release();

    const card = { accountNumber: details.accountNumber, accountType: details.accountType };
    switch (details.outcome) {
      case 'charged':
        // The money moved when the call was made (review D47).
        return applyOutcome(
          deps,
          claimed,
          { kind: 'approved', transId, authCode: null, profile: null, ...card },
          { approvedAt: claimed.chargeAttemptedAt },
        );
      case 'held':
        return applyOutcome(deps, claimed, {
          kind: 'held_for_review',
          transId,
          profile: null,
          ...card,
        });
      case 'not_charged':
        return applyOutcome(deps, claimed, {
          kind: 'declined',
          transId,
          reasonCode: 'WEBHOOK',
          cardProblem: true,
        });
      default:
        return release();
    }
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    return { kind: 'skipped', reason: 'lease_lost' };
  }
}

/**
 * A try ended `failed` because a lookup found nothing, but Authorize.Net now proves its invoice
 * was charged (webhook, review of D51). The daily run would take a `failed` try over with a new
 * invoice and charge again, so the proof is applied first: the try goes back to `charging` and
 * is resolved from the transaction. If another try for that due date is already open or paid,
 * both may have charged: `conflict` (the caller raises an ALERT; a person refunds one).
 */
export async function reviveFailedTry(
  deps: BillingDeps,
  attemptId: string,
  transId: string,
): Promise<TryResult | { kind: 'conflict' }> {
  try {
    const [revived] = await deps.db
      .update(renewalAttempts)
      .set({ state: 'charging', lockedUntil: null, errorCode: null, completedAt: null })
      .where(
        and(
          eq(renewalAttempts.id, attemptId),
          eq(renewalAttempts.state, 'failed'),
          isNotNull(renewalAttempts.chargeAttemptedAt),
        ),
      )
      .returning({ id: renewalAttempts.id });
    if (!revived) return { kind: 'skipped', reason: 'busy_or_done' };
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    // renewal_attempts_one_open_per_due: another try for this due date is open or paid.
    if ((e.code ?? e.cause?.code) === '23505') return { kind: 'conflict' };
    throw error;
  }
  log.warn('Renewal try marked failed was charged after all; applying the charge', { attemptId });
  return resolveTryWithTransaction(deps, attemptId, transId);
}

async function lookUpTry(deps: BillingDeps, attemptId: string): Promise<TryResult> {
  const now = deps.clock.now();
  const claimed = await claimTry(deps, attemptId, 'charging');
  if (!claimed) return { kind: 'skipped', reason: 'busy_or_done' };

  const release = async (reason: string): Promise<TryResult> => {
    await guardedUpdate(deps.db, claimed, { lockedUntil: null });
    return reason === 'too_early'
      ? { kind: 'skipped', reason }
      : { kind: 'unknown', attemptId: claimed.id };
  };

  const started = claimed.chargeAttemptedAt;
  if (!started) {
    // The worker died before calling the gateway: nothing was charged.
    await guardedUpdate(deps.db, claimed, {
      state: 'failed',
      errorCode: 'NOT_CALLED',
      lockedUntil: null,
      completedAt: now,
    });
    return { kind: 'failed', attemptId: claimed.id, code: 'NOT_CALLED' };
  }
  if (now.getTime() - started.getTime() < RENEWAL_LOOKUP_DELAY_MS) return release('too_early');
  if (now.getTime() - started.getTime() > MAX_LOOKUP_AGE_MS) {
    log.error('ALERT: renewal outcome unknown and too old to look up', { attemptId: claimed.id });
    return release('too_old');
  }

  let found;
  try {
    found = await deps.gateway.findTransactionsByInvoice(claimed.invoiceNumber, started, now);
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    log.error('ALERT: renewal lookup failed', { attemptId: claimed.id, reason: error.message });
    return release('lookup_failed');
  }

  const charged = found.find((t) => t.outcome === 'charged');
  const held = found.find((t) => t.outcome === 'held');
  if (charged) {
    log.info('Renewal: the lost charge went through; recording it', { attemptId: claimed.id });
    // The money moved when the call was made, not when we found out (review D47).
    return applyOutcome(
      deps,
      claimed,
      {
        kind: 'approved',
        transId: charged.transId,
        authCode: null,
        profile: null,
        accountNumber: null,
        accountType: null,
      },
      { approvedAt: started },
    );
  }
  if (held) {
    return applyOutcome(deps, claimed, {
      kind: 'held_for_review',
      transId: held.transId,
      profile: null,
      accountNumber: null,
      accountType: null,
    });
  }
  if (found.some((t) => t.outcome === 'unclear')) {
    log.error('ALERT: renewal found a transaction in an unclear state', {
      attemptId: claimed.id,
      statuses: found.map((t) => t.status),
    });
    return release('unclear');
  }
  if (found[0]) {
    return applyOutcome(deps, claimed, {
      kind: 'declined',
      transId: found[0].transId,
      reasonCode: 'LOOKUP',
      cardProblem: true,
    });
  }
  await guardedUpdate(deps.db, claimed, {
    state: 'failed',
    errorCode: 'NOT_FOUND',
    lockedUntil: null,
    completedAt: now,
  });
  return { kind: 'failed', attemptId: claimed.id, code: 'NOT_FOUND' };
}

/**
 * Checks a renewal held for review (fraud filter): approved in Authorize.Net → paid now (the
 * approval is when it counts, 03 §2); refused, voided or expired → declined, and the member can
 * fix it; still held → looked at again on the next run.
 */
/**
 * The approval time to record for a reviewed charge: the provider's signed decision time when we
 * have one (a fraud.approved webhook's eventDate), else the moment we learned it. Evidence later
 * than now, or earlier than the charge itself, isn't trusted (audit 2026-10-19, D64).
 */
export function trustedApprovalTime(
  decidedAt: Date | undefined,
  chargedAt: Date | null,
  now: Date,
): Date {
  if (!decidedAt || Number.isNaN(decidedAt.getTime()) || decidedAt > now) return now;
  if (chargedAt && decidedAt < chargedAt) return now;
  return decidedAt;
}

/**
 * A charge already recorded as approved (e.g. by the daily run's lookup, which has no decision
 * time) gets the signed decision time when that arrives later: only ever EARLIER, never before
 * the charge, so the month it pays is judged by when it was really approved (the entries close,
 * D45). Nothing is charged. Returns true if the time changed.
 */
export async function correctApprovalTime(
  db: Db,
  paymentId: string,
  decidedAt: Date,
  chargedAt: Date | null,
  now: Date,
): Promise<boolean> {
  const at = trustedApprovalTime(decidedAt, chargedAt, now);
  if (at === now) return false;
  const rows = await db
    .update(payments)
    .set({ approvedAt: at })
    .where(
      and(
        eq(payments.id, paymentId),
        inArray(payments.status, ['captured', 'settled']),
        isNotNull(payments.approvedAt),
        sql`${payments.approvedAt} > ${at.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: payments.id });
  if (rows.length > 0) log.info('Approval time set from the signed decision', { paymentId });
  return rows.length > 0;
}

export async function resolveHeldTry(
  deps: BillingDeps,
  attemptId: string,
  /** The signed decision time (fraud.approved webhook); without it, the time we learn it. */
  decidedAt?: Date,
): Promise<TryResult> {
  try {
    const claimed = await claimTry(deps, attemptId, 'held');
    if (!claimed?.anetTransactionId) return { kind: 'skipped', reason: 'busy_or_done' };
    const release = async (): Promise<TryResult> => {
      await guardedUpdate(deps.db, claimed, { lockedUntil: null }, 'held');
      return { kind: 'unknown', attemptId: claimed.id };
    };

    const details = await deps.gateway
      .getTransactionDetails(claimed.anetTransactionId)
      .catch(() => null);
    if (!details || details.outcome === 'held' || details.outcome === 'unclear') return release();
    const at = deps.clock.now();

    if (details.outcome === 'charged') {
      const approvedAt = trustedApprovalTime(decidedAt, claimed.chargeAttemptedAt, at);
      await deps.db.transaction(async (tx) => {
        await tx
          .update(payments)
          .set({ status: 'captured', approvedAt })
          .where(eq(payments.id, claimed.paymentId!));
        await guardedUpdate(
          tx,
          claimed,
          { state: 'approved', lockedUntil: null, completedAt: at },
          'held',
        );
        await advanceMembership(tx, claimed, at);
      });
      log.info('Held renewal approved', { attemptId: claimed.id });
      return { kind: 'approved', attemptId: claimed.id, paymentId: claimed.paymentId! };
    }

    await deps.db.transaction(async (tx) => {
      await tx
        .update(payments)
        .set({ status: 'declined' })
        .where(eq(payments.id, claimed.paymentId!));
      await guardedUpdate(
        tx,
        claimed,
        {
          state: 'declined',
          errorCode: `REVIEW_${details.status}`,
          lockedUntil: null,
          completedAt: at,
        },
        'held',
      );
    });
    log.warn('Held renewal refused; the member can fix it', { attemptId: claimed.id });
    return { kind: 'declined', attemptId: claimed.id };
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    return { kind: 'skipped', reason: 'lease_lost' };
  }
}

// ---------------------------------------------------------------------------
// A paid renewal voided later (webhook, M2.3)
// ---------------------------------------------------------------------------

export type VoidResult = 'past_due' | 'already' | 'review';

/**
 * A renewal or fix charge voided in Authorize.Net after we recorded it is a failed charge
 * (03 §2): the payment no longer counts, its try counts as declined (so a retry or fix for that
 * due date may run), and the membership goes back to past due on that due date with one cycle
 * less paid; the fix window starts the day we learned it (D47, `fixWindowStart`). Done only while
 * the membership stands exactly where this charge left it and the charge didn't switch monthly ↔
 * annual (the earlier schedule isn't recorded); otherwise an ALERT and a person decides.
 */
export async function voidRenewalCharge(
  deps: { db: Db; clock: Clock },
  paymentId: string,
  learnedAt: Date,
  /** `voided` (void webhook) or `error` (failed to settle, found by reconciliation, T38). */
  as: 'voided' | 'error' = 'voided',
): Promise<VoidResult> {
  return deps.db.transaction(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.id, paymentId)).for('update');
    if (!p || (p.kind !== 'recurring' && p.kind !== 'recovery')) {
      throw new Error('voidRenewalCharge: not a renewal charge');
    }
    if (p.status === 'voided' || p.status === 'error') return 'already';
    const [m] = await tx
      .select()
      .from(memberships)
      .where(eq(memberships.id, p.membershipId))
      .for('update');

    // The money didn't move: never counts again, whatever happens to the membership.
    await tx.update(payments).set({ status: as, voidedAt: learnedAt }).where(eq(payments.id, p.id));
    const [attempt] = await tx
      .select()
      .from(renewalAttempts)
      .where(eq(renewalAttempts.paymentId, p.id))
      .for('update');
    if (attempt?.state === 'approved') {
      await tx
        .update(renewalAttempts)
        .set({
          state: 'declined',
          errorCode: as === 'voided' ? 'VOIDED' : 'NOT_SETTLED',
          lockedUntil: null,
        })
        .where(eq(renewalAttempts.id, attempt.id));
    }

    const charges = await tx
      .select()
      .from(payments)
      .where(
        and(
          eq(payments.membershipId, p.membershipId),
          inArray(payments.kind, ['initial', 'recurring', 'recovery']),
          inArray(payments.status, ['captured', 'settled']),
        ),
      );
    const later = charges.some((c) => c.periodStartAt! > p.periodStartAt!);
    const previous = charges
      .filter((c) => c.periodStartAt! < p.periodStartAt!)
      .sort((a, b) => b.periodStartAt!.getTime() - a.periodStartAt!.getTime())[0];
    const standsHere =
      m?.billingOwner === 'backend' &&
      m.status === 'active' &&
      m.nextBillingDate === ctDate(p.periodEndAt!) &&
      m.billingPeriod === p.billingPeriod &&
      m.billingCyclesPaid >= 2;
    if (!m || !standsHere || later || !previous || previous.billingPeriod !== p.billingPeriod) {
      log.error('ALERT: a paid renewal was voided; the membership needs a person to decide', {
        membershipId: p.membershipId,
        paymentId: p.id,
      });
      return 'review';
    }

    await tx
      .update(memberships)
      .set({
        status: 'past_due',
        pastDueDate: p.dueDate,
        nextBillingDate: p.dueDate,
        billingCyclesPaid: m.billingCyclesPaid - 1,
        currentPeriodStartAt: previous.periodStartAt,
        currentPeriodEndAt: p.periodStartAt,
      })
      .where(eq(memberships.id, m.id));
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'status',
      fromValue: { status: 'active' },
      toValue: { status: 'past_due', pastDueDate: p.dueDate },
      effectiveAt: learnedAt,
      actor: 'system',
      reason:
        as === 'voided'
          ? 'paid renewal voided in Authorize.Net'
          : 'paid renewal failed to settle in Authorize.Net',
    });
    await tx
      .insert(outbox)
      .values({
        type: 'email.payment_failed',
        payload: { membershipId: m.id, dueDate: p.dueDate },
        dedupeKey: `email.payment_failed:${m.id}:${p.dueDate}:${as}`,
      })
      .onConflictDoNothing();
    log.warn('Paid renewal voided: past due again, fix window from today', { membershipId: m.id });
    return 'past_due';
  });
}

// ---------------------------------------------------------------------------
// Ends
// ---------------------------------------------------------------------------

/** Tries for this membership that may still have charged or be charged. */
async function hasOpenTry(db: Db | Tx, membershipId: string): Promise<boolean> {
  const rows = await db
    .select({ id: renewalAttempts.id })
    .from(renewalAttempts)
    .where(
      and(
        eq(renewalAttempts.membershipId, membershipId),
        inArray(renewalAttempts.state, ['charging', 'held']),
      ),
    );
  return rows.length > 0;
}

/** Not fixed within the window: the membership ends, effective on the failed due date (03 §2). */
export async function endNotFixed(deps: BillingDeps, membershipId: string): Promise<boolean> {
  const policy = deps.policy ?? DEFAULT_BILLING_POLICY;
  const now = deps.clock.now();
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${membershipId}`}))`);
    const [m] = await tx.select().from(memberships).where(eq(memberships.id, membershipId));
    if (!m || m.status !== 'past_due' || !m.pastDueDate) return false;
    const windowEnd = await fixDeadline(tx, m.id, m.pastDueDate, policy);
    if (now < windowEnd) return false;
    if (await hasOpenTry(tx, m.id)) {
      // A charge may have gone through or may still be approved: never end meanwhile.
      log.error(
        'ALERT: fix window over but a renewal is unknown or held for review; approve or void it',
        {
          membershipId,
        },
      );
      return false;
    }

    const [ended] = await tx
      .update(memberships)
      .set({
        status: 'expired',
        pastDueDate: null,
        nextBillingDate: null,
        endedAt: ctToInstant(m.pastDueDate),
        endKnownAt: windowEnd,
        endReason: 'not_fixed',
      })
      .where(
        and(
          eq(memberships.id, m.id),
          eq(memberships.status, 'past_due'),
          eq(memberships.pastDueDate, m.pastDueDate),
        ),
      )
      .returning({ id: memberships.id });
    if (!ended) return false;
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'status',
      fromValue: { status: 'past_due', pastDueDate: m.pastDueDate },
      toValue: { status: 'expired', endReason: 'not_fixed' },
      effectiveAt: now,
      actor: 'system',
      reason: 'failed payment not fixed within the fix window (A10)',
    });
    return true;
  });
}

/**
 * Renewal off and the paid time is over: the membership ends at the end of that time. Not while
 * a renewal answer is still unknown or held: it may yet turn out paid.
 */
export async function expireRenewalOff(deps: BillingDeps, membershipId: string): Promise<boolean> {
  const now = deps.clock.now();
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${membershipId}`}))`);
    const [m] = await tx.select().from(memberships).where(eq(memberships.id, membershipId));
    if (!m?.currentPeriodEndAt || m.currentPeriodEndAt > now) return false;
    if (await hasOpenTry(tx, m.id)) {
      log.warn('Renewal off but a renewal answer is still open; waiting', { membershipId });
      return false;
    }
    const [ended] = await tx
      .update(memberships)
      .set({
        status: 'expired',
        nextBillingDate: null,
        endedAt: m.currentPeriodEndAt,
        endKnownAt: m.currentPeriodEndAt,
        endReason: 'renewal_off',
      })
      .where(
        and(
          eq(memberships.id, m.id),
          eq(memberships.status, 'active'),
          eq(memberships.cancelAtPeriodEnd, true),
        ),
      )
      .returning({ id: memberships.id });
    if (!ended) return false;
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'status',
      fromValue: { status: 'active' },
      toValue: { status: 'expired', endReason: 'renewal_off' },
      effectiveAt: m.currentPeriodEndAt,
      actor: 'system',
      reason: 'renewal off; paid time over',
    });
    return true;
  });
}
