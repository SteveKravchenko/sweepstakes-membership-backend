/**
 * Entry ledger (M2.2, 03 §3 "Ledger"): stores the engine's result per member and sweepstakes as
 * append-only `entry_runs` + `entry_lines`, the audit trail of how many entries a person has and
 * why. A new run is written only when the inputs or the result changed (D45: lines, status and
 * VIP state/reason; not `upcoming` or `atRisk`, which the dashboard computes live); runs are
 * never edited.
 *
 * When it runs: every change to a member's billing facts re-arms one `entries.recompute` job in
 * the same transaction (database triggers, migration `entries_ledger`), so no code path can forget
 * it. Waitlist events match by email HMAC, which the database can't compute: their code calls
 * `markEntriesDirty`; the July 1 upload changes everyone, so it calls `rearmAllEntries` (M2.6).
 * Rule settings, sweepstakes dates and tiers reach members through the nightly pass. Jobs are
 * claimed (SKIP LOCKED) and worked right after a checkout (provisional entries), after the
 * billing run, hourly, and nightly after re-arming everyone for the changes that come with time
 * alone (annual months on the 1st, E, the close).
 *
 * Once the NSC file exists the sweepstakes is frozen (03 §3 step 8): a recompute holds a shared
 * export lock, the export (M4) takes it exclusively, and facts that arrive later are logged for
 * the exceptions report (N6) instead of changing the runs.
 */
import { createHash } from 'node:crypto';
import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  entryAdjustments,
  entryLines,
  entryRuns,
  exports,
  members,
  outbox,
  ruleSettings,
  subscriberListEmails,
  subscriberListUploads,
  sweepstakes,
  tiers,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { lookupHmac } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { normalizeEmail } from '../members/contact.js';
import { rowsOf } from '../security/rate-limit.js';
import {
  computeEntries,
  type EntryInput,
  type EntryResult,
  type EntrySweepstakes,
  type EntryTier,
} from './engine.js';
import { loadBillingFacts } from './facts.js';
import { parseEntrySettings, type EntrySettings } from './settings.js';

/** The engine's rules version (03 version 2.1), stored on every run with the Official Rules'. */
export const ENGINE_VERSION = 'entries-v2.2';
export const RECOMPUTE_JOB = 'entries.recompute';
/** A failed recompute is tried again after attempts × this (capped at an hour). */
const RETRY_STEP_SECONDS = 5 * 60;
/** A claimed job is free again after this if its worker died. */
const CLAIM_SECONDS = 120;

export interface LedgerDeps {
  db: Db;
  clock: Clock;
  /** LOOKUP_HMAC_KEY: matches the member's email to waitlist rows and the July 1 upload. */
  lookupKey: Buffer;
}

type SweepstakesRow = typeof sweepstakes.$inferSelect;

/**
 * The keyed HMAC of an email for matching (REQ-SEC-9): `eb_email_match = "trim_lowercase"`.
 * The waitlist API and the July 1 upload (M2.6) must store exactly this value.
 */
export function emailLookupHmac(key: Buffer, email: string): string {
  return lookupHmac(key, 'email', normalizeEmail(email));
}

/** Advisory-lock key shared by recomputes (shared) and the NSC export (exclusive, M4). */
export const exportLockKey = (sweepstakesId: string) => `export:${sweepstakesId}`;

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

/** Tiers and parsed settings of a sweepstakes; loaded once per batch of recomputes. */
export interface SweepstakesRules {
  tiers: EntryTier[];
  settings: EntrySettings;
}

export async function loadRules(db: Db, sweepstakesId: string): Promise<SweepstakesRules> {
  const tierRows = await db.select().from(tiers);
  const settingRows = await db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, sweepstakesId));
  return {
    tiers: tierRows.map((t) => ({
      code: t.code,
      entriesPerMonth: t.entriesPerMonth,
      annualBonus: t.annualBonus,
      sort: t.sort,
    })),
    settings: parseEntrySettings(settingRows),
  };
}

export function toEntrySweepstakes(s: SweepstakesRow): EntrySweepstakes {
  return {
    enrollmentStartAt: s.enrollmentStartAt,
    enrollmentEndAt: s.enrollmentEndAt,
    periodEndAt: s.periodEndAt,
    effectiveEndAt: s.effectiveEndAt,
    emailPeriodStartAt: s.emailPeriodStartAt,
    emailPeriodEndAt: s.emailPeriodEndAt,
    perPersonCap: s.perPersonCap,
  };
}

