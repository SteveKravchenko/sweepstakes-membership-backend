/**
 * The NSC file (M4.1, REQ-EXP-1…7). One CSV row per account with entries: contact details and the
 * final total. Made by the admin from the close on (Jul 8, 2027 00:00 CT: after the Jun 30
 * deadline and the last 7-day fix window) once every result of this drawing is final (the July 1
 * list is in) and made with the current rules. The export takes the sweepstakes' export lock
 * exclusively, so no recompute runs while it reads; its record freezes the runs
 * (post_export_policy). After that, a re-export reads the same frozen runs: the same data gives
 * the same bytes (a member's later contact change gives a new file, flagged `sameAsFirst: false`).
 * The file is never stored: only its hash, row count, who and when.
 *
 * Personal data: the CSV holds DOB, phone and address. It is handed to the admin over TLS and
 * sent on encrypted (export/encrypt.ts); nothing of it is logged (member ids only). An internal
 * report lists every member with a result, in the file or not and why (T50), without DOB, phone
 * or address; it flags possible duplicate people (same name and date of birth, Q10).
 *
 * Keep this transaction READ COMMITTED: its reads must see what committed before the lock.
 */
import { asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  adminAuditLog,
  entryLines,
  entryRuns,
  exports,
  members,
  sweepstakes,
} from '../../db/schema.js';
import type { SweepstakesRow } from '../../db/queries/catalog.js';
import { FieldCipher, sha256Hex, type FieldKey } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { closeAt, sweepstakesEnd } from '../entries/engine.js';
import {
  ENGINE_VERSION,
  exportLockKey,
  loadRules,
  markEntriesDirty,
  processEntryJobs,
  RECOMPUTE_JOB,
  toEntrySweepstakes,
} from '../entries/ledger.js';
import type { EntrySettings } from '../entries/settings.js';
import { formatUsPhone } from '../members/contact.js';

export interface ExportDeps {
  db: Db;
  clock: Clock;
  /** LOOKUP_HMAC_KEY, for the entry jobs worked before the export. */
  lookupKey: Buffer;
  fieldKeys: FieldKey[];
}

/**
 * REQ-EXP-2: the required columns, then three extras NSC may ignore. The extras come from the
 * frozen result, so they don't change after the close: the tier of the latest credited month,
 * and Early Bird: `yes` (kept), `lost` (lost before Jun 30; doubled entries already earned stay
 * in the total), `no`; `pending` only in a staging rehearsal before the July 1 list.
 */
export const NSC_COLUMNS = [
  'first_name',
  'last_name',
  'address',
  'city',
  'state',
  'zip',
  'email',
  'telephone',
  'date_of_birth',
  'total_entries',
  'member_id',
  'tier',
  'early_bird',
] as const;

export const REPORT_COLUMNS = [
  'member_id',
  'first_name',
  'last_name',
  'status',
  'total_entries',
  'early_bird',
  'in_nsc_file',
  'reason',
  'possible_duplicate',
] as const;

export type ExportRefusal = 'NOT_FOUND' | 'TOO_EARLY' | 'JOBS_PENDING' | 'NOT_FINAL' | 'BAD_DATA';

export class ExportRefusedError extends Error {
  override name = 'ExportRefusedError';
  constructor(
    readonly code: ExportRefusal,
    message: string,
  ) {
    super(message);
  }
}

export interface NscExport {
  /** Null when built with `record: false`. */
  exportId: string | null;
  sweepstakesCode: string;
  csv: string;
  rowCount: number;
  sha256: string;
  /** Same bytes as the first export of this sweepstakes (null for the first one). */
  sameAsFirst: boolean | null;
  /** Everyone with a result (T50): who is in the file and why the others are not. */
  reportCsv: string;
}

// ---------------------------------------------------------------------------
// CSV (RFC 4180, CSV-injection safe)
// ---------------------------------------------------------------------------

/**
 * A cell a spreadsheet could run as a formula gets a leading apostrophe (REQ-EXP-3; also tab,
 * carriage return and the full-width ＝＋－＠ some locales treat the same). Then RFC 4180 quoting.
 */
