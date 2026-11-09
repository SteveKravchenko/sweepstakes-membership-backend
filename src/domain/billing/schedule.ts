/**
 * Billing dates for renewals run by our backend (D46). All dates are CT calendar dates.
 *
 * Due dates count from an anchor (the checkout date, or the date of the last monthly ↔ annual
 * switch) and are clamped to the month's end: a member who joined on May 31 pays on Jun 30,
 * Jul 31, Aug 31, Sep 30… (the review doc: "if they joined on the 31st, they're charged on the
 * last day of shorter months"). They are never chained from a clamped date, so the day never
 * drifts (ARB would have kept Jun 30 → Jul 30 → Aug 30, C15).
 */
import { addMonthsClamped, ctDate, ctToInstant } from '../../lib/time.js';
import { PERIOD_MONTHS, type BillingPeriod } from './periods.js';

export interface Plan {
  tierCode: string;
  billingPeriod: BillingPeriod;
}

/** The `n`-th due date after the anchor (n = 1 is the first renewal). */
export function dueDate(anchor: string, period: BillingPeriod, n: number): string {
  return addMonthsClamped(anchor, PERIOD_MONTHS[period] * n);
}

/** What a membership needs to know to bill its next renewal. */
export interface ScheduleState extends Plan {
  billingAnchorDate: string;
  billingCyclesPaid: number;
  /** A plan change waiting for this billing date (A11), or null. */
  pending: Plan | null;
}

export interface RenewalTerms {
  /** The billing date being paid (CT). */
  dueDate: string;
  /** The plan this charge pays for: the pending change if there is one. */
  plan: Plan;
  /** Half-open paid period: 00:00 CT on the due date to 00:00 CT on the next one. */
  periodStart: Date;
  periodEnd: Date;
  /** The schedule after this charge succeeds. */
  next: { billingAnchorDate: string; billingCyclesPaid: number; nextBillingDate: string };
}

/**
 * The terms of the next renewal. A change of plan inside the same billing period (e.g. Explorer
 * → Patron monthly) keeps the anchor; a monthly ↔ annual switch starts a new anchor on the due
 * date, so an annual period paid on Jun 30 runs to Jun 30 of the next year.
 */
export function nextRenewal(state: ScheduleState): RenewalTerms {
  const due = dueDate(state.billingAnchorDate, state.billingPeriod, state.billingCyclesPaid);
  const plan = state.pending ?? { tierCode: state.tierCode, billingPeriod: state.billingPeriod };
  const switching = plan.billingPeriod !== state.billingPeriod;
  const next = switching
    ? { billingAnchorDate: due, billingCyclesPaid: 1 }
    : {
        billingAnchorDate: state.billingAnchorDate,
        billingCyclesPaid: state.billingCyclesPaid + 1,
      };
  const nextBillingDate = dueDate(
    next.billingAnchorDate,
    plan.billingPeriod,
    next.billingCyclesPaid,
  );
  return {
    dueDate: due,
    plan,
    periodStart: ctToInstant(due),
    periodEnd: ctToInstant(nextBillingDate),
    next: { ...next, nextBillingDate },
  };
}

/** The CT date of an instant, as a billing date ('today' for the scheduler). */
export function billingDay(instant: Date): string {
  return ctDate(instant);
}

/**
 * Shown on the card statement / in the Merchant Interface. Only letters, digits, spaces and
 * . , - _ / : the Merchant Interface's refund form refuses any other character in the
 * description it copies from the charge (M4 run: "(monthly)" blocked a refund).
 */
export function planName(tier: { name: string }, period: BillingPeriod): string {
  return `Voyage for Good ${tier.name} ${period}`.replace(/[^A-Za-z0-9 .,_/-]/g, '');
}
