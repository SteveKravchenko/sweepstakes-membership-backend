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

/** The end the engine uses: the sponsor's early end if it is earlier (REQ-ENT-11). */
const endOf = (s: { periodEndAt: Date; effectiveEndAt: Date | null }) =>
  s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;

/**
 * Creates a sweepstakes with a full, valid copy of the rule settings, or nothing at all. Refused
 * before anything is written: a bad code, dates out of order, enrollment outside the period, a
 * period overlapping another sweepstakes (the current one is "the one that hasn't ended yet and
 * started first", so overlaps would make two drawings current at once), or settings that don't
 * parse (the same strict schema the billing run uses). The action goes to the admin audit log.
 */
export async function createSweepstakes(
  db: Db,
  input: NewSweepstakes,
  actor: string,
): Promise<SweepstakesRow> {
  if (!CODE.test(input.code)) throw new SweepstakesSetupError('code: lowercase letters, digits, -');
  if (!input.name.trim()) throw new SweepstakesSetupError('name is required');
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
  if (!Number.isInteger(input.perPersonCap) || input.perPersonCap <= 0) {
    throw new SweepstakesSetupError('per-person cap must be a positive whole number');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.drawDate)) throw new SweepstakesSetupError('draw date');

  return db.transaction(async (tx) => {
    // One creation at a time, so two overlapping ones can't both pass the overlap check.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('app.sweepstakes.create'))`);
    const existing = await tx.select().from(sweepstakes).orderBy(asc(sweepstakes.periodStartAt));
    for (const s of existing) {
      if (s.code === input.code) throw new SweepstakesSetupError('code already used');
      if (input.periodStartAt < endOf(s) && s.periodStartAt < input.periodEndAt) {
        throw new SweepstakesSetupError(`period overlaps ${s.code}`);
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
    for (const [key, value] of Object.entries(input.settings ?? {})) {
      if (!(key in values)) throw new SweepstakesSetupError(`unknown setting ${key}`);
      values[key] = value;
    }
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
        periodStartAt: created!.periodStartAt.toISOString(),
        periodEndAt: created!.periodEndAt.toISOString(),
        enrollmentStartAt: created!.enrollmentStartAt.toISOString(),
        enrollmentEndAt: created!.enrollmentEndAt.toISOString(),
        settingsCopiedFrom: source.code,
        changedSettings: input.settings ?? {},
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
 * missing, none unknown). Logs one ALERT per sweepstakes that hasn't; [] when all are fine.
 */
export async function checkSweepstakesSettings(db: Db): Promise<SettingsProblem[]> {
  const all = await db
    .select({ id: sweepstakes.id, code: sweepstakes.code })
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