export function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@\t\r＝＋－＠]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvLine(cells: readonly (string | number)[]): string {
  return cells.map(csvCell).join(',');
}

/** UTF-8 text (no BOM), header row, CRLF after every row (RFC 4180). */
export function csvText(header: readonly string[], rows: readonly (string | number)[][]): string {
  return [header, ...rows].map((r) => `${csvLine(r)}\r\n`).join('');
}

/** YYYY-MM-DD → MM/DD/YYYY (REQ-EXP-3). */
export function usDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) throw new RangeError('Not a YYYY-MM-DD date');
  return `${match[2]}/${match[3]}/${match[1]}`;
}

/** Code-point order, independent of the server's locale (same data → same file). */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** JSON with sorted keys, to compare a run's settings snapshot with the current settings. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      byText(a, b),
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function chunks<T>(items: readonly T[], size = 1000): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Readiness (first export only: after it the runs are frozen)
// ---------------------------------------------------------------------------

/** The first moment the file can be made: the close (03 §2), Jul 8, 2027 00:00 CT for Q2. */
export async function exportNotBefore(db: Db, sweepstakesId: string): Promise<Date> {
  const s = await findSweepstakes(db, sweepstakesId);
  const { settings } = await loadRules(db, s.id);
  return closeAt(toEntrySweepstakes(s), settings);
}

async function findSweepstakes(db: Db, id: string): Promise<SweepstakesRow> {
  const [s] = await db.select().from(sweepstakes).where(eq(sweepstakes.id, id));
  if (!s) throw new ExportRefusedError('NOT_FOUND', 'No such sweepstakes');
  return s;
}

async function hasExport(db: Db, sweepstakesId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: exports.id })
    .from(exports)
    .where(eq(exports.sweepstakesId, sweepstakesId))
    .limit(1);
  return Boolean(row);
}

/** The members whose result this drawing needs: a membership started before its end, or a run. */
const relevantMembers = (s: SweepstakesRow) => sql`(
  select member_id from app.memberships where started_at < ${sweepstakesEnd(toEntrySweepstakes(s)).toISOString()}::timestamptz
  union
  select member_id from app.entry_runs where sweepstakes_id = ${s.id}
)`;

interface LatestRun {
  id: string;
  memberId: string;
  status: 'provisional' | 'final' | 'ineligible';
  total: number;
  vipState: 'none' | 'pending' | 'kept' | 'lost';
  rulesVersion: string;
  settings: unknown;
  computedAt: Date;
}

async function latestRuns(db: Db, sweepstakesId: string): Promise<LatestRun[]> {
  return db
    .selectDistinctOn([entryRuns.memberId], {
      id: entryRuns.id,
      memberId: entryRuns.memberId,
      status: entryRuns.status,
      total: entryRuns.total,
      vipState: entryRuns.vipState,
      rulesVersion: entryRuns.rulesVersion,
      settings: entryRuns.settings,
      computedAt: entryRuns.computedAt,
    })
    .from(entryRuns)
    .where(eq(entryRuns.sweepstakesId, sweepstakesId))
    .orderBy(entryRuns.memberId, desc(entryRuns.computedAt), desc(entryRuns.createdAt));
}

/**
 * Results made by another engine version or with other settings than this drawing has now (a
 * setting changed in SQL): the nightly pass would redo them, an export must not freeze them
 * first. Changes to tiers or drawing dates made on the admin page queue every member at once
 * (M4.2), so they show up as pending jobs instead.
 */
function staleRuns(
  s: SweepstakesRow,
  settings: EntrySettings,
  runs: readonly LatestRun[],
): string[] {
  const version = `${s.rulesVersion}+${ENGINE_VERSION}`;
  const current = canonical(settings);
  return runs
    .filter((r) => r.rulesVersion !== version || canonical(r.settings) !== current)
    .map((r) => r.memberId);
}

