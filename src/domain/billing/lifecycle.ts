/**
 * Member and admin actions on a membership's billing (D46, A11, A12): renewal off and on,
 * a plan change at the next billing date, fixing a failed payment, refunds, the billing-error
 * mark and chargebacks. The account page (M3), the admin page (M4) and the webhooks (M2.3)
 * call these; none of them charges outside the renewal rules in renewals.ts.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { findTier, getCurrentSweepstakes } from '../../db/queries/catalog.js';
import {
  BILLING_PERIODS,
  membershipChanges,
  memberships,
  outbox,
  payments,
  renewalAttempts,
  ruleSettings,
} from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import { ctDate, type Clock } from '../../lib/time.js';
import { parseEntrySettings } from '../entries/settings.js';
import { planVariant } from '../plans/index.js';
import {
  chargeTry,
  voidRenewalCharge,
  type BillingDeps,
  type TryResult,
  type VoidResult,
} from './renewals.js';
import type { Plan } from './schedule.js';

interface Deps {
  db: Db;
  clock: Clock;
}

type Membership = typeof memberships.$inferSelect;
type Payment = typeof payments.$inferSelect;

const CHARGE_KINDS = ['initial', 'recurring', 'recovery'] as const;

function stateError(message: string): ApiError {
  return new ApiError(409, 'MEMBERSHIP_STATE', message);
}

async function load(db: Db, membershipId: string): Promise<Membership> {
  const [m] = await db.select().from(memberships).where(eq(memberships.id, membershipId));
  if (!m) throw new ApiError(404, 'NOT_FOUND', 'Membership not found');
  return m;
}

/** Renewal off (REQ-SUB-2): access until the paid time ends, never charged again. */
export async function turnRenewalOff(
  deps: Deps,
  membershipId: string,
  actor = 'member',
): Promise<void> {
  const now = deps.clock.now();
  const m = await load(deps.db, membershipId);
  if (m.status !== 'active' && m.status !== 'past_due')
    throw stateError('This membership is not renewing.');
  if (m.billingOwner !== 'backend') {
    // A legacy ARB membership must be handed over first, or ARB would keep charging (D46).
    throw stateError('Please contact support to cancel this membership.');
  }
  if (m.cancelAtPeriodEnd) return;
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(memberships)
      .set({
        cancelAtPeriodEnd: true,
        cancelRequestedAt: now,
        pendingTierCode: null,
        pendingBillingPeriod: null,
        pendingChangeRequestedAt: null,
      })
      .where(and(eq(memberships.id, m.id), eq(memberships.cancelAtPeriodEnd, false)))
      .returning({ id: memberships.id });
    if (!row) return;
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'cancel',
      fromValue: { cancelAtPeriodEnd: false },
      toValue: {
        cancelAtPeriodEnd: true,
        accessUntil: m.currentPeriodEndAt?.toISOString() ?? null,
      },
      effectiveAt: now,
      actor,
    });
    await tx
      .insert(outbox)
      .values({
        type: 'email.cancellation',
        payload: { membershipId: m.id },
        // One email per membership and CT day: turning renewal off and on again doesn't spam.
        dedupeKey: `email.cancellation:${m.id}:${ctDate(now)}`,
      })
      .onConflictDoNothing();
  });
}

/** Renewal back on, any time before the paid time runs out. */
export async function turnRenewalOn(
  deps: Deps,
  membershipId: string,
  actor = 'member',
): Promise<void> {
  const now = deps.clock.now();
  const m = await load(deps.db, membershipId);
  if (!m.cancelAtPeriodEnd) return;
  // Past due: still within the fix window, so renewal can go back on (the fix pays the month).
  const stillPaid = Boolean(m.currentPeriodEndAt && m.currentPeriodEndAt > now);
  if (!(m.status === 'past_due' || (m.status === 'active' && stillPaid))) {
    throw stateError('This membership has ended. Please join again.');
  }
  await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(memberships)
      .set({ cancelAtPeriodEnd: false, cancelRequestedAt: null })
      .where(
        and(
          eq(memberships.id, m.id),
          eq(memberships.cancelAtPeriodEnd, true),
          inArray(memberships.status, ['active', 'past_due']),
        ),
      )
      .returning({ id: memberships.id });
    if (!row) return;
    await tx.insert(membershipChanges).values({
      membershipId: m.id,
      type: 'resume',
      fromValue: { cancelAtPeriodEnd: true },
      toValue: { cancelAtPeriodEnd: false },
      effectiveAt: now,
      actor,
    });
  });
}

