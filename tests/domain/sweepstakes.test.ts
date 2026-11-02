/**
 * M4.0 (D62): the next sweepstakes is created together with all its rule settings, a missing or
 * broken set ALERTs every night, and a missed charge's fix window uses the settings of the
 * sweepstakes its due date belongs to.
 */
import { randomUUID } from 'node:crypto';
import { count, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCurrentSweepstakes } from '../../src/db/queries/catalog';
import { adminAuditLog, ruleSettings, sweepstakes } from '../../src/db/schema';
import {
  DEFAULT_BILLING_POLICY,
  fixDeadline,
  loadBillingPolicy,
} from '../../src/domain/billing/renewals';
import { loadRules } from '../../src/domain/entries/ledger';
import {
  checkSweepstakesSettings,
  createSweepstakes,
  SweepstakesSetupError,
  type NewSweepstakes,
} from '../../src/domain/sweepstakes/manage';
import { ctToInstant } from '../../src/lib/time';
import { createTestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';

let template: TestDb;
let t: TestDb;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(async () => {
  t = await cloneTestDb(template);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.pg.close();
});

/** A Q3 drawing after the seeded Q2 2027 one (Feb 1 – Jun 30, 2027 CT). */
const next = (over: Partial<NewSweepstakes> = {}): NewSweepstakes => ({
  code: 'q3-2027',
  name: 'Voyage for Good Quarterly Sweepstakes – Q3 2027',
  periodStartAt: ctToInstant('2027-08-01'),
  periodEndAt: ctToInstant('2027-10-01'),
  emailPeriodStartAt: ctToInstant('2027-08-01'),
  emailPeriodEndAt: ctToInstant('2027-09-01'),
  enrollmentStartAt: ctToInstant('2027-09-01'),
  enrollmentEndAt: ctToInstant('2027-10-01'),
  perPersonCap: 350,
  drawDate: '2027-10-14',
  rulesVersion: 'official-rules-q3-test',
  ...over,
});

const q2 = async () => {
  const [row] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
  return row!;
};
const settingsOf = async (id: string) =>
  t.db.select().from(ruleSettings).where(eq(ruleSettings.sweepstakesId, id));
const total = async (table: typeof sweepstakes | typeof ruleSettings) =>
  (await t.db.select({ n: count() }).from(table))[0]!.n;

describe('createSweepstakes (M4.0)', () => {
  it('writes the drawing with a full copy of the settings, the changes applied, and an audit row', async () => {
    const source = await settingsOf((await q2()).id);
    const created = await createSweepstakes(
      t.db,
      next({ settings: { failed_payment_cure_days: 5 } }),
      'admin:test',
    );
    const copied = await settingsOf(created.id);
    expect(copied).toHaveLength(source.length);
    for (const row of source) {
      const mine = copied.find((r) => r.key === row.key)!;
      expect(mine.question).toBe(row.question);
      expect(mine.value).toEqual(row.key === 'failed_payment_cure_days' ? 5 : row.value);
    }
    expect((await loadRules(t.db, created.id)).settings.failed_payment_cure_days).toBe(5);
    const [audit] = await t.db.select().from(adminAuditLog);
    expect(audit).toMatchObject({
      actor: 'admin:test',
      action: 'sweepstakes.create',
      targetId: created.id,
      after: { code: 'q3-2027', settingsCopiedFrom: 'q2-2027' },
    });
  });

  it('writes nothing when a setting is invalid or unknown', async () => {
    const before = [await total(sweepstakes), await total(ruleSettings)];
    await expect(
      createSweepstakes(t.db, next({ settings: { failed_payment_cure_days: 99 } }), 'admin:test'),
    ).rejects.toThrow(/invalid settings: failed_payment_cure_days/);
    await expect(
      createSweepstakes(t.db, next({ settings: { no_such_key: true } as never }), 'admin:test'),
    ).rejects.toThrow(/unknown setting no_such_key/);
    expect([await total(sweepstakes), await total(ruleSettings)]).toEqual(before);
    expect(await t.db.select().from(adminAuditLog)).toHaveLength(0);
  });

  it.each([
    [
      'an overlapping period',
      next({ periodStartAt: ctToInstant('2027-06-15') }),
      /overlaps q2-2027/,
    ],
    ['a used code', next({ code: 'q2-2027' }), /code already used/],
    ['a bad code', next({ code: 'Q3 2027' }), /code/],
    [
      'enrollment outside the period',
      next({ enrollmentEndAt: ctToInstant('2027-10-02') }),
      /inside the period/,
    ],
    ['dates out of order', next({ periodEndAt: ctToInstant('2027-07-01') }), /period order|inside/],
    ['a zero cap', next({ perPersonCap: 0 }), /cap/],
  ])('refuses %s', async (_what, input, message) => {
    const before = await total(sweepstakes);
    const error = await createSweepstakes(t.db, input, 'admin:test').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SweepstakesSetupError);
    expect(String(error)).toMatch(message);
    expect(await total(sweepstakes)).toBe(before);
  });

  it('becomes the current drawing after Q2 ends, and the billing run reads its settings', async () => {
    await createSweepstakes(
      t.db,
      next({ settings: { failed_payment_cure_days: 4 } }),
      'admin:test',
    );
    expect((await getCurrentSweepstakes(t.db, ctToInstant('2027-06-30'))).code).toBe('q2-2027');
    expect((await getCurrentSweepstakes(t.db, ctToInstant('2027-07-02'))).code).toBe('q3-2027');
    expect((await loadBillingPolicy(t.db, ctToInstant('2027-07-02'))).cureDays).toBe(4);
  });
});