/** Refuses unless every relevant result is worked, final and made with the current rules. */
async function assertReady(db: Db, s: SweepstakesRow, runs: readonly LatestRun[]): Promise<void> {
  const [jobs] = await db
    .select({
      pending: sql<number>`count(*)::int`,
      retried: sql<number>`(count(*) filter (where attempts > 0 or last_error is not null))::int`,
    })
    .from(sql`app.outbox`)
    .where(
      sql`type = ${RECOMPUTE_JOB} and done_at is null
        and (payload->>'memberId')::uuid in ${relevantMembers(s)}`,
    );
  if (jobs && jobs.pending > 0) {
    if (jobs.retried > 0) {
      log.error('ALERT: entry recalculations keep failing; the NSC export waits for them', {
        sweepstakes: s.code,
        retried: jobs.retried,
      });
    }
    throw new ExportRefusedError(
      'JOBS_PENDING',
      `${jobs.pending} entry recalculations are still waiting` +
        (jobs.retried ? ` (${jobs.retried} after an error: see the alerts)` : '') +
        '; try again in a few minutes',
    );
  }
  const [unworked] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sql`${relevantMembers(s)} as m`)
    .where(
      sql`not exists (select 1 from app.entry_runs r where r.member_id = m.member_id and r.sweepstakes_id = ${s.id})`,
    );
  const provisional = runs.filter((r) => r.status === 'provisional').length;
  const missing = provisional + (unworked?.n ?? 0);
  if (missing > 0) {
    throw new ExportRefusedError(
      'NOT_FINAL',
      `${missing} members' entries are not final yet (is the July 1 email list uploaded?)`,
    );
  }
  const { settings } = await loadRules(db, s.id);
  const stale = staleRuns(s, settings, runs);
  if (stale.length) {
    throw new ExportRefusedError(
      'JOBS_PENDING',
      `${stale.length} results were made before the latest rule change and are being ` +
        'recalculated; try again in a few minutes',
    );
  }
}

// ---------------------------------------------------------------------------
// The export
// ---------------------------------------------------------------------------

/**
 * Makes the NSC file and records it. The first export of a drawing is refused before the close,
 * while relevant entry jobs are pending, while any result is not final, or while results made
 * under older rules are being recalculated (they are queued and worked here first). Later
 * exports read the frozen results and skip those checks.
 */
export async function createNscExport(
  deps: ExportDeps,
  sweepstakesId: string,
  actor: string,
  options: { record?: boolean } = {},
): Promise<NscExport> {
  // `record: false` builds the same file and report without recording an export (the internal
  // report download): nothing is frozen, the caller audits it.
  const record = options.record ?? true;
  const s0 = await findSweepstakes(deps.db, sweepstakesId);
  const notBefore = await exportNotBefore(deps.db, s0.id);
  if (deps.clock.now() < notBefore) {
    throw new ExportRefusedError(
      'TOO_EARLY',
      `The file can be made from ${notBefore.toISOString()} (the close)`,
    );
  }
  if (!(await hasExport(deps.db, s0.id))) {
    await processEntryJobs(deps, { budgetMs: 15_000 });
    const { settings } = await loadRules(deps.db, s0.id);
    const stale = staleRuns(s0, settings, await latestRuns(deps.db, s0.id));
    if (stale.length) {
      for (const memberId of stale) await markEntriesDirty(deps.db, memberId);
      await processEntryJobs(deps, { budgetMs: 15_000 });
    }
  }

  return deps.db.transaction(async (tx) => {
    // Exclusive: every recompute holds this lock shared, so none runs while the file is read.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${exportLockKey(sweepstakesId)}))`);
    const s = await findSweepstakes(tx, sweepstakesId);
    const frozen = await hasExport(tx, s.id);
    const runs = await latestRuns(tx, s.id);
    if (!frozen) await assertReady(tx, s, runs);

    const { settings } = await loadRules(tx, s.id);
    const tierOf = await tiersOfRuns(tx, runs);
    const people = new Map<string, Member>();
    for (const part of chunks(runs.map((r) => r.memberId))) {
      for (const p of await tx.select().from(members).where(inArray(members.id, part))) {
        people.set(p.id, p);
      }
    }
    // A member removed meanwhile by the retention clean-up (D86) was erased: never in the file.
    const files = buildNscFiles(
      runs
        .filter((run) => people.has(run.memberId))
        .map((run) => ({
          member: people.get(run.memberId)!,
          status: run.status,
          total: run.total,
          vipState: run.vipState,
          tier: tierOf.get(run.id) ?? '',
        })),
      {
        includeZero: settings.export_include_zero_entries,
        perPersonCap: s.perPersonCap,
        fieldKeys: deps.fieldKeys,
      },
    );

    // A fact that committed since the checks above: refuse instead of freezing an old total.
    if (!frozen) await assertReady(tx, s, await latestRuns(tx, s.id));

    const { csv, sha256, rowCount, reportCsv } = files;
    const [first] = await tx
      .select({ sha256: exports.sha256 })
      .from(exports)
      .where(eq(exports.sweepstakesId, s.id))
      .orderBy(asc(exports.createdAt), asc(exports.id))
      .limit(1);
    let exportId: string | null = null;
    if (record) {
      const [recorded] = await tx
        .insert(exports)
        .values({ sweepstakesId: s.id, createdBy: actor, rowCount, sha256 })
        .returning({ id: exports.id });
      exportId = recorded!.id;
      await tx.insert(adminAuditLog).values({
        actor,
        action: 'export.create',
        targetType: 'sweepstakes',
        targetId: s.id,
        after: { exportId, rowCount, sha256 },
      });
      log.info('NSC export made', { sweepstakes: s.code, rowCount });
    }
    return {
      exportId,
      sweepstakesCode: s.code,
      csv,
      rowCount,
      sha256,
      sameAsFirst: first ? first.sha256 === sha256 : null,
      reportCsv,
    };
  });
}