/**
 * A plan change takes effect on the next billing date (A11): the next charge is at the new
 * plan's price and earns at the new level. Annual members' next billing date is their yearly
 * renewal. It can be undone until then. Not while past due: a fix repeats the failed charge.
 */
type TierRow = NonNullable<Awaited<ReturnType<typeof findTier>>>;

/** The checks a plan change must pass; shared by the preview and the change itself. */
async function checkPlanChange(
  deps: Deps & { downgradesAllowed?: boolean },
  m: Membership,
  plan: Plan,
): Promise<{ from: TierRow | undefined; to: TierRow; effectiveOn: string }> {
  if (m.status !== 'active') throw stateError('Please fix your payment before changing your plan.');
  if (m.cancelAtPeriodEnd) throw stateError('Turn renewal back on to change your plan.');
  if (m.billingOwner !== 'backend' || !m.nextBillingDate) {
    throw stateError('Please contact support to change this plan.');
  }
  if (!(BILLING_PERIODS as readonly string[]).includes(plan.billingPeriod)) {
    throw new ApiError(422, 'VALIDATION', 'billingPeriod is not valid', 'billingPeriod');
  }
  const [from, to] = await Promise.all([
    findTier(deps.db, m.tierCode),
    findTier(deps.db, plan.tierCode),
  ]);
  if (!to?.active) throw new ApiError(422, 'VALIDATION', 'tier is not a valid tier', 'tier');
  if (plan.tierCode === m.tierCode && plan.billingPeriod === m.billingPeriod) {
    throw stateError('This is already your plan.');
  }
  if (deps.downgradesAllowed === false && from && to.entriesPerMonth < from.entriesPerMonth) {
    throw stateError('Moving to a lower plan is not available.');
  }
  return { from, to, effectiveOn: m.nextBillingDate };
}

export interface PlanChangePreview {
  /** The next billing date: the first charge at the new plan's price. */
  effectiveOn: string;
  direction: 'upgrade' | 'downgrade' | 'switch';
  from: { tierCode: string; tierName: string; billingPeriod: string; priceCents: number };
  to: {
    tierCode: string;
    tierName: string;
    billingPeriod: string;
    priceCents: number;
    priceLabel: string;
    entriesPerMonth: number;
    annualBonus: number;
  };
}

/** What a plan change would do, without changing anything (the account page shows it first). */
export async function previewPlanChange(
  deps: Deps & { downgradesAllowed?: boolean },
  membershipId: string,
  plan: Plan,
): Promise<PlanChangePreview> {
  const m = await load(deps.db, membershipId);
  const { from, to, effectiveOn } = await checkPlanChange(deps, m, plan);
  const variant = planVariant(to, plan.billingPeriod);
  return {
    effectiveOn,
    direction:
      plan.tierCode === m.tierCode
        ? 'switch'
        : to.entriesPerMonth >= (from?.entriesPerMonth ?? 0)
          ? 'upgrade'
          : 'downgrade',
    from: {
      tierCode: m.tierCode,
      tierName: from?.name ?? m.tierCode,
      billingPeriod: m.billingPeriod,
      priceCents: m.priceCents,
    },
    to: {
      tierCode: to.code,
      tierName: to.name,
      billingPeriod: plan.billingPeriod,
      // The renewal on that date charges the new plan's price at that time (04 §8).
      priceCents: variant.priceCents,
      priceLabel: variant.priceLabel,
      entriesPerMonth: to.entriesPerMonth,
      annualBonus: to.annualBonus,
    },
  };
}

/** The `downgrades_allowed` rule setting of the current sweepstakes (03 §4, A11). */
export async function loadDowngradesAllowed(db: Db, now: Date): Promise<boolean> {
  const current = await getCurrentSweepstakes(db, now);
  const rows = await db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, current.id));
  return parseEntrySettings(rows).downgrades_allowed;
}

