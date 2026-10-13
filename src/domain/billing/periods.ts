/**
 * Paid service periods. Periods are half-open and contiguous: each one ends at 00:00 CT on the
 * next billing date, where the next one starts (03 §2 "Membership active on day d").
 */
import type { BILLING_PERIODS } from '../../db/schema.js';
import { addMonthsClamped, ctDate, ctToInstant } from '../../lib/time.js';

export type BillingPeriod = (typeof BILLING_PERIODS)[number];

export const PERIOD_MONTHS = { monthly: 1, annual: 12 } as const satisfies Record<
  BillingPeriod,
  number
>;

export interface FirstPeriod {
  start: Date;
  /** 00:00 CT on `nextBillingDate`. */
  end: Date;
  /** CT date of the next charge = the ARB start date (D10). */
  nextBillingDate: string;
}

/**
 * The period paid by the checkout charge: from the charge until the same CT day one period
 * later (clamped to the month's end, e.g. Jan 31 → Feb 28).
 */
export function firstPeriod(chargedAt: Date, period: BillingPeriod): FirstPeriod {
  const nextBillingDate = addMonthsClamped(ctDate(chargedAt), PERIOD_MONTHS[period]);
  return { start: chargedAt, end: ctToInstant(nextBillingDate), nextBillingDate };
}
