/**
 * What the admin page reads (M4.2, REQ-ADMIN-1…8). Lists show personal details masked; a member's
 * full details are only decrypted for an explicit "reveal", which the route audits first. Entries
 * are read-only here (D39): there is no function to change them.
 */
import { asc, desc, eq, ilike, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  alerts,
  adminAuditLog,
  checkoutAttempts,
  contentConfig,
  members,
  memberships,
  payments,
  ruleSettings,
  sweepstakes,
  tiers,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import { log, maskEmail } from '../../lib/log.js';
import { latestRun, pendingEntryJobs } from '../entries/ledger.js';
import { formatUsPhone, normalizeEmail } from '../members/contact.js';
import { DOUBLE_CHARGE } from '../checkout/service.js';
import { latestReconciliations } from '../billing/reconcile.js';
import { checkSweepstakes } from '../sweepstakes/manage.js';

const n = (v: unknown) => Number(v ?? 0);

export type Drawing = typeof sweepstakes.$inferSelect;

/**
 * The drawing an admin page works on: the one asked for (by code), else the latest that has
 * started, else the first. Not "the current one" of the billing code, which moves to the next
 * drawing as soon as one ends, while the admin still has the July 1 list and the export to do.
 */
export async function adminDrawing(
  db: Db,
  now: Date,
  code?: string | null,
): Promise<{ drawing: Drawing; all: Drawing[] }> {
  const all = await db.select().from(sweepstakes).orderBy(asc(sweepstakes.periodStartAt));
  const asked = code ? all.find((x) => x.code === code) : undefined;
  const started = all.filter((x) => x.periodStartAt <= now);
  const drawing = asked ?? started.at(-1) ?? all[0];
  if (!drawing) throw new Error('No sweepstakes configured');
  return { drawing, all };
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

export async function overview(db: Db, s: Drawing) {
  const [counts] = await db
    .select({
      members: sql<number>`(select count(*) from app.members)::int`,
      live: sql<number>`(select count(*) from app.memberships where status in ('active','past_due','pending_review'))::int`,
      pastDue: sql<number>`(select count(*) from app.memberships where status = 'past_due')::int`,
      held: sql<number>`(select count(*) from app.memberships where status = 'pending_review')::int`,
      renewalOff: sql<number>`(select count(*) from app.memberships where status in ('active','past_due') and cancel_at_period_end)::int`,
      waitlist: sql<number>`(select count(*) from app.waitlist_subscribers)::int`,
      waitlistSubscribed: sql<number>`(select count(*) from app.waitlist_subscribers where status = 'subscribed')::int`,
    })
    .from(sql`(select 1) as one`);
  const byPlan = await db
    .select({
      tier: memberships.tierCode,
      period: memberships.billingPeriod,
      count: sql<number>`count(*)::int`,
    })
    .from(memberships)
    .where(sql`${memberships.status} in ('active','past_due','pending_review')`)
    .groupBy(memberships.tierCode, memberships.billingPeriod)
    .orderBy(memberships.tierCode, memberships.billingPeriod);
  const [entries] = await db
    .select({
      members: sql<number>`count(*)::int`,
      total: sql<number>`coalesce(sum(total), 0)::int`,
      final: sql<number>`(count(*) filter (where status = 'final'))::int`,
    })
    .from(
      sql`(select distinct on (member_id) member_id, total, status from app.entry_runs
           where sweepstakes_id = ${s.id} order by member_id, computed_at desc, created_at desc) as latest`,
    );
  const [lastCheck] = await latestReconciliations(db, 1);
  return {
    sweepstakes: { code: s.code, name: s.name, drawDate: s.drawDate },
    counts: counts!,
    byPlan,
    entries: entries!,
    pendingEntryJobs: await pendingEntryJobs(db),
    lastCheck: lastCheck ?? null,
    settingsProblems: await checkSweepstakes(db),
  };
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

export interface MemberListRow {
  id: string;
  name: string;
  email: string;
  state: string;
  status: string | null;
  plan: string | null;
  eligibility: string;
}

const maskedName = (first: string, last: string) => `${first} ${last.slice(0, 1)}.`;

/**
 * Search by email (exact, or the start of it, with or without the @ part), first or last name
 * (start), or member id. At most 50, masked: first name + last initial, the email masked, the
 * state.
 */
export async function searchMembers(db: Db, query: string): Promise<MemberListRow[]> {
  const q = query.trim();
  if (q.length < 2 || q.length > 200) return [];
  const isId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q);
  const like = `${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = isId
    ? eq(members.id, q.toLowerCase())
    : q.includes('@')
      ? or(eq(members.emailNormalized, normalizeEmail(q)), ilike(members.emailNormalized, like))
      : // Without an @ it may still be the start of an email ("jane.doe"), as people type it.
        or(
          ilike(members.lastName, like),
          ilike(members.firstName, like),
          ilike(members.emailNormalized, like),
        );
  const rows = await db
    .select({
      id: members.id,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      state: members.state,
      eligibility: members.eligibilityStatus,
      status: sql<
        string | null
      >`(select status from app.memberships ms where ms.member_id = ${members.id} order by started_at desc limit 1)`,
      plan: sql<
        string | null
      >`(select tier_code || ' · ' || billing_period from app.memberships ms where ms.member_id = ${members.id} order by started_at desc limit 1)`,
    })
    .from(members)
    .where(where)
    .orderBy(asc(members.lastName), asc(members.firstName), asc(members.id))
    .limit(50);
  return rows.map((r) => ({
    id: r.id,
    name: maskedName(r.firstName, r.lastName),
    email: maskEmail(r.email),
    state: r.state,
    status: r.status,
    plan: r.plan,
    eligibility: r.eligibility,
  }));
}

export interface PersonalDetails {
  fullName: string;
  email: string;
  phone: string;
  dateOfBirth: string;
  address: string;
}

/** A member's page. `reveal` decrypts the personal details (the route audits it first). */
export async function memberDetail(
  db: Db,
  fieldKeys: FieldKey[],
  memberId: string,
  reveal: boolean,
) {
  const [m] = await db.select().from(members).where(eq(members.id, memberId));
  if (!m) return null;
  const ms = await db
    .select()
    .from(memberships)
    .where(eq(memberships.memberId, memberId))
    .orderBy(desc(memberships.startedAt), desc(memberships.id));
  const pays = ms.length
    ? await db
        .select()
        .from(payments)
        .where(sql`${payments.membershipId} in ${ms.map((x) => x.id)}`)
        .orderBy(desc(payments.submittedAt), desc(payments.id))
    : [];
  const drawings = await db.select().from(sweepstakes).orderBy(desc(sweepstakes.periodStartAt));
  const entries = [];
  for (const s of drawings) {
    const run = await latestRun(db, s.id, memberId);
    if (!run) continue;
    entries.push({
      sweepstakes: s.code,
      status: run.run.status,
      total: run.run.total,
      vip: run.run.vipState,
      vipLostReason: run.run.vipLostReason,
      computedAt: run.run.computedAt,
      lines: [...run.lines].sort((a, b) =>
        `${a.month ?? ''}${a.source}`.localeCompare(`${b.month ?? ''}${b.source}`),
      ),
    });
  }
  let personal: PersonalDetails | null = null;
  if (reveal) {
    const cipher = new FieldCipher(fieldKeys);
    const read = (run: () => string) => {
      try {
        return run();
      } catch {
        return '(unreadable)';
      }
    };
    const phone = read(() => formatUsPhone(cipher.decrypt(m.phoneEnc, 'members.phone')));
    const dob = read(() => cipher.decrypt(m.dobEnc, 'members.dob'));
    personal = {
      fullName: `${m.firstName} ${m.lastName}`,
      email: m.email,
      phone,
      dateOfBirth: dob,
      address: `${m.addressLine1}, ${m.city}, ${m.state} ${m.zip}`,
    };
  }
  return {
    id: m.id,
    name: maskedName(m.firstName, m.lastName),
    email: maskEmail(m.email),
    state: m.state,
    emailConfirmed: Boolean(m.emailVerifiedAt),
    erasedAt: m.erasedAt,
    eligibility: m.eligibilityStatus,
    disqualified: m.disqualifiedCode
      ? { code: m.disqualifiedCode, note: m.disqualifiedNote, at: m.disqualifiedAt }
      : null,
    card: m.cardLast4 ? `${m.cardBrand ?? 'Card'} ending ${m.cardLast4}` : null,
    createdAt: m.createdAt,
    memberships: ms,
    payments: pays,
    entries,
    personal,
  };
}

// ---------------------------------------------------------------------------
// Waitlist, payment checks, exports, audit
// ---------------------------------------------------------------------------

export async function waitlistStats(db: Db, s: Drawing) {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      subscribed: sql<number>`(count(*) filter (where ${waitlistSubscribers.status} = 'subscribed'))::int`,
      inEarlyBirdWindow: sql<number>`(count(*) filter (where ${waitlistSubscribers.firstSubscribedAt} >= ${s.emailPeriodStartAt.toISOString()}::timestamptz and ${waitlistSubscribers.firstSubscribedAt} < ${s.emailPeriodEndAt.toISOString()}::timestamptz))::int`,
      // The form's details (X1): the not-eligible states are flagged, never refused.
      // Of the people still subscribed, as in the Klaviyo download.
      withFirstName: sql<number>`(count(*) filter (where ${waitlistSubscribers.status} = 'subscribed' and ${waitlistSubscribers.firstNameEnc} is not null))::int`,
      flaggedState: sql<number>`(count(*) filter (where ${waitlistSubscribers.status} = 'subscribed' and ${waitlistSubscribers.state} in ('NY', 'FL', 'OT')))::int`,
    })
    .from(waitlistSubscribers);
  const bySource = await db
    .select({ source: waitlistEvents.source, count: sql<number>`count(*)::int` })
    .from(waitlistEvents)
    .groupBy(waitlistEvents.source)
    .orderBy(waitlistEvents.source);
  // Ad source tags of the people still subscribed (X1.6): the backend's own count, the one
  // the marketing spec says decisions use. The 20 largest groups of all four tags (so a
  // content-only tag is its own group, review of X1.6, L1); no tag = not from a tagged link, or
  // a sign-up from before the tags.
  const byAdSource = await db
    .select({
      source: waitlistSubscribers.firstTouchSource,
      medium: waitlistSubscribers.firstTouchMedium,
      campaign: waitlistSubscribers.firstTouchCampaign,
      content: waitlistSubscribers.firstTouchContent,
      count: sql<number>`count(*)::int`,
    })
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.status, 'subscribed'))
    .groupBy(
      waitlistSubscribers.firstTouchSource,
      waitlistSubscribers.firstTouchMedium,
      waitlistSubscribers.firstTouchCampaign,
      waitlistSubscribers.firstTouchContent,
    )
    .orderBy(
      sql`count(*) desc`,
      waitlistSubscribers.firstTouchSource,
      waitlistSubscribers.firstTouchMedium,
      waitlistSubscribers.firstTouchCampaign,
      waitlistSubscribers.firstTouchContent,
    )
    .limit(20);
  const byWeek = await db
    .select({
      week: sql<string>`to_char(date_trunc('week', ${waitlistSubscribers.firstSubscribedAt} at time zone 'America/Chicago'), 'YYYY-MM-DD')`,
      count: sql<number>`count(*)::int`,
    })
    .from(waitlistSubscribers)
    .groupBy(sql`1`)
    .orderBy(sql`1 desc`)
    .limit(12);
  const uploads = await db.execute(sql`
    select id, row_count, uploaded_at, uploaded_by from app.subscriber_list_uploads
    where sweepstakes_id = ${s.id} order by uploaded_at desc limit 5`);
  return {
    sweepstakes: s,
    total: n(row?.total),
    subscribed: n(row?.subscribed),
    inEarlyBirdWindow: n(row?.inEarlyBirdWindow),
    withFirstName: n(row?.withFirstName),
    flaggedState: n(row?.flaggedState),
    bySource,
    byAdSource,
    byWeek,
    uploads: rowsOf<{ id: string; row_count: number; uploaded_at: string; uploaded_by: string }>(
      uploads,
    ),
  };
}

/** postgres.js returns an array; PGlite returns `{ rows }`. */
function rowsOf<T>(result: unknown): T[] {
  return Array.isArray(result) ? (result as T[]) : ((result as { rows?: T[] }).rows ?? []);
}

/** Checkouts that found a second charge (D35): refund one in Authorize.Net. */
export async function doubleCharges(db: Db) {
  return db
    .select({
      id: checkoutAttempts.id,
      memberId: checkoutAttempts.memberId,
      updatedAt: checkoutAttempts.updatedAt,
    })
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.errorCode, DOUBLE_CHARGE))
    .orderBy(desc(checkoutAttempts.updatedAt))
    .limit(50);
}

export async function paymentChecks(db: Db) {
  const runs = await latestReconciliations(db, 14);
  // Each alert's member, from its transaction (e.g. a "chargeback to record" opens their page).
  const transIds = [
    ...new Set(
      runs.flatMap((r) =>
        (r.findings as { transId?: string | null }[]).flatMap((f) =>
          f.transId ? [f.transId] : [],
        ),
      ),
    ),
  ];
  const memberOfTrans = new Map<string, string>();
  if (transIds.length) {
    const rows = await db
      .select({ transId: payments.anetTransactionId, memberId: memberships.memberId })
      .from(payments)
      .innerJoin(memberships, eq(memberships.id, payments.membershipId))
      .where(sql`${payments.anetTransactionId} in ${transIds}`);
    for (const r of rows) if (r.transId) memberOfTrans.set(r.transId, r.memberId);
  }
  // Q20: the ALERTs of the last 7 days, one line per kind, latest first: a flood of one kind
  // can't push the others off the page (review of D92). Also emailed, at most once an hour.
  // Unreadable (for example the code deployed before its migration): the page still opens.
  const recentAlerts = await db
    .select({
      message: alerts.message,
      count: sql<number>`count(*)::int`,
      first: sql`min(${alerts.createdAt})`.mapWith(alerts.createdAt),
      last: sql`max(${alerts.createdAt})`.mapWith(alerts.createdAt),
      latest: sql`(array_agg(${alerts.context} order by ${alerts.createdAt} desc))[1]`.mapWith(
        alerts.context,
      ),
      emailed: sql<boolean>`bool_and(${alerts.queuedAt} is not null)`,
    })
    .from(alerts)
    .where(sql`${alerts.createdAt} > now() - interval '7 days'`)
    .groupBy(alerts.message)
    .orderBy(desc(sql`max(${alerts.createdAt})`))
    .limit(100)
    .catch((error: unknown) => {
      log.warn('alerts could not be read', { error });
      return [];
    });
  return { runs, doubleCharges: await doubleCharges(db), memberOfTrans, recentAlerts };
}

export async function auditEntries(db: Db, limit = 200) {
  return db
    .select()
    .from(adminAuditLog)
    .orderBy(desc(adminAuditLog.at), desc(adminAuditLog.id))
    .limit(limit);
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function settingsView(db: Db, current: Drawing) {
  const drawings = await db.select().from(sweepstakes).orderBy(asc(sweepstakes.periodStartAt));
  const settings = await db
    .select({ key: ruleSettings.key, value: ruleSettings.value, question: ruleSettings.question })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, current.id))
    .orderBy(asc(ruleSettings.key));
  const content = await db.select().from(contentConfig).orderBy(asc(contentConfig.key));
  const tierRows = await db.select().from(tiers).orderBy(asc(tiers.sort));
  return { current, drawings, settings, content, tiers: tierRows };
}

/** Refunds of a member's payments that can still be marked as our billing error (A12). */
export function markableRefunds(pays: (typeof payments.$inferSelect)[]) {
  return pays.filter((p) => p.kind === 'refund' && !p.billingErrorAt);
}

/** Captured charges a chargeback can be recorded for. */
export function chargeableForChargeback(pays: (typeof payments.$inferSelect)[]) {
  return pays.filter(
    (p) =>
      (p.kind === 'initial' || p.kind === 'recurring' || p.kind === 'recovery') &&
      p.anetTransactionId &&
      (p.status === 'captured' || p.status === 'settled'),
  );
}