/**
 * Everything the engine needs for one member in one sweepstakes. Memberships and payments come
 * from one statement (one snapshot); the other facts are independent of them, and any change to
 * them re-arms the member, so a run read between two commits is replaced right after.
 */
export async function loadEntryInput(
  db: Db,
  lookupKey: Buffer,
  s: SweepstakesRow,
  memberId: string,
  asOf: Date,
  rules?: SweepstakesRules,
): Promise<EntryInput> {
  const [member] = await db
    .select({
      emailNormalized: members.emailNormalized,
      emailVerifiedAt: members.emailVerifiedAt,
      eligibilityStatus: members.eligibilityStatus,
      disqualifiedAt: members.disqualifiedAt,
    })
    .from(members)
    .where(eq(members.id, memberId));
  if (!member) throw new Error('Entry ledger: member not found');

  const { tiers: tierList, settings } = rules ?? (await loadRules(db, s.id));
  const billing = await loadBillingFacts(db, memberId);

  const hmac = emailLookupHmac(lookupKey, member.emailNormalized);
  const [subscriber] = await db
    .select({ id: waitlistSubscribers.id })
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.emailHmac, hmac));
  const events = subscriber
    ? await db.select().from(waitlistEvents).where(eq(waitlistEvents.subscriberId, subscriber.id))
    : [];

  // A new July 1 upload replaces the previous one.
  const [upload] = await db
    .select({ id: subscriberListUploads.id, uploadedAt: subscriberListUploads.uploadedAt })
    .from(subscriberListUploads)
    .where(eq(subscriberListUploads.sweepstakesId, s.id))
    .orderBy(
      desc(subscriberListUploads.uploadedAt),
      desc(subscriberListUploads.createdAt),
      desc(subscriberListUploads.id),
    )
    .limit(1);
  const [listRow] = upload
    ? await db
        .select({ unsubscribedAt: subscriberListEmails.unsubscribedAt })
        .from(subscriberListEmails)
        .where(
          and(
            eq(subscriberListEmails.uploadId, upload.id),
            eq(subscriberListEmails.emailHmac, hmac),
          ),
        )
    : [];

  const corrections = await db
    .select()
    .from(entryAdjustments)
    .where(and(eq(entryAdjustments.memberId, memberId), eq(entryAdjustments.sweepstakesId, s.id)));

  return {
    sweepstakes: toEntrySweepstakes(s),
    tiers: tierList,
    settings,
    facts: {
      emailVerifiedAt: member.emailVerifiedAt,
      // The schema guarantees a time for every disqualified member (members_disqualified_at).
      ineligibleAt: member.eligibilityStatus === 'disqualified' ? member.disqualifiedAt : null,
      ...billing,
      waitlistEvents: events.map((e) => ({
        id: e.id,
        type: e.type,
        source: e.source,
        occurredAt: e.occurredAt,
      })),
      subscriberListUploadedAt: upload?.uploadedAt ?? null,
      subscriberListEntry: listRow ? { unsubscribedAt: listRow.unsubscribedAt } : null,
      corrections: corrections.map((c) => ({
        id: c.id,
        amount: c.amount,
        reason: c.reason,
        at: c.createdAt,
      })),
    },
    asOf,
  };
}

// ---------------------------------------------------------------------------
// Hash and comparison
// ---------------------------------------------------------------------------

/** Stable JSON: object keys sorted, dates as ISO strings, fact lists sorted by id (D45). */
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value.map(canonical);
    const byId = items.every((v) => v !== null && typeof v === 'object' && 'id' in v);
    return byId
      ? [...items].sort((a, b) => {
          const x = String(a.id);
          const y = String(b.id);
          return x < y ? -1 : x > y ? 1 : 0;
        })
      : items;
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * sha256 of everything the result depends on except the time (`asOf`), plus the Official Rules
 * version, so a new rules version is recorded even when the numbers don't move.
 */
export function inputsHash(input: EntryInput, rulesVersion: string): string {
  const hashed = {
    engine: ENGINE_VERSION,
    rulesVersion,
    sweepstakes: input.sweepstakes,
    tiers: [...input.tiers].sort((a, b) => (a.code < b.code ? -1 : 1)),
    settings: input.settings,
    facts: input.facts,
  };
  return createHash('sha256')
    .update(JSON.stringify(canonical(hashed)))
    .digest('hex');
}

