/**
 * The member pages' read models (M3.1, REQ-DASH-1…4): dashboard, payment history and entry
 * history. Entries come from the member's latest stored entry run (the audited ledger, D50) and
 * are never recomputed here, so the page shows exactly what the ledger holds. Read-only, and
 * only the member's own records.
 */
import { asc, desc, eq, gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { getCurrentSweepstakes } from '../../db/queries/catalog.js';
import {
  contentConfig,
  LIVE_MEMBERSHIP_STATUSES,
  members,
  memberships,
  payments,
  sweepstakes,
  tiers,
  type ENTRY_RUN_STATUSES,
  type PAYMENT_KINDS,
} from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { formatUsd } from '../../lib/money.js';
import { addDays, ctDate, ctDatesTouched, ctMonth } from '../../lib/time.js';
import {
  planMaximum,
  type EntryTier,
  type RemovedEntry,
  type UpcomingEntry,
  type VipResult,
} from '../entries/engine.js';
import { latestRun } from '../entries/ledger.js';

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export type PaymentStatusView =
  'completed' | 'pending' | 'declined' | 'voided' | 'failed' | 'reversed';

export interface PaymentView {
  /** When it was approved (charges) or recorded (refunds, chargebacks), ISO. */
  date: string;
  kind: (typeof PAYMENT_KINDS)[number];
  status: PaymentStatusView;
  amountCents: number;
  amount: string;
  tierCode: string | null;
  tierName: string | null;
  billingPeriod: 'monthly' | 'annual' | null;
  periodStart: string | null;
  periodEnd: string | null;
}

const CHARGE_KINDS = new Set(['initial', 'recurring', 'recovery']);

type PaymentRow = typeof payments.$inferSelect;

function statusView(p: PaymentRow): PaymentStatusView {
  if (p.voidedAt) return 'voided';
  if (p.kind === 'chargeback' && p.reversedAt) return 'reversed';
  switch (p.status) {
    case 'captured':
    case 'settled':
      return 'completed';
    case 'held_for_review':
      return 'pending';
    case 'declined':
      return 'declined';
    case 'voided':
      return 'voided';
    default:
      return 'failed';
  }
}

const paymentDate = (p: PaymentRow): Date => p.approvedAt ?? p.submittedAt ?? p.createdAt;

interface MemberRecords {
  payments: PaymentRow[];
  /** Each membership's effective end once it is a known fact (03 §2), else null. */
  endOf: Map<string, Date | null>;
}

async function memberRecords(db: Db, memberId: string, now: Date): Promise<MemberRecords> {
  const rows = await db
    .select({
      id: memberships.id,
      endedAt: memberships.endedAt,
      endKnownAt: memberships.endKnownAt,
    })
    .from(memberships)
    .where(eq(memberships.memberId, memberId));
  const endOf = new Map(
    rows.map((m) => [m.id, m.endedAt && m.endKnownAt && m.endKnownAt <= now ? m.endedAt : null]),
  );
  if (rows.length === 0) return { payments: [], endOf };
  const list = await db
    .select()
    .from(payments)
    .where(
      inArray(
        payments.membershipId,
        rows.map((m) => m.id),
      ),
    )
    .orderBy(asc(payments.createdAt), asc(payments.id));
  return { payments: list, endOf };
}

interface TierInfo extends EntryTier {
  name: string;
}

async function tierInfo(db: Db): Promise<Map<string, TierInfo>> {
  const rows = await db
    .select({
      code: tiers.code,
      name: tiers.name,
      entriesPerMonth: tiers.entriesPerMonth,
      annualBonus: tiers.annualBonus,
      sort: tiers.sort,
    })
    .from(tiers);
  return new Map(rows.map((r) => [r.code, r]));
}

/**
 * "What it funded" for one month (REQ-DASH-1, Q11b): the impact formula Elena sets on the admin
 * page applied to that month's net payment, e.g. "2.5 acres protected". Null until she sets it,
 * and for a month that nets to nothing. One decimal below 10 units, whole units above.
 */
export function fundedText(
  cents: number,
  unit: string | null,
  centsPerUnit: number | null,
): string | null {
  if (!unit || centsPerUnit === null || cents <= 0) return null;
  const units = cents / centsPerUnit;
  const shown = units >= 10 ? Math.floor(units) : Math.floor(units * 10) / 10;
  return shown > 0 ? `${shown.toLocaleString('en-US')} ${unit}` : null;
}

/** The payment history, newest first (REQ-DASH-1 "your impact, month by month"). */
export async function memberPayments(db: Db, memberId: string, now: Date): Promise<PaymentView[]> {
  const [records, names] = await Promise.all([memberRecords(db, memberId, now), tierInfo(db)]);
  return records.payments
    .map((p) => ({
      date: paymentDate(p).toISOString(),
      kind: p.kind,
      status: statusView(p),
      amountCents: p.amountCents,
      amount: formatUsd(p.amountCents),
      tierCode: p.tierCode,
      tierName: p.tierCode ? (names.get(p.tierCode)?.name ?? null) : null,
      billingPeriod: p.billingPeriod,
      periodStart: p.periodStartAt?.toISOString() ?? null,
      periodEnd: p.periodEndAt?.toISOString() ?? null,
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

/** A completed charge that counts as money paid (not voided). */
const isPaidCharge = (p: PaymentRow): boolean =>
  CHARGE_KINDS.has(p.kind) && statusView(p) === 'completed';

/** A refund, or a chargeback that wasn't reversed: money returned to the member. */
const isReturned = (p: PaymentRow): boolean =>
  (p.kind === 'refund' && statusView(p) === 'completed') ||
  (p.kind === 'chargeback' && statusView(p) === 'completed');

interface Contributions {
  totalCents: number;
  /**
   * Per CT month when the money moved (cash basis: a refund counts in the month it was made),
   * paid, returned, net. Oldest first.
   */
  byMonth: { month: string; paidCents: number; returnedCents: number; netCents: number }[];
  /**
   * CT months touched by paid time so far, cut at the membership's end (a chargeback or an
   * unfixed failure ends it early); cancel-and-rejoin gaps are not counted.
   */
  monthsAsMember: number;
}

const earliest = (...dates: (Date | null | undefined)[]): Date =>
  dates.filter((d): d is Date => d instanceof Date).reduce((a, b) => (b < a ? b : a));

function contributions({ payments: rows, endOf }: MemberRecords, now: Date): Contributions {
  const months = new Map<string, { paid: number; returned: number }>();
  const add = (month: string, key: 'paid' | 'returned', cents: number) => {
    const m = months.get(month) ?? { paid: 0, returned: 0 };
    m[key] += cents;
    months.set(month, m);
  };
  const chargeAmount = new Map(rows.filter(isPaidCharge).map((p) => [p.id, p.amountCents]));
  const returnedSoFar = new Map<string, number>();
  const memberMonths = new Set<string>();
  for (const p of rows) {
    if (isPaidCharge(p)) {
      add(ctMonth(paymentDate(p)), 'paid', p.amountCents);
      if (p.periodStartAt && p.periodEndAt) {
        const end = earliest(p.periodEndAt, now, endOf.get(p.membershipId));
        for (const d of ctDatesTouched({ start: p.periodStartAt, end })) {
          memberMonths.add(d.slice(0, 7));
        }
      }
    } else if (isReturned(p)) {
      // A refund and a chargeback of the same charge never return more than it cost.
      let cents = p.amountCents;
      const ref = p.refersToPaymentId;
      if (ref && chargeAmount.has(ref)) {
        const left = chargeAmount.get(ref)! - (returnedSoFar.get(ref) ?? 0);
        cents = Math.max(0, Math.min(cents, left));
        returnedSoFar.set(ref, (returnedSoFar.get(ref) ?? 0) + cents);
      }
      add(ctMonth(paymentDate(p)), 'returned', cents);
    }
  }
  const byMonth = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, m]) => ({
      month,
      paidCents: m.paid,
      returnedCents: m.returned,
      netCents: m.paid - m.returned,
    }));
  const total = byMonth.reduce((sum, m) => sum + m.netCents, 0);
  return { totalCents: Math.max(0, total), byMonth, monthsAsMember: memberMonths.size };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export type EntriesStatusView = (typeof ENTRY_RUN_STATUSES)[number] | 'not_started';

export interface EntriesView {
  sweepstakes: { code: string; name: string; drawDate: string; lastDay: string };
  /** `provisional` until the close (Jul 8) and the July 1 list; `not_started` = no run yet. */
  status: EntriesStatusView;
  total: number;
  computedAt: string | null;
  months: {
    month: string;
    tierCode: string | null;
    tierName: string | null;
    entries: number;
    earlyBird: number;
    /** The doubled part was earned before VIP was lost and stays (D64). */
    earlyBirdKept: boolean;
  }[];
  bonus: { tierCode: string | null; tierName: string | null; entries: number } | null;
  /** Developer corrections (logged; admins can't edit entries, D39). Reasons are internal. */
  adjustments: number[];
  /** Negative when a limit applied: the 350 cap or the plan maximum. */
  capAdjustment: {
    amount: number;
    limit: 'per_person_cap' | 'plan_maximum' | 'never_negative';
  } | null;
  /** Display only, never counted: months and charges still to come if the member stays. */
  upcoming: {
    month: string;
    tierCode: string;
    entries: number;
    earlyBird: number;
    source: string;
  }[];
  stillToCome: number;
  /** Entries a payment would have earned, removed and why (a refund, a chargeback…). */
  removed: {
    month: string | null;
    source: string;
    tierCode: string;
    entries: number;
    reason: string;
  }[];
  vip: VipView;
}

export interface VipView {
  state: VipResult['state'];
  verified: boolean;
  atRisk: boolean;
  lostReason: VipResult['lostReason'];
  /** A short sentence for the page; the design may word it differently. */
  message: string | null;
}

interface RunSummary {
  upcoming?: UpcomingEntry[];
  removed?: RemovedEntry[];
  vip?: VipResult;
}

/** 'YYYY-MM-DD' → 'June 30, 2027'. */
function longDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y!, m! - 1, d)));
}