export async function requestPlanChange(
  deps: Deps & { downgradesAllowed?: boolean },
  membershipId: string,
  plan: Plan,
): Promise<{ effectiveOn: string }> {
  const now = deps.clock.now();
  const m = await load(deps.db, membershipId);
  const { effectiveOn } = await checkPlanChange(deps, m, plan);
  await changePendingPlan(deps.db, m, {
    pendingTierCode: plan.tierCode,
    pendingBillingPeriod: plan.billingPeriod,
    pendingChangeRequestedAt: now,
  });
  // REQ-MAIL-7: "your plan change is scheduled" (skipped by the worker if undone first). One
  // email per waiting plan and billing date: undoing and redoing the same change sends no more.
  // But if the worker already SKIPPED it because it was undone, asking again re-arms that job:
  // otherwise the member would have a scheduled change and no email at all (MT3-10).
  await deps.db
    .insert(outbox)
    .values({
      type: 'email.plan_changed',
      payload: { membershipId },
      dedupeKey: `email.plan_changed:${membershipId}:${plan.tierCode}:${plan.billingPeriod}:${effectiveOn}`,
    })
    .onConflictDoUpdate({
      target: outbox.dedupeKey,
      set: { doneAt: null, attempts: 0, lastError: null, nextAttemptAt: sql`now()` },
      setWhere: sql`${outbox.doneAt} is not null and ${outbox.lastError} = 'skipped:change_undone'`,
    });
  return { effectiveOn };
}

/** Undo a waiting plan change before the billing date. */
export async function cancelPlanChange(deps: Deps, membershipId: string): Promise<void> {
  const m = await load(deps.db, membershipId);
  // While past due the waiting change is on hold with the failed charge (03 §2).
  if (m.status !== 'active' || m.billingOwner !== 'backend' || !m.nextBillingDate) {
    throw stateError('Please fix your payment before changing your plan.');
  }
  if (!m.pendingTierCode && !m.pendingBillingPeriod) return; // nothing to undo
  await changePendingPlan(deps.db, m, {
    pendingTierCode: null,
    pendingBillingPeriod: null,
    pendingChangeRequestedAt: null,
  });
}

/**
 * Writes the waiting plan change under the renewal lock (the lock `openTry` takes), and only
 * if the membership is still as checked. While the renewal for that billing date is being
 * charged (or held), it is refused: the charge already uses the old terms, so a change now
 * would silently apply a cycle late, or an undo would be ignored (review of D55).
 */
async function changePendingPlan(
  db: Db,
  m: Membership,
  values: Pick<Membership, 'pendingTierCode' | 'pendingBillingPeriod' | 'pendingChangeRequestedAt'>,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${m.id}`}))`);
    const [open] = await tx
      .select({ id: renewalAttempts.id })
      .from(renewalAttempts)
      .where(
        and(
          eq(renewalAttempts.membershipId, m.id),
          eq(renewalAttempts.dueDate, m.nextBillingDate!),
          inArray(renewalAttempts.state, ['charging', 'held']),
        ),
      )
      .limit(1);
    if (open) {
      throw stateError(
        'Your renewal payment is being processed right now. Please try again in a few minutes.',
      );
    }
    const [row] = await tx
      .update(memberships)
      .set(values)
      .where(
        and(
          eq(memberships.id, m.id),
          eq(memberships.status, 'active'),
          eq(memberships.cancelAtPeriodEnd, false),
          eq(memberships.billingOwner, 'backend'),
          eq(memberships.nextBillingDate, m.nextBillingDate!),
        ),
      )
      .returning({ id: memberships.id });
    if (!row) throw stateError('Your membership just changed. Please reload and try again.');
  });
}

/**
 * The member updated the card while past due: charge the missed period now (03 §2 "Fix
 * payment"), at the failed charge's plan and price. Never while an earlier try is unresolved.
 */
export async function fixPastDue(deps: BillingDeps, membershipId: string): Promise<TryResult> {
  const result = await chargeTry(deps, membershipId, 'fix');
  if (result.kind === 'skipped') {
    // A charge for this month may be in flight or already done: never suggest paying again.
    if (['open_or_done', 'try_exists', 'lease_lost'].includes(result.reason)) {
      throw new ApiError(
        409,
        'PAYMENT_UNCONFIRMED',
        'Your last payment is still being processed. Please wait a few minutes.',
      );
    }
    throw stateError('There is no payment to fix on this membership.');
  }
  return result;
}

async function chargeByTransId(db: Db, transId: string): Promise<Payment> {
  const [charge] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.anetTransactionId, transId), inArray(payments.kind, CHARGE_KINDS)));
  if (!charge) throw new ApiError(404, 'NOT_FOUND', 'Charge not found');
  return charge;
}