/** The engine's `YYYY-MM` is stored as the month's first day (D45). */
const monthDate = (month: string | null) => (month ? `${month}-01` : null);

const lineKey = (l: {
  source: string;
  month: string | null;
  tierCode: string | null;
  amount: number;
  reason: string | null;
}) => [l.source, l.month ?? '', l.tierCode ?? '', l.amount, l.reason ?? ''].join('|');

function sameResult(
  run: typeof entryRuns.$inferSelect,
  stored: (typeof entryLines.$inferSelect)[],
  result: EntryResult,
): boolean {
  if (
    run.status !== result.status ||
    run.total !== result.total ||
    run.vipState !== result.vip.state ||
    run.vipLostReason !== result.vip.lostReason
  ) {
    return false;
  }
  const a = stored.map(lineKey).sort();
  const b = result.lines.map((l) => lineKey({ ...l, month: monthDate(l.month) })).sort();
  return a.length === b.length && a.every((k, i) => k === b[i]);
}

function summaryOf(result: EntryResult): Record<string, unknown> {
  return {
    upcoming: result.upcoming,
    removed: result.removed,
    vip: result.vip,
    end: result.end.toISOString(),
    close: result.close.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Recompute
// ---------------------------------------------------------------------------

export type RecomputeOutcome = 'written' | 'unchanged' | 'frozen';

/** Once the NSC file is made, the runs of that sweepstakes don't change (post_export_policy). */
async function isFrozen(db: Db, sweepstakesId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: exports.id })
    .from(exports)
    .where(eq(exports.sweepstakesId, sweepstakesId))
    .limit(1);
  return Boolean(row);
}

async function latestOf(db: Db, sweepstakesId: string, memberId: string) {
  const [run] = await db
    .select()
    .from(entryRuns)
    .where(and(eq(entryRuns.sweepstakesId, sweepstakesId), eq(entryRuns.memberId, memberId)))
    .orderBy(desc(entryRuns.computedAt), desc(entryRuns.createdAt))
    .limit(1);
  return run ?? null;
}

/**
 * Recomputes one member's entries for one sweepstakes and appends a run if anything changed.
 * Serialised per member and sweepstakes (advisory lock). The time is never earlier than the
 * latest run's, so another instance's slightly fast clock can't make a new fact look old.
 */