/**
 * `keptDoubles`: the run holds doubled entries earned before VIP was lost (D64). Only then does
 * the message say they stay (none were earned, or the `remove_all` option, means none stay).
 */
function vipView(vip: VipResult | undefined, lastDay: string, keptDoubles: boolean): VipView {
  const v = vip ?? { state: 'none' as const, verified: false, atRisk: false, lostReason: null };
  const until = longDate(lastDay);
  let message: string | null = null;
  if (v.state === 'pending' && !v.verified) {
    message = 'Confirm your email to get Early Bird VIP: use the link we sent you.';
  } else if (v.state === 'pending' && v.atRisk) {
    message = `Your renewal is off: VIP doubling ends when your paid time runs out, unless you turn renewal back on before then.`;
  } else if (v.state === 'pending') {
    message = `Early Bird VIP: stay subscribed to our emails and a member through ${until} to keep doubling your monthly entries.`;
  } else if (v.state === 'kept') {
    message = 'Early Bird VIP: your monthly entries are doubled.';
  } else if (v.state === 'lost') {
    const why = {
      unsubscribed: 'VIP doubling stopped when you unsubscribed from our emails.',
      not_on_list: 'VIP doubling stopped because you were not on our email list.',
      membership_ended: 'VIP doubling stopped when your membership ended.',
      not_verified: 'VIP did not apply because your email was not confirmed in time.',
    }[v.lostReason ?? 'membership_ended'];
    message = keptDoubles ? `${why} Doubled entries you had already earned stay.` : why;
  }
  return {
    state: v.state,
    verified: v.verified,
    atRisk: v.atRisk,
    lostReason: v.lostReason,
    message,
  };
}

