import { asc, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../client.js';
import { sweepstakes, tiers } from '../schema.js';

export type SweepstakesRow = typeof sweepstakes.$inferSelect;
export type TierRecord = typeof tiers.$inferSelect;

export async function listActiveTiers(db: Db): Promise<TierRecord[]> {
  return db.select().from(tiers).where(eq(tiers.active, true)).orderBy(asc(tiers.sort));
}

export async function findTier(db: Db, code: string): Promise<TierRecord | undefined> {
  const [row] = await db.select().from(tiers).where(eq(tiers.code, code)).limit(1);
  return row;
}

/**
 * The sweepstakes that hasn't ended yet and started first; after the last one ends, the most
 * recent one (so the dashboard still shows the last drawing).
 */
export async function getCurrentSweepstakes(db: Db, now: Date): Promise<SweepstakesRow> {
  const endsAt = sql`least(coalesce(${sweepstakes.effectiveEndAt}, ${sweepstakes.periodEndAt}), ${sweepstakes.periodEndAt})`;
  const [open] = await db
    .select()
    .from(sweepstakes)
    .where(sql`${endsAt} > ${now.toISOString()}::timestamptz`)
    .orderBy(asc(sweepstakes.periodStartAt))
    .limit(1);
  if (open) return open;
  const [latest] = await db
    .select()
    .from(sweepstakes)
    .orderBy(desc(sweepstakes.periodStartAt))
    .limit(1);
  if (!latest) throw new Error('No sweepstakes configured');
  return latest;
}
