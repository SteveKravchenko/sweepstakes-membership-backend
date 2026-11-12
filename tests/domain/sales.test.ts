/**
 * Buying a membership between drawings (Q12): open in the drawing's paid enrollment, and once a
 * drawing has ended while the admin setting is on (default); closed before the very first
 * drawing ends. Synthetic data only.
 */
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { contentConfig, sweepstakes } from '../../src/db/schema';
import { salesAfterClose, salesState } from '../../src/domain/sweepstakes/sales';
import { log } from '../../src/lib/log';
import { ctToInstant } from '../../src/lib/time';
import { createTestDb, type TestDb } from '../helpers/db';

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.pg.close();
});

beforeEach(async () => {
  await t.db.delete(contentConfig).where(eq(contentConfig.key, 'sales_after_close'));
  await t.db.update(sweepstakes).set({ effectiveEndAt: null });
});

const at = (day: string, time = '12:00:00') => ctToInstant(day, time);

describe('sales between drawings (Q12)', () => {
  it('closed before the first drawing ends and outside its enrollment (T25)', async () => {
    expect((await salesState(t.db, at('2027-03-31', '23:59:00'))).open).toBe(false);
    expect((await salesState(t.db, at('2027-01-15'))).open).toBe(false);
  });

  it('open in the drawing\'s paid enrollment, not as "between drawings"', async () => {
    expect(await salesState(t.db, at('2027-04-10'))).toMatchObject({
      open: true,
      betweenDrawings: false,
    });
  });

  it('after the drawing ends: open by default, and flagged as between drawings', async () => {
    expect(await salesState(t.db, at('2027-07-02'))).toMatchObject({
      open: true,
      betweenDrawings: true,
    });
  });

  it('the setting turned off stops sales between drawings, but not during enrollment', async () => {
    await t.db
      .insert(contentConfig)
      .values({ key: 'sales_after_close', value: { enabled: false } });
    expect((await salesState(t.db, at('2027-07-02'))).open).toBe(false);
    expect((await salesState(t.db, at('2027-04-10'))).open).toBe(true);
  });

  it('an early end counts as the end: sales go on without entries (Sponsor early end)', async () => {
    await t.db.update(sweepstakes).set({ effectiveEndAt: at('2027-06-15', '00:00:00') });
    expect(await salesState(t.db, at('2027-06-20'))).toMatchObject({
      open: true,
      betweenDrawings: true,
    });
  });

  it('an unreadable stored value fails closed, with an ALERT', async () => {
    const alert = vi.spyOn(log, 'error').mockImplementation(() => undefined);
    await t.db
      .insert(contentConfig)
      .values({ key: 'sales_after_close', value: { enabled: 'yes' } as unknown as object });
    expect(await salesAfterClose(t.db)).toBe(false);
    expect((await salesState(t.db, at('2027-07-02'))).open).toBe(false);
    expect(alert.mock.calls.some(([m]) => String(m).startsWith('ALERT:'))).toBe(true);
    alert.mockRestore();
  });
});
