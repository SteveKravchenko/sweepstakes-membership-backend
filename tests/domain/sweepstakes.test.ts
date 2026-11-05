/**
 * M4.0 (D62): the next sweepstakes is created together with all its rule settings, a missing or
 * broken set (or an overlap) ALERTs every night, and a missed charge's fix window uses the
 * settings of the sweepstakes its due date belongs to.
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
  checkSweepstakes,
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

/** "Today" for the creations: before the seeded Q2 2027 drawing (Feb 1 – Jun 30, 2027 CT). */
const NOW = ctToInstant('2026-11-02');
const ADMIN = 'admin:test';

/** A Q3 drawing after Q2. */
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

/** A Q4 drawing after Q3. */
const q4 = (over: Partial<NewSweepstakes> = {}): NewSweepstakes =>
  next({
    code: 'q4-2027',
    periodStartAt: ctToInstant('2027-11-01'),
    periodEndAt: ctToInstant('2028-01-01'),
    emailPeriodStartAt: ctToInstant('2027-11-01'),
    emailPeriodEndAt: ctToInstant('2027-12-01'),
    enrollmentStartAt: ctToInstant('2027-12-01'),
    enrollmentEndAt: ctToInstant('2028-01-01'),
    drawDate: '2028-01-14',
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
const setQ2 = async (key: string, value: unknown) =>
  t.db.update(ruleSettings).set({ value }).where(eq(ruleSettings.key, key));

describe('createSweepstakes (M4.0)', () => {
  it('writes the drawing with a full copy of the settings, the changes applied, and a full audit row', async () => {
    const source = await settingsOf((await q2()).id);
    const created = await createSweepstakes(
      t.db,
      next({ settings: { failed_payment_cure_days: 5 } }),
      ADMIN,
      NOW,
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
      actor: ADMIN,
      action: 'sweepstakes.create',
      targetId: created.id,
      after: {
        code: 'q3-2027',
        perPersonCap: 350,
        drawDate: '2027-10-14',
        rulesVersion: 'official-rules-q3-test',
        emailPeriodStartAt: ctToInstant('2027-08-01').toISOString(),
        settingsCopiedFrom: 'q2-2027',
        changedSettings: { failed_payment_cure_days: 5 },
      },
    });
  });

  it('copies from the drawing it is told to, and accepts a known key the source lacks', async () => {
    await createSweepstakes(t.db, next({ settings: { failed_payment_cure_days: 4 } }), ADMIN, NOW);
    // Q2 without one of the two newest keys (they have schema defaults).
    await t.db.delete(ruleSettings).where(eq(ruleSettings.key, 'eb_lost_doubling'));
    const fourth = await createSweepstakes(
      t.db,
      q4({ copySettingsFrom: (await q2()).id, settings: { eb_lost_doubling: 'keep_earned' } }),
      ADMIN,
      NOW,
    );
    const rules = (await loadRules(t.db, fourth.id)).settings;
    expect(rules.failed_payment_cure_days).toBe(7); // Q2's, not Q3's 4
    expect(rules.eb_lost_doubling).toBe('keep_earned');
  });

  it('writes nothing when a setting is invalid, unknown, a prototype name or without a value', async () => {
    const before = [await total(sweepstakes), await total(ruleSettings)];
    await expect(
      createSweepstakes(t.db, next({ settings: { failed_payment_cure_days: 99 } }), ADMIN, NOW),
    ).rejects.toThrow(/invalid settings: failed_payment_cure_days/);
    for (const [key, message] of [
      ['no_such_key', /unknown setting no_such_key/],
      ['constructor', /unknown setting constructor/],
    ] as const) {
      await expect(
        createSweepstakes(t.db, next({ settings: { [key]: true } }), ADMIN, NOW),
      ).rejects.toThrow(message);
    }
    await expect(
      createSweepstakes(t.db, next({ settings: { eb_lost_doubling: undefined } }), ADMIN, NOW),
    ).rejects.toThrow(/no value for eb_lost_doubling/);
    expect([await total(sweepstakes), await total(ruleSettings)]).toEqual(before);
    expect(await t.db.select().from(adminAuditLog)).toHaveLength(0);
  });

  it.each([
    ['an overlapping period', next({ periodStartAt: ctToInstant('2027-06-15') }), /after q2/],
    [
      'a period before an existing drawing',
      next({
        periodStartAt: ctToInstant('2027-01-01'),
        periodEndAt: ctToInstant('2027-01-20'),
        emailPeriodStartAt: ctToInstant('2027-01-01'),
        emailPeriodEndAt: ctToInstant('2027-01-10'),
        enrollmentStartAt: ctToInstant('2027-01-10'),
        enrollmentEndAt: ctToInstant('2027-01-20'),
        drawDate: '2027-01-25',
      }),
      /after q2/,
    ],
    ['a used code', next({ code: 'q2-2027' }), /code already used/],
    ['a bad code', next({ code: 'Q3 2027' }), /code/],
    [
      'a UTC midnight (19:00 Central)',
      next({ periodEndAt: new Date('2027-10-01T00:00:00Z') }),
      /day boundary/,
    ],
    [
      'enrollment outside the period',
      next({ enrollmentEndAt: ctToInstant('2027-10-02') }),
      /inside the period/,
    ],
    [
      'an email period after enrollment starts',
      next({
        emailPeriodStartAt: ctToInstant('2027-09-02'),
        emailPeriodEndAt: ctToInstant('2027-09-10'),
      }),
      /email period/,
    ],
    [
      'an email period before the period',
      next({ emailPeriodStartAt: ctToInstant('2027-07-15') }),
      /email period/,
    ],
    ['dates out of order', next({ periodEndAt: ctToInstant('2027-07-01') }), /period order/],
    ['an impossible draw date', next({ drawDate: '2027-02-30' }), /draw date/],
    ['a draw date inside the period', next({ drawDate: '2027-09-15' }), /draw date/],
    ['a zero cap', next({ perPersonCap: 0 }), /cap/],
  ])('refuses %s', async (_what, input, message) => {
    const before = await total(sweepstakes);
    const error = await createSweepstakes(t.db, input, ADMIN, NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SweepstakesSetupError);
    expect(String(error)).toMatch(message);
    expect(await total(sweepstakes)).toBe(before);
  });

  it('refuses a period that has already started', async () => {
    await expect(createSweepstakes(t.db, next(), ADMIN, ctToInstant('2027-08-02'))).rejects.toThrow(
      /in the future/,
    );
  });

  it("starts right after Q2's early end, not after its planned end", async () => {
    await t.db
      .update(sweepstakes)
      .set({ effectiveEndAt: ctToInstant('2027-06-01') })
      .where(eq(sweepstakes.code, 'q2-2027'));
    const created = await createSweepstakes(
      t.db,
      next({
        periodStartAt: ctToInstant('2027-06-01'),
        emailPeriodStartAt: ctToInstant('2027-06-01'),
      }),
      ADMIN,
      NOW,
    );
    expect(created.code).toBe('q3-2027');
  });

  it('becomes the current drawing after Q2 ends, and the billing run reads its settings', async () => {
    await createSweepstakes(t.db, next({ settings: { failed_payment_cure_days: 4 } }), ADMIN, NOW);
    expect((await getCurrentSweepstakes(t.db, ctToInstant('2027-06-30'))).code).toBe('q2-2027');
    expect((await getCurrentSweepstakes(t.db, ctToInstant('2027-07-02'))).code).toBe('q3-2027');
    expect((await loadBillingPolicy(t.db, ctToInstant('2027-07-02'))).cureDays).toBe(4);
  });
});

describe('checkSweepstakes (M4.0)', () => {
  it('is quiet when every drawing has a full, valid set and none overlap', async () => {
    await createSweepstakes(t.db, next(), ADMIN, NOW);
    expect(await checkSweepstakes(t.db)).toEqual([]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('names the missing, unknown and invalid keys, a drawing with none, and an overlap, with an ALERT each', async () => {
    const created = await createSweepstakes(t.db, next(), ADMIN, NOW);
    await t.db.delete(ruleSettings).where(eq(ruleSettings.key, 'eb_sources'));
    await setQ2('failed_payment_cure_days', -1);
    await t.db
      .insert(ruleSettings)
      .values({ sweepstakesId: created.id, key: 'typo_key', value: true });
    // Added by hand in SQL: no settings, and overlapping Q3.
    await t.db.insert(sweepstakes).values({
      ...q4({ periodStartAt: ctToInstant('2027-09-15') }),
    });
    expect(await checkSweepstakes(t.db)).toEqual([
      { sweepstakes: 'q4-2027', keys: ['*'] },
      { sweepstakes: 'q3-2027', keys: ['eb_sources', 'failed_payment_cure_days', 'typo_key'] },
      { sweepstakes: 'q2-2027', keys: ['eb_sources', 'failed_payment_cure_days'] },
      { sweepstakes: 'q4-2027', keys: ['overlaps q3-2027'] },
    ]);
    const logged = String(vi.mocked(console.error).mock.calls.flat());
    expect(logged).toContain('ALERT: sweepstakes rule settings missing or invalid');
    expect(logged).toContain('ALERT: sweepstakes periods overlap');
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
    await createSweepstakes(t.db, next({ settings: { failed_payment_cure_days: 3 } }), ADMIN, NOW);
    expect(await fixDeadline(t.db, randomUUID(), '2027-05-01', policy3)).toEqual(
      ctToInstant('2027-05-09'),
    );
  });

  it("follows a change to Q2's own cure days", async () => {
    await setQ2('failed_payment_cure_days', 5);
    expect(await fixDeadline(t.db, randomUUID(), '2027-05-01', DEFAULT_BILLING_POLICY)).toEqual(
      ctToInstant('2027-05-07'),
    );
  });

  it('a due date between drawings, or after an early end, uses the current policy', async () => {
    expect(await fixDeadline(t.db, randomUUID(), '2027-07-15', policy3)).toEqual(
      ctToInstant('2027-07-19'),
    );
    await t.db
      .update(sweepstakes)
      .set({ effectiveEndAt: ctToInstant('2027-06-01') })
      .where(eq(sweepstakes.code, 'q2-2027'));
    expect(await fixDeadline(t.db, randomUUID(), '2027-06-05', policy3)).toEqual(
      ctToInstant('2027-06-09'),
    );
  });

  it("stops (fails closed) when that drawing's settings are broken", async () => {
    await t.db.delete(ruleSettings).where(eq(ruleSettings.key, 'failed_payment_cure_days'));
    await expect(
      fixDeadline(t.db, randomUUID(), '2027-05-01', DEFAULT_BILLING_POLICY),
    ).rejects.toThrow();
  });
});