type Member = typeof members.$inferSelect;

/** One member's result, as the file builder needs it (from a stored run, or computed in memory). */
export interface ExportResult {
  member: Member;
  status: 'provisional' | 'final' | 'ineligible';
  total: number;
  vipState: 'none' | 'pending' | 'kept' | 'lost';
  tier: string;
}

/**
 * The NSC file and the internal report from members' results (pure: no database). Used by the
 * export and by the staging rehearsal (dev/tools.ts), so both make exactly the same file.
 * `rehearsal`: provisional results count too (the rehearsal runs before anything is final).
 */
export function buildNscFiles(
  results: readonly ExportResult[],
  opts: { includeZero: boolean; perPersonCap: number; fieldKeys: FieldKey[]; rehearsal?: boolean },
): { csv: string; reportCsv: string; rowCount: number; sha256: string } {
  const cipher = new FieldCipher(opts.fieldKeys);
  const dobOf = (p: Member) => {
    try {
      return cipher.decrypt(p.dobEnc, 'members.dob');
    } catch {
      return null;
    }
  };
  const fileRows: (string | number)[][] = [];
  const report: {
    key: [string, string, string];
    dupKey: string | null;
    cells: (string | number)[];
  }[] = [];
  for (const r of results) {
    const p = r.member;
    // `pending` (not settled before the July 1 list) only shows up in a rehearsal: the real file
    // takes final results, where VIP is kept, lost or none. Never written as `no`, since the total
    // may already include doubled entries.
    const earlyBird =
      r.vipState === 'kept'
        ? 'yes'
        : r.vipState === 'lost'
          ? 'lost'
          : r.vipState === 'pending'
            ? 'pending'
            : 'no';
    // A member who asked for deletion (M4.3) is never sent, even from a frozen result.
    const erased = Boolean(p.erasedAt);
    const counted = opts.rehearsal ? r.status !== 'ineligible' : r.status === 'final';
    const inFile = !erased && counted && (r.total > 0 || opts.includeZero);
    const reason = erased
      ? 'erased'
      : r.status === 'ineligible'
        ? 'ineligible'
        : inFile
          ? ''
          : 'no entries';
    const dob = erased ? null : dobOf(p);
    report.push({
      key: [p.lastName, p.firstName, p.id],
      dupKey: dob
        ? `${p.firstName.trim().toLowerCase()}|${p.lastName.trim().toLowerCase()}|${dob}`
        : null,
      cells: [
        p.id,
        p.firstName,
        p.lastName,
        r.status,
        r.total,
        earlyBird,
        inFile ? 'yes' : 'no',
        reason,
      ],
    });
    if (!inFile) continue;
    if (r.total > opts.perPersonCap) {
      // The engine caps every total; a larger one is a bug, never sent to NSC.
      log.error('ALERT: an entry total above the per-person cap; export stopped', {
        memberId: p.id,
      });
      throw new Error('Entry total above the per-person cap');
    }
    let telephone: string;
    let birth: string;
    try {
      telephone = formatUsPhone(cipher.decrypt(p.phoneEnc, 'members.phone'));
      birth = usDate(dob ?? '');
    } catch {
      log.error('ALERT: a member has a phone or date of birth the NSC file cannot use', {
        memberId: p.id,
      });
      throw new ExportRefusedError(
        'BAD_DATA',
        `Member ${p.id} has a phone or date of birth the file can't use; correct it first`,
      );
    }
    fileRows.push([
      p.firstName,
      p.lastName,
      p.addressLine1,
      p.city,
      p.state,
      p.zip,
      p.email,
      telephone,
      birth,
      r.total,
      p.id,
      r.tier,
      earlyBird,
    ]);
  }
  // Last name, first name, member id: readable for NSC, stable for the same data.
  fileRows.sort(
    (a, b) =>
      byText(String(a[1]), String(b[1])) ||
      byText(String(a[0]), String(b[0])) ||
      byText(String(a[10]), String(b[10])),
  );
  report.sort(
    (a, b) =>
      byText(a.key[0], b.key[0]) || byText(a.key[1], b.key[1]) || byText(a.key[2], b.key[2]),
  );
  const seen = new Map<string, number>();
  for (const r of report) if (r.dupKey) seen.set(r.dupKey, (seen.get(r.dupKey) ?? 0) + 1);
  const reportRows = report.map((r) => [
    ...r.cells,
    r.dupKey && (seen.get(r.dupKey) ?? 0) > 1 ? 'yes' : '',
  ]);
  const csv = csvText(NSC_COLUMNS, fileRows);
  return {
    csv,
    reportCsv: csvText(REPORT_COLUMNS, reportRows),
    rowCount: fileRows.length,
    sha256: sha256Hex(csv),
  };
}

