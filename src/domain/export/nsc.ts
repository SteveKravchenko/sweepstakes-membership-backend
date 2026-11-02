/**
 * The NSC file (M4.1, REQ-EXP-1…7). One CSV row per person with entries: contact details and the
 * final total. Made by the admin from the close on (Jul 8, 2027 00:00 CT: after the Jun 30
 * deadline and the last 7-day fix window) once every member's run is final (the July 1 list is
 * in). The export takes the sweepstakes' export lock exclusively, so no recompute runs while it
 * reads; its record freezes the runs (post_export_policy). Re-made from the same data, the file is
 * byte-identical (same SHA-256). The file is never stored: only its hash, row count, who and when.
 *
 * Personal data: the CSV holds DOB, phone and address. It is handed to the admin over TLS and
 * sent on encrypted (export/encrypt.ts); nothing of it is logged. An internal report lists every
 * member with a run, with or without entries (T50), without DOB, phone or address.
 */
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  adminAuditLog,
  entryRuns,
  exports,
  members,
  memberships,
  sweepstakes,
} from '../../db/schema.js';
import { FieldCipher, sha256Hex, type FieldKey } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { closeAt } from '../entries/engine.js';
import {
  exportLockKey,
  loadRules,
  pendingEntryJobs,
  processEntryJobs,
  toEntrySweepstakes,
} from '../entries/ledger.js';
import { formatUsPhone } from '../members/contact.js';

export interface ExportDeps {
  db: Db;
  clock: Clock;
  /** LOOKUP_HMAC_KEY, for the entry jobs worked before the export. */
  lookupKey: Buffer;
  fieldKeys: FieldKey[];
}

/** REQ-EXP-2 (required columns first; NSC ignores the extra ones). */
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
  'billing_period',
  'early_bird',
  'membership_status',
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
] as const;

export type ExportRefusal = 'NOT_FOUND' | 'TOO_EARLY' | 'JOBS_PENDING' | 'NOT_FINAL';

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
  exportId: string;
  sweepstakesCode: string;
  csv: string;
  rowCount: number;
  sha256: string;
  /** Same bytes as the first export of this sweepstakes (null for the first one). */
  sameAsFirst: boolean | null;
  /** Everyone with a run (T50): who is in the file and why the others are not. */
  reportCsv: string;
}

// ---------------------------------------------------------------------------
// CSV (RFC 4180, CSV-injection safe)
// ---------------------------------------------------------------------------

/**
 * A cell a spreadsheet could run as a formula gets a leading apostrophe (REQ-EXP-3; also tab and
 * carriage return, OWASP). Then RFC 4180 quoting when needed.
 */
export function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function csvLine(cells: readonly (string | number)[]): string {
  return cells.map(csvCell).join(',');
}

/** UTF-8 text, header row, CRLF after every row (RFC 4180). */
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

// ---------------------------------------------------------------------------
// The export
// ---------------------------------------------------------------------------

/** The first moment the file can be made: the close (03 §2), Jul 8, 2027 00:00 CT for Q2. */
export async function exportNotBefore(db: Db, sweepstakesId: string): Promise<Date> {
  const [s] = await db.select().from(sweepstakes).where(eq(sweepstakes.id, sweepstakesId));
  if (!s) throw new ExportRefusedError('NOT_FOUND', 'No such sweepstakes');
  const { settings } = await loadRules(db, s.id);
  return closeAt(toEntrySweepstakes(s), settings);
}

/**
 * Makes the NSC file and records it (refused before the close, while entry jobs are pending, or
 * while any member's result is not final). Works the due entry jobs first.
 */