/**
 * The drawing the member pages show: the earliest one whose draw date (CT) hasn't passed, so
 * the Q2 entries stay on the page while they are finalized (Jul 1–14) even if the next
 * sweepstakes already exists; after the last draw, the current one.
 */
async function pageSweepstakes(db: Db, now: Date) {
  const [upcoming] = await db
    .select()
    .from(sweepstakes)
    .where(gte(sweepstakes.drawDate, ctDate(now)))
    .orderBy(asc(sweepstakes.drawDate), asc(sweepstakes.periodStartAt))
    .limit(1);
  return upcoming ?? getCurrentSweepstakes(db, now);
}

/**
 * The most the member can reach (03 §3 step 6): the per-person cap and, with cap_at_plan_max (the
 * run's own settings), the plan maximum of the highest plan held or still to come. "Still to
 * come" never promises more than that.
 */
function entriesLimit(
  s: Awaited<ReturnType<typeof pageSweepstakes>>,
  run: { settings: unknown },
  lines: { source: string; tierCode: string | null }[],
  upcoming: { tierCode: string }[],
  tiersByCode: Map<string, TierInfo>,
): number {
  const settings = (run.settings ?? {}) as { cap_at_plan_max?: boolean };
  if (settings.cap_at_plan_max === false) return s.perPersonCap;
  const held = [
    ...lines
      .filter((l) => l.source === 'monthly' || l.source === 'annual_bonus')
      .map((l) => l.tierCode),
    ...upcoming.map((u) => u.tierCode),
  ]
    .map((code) => (code ? tiersByCode.get(code) : undefined))
    .filter((t): t is TierInfo => t !== undefined);
  if (held.length === 0) return s.perPersonCap;
  const highest = held.reduce((best, t) =>
    t.entriesPerMonth > best.entriesPerMonth ||
    (t.entriesPerMonth === best.entriesPerMonth && t.sort > best.sort)
      ? t
      : best,
  );
  return planMaximum(
    {
      enrollmentStartAt: s.enrollmentStartAt,
      enrollmentEndAt: s.enrollmentEndAt,
      periodEndAt: s.periodEndAt,
      effectiveEndAt: s.effectiveEndAt,
      emailPeriodStartAt: s.emailPeriodStartAt,
      emailPeriodEndAt: s.emailPeriodEndAt,
      perPersonCap: s.perPersonCap,
    },
    highest,
  );
}

