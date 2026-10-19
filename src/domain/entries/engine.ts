/**
 * The entry engine (03-entry-rules.md version 2.2, "paid months", D39, D43, D44, D45, D64).
 *
 * A pure, deterministic function of stored facts and a moment `asOf`: no clock, no database, no
 * I/O. The same facts, in any order, always give the same result (T27), so every entry run can
 * be recomputed and audited. A fact with a time after `asOf` is ignored, so a run "as of" a
 * date shows what was known then. Two display-only parts follow the current state instead:
 * `upcoming` (built from the membership's next charge) and `vip.atRisk`; the ledger must not
 * compare them when deciding whether a run changed.
 *
 * All month and day logic is in Central Time (D20). Periods are half-open [start, end).
 */
import type {
  BILLING_PERIODS,
  ENTRY_LINE_SOURCES,
  ENTRY_RUN_STATUSES,
  PAYMENT_KINDS,
  WAITLIST_EVENT_TYPES,
  WAITLIST_SOURCES,
} from '../../db/schema.js';
import { EARLY_BIRD_MULTIPLIER, monthsInWindow } from '../plans/index.js';
import {
  addDays,
  addMonthsClamped,
  ctDate,
  ctDatesTouched,
  ctMonth,
  ctMonthInterval,
  ctToInstant,
} from '../../lib/time.js';
import type { EntrySettings } from './settings.js';

type BillingPeriod = (typeof BILLING_PERIODS)[number];
type WaitlistSource = (typeof WAITLIST_SOURCES)[number];
export type EntryLineSource = (typeof ENTRY_LINE_SOURCES)[number];
export type EntryRunStatus = (typeof ENTRY_RUN_STATUSES)[number];

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

export interface EntryTier {
  code: string;
  entriesPerMonth: number;
  annualBonus: number;
  sort: number;
}

export interface EntrySweepstakes {
  enrollmentStartAt: Date;
  /** Exclusive. Also sets the plan maximums (3 months for Q2 2027). */
  enrollmentEndAt: Date;
  /** Exclusive end of the Sweepstakes Period (Jul 1 00:00 CT). */
  periodEndAt: Date;
  /** The Sponsor's early end, stored the same way (exclusive), or null. */
  effectiveEndAt: Date | null;
  emailPeriodStartAt: Date;
  /** Exclusive (Apr 1 00:00 CT). */
  emailPeriodEndAt: Date;
  perPersonCap: number;
}

export interface EntryMembership {
  id: string;
  /**
   * The effective end (03 §2 "Membership end"): the end of the last paid period for renewal
   * off, the failed due date for an unfixed failure, the moment of a chargeback or termination.
   * Null while the membership is live (memberships.ended_at).
   */
  endedAt: Date | null;
  /**
   * When the end became a fact (memberships.end_known_at): = endedAt, except for a failed
   * payment that wasn't fixed (the day after the fix window). Before it the membership is live.
   */
  endKnownAt: Date | null;
  /** Renewal off with paid time still running: when it will end (VIP "at risk"). */
  scheduledEndAt: Date | null;
  /** When renewal was turned off (memberships.cancel_requested_at). */
  scheduledEndSetAt: Date | null;
  /**
   * Monthly members with renewal on: the next due date (CT) and its plan. Current state, used
   * only for the display-only `upcoming` list.
   */
  nextCharge: { dueDate: string; tierCode: string } | null;
}

export interface EntryCharge {
  id: string;
  membershipId: string;
  kind: Exclude<(typeof PAYMENT_KINDS)[number], 'refund' | 'chargeback'>;
  tierCode: string;
  billingPeriod: BillingPeriod;
  amountCents: number;
  /**
   * A fix (`recovery`) charge must carry the failed charge's own period (03 §2 "Fix payment");
   * the billing code (M2.4) guarantees it.
   */
  periodStartAt: Date;
  periodEndAt: Date;
  /** Null while held for review, or if never approved (declined). */
  approvedAt: Date | null;
  /** An approved charge that was voided or not settled: when we learned it. */
  voidedAt: Date | null;
}

