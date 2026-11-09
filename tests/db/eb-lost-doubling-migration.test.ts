/**
 * The D64 rule-setting migration on a database seeded by the earlier migrations (the hosted
 * staging database today): the new code reads the old rows the same way, the migration adds the
 * one key per sweepstakes, never overwrites a value already chosen, and is safe to run twice.
 * Why the code must be deployed first: the older code refuses the new row. Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_ENTRY_SETTINGS,
  entrySettingsSchema,
  parseEntrySettings,
} from '../../src/domain/entries/settings';
import { migrationFiles } from '../helpers/db';

const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
const MIGRATION = '20261019024234_eb_lost_doubling.sql';

let pg: PGlite;

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query<T>(sql, params)).rows;
}

const settingsOf = (code: string) =>
  rows<{ key: string; value: unknown }>(
    `select r.key, r.value from app.rule_settings r
       join app.sweepstakes s on s.id = r.sweepstakes_id where s.code = $1`,
    [code],
  );

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`create role anon nologin; create role authenticated nologin;
                 create role service_role nologin bypassrls;`);
  const files = migrationFiles();
  expect(files).toContain(MIGRATION);
  for (const f of files.filter((name) => name < MIGRATION)) {
    await pg.exec(readFileSync(DIR + f, 'utf8'));
  }
  // A second sweepstakes with its own settings, one of them already set to the old rule.
  await pg.exec(`
    insert into app.sweepstakes
      (code, name, timezone, period_start_at, period_end_at, email_period_start_at,
       email_period_end_at, enrollment_start_at, enrollment_end_at, per_person_cap, draw_date,
       rules_version)
    select 'q3-test', 'Test sweepstakes', timezone, period_start_at + interval '3 months',
      period_end_at + interval '3 months', email_period_start_at + interval '3 months',
      email_period_end_at + interval '3 months', enrollment_start_at + interval '3 months',
      enrollment_end_at + interval '3 months', per_person_cap, draw_date + 92, rules_version
    from app.sweepstakes where code = 'q2-2027';
    insert into app.rule_settings (sweepstakes_id, key, value, question)
    select (select id from app.sweepstakes where code = 'q3-test'), key, value, question
    from app.rule_settings r where r.sweepstakes_id = (select id from app.sweepstakes where code = 'q2-2027');
  `);
});

afterAll(async () => {
  await pg.close();
});

describe('migration 20261019024234_eb_lost_doubling (D64)', () => {
  it('before it: the new code reads the existing rows as the confirmed default', async () => {
    const before = await settingsOf('q2-2027');
    expect(
      before.some((r) => r.key === 'eb_lost_doubling' || r.key === 'eb_unlisted_lost_from'),
    ).toBe(false);
    expect(parseEntrySettings(before)).toEqual(DEFAULT_ENTRY_SETTINGS);
  });

  it('adds the keys to every sweepstakes with settings, keeps a value already chosen, runs twice safely', async () => {
    await pg.exec(`
      insert into app.rule_settings (sweepstakes_id, key, value, question)
      values ((select id from app.sweepstakes where code = 'q3-test'), 'eb_lost_doubling',
              '"remove_all"', 'test');`);
    const sql = readFileSync(DIR + MIGRATION, 'utf8');
    await pg.exec(sql);
    await pg.exec(sql);

    const added = await rows<{ code: string; key: string; value: unknown; question: string }>(
      `select s.code, r.key, r.value, r.question
         from app.rule_settings r join app.sweepstakes s on s.id = r.sweepstakes_id
        where r.key in ('eb_lost_doubling', 'eb_unlisted_lost_from') order by s.code, r.key`,
    );
    expect(added).toEqual([
      { code: 'q2-2027', key: 'eb_lost_doubling', value: 'keep_earned', question: 'A8/D60/D64' },
      { code: 'q2-2027', key: 'eb_unlisted_lost_from', value: 'end', question: 'Q31/D64' },
      { code: 'q3-test', key: 'eb_lost_doubling', value: 'remove_all', question: 'test' },
      { code: 'q3-test', key: 'eb_unlisted_lost_from', value: 'end', question: 'Q31/D64' },
    ]);
  });

  it('after it: the same parsed settings as before (no entry run changes by itself)', async () => {
    expect(parseEntrySettings(await settingsOf('q2-2027'))).toEqual(DEFAULT_ENTRY_SETTINGS);
    expect(parseEntrySettings(await settingsOf('q3-test')).eb_lost_doubling).toBe('remove_all');
  });

  it('why the code goes first: the older code (no such key) refuses the new row', async () => {
    const older = entrySettingsSchema.omit({ eb_lost_doubling: true, eb_unlisted_lost_from: true });
    const after = await settingsOf('q2-2027');
    expect(() => older.parse(Object.fromEntries(after.map((r) => [r.key, r.value])))).toThrow();
  });
});