export async function createNscExport(
  deps: ExportDeps,
  sweepstakesId: string,
  actor: string,
): Promise<NscExport> {
  const notBefore = await exportNotBefore(deps.db, sweepstakesId);
  if (deps.clock.now() < notBefore) {
    throw new ExportRefusedError(
      'TOO_EARLY',
      `The file can be made from ${notBefore.toISOString()} (the close)`,
    );
  }
  await processEntryJobs(deps, { budgetMs: 20_000 });

  return deps.db.transaction(async (tx) => {
    // Exclusive: every recompute holds this lock shared, so none runs while the file is read.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${exportLockKey(sweepstakesId)}))`);
    const pending = await pendingEntryJobs(tx);
    if (pending > 0) {
      throw new ExportRefusedError(
        'JOBS_PENDING',
        `${pending} entry recalculations are still waiting; try again in a few minutes`,
      );
    }
    const [s] = await tx.select().from(sweepstakes).where(eq(sweepstakes.id, sweepstakesId));
    const { settings } = await loadRules(tx, sweepstakesId);

    // Every member's latest run for this sweepstakes.
    const runs = await tx
      .selectDistinctOn([entryRuns.memberId], {
        memberId: entryRuns.memberId,
        status: entryRuns.status,
        total: entryRuns.total,
        vipState: entryRuns.vipState,
      })
      .from(entryRuns)
      .where(eq(entryRuns.sweepstakesId, sweepstakesId))
      .orderBy(entryRuns.memberId, desc(entryRuns.computedAt), desc(entryRuns.createdAt));
    // A member with a membership but no run was never worked (the nightly pass queues everyone
    // with a membership or a run); a member without either has nothing to count.
    const [{ n: unworked } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(distinct ${memberships.memberId})::int` })
      .from(memberships)
      .where(
        sql`not exists (select 1 from ${entryRuns} r where r.member_id = ${memberships.memberId}
          and r.sweepstakes_id = ${sweepstakesId})`,
      );
    const provisional = runs.filter((r) => r.status === 'provisional').length;
    if (provisional > 0 || unworked > 0) {
      throw new ExportRefusedError(
        'NOT_FINAL',
        `${provisional + unworked} members' entries are not final yet ` +
          '(is the July 1 email list uploaded?)',
      );
    }

    const people = runs.length
      ? await tx
          .select()
          .from(members)
          .where(
            inArray(
              members.id,
              runs.map((r) => r.memberId),
            ),
          )
      : [];
    const latestMembership = new Map<
      string,
      { tierCode: string; billingPeriod: string; status: string }
    >();
    if (runs.length) {
      const rows = await tx
        .selectDistinctOn([memberships.memberId], {
          memberId: memberships.memberId,
          tierCode: memberships.tierCode,
          billingPeriod: memberships.billingPeriod,
          status: memberships.status,
        })
        .from(memberships)
        .where(
          inArray(
            memberships.memberId,
            runs.map((r) => r.memberId),
          ),
        )
        .orderBy(memberships.memberId, desc(memberships.startedAt), desc(memberships.createdAt));
      for (const r of rows) latestMembership.set(r.memberId, r);
    }
    const byId = new Map(people.map((p) => [p.id, p]));
    const cipher = new FieldCipher(deps.fieldKeys);

    const fileRows: (string | number)[][] = [];
    const report: { sortKey: string[]; cells: (string | number)[] }[] = [];
    for (const run of runs) {
      const p = byId.get(run.memberId)!;
      const earlyBird = run.vipState === 'kept' ? 'yes' : 'no';
      const inFile =
        run.status === 'final' && (run.total > 0 || settings.export_include_zero_entries);
      const reason = run.status === 'ineligible' ? 'ineligible' : inFile ? '' : 'no entries';
      report.push({
        sortKey: [p.lastName, p.firstName, p.id],
        cells: [
          p.id,
          p.firstName,
          p.lastName,
          run.status,
          run.total,
          earlyBird,
          inFile ? 'yes' : 'no',
          reason,
        ],
      });
      if (!inFile) continue;
      if (run.total > s!.perPersonCap) {
        // The engine caps every total; a larger one is a bug, never sent to NSC.
        log.error('ALERT: an entry total above the per-person cap; export stopped', {
          memberId: p.id,
        });
        throw new Error('Entry total above the per-person cap');
      }
      const m = latestMembership.get(p.id);
      fileRows.push([
        p.firstName,
        p.lastName,
        p.addressLine1,
        p.city,
        p.state,
        p.zip,
        p.email,
        formatUsPhone(cipher.decrypt(p.phoneEnc, 'members.phone')),
        usDate(cipher.decrypt(p.dobEnc, 'members.dob')),
        run.total,
        p.id,
        m?.tierCode ?? '',
        m?.billingPeriod ?? '',
        earlyBird,
        m?.status ?? '',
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
        byText(a.sortKey[0]!, b.sortKey[0]!) ||
        byText(a.sortKey[1]!, b.sortKey[1]!) ||
        byText(a.sortKey[2]!, b.sortKey[2]!),
    );

    const csv = csvText(NSC_COLUMNS, fileRows);
    const sha256 = sha256Hex(csv);
    const [first] = await tx
      .select({ sha256: exports.sha256 })
      .from(exports)
      .where(eq(exports.sweepstakesId, sweepstakesId))
      .orderBy(asc(exports.createdAt))
      .limit(1);
    const [recorded] = await tx
      .insert(exports)
      .values({ sweepstakesId, createdBy: actor, rowCount: fileRows.length, sha256 })
      .returning({ id: exports.id });
    await tx.insert(adminAuditLog).values({
      actor,
      action: 'export.create',
      targetType: 'sweepstakes',
      targetId: sweepstakesId,
      after: { exportId: recorded!.id, rowCount: fileRows.length, sha256 },
    });
    log.info('NSC export made', { sweepstakes: s!.code, rowCount: fileRows.length });
    return {
      exportId: recorded!.id,
      sweepstakesCode: s!.code,
      csv,
      rowCount: fileRows.length,
      sha256,
      sameAsFirst: first ? first.sha256 === sha256 : null,
      reportCsv: csvText(
        REPORT_COLUMNS,
        report.map((r) => r.cells),
      ),
    };
  });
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
    .where(and(eq(exports.sweepstakesId, sweepstakesId)))
    .orderBy(desc(exports.createdAt));
}