export interface EntryRefund {
  id: string;
  chargeId: string;
  amountCents: number;
  at: Date;
  /** The admin's billing-error mark (A12). */
  billingErrorAt: Date | null;
}

export interface EntryChargeback {
  id: string;
  chargeId: string;
  at: Date;
  /** Reversed in our favour: the charge counts again (the membership stays ended). */
  reversedAt: Date | null;
}

export interface EntryWaitlistEvent {
  id: string;
  type: (typeof WAITLIST_EVENT_TYPES)[number];
  source: WaitlistSource;
  occurredAt: Date;
}

export interface EntryCorrection {
  id: string;
  amount: number;
  reason: string;
  at: Date;
}

export interface EntryFacts {
  emailVerifiedAt: Date | null;
  /** Disqualified or deleted on request (A18). */
  ineligibleAt: Date | null;
  memberships: EntryMembership[];
  charges: EntryCharge[];
  refunds: EntryRefund[];
  chargebacks: EntryChargeback[];
  /** The waitlist history of the email matched to this member (normalised by the loader). */
  waitlistEvents: EntryWaitlistEvent[];
  /**
   * When the sweepstakes' latest July 1 subscriber-list upload was made (the same for every
   * person), or null if there is none.
   */
  subscriberListUploadedAt: Date | null;
  /** This person's row in that upload; null if their email is not on it. */
  subscriberListEntry: { unsubscribedAt: Date | null } | null;
  /** Developer corrections only; admins can't edit entries (D39). */
  corrections: EntryCorrection[];
}