/**
 * A refund made in Authorize.Net (REQ-SUB-8). The entry engine removes that charge's entries
 * unless the admin marks it as a billing error (A12). Idempotent per refund transaction id.
 * A refund alone doesn't end the membership (Q22 default).
 */
export async function recordRefund(
  deps: Deps,
  input: { chargeTransId: string; refundTransId: string; amountCents: number; at: Date },
): Promise<string> {
  const charge = await chargeByTransId(deps.db, input.chargeTransId);
  const [row] = await deps.db
    .insert(payments)
    .values({
      membershipId: charge.membershipId,
      anetTransactionId: input.refundTransId,
      kind: 'refund',
      status: 'captured',
      amountCents: input.amountCents,
      refersToPaymentId: charge.id,
      submittedAt: input.at,
    })
    .onConflictDoNothing({ target: payments.anetTransactionId })
    .returning({ id: payments.id });
  if (row) return row.id;
  const [existing] = await deps.db
    .select({ id: payments.id })
    .from(payments)
    .where(eq(payments.anetTransactionId, input.refundTransId));
  return existing!.id;
}

/** The admin's mark: the refund was our billing mistake, so the entries come back (A12). */
export async function markRefundBillingError(
  deps: Deps,
  refundPaymentId: string,
  input: { by: string; reason: string },
): Promise<void> {
  if (!input.reason.trim()) throw new ApiError(422, 'VALIDATION', 'reason is required', 'reason');
  const [row] = await deps.db
    .update(payments)
    .set({
      billingErrorAt: deps.clock.now(),
      billingErrorBy: input.by,
      billingErrorReason: input.reason,
    })
    .where(
      and(
        eq(payments.id, refundPaymentId),
        eq(payments.kind, 'refund'),
        isNull(payments.billingErrorAt),
      ),
    )
    .returning({ id: payments.id });
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Refund not found or already marked');
}

export type VoidOutcome =
  | 'not_found'
  | 'held'
  | 'held_renewal'
  | 'already'
  | 'refund_voided'
  | 'membership_ended'
  | VoidResult;

/**
 * A transaction voided in Authorize.Net (webhook, M2.3). Idempotent.
 * - refund → the money was never given back: the refund no longer removes entries;
 * - first payment → the sale is cancelled: the membership ends at once (`terminated`), so its
 *   stored card is never charged (ALERT for the admin); a HELD first payment is the fraud review
 *   (`settleHeldCheckout`), reported as `held`;
 * - renewal or fix charge that counted → a failed charge (`voidRenewalCharge`); a HELD one is the
 *   fraud review (`held_renewal`, resolved by `resolveHeldTry`); a declined one changes nothing.
 * The caller must have confirmed the void with Authorize.Net first (review of D51).
 */
export async function recordVoid(
  deps: Deps,
  /** `error`: the charge failed to settle (reconciliation, T38); same consequences as a void. */
  input: { transId: string; at: Date; as?: 'voided' | 'error' },
): Promise<{ outcome: VoidOutcome; memberId: string | null; paymentId: string | null }> {
  const as = input.as ?? 'voided';
  const [p] = await deps.db
    .select({ payment: payments, memberId: memberships.memberId })
    .from(payments)
    .innerJoin(memberships, eq(memberships.id, payments.membershipId))
    .where(eq(payments.anetTransactionId, input.transId));
  if (!p) return { outcome: 'not_found', memberId: null, paymentId: null };
  const { payment, memberId } = p;
  const result = (outcome: VoidOutcome) => ({ outcome, memberId, paymentId: payment.id });

  if (payment.status === 'voided' || payment.status === 'error') return result('already');
  const counted = payment.status === 'captured' || payment.status === 'settled';
  switch (payment.kind) {
    case 'refund':
      if (!counted) return result('already');
      await deps.db.update(payments).set({ status: as }).where(eq(payments.id, payment.id));
      return result('refund_voided');
    case 'recurring':
    case 'recovery':
      if (payment.status === 'held_for_review') return result('held_renewal');
      if (!counted) return result('already');
      return result(await voidRenewalCharge(deps, payment.id, input.at, as));
    case 'initial': {
      if (payment.status === 'held_for_review') return result('held');
      if (!counted) return result('already');
      const ended = await deps.db.transaction(async (tx) => {
        await tx
          .update(payments)
          .set({ status: as, voidedAt: input.at })
          .where(eq(payments.id, payment.id));
        const [moved] = await tx
          .update(memberships)
          .set({
            status: 'terminated',
            pastDueDate: null,
            endedAt: input.at,
            endKnownAt: input.at,
            endReason: 'terminated',
            cancelAtPeriodEnd: false,
          })
          .where(
            and(
              eq(memberships.id, payment.membershipId),
              inArray(memberships.status, ['active', 'past_due', 'pending_review']),
            ),
          )
          .returning({ id: memberships.id });
        if (moved) {
          await tx.insert(membershipChanges).values({
            membershipId: payment.membershipId,
            type: 'status',
            toValue: { status: 'terminated', endReason: 'terminated' },
            effectiveAt: input.at,
            actor: 'system',
            reason:
              as === 'voided'
                ? 'first payment voided in Authorize.Net'
                : 'first payment failed to settle in Authorize.Net',
          });
        }
        return Boolean(moved);
      });
      log.error('ALERT: a first payment was voided; the membership was ended', {
        membershipId: payment.membershipId,
        ended,
      });
      return result('membership_ended');
    }
    default:
      return result('already');
  }
}

