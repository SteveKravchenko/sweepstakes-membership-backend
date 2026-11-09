/**
 * Plan data for the membership page and the checkout Plan Summary (REQ-PLAN-4). Built from the
 * tiers table, so the copy never drifts from the prices the backend charges.
 */
import { formatUsd } from '../../lib/money.js';
import { ctMonth, ctMonthInterval } from '../../lib/time.js';

export const EARLY_BIRD_MULTIPLIER = 2;

export interface TierRow {
  code: string;
  name: string;
  monthlyPriceCents: number;
  annualPriceCents: number;
  entriesPerMonth: number;
  annualBonus: number;
}

export interface PlanVariant {
  priceCents: number;
  price: string;
  priceLabel: string;
  billingLine: string;
  autoRenewLine: string;
}

export interface TierPlans {
  code: string;
  name: string;
  entriesPerMonth: number;
  earlyBirdEntriesPerMonth: number;
  annualBonus: number;
  /** The Official Rules' "maximum … via a new … Membership" (70 / 175 / 350). */
  maxEntriesViaMembership: number;
  plans: { monthly: PlanVariant; annual: PlanVariant };
}

/** Number of CT calendar months in [start, end), e.g. Apr 1 – Jul 1 → 3. */
export function monthsInWindow(start: Date, end: Date): number {
  let count = 0;
  for (let m = ctMonth(start); ctMonthInterval(m).start < end;) {
    count += 1;
    m = ctMonth(ctMonthInterval(m).end);
  }
  return count;
}

/** The Plan Summary copy for one variant. Also stored with the recurring-billing consent. */
export function planVariant(tier: TierRow, period: 'monthly' | 'annual'): PlanVariant {
  const priceCents = period === 'monthly' ? tier.monthlyPriceCents : tier.annualPriceCents;
  const price = formatUsd(priceCents);
  const unit = period === 'monthly' ? 'month' : 'year';
  return {
    priceCents,
    price,
    priceLabel: `${price} / ${unit}`,
    billingLine: `Billed ${period === 'monthly' ? 'monthly' : 'annually'} at ${price}`,
    autoRenewLine: `Your membership renews automatically each ${unit} at ${price} until cancelled.`,
  };
}

export function buildTierPlans(tier: TierRow, enrollmentMonths: number, cap: number): TierPlans {
  const earlyBirdPerMonth = tier.entriesPerMonth * EARLY_BIRD_MULTIPLIER;
  return {
    code: tier.code,
    name: tier.name,
    entriesPerMonth: tier.entriesPerMonth,
    earlyBirdEntriesPerMonth: earlyBirdPerMonth,
    annualBonus: tier.annualBonus,
    maxEntriesViaMembership: Math.min(cap, enrollmentMonths * earlyBirdPerMonth + tier.annualBonus),
    plans: { monthly: planVariant(tier, 'monthly'), annual: planVariant(tier, 'annual') },
  };
}