export interface EntryInput {
  sweepstakes: EntrySweepstakes;
  tiers: readonly EntryTier[];
  settings: EntrySettings;
  facts: EntryFacts;
  asOf: Date;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export interface EntryLine {
  source: EntryLineSource;
  /** 'YYYY-MM' for monthly and early_bird lines. */
  month: string | null;
  tierCode: string | null;
  amount: number;
  reason: string | null;
}

/** Display only (dashboard "still to come"); never counted in the total. */
export interface UpcomingEntry {
  month: string;
  tierCode: string;
  amount: number;
  earlyBirdAmount: number;
  source: 'annual_month' | 'renewal';
}

/** Display only: entries a charge would have earned, removed and why. */
export interface RemovedEntry {
  source: 'monthly' | 'annual_bonus';
  month: string | null;
  tierCode: string;
  amount: number;
  /** `not_kept`: the Draft 9 option, a membership not kept through the deadline (C16). */
  reason: 'refund' | 'chargeback' | 'not_settled' | 'not_kept';
}

export type VipState = 'none' | 'pending' | 'kept' | 'lost';

export interface VipResult {
  state: VipState;
  verified: boolean;
  /** Renewal off with a scheduled end before the deadline: "VIP ends unless you turn renewal back on". */
  atRisk: boolean;
  lostReason: 'unsubscribed' | 'not_on_list' | 'membership_ended' | 'not_verified' | null;
}

export interface EntryResult {
  status: EntryRunStatus;
  total: number;
  lines: EntryLine[];
  upcoming: UpcomingEntry[];
  removed: RemovedEntry[];
  vip: VipResult;
  /** Exclusive end E of the sweepstakes (03 §2). */
  end: Date;
  /** The close: the day after the last fix window (Jul 8, 2027 00:00 CT). */
  close: Date;
}

// ---------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------

/** E = min(period end, early end), exclusive (03 §2). */
export function sweepstakesEnd(s: EntrySweepstakes): Date {
  const end =
    s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;
  return new Date(end);
}

/** The day after the last fix window: CT date of (E − 1 ms) + cure days + 1, at 00:00 CT. */
export function closeAt(s: EntrySweepstakes, settings: EntrySettings): Date {
  const lastDay = ctDate(new Date(sweepstakesEnd(s).getTime() - 1));
  return ctToInstant(addDays(lastDay, settings.failed_payment_cure_days + 1));
}

/** The Official Rules' maximum via membership for a tier (70 / 175 / 350), capped. */
export function planMaximum(s: EntrySweepstakes, tier: EntryTier): number {
  const months = monthsInWindow(s.enrollmentStartAt, s.enrollmentEndAt);
  return Math.min(
    s.perPersonCap,
    months * tier.entriesPerMonth * EARLY_BIRD_MULTIPLIER + tier.annualBonus,
  );
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

const SOURCE_ORDER: readonly EntryLineSource[] = [
  'monthly',
  'early_bird',
  'annual_bonus',
  'adjustment',
  'cap_adjustment',
];

/** At the same instant, a record from another source sorts first: our website never wins a tie. */
const WAITLIST_SOURCE_RANK: Record<WaitlistSource, number> = {
  csv_import: 0,
  emailtool_webhook: 1,
  admin: 2,
  website: 3,
};

export function computeEntries(input: EntryInput): EntryResult {
  const { sweepstakes: s, settings, facts, asOf } = input;
  const end = sweepstakesEnd(s);
  const close = closeAt(s, settings);
  const tiers = new Map(input.tiers.map((t) => [t.code, t]));
  const tierOf = (code: string): EntryTier => {
    const tier = tiers.get(code);
    if (!tier) throw new Error(`Unknown tier: ${code}`);
    return tier;
  };
  const known = (at: Date | null): at is Date => at !== null && at <= asOf;

  const memberships = new Map(facts.memberships.map((m) => [m.id, m]));
  const membershipOf = (id: string): EntryMembership => {
    const m = memberships.get(id);
    if (!m) throw new Error(`Charge for an unknown membership: ${id}`);
    return m;
  };
  for (const c of facts.charges) membershipOf(c.membershipId);

  // 0. Gate: disqualified or deleted (A18).
  if (known(facts.ineligibleAt)) {
    return {
      status: 'ineligible',
      total: 0,
      lines: [],
      upcoming: [],
      removed: [],
      vip: noVip(),
      end,
      close,
    };
  }

  /** Ended by `at`: the end has happened and is a known fact at asOf (03 §2 "Ended at time t"). */
  const endedBy = (m: EntryMembership, at: Date): boolean =>
    m.endedAt !== null && m.endedAt <= asOf && known(m.endKnownAt) && m.endedAt <= at;
  const endedBeforeEnd = (m: EntryMembership): boolean =>
    m.endedAt !== null && m.endedAt <= asOf && known(m.endKnownAt) && m.endedAt < end;
  const scheduledEnd = (m: EntryMembership): Date | null =>
    known(m.scheduledEndSetAt) ? m.scheduledEndAt : null;

  // Charges that count for this sweepstakes, in a fixed order. A charge approved after the
  // close was not "made" by then and earns nothing here (D45); with `fix_after_end_counts`
  // off, a renewal or fix approved after the end doesn't count either.
  const charges = facts.charges
    .filter(
      (c) =>
        c.periodStartAt >= s.enrollmentStartAt &&
        c.periodStartAt < end &&
        known(c.approvedAt) &&
        c.approvedAt < close &&
        (settings.fix_after_end_counts || c.kind === 'initial' || c.approvedAt < end),
    )
    .sort((a, b) => a.periodStartAt.getTime() - b.periodStartAt.getTime() || compare(a.id, b.id));

  const removalReason = (c: EntryCharge): RemovedEntry['reason'] | null => {
    if (known(c.voidedAt)) return 'not_settled';
    if (
      facts.chargebacks.some((cb) => cb.chargeId === c.id && known(cb.at) && !known(cb.reversedAt))
    ) {
      return 'chargeback';
    }
    if (settings.refund_removes_payment_entries) {
      const refunded = facts.refunds
        .filter(
          (r) =>
            r.chargeId === c.id &&
            known(r.at) &&
            !(settings.billing_error_mark_restores && known(r.billingErrorAt)),
        )
        .reduce((sum, r) => sum + r.amountCents, 0);
      if (refunded > 0 && (settings.partial_refund_counts || refunded >= c.amountCents)) {
        return 'refund';
      }
    }
    return null;
  };
  const isGood = (c: EntryCharge): boolean => removalReason(c) === null;

  // The Draft 9 literal option (C16): after the end, only memberships kept through it earn.
  const notKept = (c: EntryCharge): boolean =>
    settings.retention_model === 'all_or_nothing_on_deadline' &&
    asOf >= end &&
    endedBeforeEnd(membershipOf(c.membershipId));

  // 1. Month credits: per month, the plans that earned it and when each first did (a VIP lost
  // later keeps the doubled part of the months earned before, D64).
  const credits = new Map<string, Map<string, Date>>();
  const removed: RemovedEntry[] = [];
  const upcoming: Omit<UpcomingEntry, 'earlyBirdAmount'>[] = [];

  for (const c of charges) {
    const reason = notKept(c) ? 'not_kept' : removalReason(c);
    const tier = tierOf(c.tierCode);
    for (const { month, at } of earnedMonths(c, reason === null)) {
      if (reason) {
        removed.push({
          source: 'monthly',
          month,
          tierCode: c.tierCode,
          amount: tier.entriesPerMonth,
          reason,
        });
      } else {
        const plans = credits.get(month) ?? new Map<string, Date>();
        const earlier = plans.get(c.tierCode);
        if (!earlier || at < earlier) plans.set(c.tierCode, at);
        credits.set(month, plans);
      }
    }
  }

  /**
   * The months a charge earns and when it earned each: when it is credited, i.e. on approval
   * (every month of a monthly charge, the join month and, with all_at_purchase, every month of
   * an annual one), or on the 1st for a later annual month credited on its 1st.
   */
  function earnedMonths(c: EntryCharge, good: boolean): { month: string; at: Date }[] {
    const approvedAt = c.approvedAt!;
    const earned = (month: string) => ({ month, at: approvedAt });
    const first = ctMonth(c.periodStartAt);
    const firstCounts =
      c.kind !== 'initial' ||
      activeDaysIn(c.periodStartAt, c.periodEndAt, first) >= settings.partial_month_min_days;

    if (c.billingPeriod === 'monthly') {
      if (settings.month_credit_rule === 'charge_start_month') {
        return firstCounts ? [earned(first)] : [];
      }
      const touched = monthsTouched(c.periodStartAt, minDate(c.periodEndAt, end));
      return (firstCounts ? touched : touched.filter((m) => m !== first)).map(earned);
    }

    // Annual (A6): the join month at purchase, each later month on its 1st while not ended.
    const atPurchase = settings.annual_month_accrual === 'all_at_purchase';
    const months = firstCounts ? [earned(first)] : [];
    const membership = membershipOf(c.membershipId);
    for (let m = nextMonth(first); ; m = nextMonth(m)) {
      const f = ctMonthInterval(m).start;
      if (f >= c.periodEndAt || f >= end) break;
      if (settings.annual_month_accrual === 'first_of_month_if_active') {
        if (endedBy(membership, f)) break;
        if (f > asOf) {
          const ends = scheduledEnd(membership);
          if (good && !(ends && ends <= f)) {
            upcoming.push({
              month: m,
              tierCode: c.tierCode,
              amount: tierOf(c.tierCode).entriesPerMonth,
              source: 'annual_month',
            });
          }
          continue;
        }
      }
      months.push(atPurchase || approvedAt > f ? earned(m) : { month: m, at: f });
    }
    return months;
  }

  function activeDaysIn(start: Date, periodEnd: Date, month: string): number {
    const { end: monthEnd } = ctMonthInterval(month);
    return ctDatesTouched({ start, end: minDate(minDate(periodEnd, monthEnd), end) }).length;
  }

  // Renewals still to come for monthly members (display only).
  for (const m of facts.memberships) {
    if (!m.nextCharge || endedBy(m, asOf)) continue;
    const ends = scheduledEnd(m);
    for (let k = 0; ; k += 1) {
      const start = ctToInstant(addMonthsClamped(m.nextCharge.dueDate, k));
      if (start >= end || (ends && start >= ends)) break;
      if (start > asOf) {
        upcoming.push({
          month: ctMonth(start),
          tierCode: m.nextCharge.tierCode,
          amount: tierOf(m.nextCharge.tierCode).entriesPerMonth,
          source: 'renewal',
        });
      }
    }
  }

  // 2. Monthly lines: each month once, at the highest credited tier (T48).
  const lines: EntryLine[] = [];
  for (const [month, plans] of credits) {
    const tier = [...plans.keys()].map(tierOf).reduce((best, t) => (higher(t, best) ? t : best));
    lines.push({
      source: 'monthly',
      month,
      tierCode: tier.code,
      amount: tier.entriesPerMonth,
      reason: null,
    });
  }

  // 3. Annual bonus: once per person, at purchase, never doubled.
  const bonusCandidates = charges.filter((c) => {
    if (c.billingPeriod !== 'annual') return false;
    const earlier = facts.charges.filter(
      (o) =>
        o.membershipId === c.membershipId && o.id !== c.id && o.periodStartAt < c.periodStartAt,
    );
    const isRenewal = earlier.some(
      (o) => o.billingPeriod === 'annual' && known(o.approvedAt) && isGood(o),
    );
    if (isRenewal) return settings.bonus_on_annual_renewal;
    const isSwitch = earlier.some((o) => o.billingPeriod === 'monthly');
    return !isSwitch || settings.bonus_on_switch_to_annual;
  });
  const byApproval = (a: EntryCharge, b: EntryCharge): number =>
    a.approvedAt!.getTime() - b.approvedAt!.getTime() || compare(a.id, b.id);
  const bonusCharge = bonusCandidates.filter((c) => !notKept(c) && isGood(c)).sort(byApproval)[0];
  if (bonusCharge) {
    const tier = tierOf(bonusCharge.tierCode);
    lines.push({
      source: 'annual_bonus',
      month: null,
      tierCode: tier.code,
      amount: tier.annualBonus,
      reason: null,
    });
  } else {
    const lost = bonusCandidates.sort(byApproval)[0];
    if (lost) {
      const tier = tierOf(lost.tierCode);
      removed.push({
        source: 'annual_bonus',
        month: null,
        tierCode: tier.code,
        amount: tier.annualBonus,
        reason: notKept(lost) ? 'not_kept' : removalReason(lost)!,
      });
    }
  }

  // 4. VIP Early Bird.
  const uploadIn =
    facts.subscriberListUploadedAt !== null &&
    facts.subscriberListUploadedAt >= end &&
    known(facts.subscriberListUploadedAt);
  const needsUpload = settings.eb_subscriber_list_check === 'july_1_upload';
  const isFinal = asOf >= close && (!needsUpload || uploadIn);
  const { vip, lostAt } = vipState();

  function vipState(): { vip: VipResult; lostAt: Date | null } {
    const events = facts.waitlistEvents
      .filter((e) => known(e.occurredAt))
      .sort(
        (a, b) =>
          a.occurredAt.getTime() - b.occurredAt.getTime() ||
          WAITLIST_SOURCE_RANK[a.source] - WAITLIST_SOURCE_RANK[b.source] ||
          compare(a.id, b.id),
      );
    const first = events.find((e) => e.type !== 'unsubscribe');
    const matched =
      first !== undefined &&
      settings.eb_sources.includes(first.source) &&
      first.occurredAt < s.emailPeriodEndAt &&
      (settings.eb_pre_window_signups_qualify || first.occurredAt >= s.emailPeriodStartAt);
    if (!matched) return { vip: noVip(), lostAt: null };

    const verifyBy = settings.eb_verify_by === 'close' ? close : end;
    const verified =
      !settings.eb_requires_verified_email ||
      (known(facts.emailVerifiedAt) && facts.emailVerifiedAt < verifyBy);

    // Each way VIP is lost before the end, with the moment it happened. The earliest decides
    // (same moment: in this order), and the doubled part earned before it stays (D64).
    const losses: { reason: NonNullable<VipResult['lostReason']>; at: Date }[] = [];
    if (settings.eb_requires_continuous_email) {
      const afterFirst = events.slice(events.indexOf(first) + 1).filter((e) => e.occurredAt < end);
      // The first unsubscribe; with eb_resubscribe_restores, the start of the last unsubscribed
      // stretch (none if the email ends subscribed).
      let unsubscribedAt: Date | null = null;
      for (const e of afterFirst) {
        if (e.type === 'unsubscribe') unsubscribedAt ??= e.occurredAt;
        else if (settings.eb_resubscribe_restores) unsubscribedAt = null;
      }
      if (unsubscribedAt) losses.push({ reason: 'unsubscribed', at: unsubscribedAt });
      if (needsUpload && uploadIn) {
        const row = facts.subscriberListEntry;
        // From the list's unsubscribe date. Missing from the list (no date): when they left is
        // unknown; by default nothing already earned is taken back (from the end), or from the
        // last sign-up we know of (eb_unlisted_lost_from, Q31).
        if (!row) {
          const known = events.filter((e) => e.type !== 'unsubscribe' && e.occurredAt < end);
          const lastSubscribe = known.at(-1)?.occurredAt ?? first.occurredAt;
          losses.push({
            reason: 'not_on_list',
            at: settings.eb_unlisted_lost_from === 'end' ? end : lastSubscribe,
          });
        } else if (row.unsubscribedAt && row.unsubscribedAt < end) {
          losses.push({ reason: 'not_on_list', at: row.unsubscribedAt });
        }
      }
    }

    // Memberships that count: at least one good charge in the window (03 §2).
    const counted = facts.memberships.filter((m) =>
      charges.some((c) => c.membershipId === m.id && isGood(c)),
    );
    if (settings.eb_lost_if_membership_ends && counted.length > 0) {
      // The first counted membership to end; with eb_rejoin_restores, the last one (all ended).
      const ends = counted
        .filter(endedBeforeEnd)
        .map((m) => m.endedAt!)
        .sort((a, b) => a.getTime() - b.getTime());
      const ended = settings.eb_rejoin_restores ? ends.length === counted.length : ends.length > 0;
      if (ended) {
        losses.push({
          reason: 'membership_ended',
          at: settings.eb_rejoin_restores ? ends.at(-1)! : ends[0]!,
        });
      }
    }
    const loss = losses.reduce<(typeof losses)[number] | null>(
      (best, l) => (!best || l.at < best.at ? l : best),
      null,
    );
    let lostReason: VipResult['lostReason'] = loss?.reason ?? null;
    if (!lostReason && asOf >= close && !verified) lostReason = 'not_verified';

    const atRisk =
      !lostReason &&
      counted.some((m) => {
        const ends = scheduledEnd(m);
        return !endedBeforeEnd(m) && ends !== null && ends < end;
      });
    const state: VipState = lostReason ? 'lost' : isFinal && verified ? 'kept' : 'pending';
    return { vip: { state, verified, atRisk, lostReason }, lostAt: loss?.at ?? null };
  }

  // The doubled part, never on the bonus: every monthly line while VIP holds. Once VIP is lost,
  // the months earned before that moment stay doubled (at the highest plan that had earned the
  // month by then) and no later month is (eb_lost_doubling = keep_earned, D60 decision 4, D64).
  // A confirmed email is still needed; the monthly lines are never touched.
  const vipLines = (vip.state === 'pending' || vip.state === 'kept') && vip.verified;
  if (vipLines) {
    for (const line of lines.filter((l) => l.source === 'monthly')) {
      lines.push({ ...line, source: 'early_bird' });
    }
  } else if (
    vip.state === 'lost' &&
    vip.verified &&
    lostAt &&
    settings.eb_lost_doubling === 'keep_earned'
  ) {
    for (const [month, plans] of credits) {
      const before = [...plans].filter(([, at]) => at < lostAt).map(([code]) => tierOf(code));
      if (before.length === 0) continue;
      const tier = before.reduce((best, t) => (higher(t, best) ? t : best));
      lines.push({
        source: 'early_bird',
        month,
        tierCode: tier.code,
        amount: tier.entriesPerMonth,
        reason: 'earned_before_vip_lost',
      });
    }
  }

  // 5. Developer corrections (logged; admins can't edit entries, D39), in a fixed order.
  const corrections = facts.corrections
    .filter((x) => known(x.at))
    .sort((a, b) => a.at.getTime() - b.at.getTime() || compare(a.id, b.id));
  for (const c of corrections) {
    lines.push({
      source: 'adjustment',
      month: null,
      tierCode: null,
      amount: c.amount,
      reason: c.reason,
    });
  }

  // 6. Cap: 350 and the plan maximum of the highest plan held; never below 0.
  const sum = lines.reduce((total, l) => total + l.amount, 0);
  let limit = s.perPersonCap;
  let limitReason = 'per_person_cap';
  const planTiers = lines
    .filter((l) => (l.source === 'monthly' || l.source === 'annual_bonus') && l.tierCode)
    .map((l) => tierOf(l.tierCode!));
  if (settings.cap_at_plan_max && planTiers.length > 0) {
    const highest = planTiers.reduce((best, t) => (higher(t, best) ? t : best));
    const max = planMaximum(s, highest);
    if (max < limit) {
      limit = max;
      limitReason = `plan_maximum:${highest.code}`;
    }
  }
  if (sum > limit) {
    lines.push({
      source: 'cap_adjustment',
      month: null,
      tierCode: null,
      amount: limit - sum,
      reason: limitReason,
    });
  } else if (sum < 0) {
    lines.push({
      source: 'cap_adjustment',
      month: null,
      tierCode: null,
      amount: -sum,
      reason: 'never_negative',
    });
  }

  // The sort is stable: monthly lines come in month order, corrections in (at, id) order.
  lines.sort(lineOrder);
  const total = lines.reduce((t, l) => t + l.amount, 0);
  const credited = new Set(credits.keys());
  const earlyBirdFactor = vipLines ? 1 : 0;

  return {
    // 7. Status.
    status: isFinal ? 'final' : 'provisional',
    total,
    lines,
    upcoming: dedupeUpcoming(upcoming)
      .filter((u) => !credited.has(u.month))
      .map((u) => ({ ...u, earlyBirdAmount: u.amount * earlyBirdFactor })),
    removed: dedupeRemoved(removed.filter((r) => r.month === null || !credited.has(r.month))),
    vip,
    end,
    close,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function noVip(): VipResult {
  return { state: 'none', verified: false, atRisk: false, lostReason: null };
}

/** Code-unit comparison: the same order on every machine and locale. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function higher(a: EntryTier, b: EntryTier): boolean {
  return (
    a.entriesPerMonth > b.entriesPerMonth ||
    (a.entriesPerMonth === b.entriesPerMonth && a.sort > b.sort)
  );
}

function minDate(a: Date, b: Date): Date {
  return a < b ? a : b;
}

function nextMonth(month: string): string {
  return addMonthsClamped(`${month}-01`, 1).slice(0, 7);
}

/** CT months touched by [start, end). */
function monthsTouched(start: Date, end: Date): string[] {
  return [...new Set(ctDatesTouched({ start, end }).map((d) => d.slice(0, 7)))];
}

function lineOrder(a: EntryLine, b: EntryLine): number {
  const month = compare(a.month ?? '9999-99', b.month ?? '9999-99');
  return month || SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source);
}

function dedupeUpcoming<T extends { month: string; amount: number }>(items: T[]): T[] {
  const best = new Map<string, T>();
  for (const item of items) {
    const current = best.get(item.month);
    if (!current || item.amount > current.amount) best.set(item.month, item);
  }
  return [...best.values()].sort((a, b) => compare(a.month, b.month));
}

function dedupeRemoved(items: RemovedEntry[]): RemovedEntry[] {
  const seen = new Set<string>();
  return items.filter((r) => {
    const key = `${r.source}|${r.month ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
