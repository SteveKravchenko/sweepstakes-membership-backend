/**
 * Builders for entry-engine scenarios (03-entry-rules.md §5). All dates are 2027, CT. Charges
 * follow 03 §2: the checkout charge's period starts at the purchase instant, every later charge
 * at 00:00 CT on its due date. Due dates count from the join date and clamp to the month's end
 * (May 31 → Jun 30 → Jul 31), the way our scheduler bills (D46).
 */
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  computeEntries,
  type EntryCharge,
  type EntryFacts,
  type EntryMembership,
  type EntryResult,
  type EntrySweepstakes,
  type EntryTier,
} from '../../src/domain/entries/engine';
import { DEFAULT_ENTRY_SETTINGS, type EntrySettings } from '../../src/domain/entries/settings';
import { dueDate } from '../../src/domain/billing/schedule';
import { addDays, addMonthsClamped, ctDate, ctToInstant } from '../../src/lib/time';

/** A CT wall-clock time as an instant. */
export const ct = (date: string, time = '00:00:00'): Date => ctToInstant(date, time);

export const TIERS: readonly EntryTier[] = [
  { code: 'explorer', entriesPerMonth: 10, annualBonus: 10, sort: 1 },
  { code: 'patron', entriesPerMonth: 25, annualBonus: 25, sort: 2 },
  { code: 'ambassador', entriesPerMonth: 50, annualBonus: 50, sort: 3 },
];

const PRICES: Record<string, { monthly: number; annual: number }> = {
  explorer: { monthly: 1000, annual: 10000 },
  patron: { monthly: 2500, annual: 25000 },
  ambassador: { monthly: 5000, annual: 50000 },
};

export const Q2_2027: EntrySweepstakes = {
  enrollmentStartAt: ct('2027-04-01'),
  enrollmentEndAt: ct('2027-07-01'),
  periodEndAt: ct('2027-07-01'),
  effectiveEndAt: null,
  emailPeriodStartAt: ct('2027-02-01'),
  emailPeriodEndAt: ct('2027-04-01'),
  perPersonCap: 350,
};

/** The close (03 §2): Jul 8, 2027 00:00 CT. */
export const CLOSE = ct('2027-07-08');
export const JULY_1_UPLOAD = ct('2027-07-01', '12:00:00');

type Tier = 'explorer' | 'patron' | 'ambassador';

export interface MonthlyMembership {
  membership: EntryMembership;
  charges: EntryCharge[];
  /** Due date of each charge; [0] is the CT join date. */
  dues: string[];
  /** The next due date after the last charge. */
  nextDue: string;
}

export class Person {
  readonly facts: EntryFacts = {
    emailVerifiedAt: null,
    ineligibleAt: null,
    memberships: [],
    charges: [],
    refunds: [],
    chargebacks: [],
    waitlistEvents: [],
    // The sweepstakes' July 1 upload is in; this person isn't on it unless they are VIP.
    subscriberListUploadedAt: JULY_1_UPLOAD,
    subscriberListEntry: null,
    corrections: [],
  };
  settings: EntrySettings = { ...DEFAULT_ENTRY_SETTINGS };
  sweepstakes: EntrySweepstakes = { ...Q2_2027 };
  #seq = 0;