/** The member's entries for the current drawing (REQ-DASH-4), from the stored ledger. */
export async function memberEntries(db: Db, memberId: string, now: Date): Promise<EntriesView> {
  const s = await pageSweepstakes(db, now);
  const end =
    s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;
  const lastDay = ctDate(new Date(end.getTime() - 1));
  const [found, names] = await Promise.all([latestRun(db, s.id, memberId), tierInfo(db)]);
  const name = (code: string | null) => (code ? (names.get(code)?.name ?? null) : null);
  const base = { sweepstakes: { code: s.code, name: s.name, drawDate: s.drawDate, lastDay } };

  if (!found) {
    return {
      ...base,
      status: 'not_started',
      total: 0,
      computedAt: null,
      months: [],
      bonus: null,
      adjustments: [],
      capAdjustment: null,
      upcoming: [],
      stillToCome: 0,
      removed: [],
      vip: vipView(undefined, lastDay, false),
    };
  }

  const { run, lines } = found;
  const summary = (run.summary ?? {}) as RunSummary;
  const byMonth = new Map<string, EntriesView['months'][number]>();
  const monthOf = (m: string | null) => (m ?? '').slice(0, 7);
  for (const l of lines) {
    if (l.source !== 'monthly' && l.source !== 'early_bird') continue;
    const month = monthOf(l.month);
    const row = byMonth.get(month) ?? {
      month,
      tierCode: null,
      tierName: null,
      entries: 0,
      earlyBird: 0,
      earlyBirdKept: false,
    };
    if (l.source === 'monthly') {
      row.entries += l.amount;
      row.tierCode = l.tierCode;
      row.tierName = name(l.tierCode);
    } else {
      row.earlyBird += l.amount;
      if (l.reason === 'earned_before_vip_lost') row.earlyBirdKept = true;
    }
    byMonth.set(month, row);
  }
  const bonusLine = lines.find((l) => l.source === 'annual_bonus');
  const capLine = lines.find((l) => l.source === 'cap_adjustment');
  // The stored run's "still to come" is display only and isn't rewritten when only time passes
  // (D50), so months already behind us are dropped here; the total left is capped at the
  // per-person cap (a correction could otherwise push the sum above it).
  const thisMonth = ctMonth(now);
  const upcoming = (summary.upcoming ?? [])
    .filter((u) => u.month >= thisMonth)
    .map((u) => ({
      month: u.month,
      tierCode: u.tierCode,
      entries: u.amount,
      earlyBird: u.earlyBirdAmount,
      source: u.source,
    }));
  const months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
  const toCome = upcoming.reduce((sum, u) => sum + u.entries + u.earlyBird, 0);

  return {
    ...base,
    status: run.status,
    total: run.total,
    computedAt: run.computedAt.toISOString(),
    months,
    bonus: bonusLine
      ? {
          tierCode: bonusLine.tierCode,
          tierName: name(bonusLine.tierCode),
          entries: bonusLine.amount,
        }
      : null,
    adjustments: lines.filter((l) => l.source === 'adjustment').map((l) => l.amount),
    capAdjustment: capLine
      ? {
          amount: capLine.amount,
          limit: capLine.reason?.startsWith('plan_maximum')
            ? 'plan_maximum'
            : capLine.reason === 'never_negative'
              ? 'never_negative'
              : 'per_person_cap',
        }
      : null,
    upcoming,
    stillToCome: Math.max(
      0,
      Math.min(toCome, entriesLimit(s, run, lines, upcoming, names) - run.total),
    ),
    removed: (summary.removed ?? []).map((r) => ({
      month: r.month,
      source: r.source,
      tierCode: r.tierCode,
      entries: r.amount,
      reason: r.reason,
    })),
    vip: vipView(
      summary.vip,
      lastDay,
      months.some((m) => m.earlyBirdKept),
    ),
  };
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/** Editable dashboard copy (REQ-DASH-3, `app.content_config`; edited in M4's admin page, D69). */
interface DashboardContent {
  partnerName: string | null;
  impactReportUrl: string | null;
  impactUnit: string | null;
  centsPerImpactUnit: number | null;
  prizeHeadline: string | null;
  prizeText: string | null;
  /** The prize card's link (Elena: the Official Rules page). */
  tripUrl: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
/** A link the page may use: https, or a path on the site ("/luxury-catalog"); nothing else. */
const safeUrl = (v: unknown): string | null => {
  const s = str(v)?.trim() ?? null;
  if (!s) return null;
  if (/^\/(?!\/)[^\s\\]*$/.test(s)) return s;
  try {
    return new URL(s).protocol === 'https:' ? s : null;
  } catch {
    return null;
  }
};
const positiveInt = (v: unknown): number | null =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;

async function dashboardContent(db: Db): Promise<DashboardContent> {
  const rows = await db.select().from(contentConfig);
  const get = (key: string) => {
    const v = rows.find((r) => r.key === key)?.value;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  };
  const partner = get('partner');
  const impact = get('impact_formula');
  const prize = get('prize');
  return {
    partnerName: str(partner.name),
    impactReportUrl: safeUrl(partner.impact_report_url),
    impactUnit: str(impact.unit),
    centsPerImpactUnit: positiveInt(impact.cents_per_unit),
    prizeHeadline: str(prize.headline),
    prizeText: str(prize.text),
    tripUrl: safeUrl(prize.trip_url),
  };
}

const isLive = sql<boolean>`${memberships.status} in (${sql.raw(
  LIVE_MEMBERSHIP_STATUSES.map((s) => `'${s}'`).join(', '),
)})`;

/** Whole CT days from `from` to `to` (both 'YYYY-MM-DD'), never below 0. */
function daysBetween(from: string, to: string): number {
  let days = 0;
  for (let d = from; d < to && days < 4000; d = addDays(d, 1)) days += 1;
  return days;
}

/** Everything the dashboard page shows (REQ-DASH-1/2/3), from facts, not the mockup (C4). */
export async function memberDashboard(db: Db, memberId: string, now: Date) {
  const [member] = await db
    .select({ firstName: members.firstName, createdAt: members.createdAt })
    .from(members)
    .where(eq(members.id, memberId));
  if (!member) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');
  const [membership] = await db
    .select({
      tierCode: memberships.tierCode,
      tierName: tiers.name,
      billingPeriod: memberships.billingPeriod,
      status: memberships.status,
    })
    .from(memberships)
    .innerJoin(tiers, eq(tiers.code, memberships.tierCode))
    .where(eq(memberships.memberId, memberId))
    .orderBy(desc(isLive), desc(memberships.startedAt))
    .limit(1);

  const [entries, records, content] = await Promise.all([
    memberEntries(db, memberId, now),
    memberRecords(db, memberId, now),
    dashboardContent(db),
  ]);
  const money = contributions(records, now);
  const thisMonth = ctMonth(now);
  const monthRow = entries.months.find((m) => m.month === thisMonth);
  const today = ctDate(now);

  return {
    welcome: {
      firstName: member.firstName,
      memberSince: member.createdAt.toISOString(),
      membership: membership ?? null,
      vip:
        (entries.vip.state === 'pending' || entries.vip.state === 'kept') && entries.vip.verified,
    },
    thisMonth: {
      month: thisMonth,
      entries: monthRow ? monthRow.entries + monthRow.earlyBird : 0,
      drawingTotal: entries.total,
      drawingStatus: entries.status,
      stillToCome: entries.stillToCome,
      monthsAsMember: money.monthsAsMember,
      totalContributedCents: money.totalCents,
      totalContributed: formatUsd(money.totalCents),
    },
    cause: {
      partnerName: content.partnerName,
      impactReportUrl: content.impactReportUrl,
      impactUnit: content.impactUnit,
      /** Null until Elena sends the rule (Q11), e.g. dollars per acre. */
      impactAmount:
        content.centsPerImpactUnit === null
          ? null
          : Math.floor(money.totalCents / content.centsPerImpactUnit),
    },
    drawing: {
      name: entries.sweepstakes.name,
      prize: content.prizeHeadline,
      prizeText: content.prizeText,
      tripUrl: content.tripUrl,
      drawDate: entries.sweepstakes.drawDate,
      daysUntilDraw: daysBetween(today, entries.sweepstakes.drawDate),
    },
    contributions: money.byMonth.map((m) => ({
      month: m.month,
      amountCents: m.netCents,
      amount: m.netCents >= 0 ? formatUsd(m.netCents) : `-${formatUsd(-m.netCents)}`,
      funded: fundedText(m.netCents, content.impactUnit, content.centsPerImpactUnit),
    })),
  };
}