/**
 * A chargeback (REQ-SUB-9, A12): the charge's entries go and the membership ends at once, so
 * nothing charges it again. Idempotent per charge. Recorded from a webhook or by the admin.
 */
export async function recordChargeback(
  deps: Deps,
  input: { chargeTransId: string; at: Date; actor: string },
): Promise<string> {
  const charge = await chargeByTransId(deps.db, input.chargeTransId);
  return deps.db.transaction(async (tx) => {
    // One chargeback per charge, even for two webhooks at once.
    await tx
      .select({ id: payments.id })
      .from(payments)
      .where(eq(payments.id, charge.id))
      .for('update');
    const [existing] = await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.kind, 'chargeback'), eq(payments.refersToPaymentId, charge.id)));
    if (existing) return existing.id;

    const [cb] = await tx
      .insert(payments)
      .values({
        membershipId: charge.membershipId,
        kind: 'chargeback',
        status: 'captured',
        amountCents: charge.amountCents,
        refersToPaymentId: charge.id,
        submittedAt: input.at,
      })
      .returning({ id: payments.id });

    const [ended] = await tx
      .update(memberships)
      .set({
        status: 'terminated',
        pastDueDate: null,
        nextBillingDate: null,
        endedAt: input.at,
        endKnownAt: input.at,
        endReason: 'chargeback',
      })
      .where(
        and(
          eq(memberships.id, charge.membershipId),
          inArray(memberships.status, ['active', 'past_due', 'pending_review']),
        ),
      )
      .returning({ id: memberships.id });
    if (ended) {
      await tx.insert(membershipChanges).values({
        membershipId: charge.membershipId,
        type: 'status',
        toValue: { status: 'terminated', endReason: 'chargeback' },
        effectiveAt: input.at,
        actor: input.actor,
        reason: 'chargeback (A12)',
      });
    }
    log.warn('Chargeback recorded', { membershipId: charge.membershipId, ended: Boolean(ended) });
    const [owner] = await tx
      .select({ billingOwner: memberships.billingOwner })
      .from(memberships)
      .where(eq(memberships.id, charge.membershipId));
    if (owner && owner.billingOwner !== 'backend') {
      // A legacy ARB subscription keeps charging on its own: it must be cancelled (D46).
      log.error('ALERT: chargeback on a membership still billed by ARB; cancel the subscription', {
        membershipId: charge.membershipId,
        billingOwner: owner.billingOwner,
      });
    }
    return cb!.id;
  });
}

/** A chargeback reversed in our favour: the charge counts again; the membership stays ended. */
export async function reverseChargeback(deps: Deps, chargebackPaymentId: string): Promise<void> {
  const [row] = await deps.db
    .update(payments)
    .set({ reversedAt: deps.clock.now() })
    .where(
      and(
        eq(payments.id, chargebackPaymentId),
        eq(payments.kind, 'chargeback'),
        isNull(payments.reversedAt),
      ),
    )
    .returning({ id: payments.id });
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Chargeback not found or already reversed');
}
