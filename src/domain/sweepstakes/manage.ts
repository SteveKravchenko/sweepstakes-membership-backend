/**
 * The next sweepstakes (M4.0, D62). The billing run, the account page and the entry engine read
 * the settings of a sweepstakes and stop without them (fail closed), so a sweepstakes is only
 * ever created together with all its rule settings, in one transaction, and a nightly check
 * ALERTs if any sweepstakes still lacks a complete, valid set (a row added by hand in SQL).
 */
import { asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { adminAuditLog, ruleSettings, sweepstakes } from '../../db/schema.js';
import type { SweepstakesRow } from '../../db/queries/catalog.js';
import { log } from '../../lib/log.js';
import { ctDate, ctToInstant, isValidDate } from '../../lib/time.js';
import { entrySettingsSchema, type EntrySettings } from '../entries/settings.js';

export interface NewSweepstakes {
  code: string;
  name: string;
  periodStartAt: Date;
  periodEndAt: Date;
  emailPeriodStartAt: Date;
  emailPeriodEndAt: Date;
  enrollmentStartAt: Date;
  enrollmentEndAt: Date;
  perPersonCap: number;
  /** YYYY-MM-DD (CT). */
  drawDate: string;
  rulesVersion: string;
  /** Settings to change from the copied set; every other key keeps the copied value. */
  settings?: Partial<EntrySettings>;
  /** Whose settings to copy. Default: the most recent sweepstakes (by start). */
  copySettingsFrom?: string;
}

export class SweepstakesSetupError extends Error {
  override name = 'SweepstakesSetupError';
}

const CODE = /^[a-z0-9][a-z0-9-]{1,40}$/;

/** Taken by every change to sweepstakes dates (create now; date edits on the admin page, M4.2). */
export const SWEEPSTAKES_LOCK = 'app.sweepstakes.dates';

/** The end the engine uses: the sponsor's early end if it is earlier (REQ-ENT-11). */
const endOf = (s: { periodEndAt: Date; effectiveEndAt: Date | null }) =>
  s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;

/** A boundary is a CT midnight (the rules' days end at 11:59 p.m. CT; ends are exclusive). */
const isCtMidnight = (d: Date) => ctToInstant(ctDate(d)).getTime() === d.getTime();

/**
 * Creates the NEXT sweepstakes with a full, valid copy of the rule settings, or nothing at all.
 * Refused before anything is written: a bad code or draw date, a boundary that isn't a CT
 * midnight, dates out of order, enrollment or the email period outside the period, a period that
 * isn't in the future and after every existing drawing (a past or earlier one would become the
 * current drawing at once: enrollment, billing settings and fix windows would follow it), or
 * settings that don't parse (the same strict schema the billing run uses). Audited in full.
 */
export async function createSweepstakes(
  db: Db,
  input: NewSweepstakes,
  actor: string,
  now: Date,
): Promise<SweepstakesRow> {
  if (!CODE.test(input.code)) throw new SweepstakesSetupError('code: lowercase letters, digits, -');
  if (!input.name.trim()) throw new SweepstakesSetupError('name is required');
  const boundaries = [
    input.periodStartAt,
    input.periodEndAt,
    input.emailPeriodStartAt,
    input.emailPeriodEndAt,
    input.enrollmentStartAt,
    input.enrollmentEndAt,
  ];
  if (!boundaries.every(isCtMidnight)) {
    throw new SweepstakesSetupError('every date must be a day boundary (00:00 Central Time)');
  }
  if (!(input.periodStartAt < input.periodEndAt)) throw new SweepstakesSetupError('period order');
  if (!(input.emailPeriodStartAt < input.emailPeriodEndAt)) {
    throw new SweepstakesSetupError('email period order');
  }
  if (!(input.enrollmentStartAt < input.enrollmentEndAt)) {
    throw new SweepstakesSetupError('enrollment order');
  }
  if (input.enrollmentStartAt < input.periodStartAt || input.enrollmentEndAt > input.periodEndAt) {
    throw new SweepstakesSetupError('enrollment must be inside the period');
  }
  if (
    input.emailPeriodStartAt < input.periodStartAt ||
    input.emailPeriodEndAt > input.periodEndAt ||
    input.emailPeriodStartAt > input.enrollmentStartAt
  ) {
    throw new SweepstakesSetupError(
      'the email period must be inside the period, before enrollment',
    );
  }
  if (!Number.isInteger(input.perPersonCap) || input.perPersonCap <= 0) {
    throw new SweepstakesSetupError('per-person cap must be a positive whole number');
  }
  if (!isValidDate(input.drawDate) || input.drawDate < ctDate(input.periodEndAt)) {
    throw new SweepstakesSetupError('draw date must be a real date after the period');
  }
  if (!(input.periodStartAt > now))
    throw new SweepstakesSetupError('the period must be in the future');
  const changes = Object.entries(input.settings ?? {});
  for (const [key, value] of changes) {
    if (!Object.hasOwn(entrySettingsSchema.shape, key)) {
      throw new SweepstakesSetupError(`unknown setting ${key}`);
    }
    if (value === undefined) throw new SweepstakesSetupError(`no value for ${key}`);
  }

  return db.transaction(async (tx) => {
    // One creation at a time, so two overlapping ones can't both pass the checks below.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SWEEPSTAKES_LOCK}))`);
    const existing = await tx.select().from(sweepstakes).orderBy(asc(sweepstakes.periodStartAt));
    for (const s of existing) {
      if (s.code === input.code) throw new SweepstakesSetupError('code already used');
      if (input.periodStartAt < endOf(s)) {
        throw new SweepstakesSetupError(`the period must start after ${s.code} ends`);
      }
    }
    const source = input.copySettingsFrom
      ? existing.find((s) => s.id === input.copySettingsFrom)
      : existing.at(-1);
    if (!source) throw new SweepstakesSetupError('no sweepstakes to copy the settings from');
    const rows = await tx
      .select({ key: ruleSettings.key, value: ruleSettings.value, question: ruleSettings.question })
      .from(ruleSettings)
      .where(eq(ruleSettings.sweepstakesId, source.id));
    const values: Record<string, unknown> = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    for (const [key, value] of changes) values[key] = value;
    const parsed = entrySettingsSchema.safeParse(values);
    if (!parsed.success) {
      const keys = [...new Set(parsed.error.issues.flatMap((i) => issueKeys(i)))];
      throw new SweepstakesSetupError(`invalid settings: ${keys.join(', ')}`);
    }

    const [created] = await tx
      .insert(sweepstakes)
      .values({
        code: input.code,
        name: input.name.trim(),
        periodStartAt: input.periodStartAt,
        periodEndAt: input.periodEndAt,
        emailPeriodStartAt: input.emailPeriodStartAt,
        emailPeriodEndAt: input.emailPeriodEndAt,
        enrollmentStartAt: input.enrollmentStartAt,
        enrollmentEndAt: input.enrollmentEndAt,
        perPersonCap: input.perPersonCap,
        drawDate: input.drawDate,
        rulesVersion: input.rulesVersion,
      })
      .returning();
    const question = new Map(rows.map((r) => [r.key, r.question]));
    await tx.insert(ruleSettings).values(
      Object.entries(parsed.data).map(([key, value]) => ({
        sweepstakesId: created!.id,
        key,
        value,
        question: question.get(key) ?? null,
      })),
    );
    await tx.insert(adminAuditLog).values({
      actor,
      action: 'sweepstakes.create',
      targetType: 'sweepstakes',
      targetId: created!.id,
      after: {
        code: created!.code,
        name: created!.name,
        periodStartAt: created!.periodStartAt.toISOString(),
        periodEndAt: created!.periodEndAt.toISOString(),
        emailPeriodStartAt: created!.emailPeriodStartAt.toISOString(),
        emailPeriodEndAt: created!.emailPeriodEndAt.toISOString(),
        enrollmentStartAt: created!.enrollmentStartAt.toISOString(),
        enrollmentEndAt: created!.enrollmentEndAt.toISOString(),
        perPersonCap: created!.perPersonCap,
        drawDate: created!.drawDate,
        rulesVersion: created!.rulesVersion,
        settingsCopiedFrom: source.code,
        changedSettings: Object.fromEntries(changes),
      },
    });
    return created!;
  });
}

export interface SettingsProblem {
  sweepstakes: string;
  /** The keys that are missing, unknown or invalid ('*' = no settings at all). */
  keys: string[];
}

/**
 * Every sweepstakes must have a complete, valid set of settings (the strict schema: no key
 * missing, none unknown), and no two may overlap (a row added or edited by hand in SQL). Logs one
 * ALERT per problem; [] when all are fine. Closed drawings are checked too: a stricter settings
 * schema later needs a migration for the old drawings as well.
 */
export async function checkSweepstakes(db: Db): Promise<SettingsProblem[]> {
  const all = await db
    .select({
      id: sweepstakes.id,
      code: sweepstakes.code,
      periodStartAt: sweepstakes.periodStartAt,
      periodEndAt: sweepstakes.periodEndAt,
      effectiveEndAt: sweepstakes.effectiveEndAt,
    })
    .from(sweepstakes)
    .orderBy(desc(sweepstakes.periodStartAt));
  const rows = await db
    .select({ id: ruleSettings.sweepstakesId, key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings);
  const problems: SettingsProblem[] = [];
  for (const s of all) {
    const own = rows.filter((r) => r.id === s.id);
    const parsed = entrySettingsSchema.safeParse(
      Object.fromEntries(own.map((r) => [r.key, r.value])),
    );
    if (parsed.success) continue;
    const keys = own.length
      ? [...new Set(parsed.error.issues.flatMap((i) => issueKeys(i)))].sort()
      : ['*'];
    problems.push({ sweepstakes: s.code, keys });
    log.error('ALERT: sweepstakes rule settings missing or invalid', { sweepstakes: s.code, keys });
  }
  // Newest first: each one must start after the one before it ends.
  for (let i = 0; i + 1 < all.length; i++) {
    const later = all[i]!;
    const earlier = all[i + 1]!;
    if (later.periodStartAt < endOf(earlier)) {
      problems.push({ sweepstakes: later.code, keys: [`overlaps ${earlier.code}`] });
      log.error('ALERT: sweepstakes periods overlap', {
        sweepstakes: later.code,
        other: earlier.code,
      });
    }
  }
  return problems;
}

/** The setting keys an issue is about (a strict-object issue names the unknown keys). */
function issueKeys(issue: { path: PropertyKey[]; keys?: string[] }): string[] {
  if (issue.keys?.length) return issue.keys;
  return [String(issue.path[0] ?? '?')];
}

/** The cure days of one sweepstakes; throws if its settings are broken (fail closed). */
export async function sweepstakesCureDays(db: Db | Tx, sweepstakesId: string): Promise<number> {
  const rows = await db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, sweepstakesId));
  return entrySettingsSchema.parse(Object.fromEntries(rows.map((r) => [r.key, r.value])))
    .failed_payment_cure_days;
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