describe('checkSweepstakesSettings (M4.0)', () => {
  it('is quiet when every drawing has a full, valid set', async () => {
    await createSweepstakes(t.db, next(), 'admin:test');
    expect(await checkSweepstakesSettings(t.db)).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('names the missing, unknown and invalid keys, and a drawing with none at all, with an ALERT each', async () => {
    const created = await createSweepstakes(t.db, next(), 'admin:test');
    await t.db.delete(ruleSettings).where(eq(ruleSettings.key, 'eb_sources'));
    await t.db
      .update(ruleSettings)
      .set({ value: -1 })
      .where(eq(ruleSettings.key, 'failed_payment_cure_days'));
    await t.db
      .insert(ruleSettings)
      .values({ sweepstakesId: created.id, key: 'typo_key', value: true });
    // Added by hand in SQL, without settings.
    await t.db.insert(sweepstakes).values({
      ...next({ code: 'q4-2027' }),
      periodStartAt: ctToInstant('2027-11-01'),
      periodEndAt: ctToInstant('2028-01-01'),
      emailPeriodStartAt: ctToInstant('2027-11-01'),
      emailPeriodEndAt: ctToInstant('2027-12-01'),
      enrollmentStartAt: ctToInstant('2027-12-01'),
      enrollmentEndAt: ctToInstant('2028-01-01'),
    });
    expect(await checkSweepstakesSettings(t.db)).toEqual([
      { sweepstakes: 'q4-2027', keys: ['*'] },
      { sweepstakes: 'q3-2027', keys: ['eb_sources', 'failed_payment_cure_days', 'typo_key'] },
      { sweepstakes: 'q2-2027', keys: ['eb_sources', 'failed_payment_cure_days'] },
    ]);
    expect(String(vi.mocked(console.error).mock.calls.flat())).toContain(
      'ALERT: sweepstakes rule settings missing or invalid',
    );
  });

  it('fails the nightly entries cron (500) and says which drawing, payments on or off', async () => {
    const secret = 'z'.repeat(40);
    for (const PAYMENTS_ENABLED of ['true', 'false']) {
      const app = await createTestApp({
        now: '2027-04-15T17:00:00Z',
        env: { CRON_SECRET: secret, PAYMENTS_ENABLED },
        testDb: await cloneTestDb(template),
      });
      try {
        await app.db.delete(ruleSettings).where(eq(ruleSettings.key, 'eb_sources'));
        const res = await app.app.request('/v1/cron/entries-nightly', {
          headers: { Authorization: `Bearer ${secret}` },
        });
        expect(res.status).toBe(500);
        expect(await res.json()).toMatchObject({
          ok: false,
          settingsProblems: [{ sweepstakes: 'q2-2027', keys: ['eb_sources'] }],
        });
      } finally {
        await app.pg.close();
      }
    }
  });
});

describe('fixDeadline uses the settings of the drawing the charge belongs to (M4.0)', () => {
  const policy3 = { ...DEFAULT_BILLING_POLICY, cureDays: 3 };

  it("a May due date keeps Q2's 7 days even when the current policy says 3", async () => {
    await createSweepstakes(
      t.db,
      next({ settings: { failed_payment_cure_days: 3 } }),
      'admin:test',
    );
    expect(await fixDeadline(t.db, randomUUID(), '2027-05-01', policy3)).toEqual(
      ctToInstant('2027-05-09'),
    );
  });

  it("follows a change to Q2's own cure days", async () => {
    await t.db
      .update(ruleSettings)
      .set({ value: 5 })
      .where(eq(ruleSettings.key, 'failed_payment_cure_days'));
    expect(await fixDeadline(t.db, randomUUID(), '2027-05-01', DEFAULT_BILLING_POLICY)).toEqual(
      ctToInstant('2027-05-07'),
    );
  });

  it('a due date between drawings uses the current policy', async () => {
    expect(await fixDeadline(t.db, randomUUID(), '2027-07-15', policy3)).toEqual(
      ctToInstant('2027-07-19'),
    );
  });

  it("stops (fails closed) when that drawing's settings are broken", async () => {
    await t.db.delete(ruleSettings).where(eq(ruleSettings.key, 'failed_payment_cure_days'));
    await expect(
      fixDeadline(t.db, randomUUID(), '2027-05-01', DEFAULT_BILLING_POLICY),
    ).rejects.toThrow();
  });
});