/** The tier of the latest credited month (else the annual bonus's), from entry lines. */
export function pickTier(
  lines: readonly { source: string; month: string | null; tier: string | null }[],
): string {
  let best: { key: string; tier: string } | null = null;
  for (const l of lines) {
    if (!l.tier || (l.source !== 'monthly' && l.source !== 'annual_bonus')) continue;
    // A monthly line outranks the bonus; among months, the latest; ties by tier code.
    const key = l.source === 'monthly' ? `1${l.month ?? ''}${l.tier}` : `0${l.tier}`;
    if (!best || byText(best.key, key) < 0) best = { key, tier: l.tier };
  }
  return best?.tier ?? '';
}

/** The tier of each run's latest credited month (else its annual bonus), from the frozen lines. */
async function tiersOfRuns(db: Db, runs: readonly LatestRun[]): Promise<Map<string, string>> {
  const byRun = new Map<string, { source: string; month: string | null; tier: string | null }[]>();
  for (const part of chunks(runs.map((r) => r.id))) {
    const lines = await db
      .select({
        runId: entryLines.runId,
        source: entryLines.source,
        month: entryLines.month,
        tier: entryLines.tierCode,
      })
      .from(entryLines)
      .where(inArray(entryLines.runId, part));
    for (const l of lines) byRun.set(l.runId, [...(byRun.get(l.runId) ?? []), l]);
  }
  return new Map([...byRun].map(([runId, lines]) => [runId, pickTier(lines)]));
}

/** Export history for the admin page (no personal data). */
export async function listExports(db: Db, sweepstakesId: string) {
  return db
    .select({
      id: exports.id,
      createdBy: exports.createdBy,
      rowCount: exports.rowCount,
      sha256: exports.sha256,
      createdAt: exports.createdAt,
    })
    .from(exports)
    .where(eq(exports.sweepstakesId, sweepstakesId))
    .orderBy(desc(exports.createdAt), desc(exports.id));
}
