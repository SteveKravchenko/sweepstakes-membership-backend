/**
 * The member pages' read models (M3.1, REQ-DASH-1…4): dashboard, payment history and entry
 * history. Entries come from the member's latest stored entry run (the audited ledger, D50) and
 * are never recomputed here, so the page shows exactly what the ledger holds. Read-only, and
 * only the member's own records.
 */
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { getCurrentSweepstakes } from '../../db/queries/catalog.js';
import {
  contentConfig,
  LIVE_MEMBERSHIP_STATUSES,
  members,
  memberships,
  payments,
  tiers,
  type ENTRY_RUN_STATUSES,
  type PAYMENT_KINDS,
} from '../../db/schema.js';
import { formatUsd } from '../../lib/money.js';
import { addDays, ctDate, ctDatesTouched, ctMonth } from '../../lib/time.js';
import type { RemovedEntry, UpcomingEntry, VipResult } from '../entries/engine.js';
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

async function paymentRows(db: Db, memberId: string): Promise<PaymentRow[]> {
  const ids = (
    await db
      .select({ id: memberships.id })
      .from(memberships)
      .where(eq(memberships.memberId, memberId))
  ).map((m) => m.id);
  if (ids.length === 0) return [];
  return db
    .select()
    .from(payments)
    .where(inArray(payments.membershipId, ids))
    .orderBy(asc(payments.createdAt), asc(payments.id));
}

async function tierNames(db: Db): Promise<Map<string, string>> {
  const rows = await db.select({ code: tiers.code, name: tiers.name }).from(tiers);
  return new Map(rows.map((r) => [r.code, r.name]));
}

/** The payment history, newest first (REQ-DASH-1 "your impact, month by month"). */
export async function memberPayments(db: Db, memberId: string): Promise<PaymentView[]> {
  const [rows, names] = await Promise.all([paymentRows(db, memberId), tierNames(db)]);
  return rows
    .map((p) => ({
      date: paymentDate(p).toISOString(),
      kind: p.kind,
      status: statusView(p),
      amountCents: p.amountCents,
      amount: formatUsd(p.amountCents),
      tierCode: p.tierCode,
      tierName: p.tierCode ? (names.get(p.tierCode) ?? null) : null,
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
  /** Per CT month of the payment or refund: paid, returned, net. Oldest first. */
  byMonth: { month: string; paidCents: number; returnedCents: number; netCents: number }[];
  /** CT months touched by paid time so far (cancel-and-rejoin gaps are not counted). */
  monthsAsMember: number;
}

function contributions(rows: PaymentRow[], now: Date): Contributions {
  const months = new Map<string, { paid: number; returned: number }>();
  const add = (month: string, key: 'paid' | 'returned', cents: number) => {
    const m = months.get(month) ?? { paid: 0, returned: 0 };
    m[key] += cents;
    months.set(month, m);
  };
  const memberMonths = new Set<string>();
  for (const p of rows) {
    if (isPaidCharge(p)) {
      add(ctMonth(paymentDate(p)), 'paid', p.amountCents);
      if (p.periodStartAt && p.periodEndAt) {
        const end = p.periodEndAt < now ? p.periodEndAt : now;
        for (const d of ctDatesTouched({ start: p.periodStartAt, end })) {
          memberMonths.add(d.slice(0, 7));
        }
      }
    } else if (isReturned(p)) {
      add(ctMonth(paymentDate(p)), 'returned', p.amountCents);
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

function vipView(vip: VipResult | undefined, lastDay: string): VipView {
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
    const kept = 'Doubled entries you had already earned stay.';
    message = {
      unsubscribed: `VIP doubling stopped when you unsubscribed from our emails. ${kept}`,
      not_on_list: `VIP doubling stopped because you were not on our email list. ${kept}`,
      membership_ended: `VIP doubling stopped when your membership ended. ${kept}`,
      not_verified: 'VIP did not apply because your email was not confirmed in time.',
    }[v.lostReason ?? 'membership_ended'];
  }
  return {
    state: v.state,
    verified: v.verified,
    atRisk: v.atRisk,
    lostReason: v.lostReason,
    message,
  };
}

/** The member's entries for the current drawing (REQ-DASH-4), from the stored ledger. */
export async function memberEntries(db: Db, memberId: string, now: Date): Promise<EntriesView> {
  const s = await getCurrentSweepstakes(db, now);
  const end =
    s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;
  const lastDay = ctDate(new Date(end.getTime() - 1));
  const [found, names] = await Promise.all([latestRun(db, s.id, memberId), tierNames(db)]);
  const name = (code: string | null) => (code ? (names.get(code) ?? null) : null);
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
      vip: vipView(undefined, lastDay),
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
  const upcoming = (summary.upcoming ?? []).map((u) => ({
    month: u.month,
    tierCode: u.tierCode,
    entries: u.amount,
    earlyBird: u.earlyBirdAmount,
    source: u.source,
  }));

  return {
    ...base,
    status: run.status,
    total: run.total,
    computedAt: run.computedAt.toISOString(),
    months: [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month)),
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
    stillToCome: upcoming.reduce((sum, u) => sum + u.entries + u.earlyBird, 0),
    removed: (summary.removed ?? []).map((r) => ({
      month: r.month,
      source: r.source,
      tierCode: r.tierCode,
      entries: r.amount,
      reason: r.reason,
    })),
    vip: vipView(summary.vip, lastDay),
  };
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

/** Editable dashboard copy (REQ-DASH-3, `app.content_config`); placeholders until Q11. */
interface DashboardContent {
  partnerName: string | null;
  impactReportUrl: string | null;
  impactUnit: string | null;
  centsPerImpactUnit: number | null;
  prizeHeadline: string | null;
  tripUrl: string | null;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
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
    impactReportUrl: str(partner.impact_report_url),
    impactUnit: str(impact.unit),
    centsPerImpactUnit: positiveInt(impact.cents_per_unit),
    prizeHeadline: str(prize.headline),
    tripUrl: str(prize.trip_url),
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
  if (!member) throw new Error('memberDashboard: member not found');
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

  const [entries, rows, content] = await Promise.all([
    memberEntries(db, memberId, now),
    paymentRows(db, memberId),
    dashboardContent(db),
  ]);
  const money = contributions(rows, now);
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
      tripUrl: content.tripUrl,
      drawDate: entries.sweepstakes.drawDate,
      daysUntilDraw: daysBetween(today, entries.sweepstakes.drawDate),
    },
    contributions: money.byMonth.map((m) => ({
      month: m.month,
      amountCents: m.netCents,
      amount: m.netCents >= 0 ? formatUsd(m.netCents) : `-${formatUsd(-m.netCents)}`,
    })),
  };
}