export async function recomputeEntries(
  deps: LedgerDeps,
  s: SweepstakesRow,
  memberId: string,
  rules?: SweepstakesRules,
): Promise<{ outcome: RecomputeOutcome; runId: string | null; result: EntryResult | null }> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtext(${exportLockKey(s.id)}))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`entries:${s.id}:${memberId}`}))`);
    const latest = await latestOf(tx, s.id, memberId);
    const now = deps.clock.now();
    const asOf = latest && latest.computedAt > now ? latest.computedAt : now;
    const input = await loadEntryInput(tx, deps.lookupKey, s, memberId, asOf, rules);
    const hash = inputsHash(input, s.rulesVersion);

    if (await isFrozen(tx, s.id)) {
      if (latest && latest.inputsHash !== hash) {
        // A refund, chargeback, approval or correction after the NSC file: for the exceptions
        // report (N6), never a change to the runs NSC received.
        log.warn('Entry facts changed after the NSC export', { memberId, sweepstakesId: s.id });
      }
      return { outcome: 'frozen', runId: latest?.id ?? null, result: null };
    }

    const result = computeEntries(input);
    if (latest) {
      const stored = await tx.select().from(entryLines).where(eq(entryLines.runId, latest.id));
      if (latest.inputsHash === hash && sameResult(latest, stored, result)) {
        return { outcome: 'unchanged', runId: latest.id, result };
      }
    }

    const [run] = await tx
      .insert(entryRuns)
      .values({
        sweepstakesId: s.id,
        memberId,
        inputsHash: hash,
        settings: input.settings,
        rulesVersion: `${s.rulesVersion}+${ENGINE_VERSION}`,
        status: result.status,
        total: result.total,
        vipState: result.vip.state,
        vipLostReason: result.vip.lostReason,
        summary: summaryOf(result),
        computedAt: asOf,
      })
      .returning({ id: entryRuns.id });
    if (result.lines.length) {
      await tx.insert(entryLines).values(
        result.lines.map((l) => ({
          runId: run!.id,
          source: l.source,
          month: monthDate(l.month),
          tierCode: l.tierCode,
          amount: l.amount,
          reason: l.reason,
        })),
      );
    }
    // REQ-MAIL-5: the VIP confirmation, once per member and sweepstakes, when VIP first applies
    // (matched and the email confirmed) before the end. The email worker sends it (M3.2).
    if (
      result.vip.verified &&
      (result.vip.state === 'pending' || result.vip.state === 'kept') &&
      result.lines.some((l) => l.source === 'early_bird') && // doubling really applies
      asOf < result.end
    ) {
      await tx
        .insert(outbox)
        .values({
          type: 'email.vip_confirmed',
          payload: { memberId, sweepstakesId: s.id },
          dedupeKey: `email.vip_confirmed:${memberId}:${s.id}`,
        })
        .onConflictDoNothing({ target: outbox.dedupeKey });
    }
    return { outcome: 'written', runId: run!.id, result };
  });
}

/** Sweepstakes and their rules, loaded once per batch of recomputes. */
export class RulesCache {
  private all: SweepstakesRow[] | null = null;
  private readonly rules = new Map<string, SweepstakesRules>();

  constructor(private readonly db: Db) {}

  async sweepstakes(): Promise<SweepstakesRow[]> {
    this.all ??= await this.db.select().from(sweepstakes).orderBy(asc(sweepstakes.periodStartAt));
    return this.all;
  }

  async for(sweepstakesId: string): Promise<SweepstakesRules> {
    let found = this.rules.get(sweepstakesId);
    if (!found) {
      found = await loadRules(this.db, sweepstakesId);
      this.rules.set(sweepstakesId, found);
    }
    return found;
  }
}

/** Recomputes a member for every sweepstakes (frozen ones are skipped inside). */
export async function recomputeMember(
  deps: LedgerDeps,
  memberId: string,
  cache: RulesCache = new RulesCache(deps.db),
): Promise<RecomputeOutcome[]> {
  const outcomes: RecomputeOutcome[] = [];
  for (const s of await cache.sweepstakes()) {
    outcomes.push((await recomputeEntries(deps, s, memberId, await cache.for(s.id))).outcome);
  }
  return outcomes;
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

/** Re-arms the member's recompute job (the triggers do the same for billing facts). */
export async function markEntriesDirty(db: Db, memberId: string): Promise<void> {
  await db.execute(sql`select app.mark_entries_dirty(${memberId}::uuid)`);
}

/**
 * Re-arms every member who has a membership or a run: the nightly pass for changes that come
 * with time alone, and for the July 1 upload. Jobs still pending keep their place in the queue.
 */
export async function rearmAllEntries(db: Db): Promise<number> {
  const result = await db.execute(sql`
    select app.mark_entries_dirty(m.member_id)
    from (
      select member_id from app.memberships
      union
      select member_id from app.entry_runs
    ) m
    where not exists (
      select 1 from app.outbox o
      where o.dedupe_key = 'entries:' || m.member_id and o.done_at is null
    )`);
  return rowsOf(result).length;
}

export interface ProcessSummary {
  processed: number;
  failed: number;
  remaining: boolean;
}

export interface ClaimedJob {
  id: string;
  member_id: string;
  armed: string;
  attempts: number;
}

/** Claims due jobs (or one member's job) so two workers never do the same one at once. */
export async function claimEntryJobs(
  db: Db,
  memberId: string | undefined,
  batch: number,
): Promise<ClaimedJob[]> {
  const filter = memberId
    ? sql`and dedupe_key = ${`entries:${memberId}`}`
    : sql`and next_attempt_at <= now()`;
  return rowsOf<ClaimedJob>(
    await db.execute(sql`
      update app.outbox o
      set next_attempt_at = now() + make_interval(secs => ${CLAIM_SECONDS})
      where o.id in (
        select id from app.outbox
        where type = ${RECOMPUTE_JOB} and done_at is null ${filter}
        order by next_attempt_at, id
        limit ${batch}
        for update skip locked
      )
      returning o.id, o.payload->>'memberId' as member_id,
                o.next_attempt_at::text as armed, o.attempts`),
  );
}

/**
 * Works pending recompute jobs until none are due or the time budget is used. A job is marked
 * done only if nobody re-armed it meanwhile (the claim time, compared in SQL at full precision),
 * so a change that lands during a recompute is never lost. Job times use the database clock,
 * like the triggers that arm them; the entries themselves use `deps.clock`.
 */
export async function processEntryJobs(
  deps: LedgerDeps,
  options: { memberId?: string; budgetMs?: number; batch?: number } = {},
): Promise<ProcessSummary> {
  const started = Date.now();
  const budget = options.budgetMs ?? 50_000;
  const summary: ProcessSummary = { processed: 0, failed: 0, remaining: false };
  const cache = new RulesCache(deps.db);

  for (;;) {
    if (Date.now() - started > budget) {
      summary.remaining = true;
      return summary;
    }
    const jobs = await claimEntryJobs(deps.db, options.memberId, options.batch ?? 25);
    if (jobs.length === 0) return summary;

    for (const job of jobs) {
      // Jobs claimed but not started are free again after the claim time.
      if (Date.now() - started > budget) {
        summary.remaining = true;
        return summary;
      }
      try {
        await recomputeMember(deps, job.member_id, cache);
        await completeEntryJob(deps.db, job);
        summary.processed++;
      } catch (error) {
        summary.failed++;
        log.error('Entry recompute failed', { memberId: job.member_id, error });
        const e = error as { name?: string; code?: string; cause?: { code?: string } };
        const code = e.code ?? e.cause?.code;
        const waitSeconds = Math.min((job.attempts + 1) * RETRY_STEP_SECONDS, 3600);
        await deps.db.execute(sql`
          update app.outbox
          set attempts = attempts + 1, last_error = ${`${e.name ?? 'Error'}${code ? `:${code}` : ''}`},
              next_attempt_at = now() + make_interval(secs => ${waitSeconds})
          where id = ${job.id} and done_at is null and next_attempt_at = ${job.armed}::timestamptz`);
      }
    }
    if (options.memberId) return summary;
  }
}

/**
 * Marks a claimed job done, unless it was re-armed after the claim (then it stays pending and is
 * worked again). Returns whether it was marked.
 */
export async function completeEntryJob(db: Db, job: ClaimedJob): Promise<boolean> {
  const result = await db.execute(sql`
    update app.outbox set done_at = now()
    where id = ${job.id} and done_at is null and next_attempt_at = ${job.armed}::timestamptz
    returning id`);
  return rowsOf(result).length === 1;
}

/** For tests and the admin page later: a member's latest run and its lines. */
export async function latestRun(
  db: Db,
  sweepstakesId: string,
  memberId: string,
): Promise<{
  run: typeof entryRuns.$inferSelect;
  lines: (typeof entryLines.$inferSelect)[];
} | null> {
  const run = await latestOf(db, sweepstakesId, memberId);
  if (!run) return null;
  const lines = await db.select().from(entryLines).where(eq(entryLines.runId, run.id));
  return { run, lines };
}

/**
 * A developer correction (D39: admins can't edit entries). Stored as an input fact with a
 * reason and actor; the trigger re-arms the member, and the next run shows an adjustment line.
 * Refused once the NSC file exists: it would never reach the runs NSC received.
 */
export async function addEntryCorrection(
  deps: LedgerDeps,
  correction: {
    memberId: string;
    sweepstakesId: string;
    amount: number;
    reason: string;
    actor: string;
  },
): Promise<void> {
  if (!Number.isInteger(correction.amount) || correction.amount === 0) {
    throw new Error('A correction needs a non-zero whole number of entries');
  }
  if (!correction.reason.trim() || !correction.actor.trim()) {
    throw new Error('A correction needs a reason and the developer who made it');
  }
  if (await isFrozen(deps.db, correction.sweepstakesId)) {
    throw new Error('The NSC file was already made for this sweepstakes: raise it with NSC (N6)');
  }
  await deps.db.insert(entryAdjustments).values({
    memberId: correction.memberId,
    sweepstakesId: correction.sweepstakesId,
    amount: correction.amount,
    reason: correction.reason.trim(),
    actor: correction.actor.trim(),
  });
  await processEntryJobs(deps, { memberId: correction.memberId });
}

/** Recompute jobs not done yet (tests, the admin page later). */
export async function pendingEntryJobs(db: Db): Promise<number> {
  const result = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(and(eq(outbox.type, RECOMPUTE_JOB), isNull(outbox.doneAt)));
  return result[0]?.n ?? 0;
}
