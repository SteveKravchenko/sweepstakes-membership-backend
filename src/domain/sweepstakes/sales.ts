/**
 * Buying a membership between drawings (Q12). The Official Rules cover one drawing at a time:
 * paid enrollment for Q2 2027 is Apr 1 – Jun 30. Q12's default is to keep selling after a
 * drawing ends; such a membership earns no entries in the drawing that has ended, and the buyer
 * must tick a box saying so (D93, checkout service). In a later drawing only payments that start
 * inside its enrollment count (the engine), so an annual plan bought between drawings earns none
 * there (Q34). Nothing here touches entries. An admin setting (content_config `sales_after_close`, default on) can stop sales
 * between drawings.
 *
 * Sales are open when the current drawing's enrollment is open, or, with the setting on, once
 * any drawing has ended (its early end counts) and no enrollment is open: before the very first
 * drawing ends (the pre-launch waitlist), sales stay closed.
 */
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { getCurrentSweepstakes, type SweepstakesRow } from '../../db/queries/catalog.js';
import { contentConfig, sweepstakes } from '../../db/schema.js';
import { alertAtMostEvery } from '../../lib/log.js';
import { isEnrollmentOpen } from '../eligibility/index.js';

/** `content_config` key of the setting; no row = the default (Q12: keep selling). */
export const SALES_AFTER_CLOSE_KEY = 'sales_after_close';
export const DEFAULT_SALES_AFTER_CLOSE = true;
export const salesAfterCloseSchema = z.strictObject({ enabled: z.boolean() });

/** The admin's choice; an unreadable stored value stops sales between drawings (fail closed). */
export async function salesAfterClose(db: Db): Promise<boolean> {
  const [row] = await db
    .select({ value: contentConfig.value })
    .from(contentConfig)
    .where(eq(contentConfig.key, SALES_AFTER_CLOSE_KEY));
  if (!row) return DEFAULT_SALES_AFTER_CLOSE;
  const parsed = salesAfterCloseSchema.safeParse(row.value);
  if (parsed.success) return parsed.data.enabled;
  // Read on public requests: once an hour per server instance, not once per request (L7).
  alertAtMostEvery(
    'sales-after-close-invalid',
    60 * 60_000,
    'the "sales between drawings" setting is invalid; sales stay closed between drawings',
    { key: SALES_AFTER_CLOSE_KEY },
  );
  return false;
}

/** True once some drawing is over (the earlier of its early end and its period end). */
async function aDrawingHasEnded(db: Db, now: Date): Promise<boolean> {
  const endsAt = sql`least(coalesce(${sweepstakes.effectiveEndAt}, ${sweepstakes.periodEndAt}), ${sweepstakes.periodEndAt})`;
  const [row] = await db
    .select({ id: sweepstakes.id })
    .from(sweepstakes)
    .where(sql`${endsAt} <= ${now.toISOString()}::timestamptz`)
    .limit(1);
  return Boolean(row);
}

export interface SalesState {
  /** A checkout may start now (payments still have to be on). */
  open: boolean;
  /** Open only because a drawing has ended and the setting is on: no entries until the next one. */
  betweenDrawings: boolean;
  drawing: SweepstakesRow;
}

export async function salesState(
  db: Db,
  now: Date,
  forceOpen = false,
  current?: SweepstakesRow,
): Promise<SalesState> {
  const drawing = current ?? (await getCurrentSweepstakes(db, now));
  if (isEnrollmentOpen(drawing, now, forceOpen)) {
    return { open: true, betweenDrawings: false, drawing };
  }
  if (!(await aDrawingHasEnded(db, now)) || !(await salesAfterClose(db))) {
    return { open: false, betweenDrawings: false, drawing };
  }
  return { open: true, betweenDrawings: true, drawing };
}