  #id(prefix: string): string {
    this.#seq += 1;
    return `${prefix}-${String(this.#seq).padStart(2, '0')}`;
  }

  membership(): EntryMembership {
    const m: EntryMembership = {
      id: this.#id('m'),
      endedAt: null,
      endKnownAt: null,
      scheduledEndAt: null,
      scheduledEndSetAt: null,
      nextCharge: null,
    };
    this.facts.memberships.push(m);
    return m;
  }

  charge(fields: Omit<EntryCharge, 'id' | 'amountCents'> & { amountCents?: number }): EntryCharge {
    const c: EntryCharge = {
      ...fields,
      id: this.#id('c'),
      amountCents: fields.amountCents ?? PRICES[fields.tierCode]![fields.billingPeriod],
    };
    this.facts.charges.push(c);
    return c;
  }

  /**
   * A monthly membership: the checkout charge at `join` + `time` (CT), then one renewal per due
   * date. `tiers` gives the plan of each successful charge (its length = the number of charges).
   * Renewal stays on: the next due date is shown as still to come.
   */
  monthly(
    tiers: Tier | Tier[],
    join: string,
    opts: { time?: string; charges?: number } = {},
  ): MonthlyMembership {
    const plan = Array.isArray(tiers) ? tiers : Array<Tier>(opts.charges ?? 3).fill(tiers);
    const membership = this.membership();
    const joinedAt = ct(join, opts.time ?? '10:00:00');
    const anchor = ctDate(joinedAt);
    const dueAt = (k: number): string => (k === 0 ? join : dueDate(anchor, 'monthly', k));
    const charges = plan.map((tierCode, k) =>
      this.charge({
        membershipId: membership.id,
        kind: k === 0 ? 'initial' : 'recurring',
        tierCode,
        billingPeriod: 'monthly',
        periodStartAt: k === 0 ? joinedAt : ct(dueAt(k)),
        periodEndAt: ct(dueAt(k + 1)),
        approvedAt: k === 0 ? joinedAt : ct(dueAt(k), '04:00:00'),
        voidedAt: null,
      }),
    );
    const nextDue = dueAt(plan.length);
    membership.nextCharge = { dueDate: nextDue, tierCode: plan.at(-1)! };
    return { membership, charges, dues: plan.map((_, k) => dueAt(k)), nextDue };
  }

  /** An annual membership bought at `join` + `time` (CT). */
  annual(
    tier: Tier,
    join: string,
    opts: { time?: string } = {},
  ): { membership: EntryMembership; charge: EntryCharge } {
    const membership = this.membership();
    const joinedAt = ct(join, opts.time ?? '10:00:00');
    const charge = this.charge({
      membershipId: membership.id,
      kind: 'initial',
      tierCode: tier,
      billingPeriod: 'annual',
      periodStartAt: joinedAt,
      periodEndAt: ct(firstPeriod(joinedAt, 'annual').nextBillingDate),
      approvedAt: joinedAt,
      voidedAt: null,
    });
    return { membership, charge };
  }

  /** A renewal declined on `due` (never approved). */
  declined(m: MonthlyMembership, due: string, tier: Tier): EntryCharge {
    return this.charge({
      membershipId: m.membership.id,
      kind: 'recurring',
      tierCode: tier,
      billingPeriod: 'monthly',
      periodStartAt: ct(due),
      periodEndAt: ct(addMonthsClamped(due, 1)),
      approvedAt: null,
      voidedAt: null,
    });
  }

  /** The fix charge for a failed `due` date, approved at `approvedAt` (03 §2 "Fix payment"). */
  fix(m: MonthlyMembership, due: string, tier: Tier, approvedAt: Date): EntryCharge {
    return this.charge({
      membershipId: m.membership.id,
      kind: 'recovery',
      tierCode: tier,
      billingPeriod: 'monthly',
      periodStartAt: ct(due),
      periodEndAt: ct(addMonthsClamped(due, 1)),
      approvedAt,
      voidedAt: null,
    });
  }

  /**
   * Renewal turned off at `offAt`: the membership ends when the paid time runs out (`paidUntil`,
   * 00:00 CT). Default: turned off the day before at noon.
   */
  renewalOff(
    m: EntryMembership,
    paidUntil: string,
    offAt = ct(addDays(paidUntil, -1), '12:00:00'),
  ): void {
    m.endedAt = ct(paidUntil);
    m.endKnownAt = ct(paidUntil);
    m.scheduledEndAt = ct(paidUntil);
    m.scheduledEndSetAt = offAt;
    m.nextCharge = null;
  }

  /**
   * A failed charge due on `due` that isn't fixed: the membership ends on `due`, known the day
   * after the fix window, which starts on `windowFrom` (the due date, or for a charge that failed
   * to settle, the day we learned it).
   */
  notFixed(m: EntryMembership, due: string, windowFrom = due): void {
    m.endedAt = ct(due);
    m.endKnownAt = ct(addDays(windowFrom, this.settings.failed_payment_cure_days + 1));
    m.nextCharge = null;
  }

  /** A chargeback on `charge`, recorded at `at`; it ends the membership (A12). */
  chargeback(charge: EntryCharge, at: Date, opts: { reversedAt?: Date } = {}): void {
    this.facts.chargebacks.push({
      id: this.#id('cb'),
      chargeId: charge.id,
      at,
      reversedAt: opts.reversedAt ?? null,
    });
    const m = this.facts.memberships.find((x) => x.id === charge.membershipId)!;
    m.endedAt = at;
    m.endKnownAt = at;
    m.nextCharge = null;
  }

  refund(
    charge: EntryCharge,
    at: Date,
    opts: { amountCents?: number; billingErrorAt?: Date } = {},
  ): void {
    this.facts.refunds.push({
      id: this.#id('r'),
      chargeId: charge.id,
      amountCents: opts.amountCents ?? charge.amountCents,
      at,
      billingErrorAt: opts.billingErrorAt ?? null,
    });
  }

  /** Website sign-up in the VIP window, email confirmed on Apr 1 and on the July 1 list. */
  vip(opts: { signedUpAt?: Date; verifiedAt?: Date | null; onList?: boolean } = {}): void {
    this.waitlist('subscribe', 'website', opts.signedUpAt ?? ct('2027-02-15', '12:00:00'));
    this.facts.emailVerifiedAt =
      opts.verifiedAt === undefined ? ct('2027-04-01', '12:00:00') : opts.verifiedAt;
    this.facts.subscriberListEntry = (opts.onList ?? true) ? { unsubscribedAt: null } : null;
  }

  waitlist(
    type: EntryFacts['waitlistEvents'][number]['type'],
    source: EntryFacts['waitlistEvents'][number]['source'],
    occurredAt: Date,
  ): void {
    this.facts.waitlistEvents.push({ id: this.#id('w'), type, source, occurredAt });
  }

  correction(amount: number, at = ct('2027-07-07', '12:00:00')): void {
    this.facts.corrections.push({
      id: this.#id('x'),
      amount,
      reason: 'Developer correction (test)',
      at,
    });
  }

  entries(asOf: Date = CLOSE): EntryResult {
    return computeEntries({
      sweepstakes: this.sweepstakes,
      tiers: TIERS,
      settings: this.settings,
      facts: this.facts,
      asOf,
    });
  }
}

/** Month → amount of the given line source, for compact assertions. */
export function byMonth(
  result: EntryResult,
  source: 'monthly' | 'early_bird',
): Record<string, number> {
  return Object.fromEntries(
    result.lines.filter((l) => l.source === source).map((l) => [l.month!, l.amount]),
  );
}
