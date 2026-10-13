import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../helpers/db';

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.pg.close();
});

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await t.pg.query<T>(sql, params)).rows;
}

/** Inserts a synthetic member and returns its id. Encrypted fields are dummy strings here. */
async function insertMember(email: string): Promise<string> {
  const [row] = await rows<{ id: string }>(
    `insert into app.members
       (email, email_normalized, first_name, last_name, dob_enc, phone_enc,
        address_line1, city, state, zip)
     values ($1, $1, 'Test', 'Member', 'enc:dob', 'enc:phone', '1 Test St', 'Austin', 'TX', '78701')
     returning id`,
    [email],
  );
  return row!.id;
}

async function insertMembership(memberId: string, status: string): Promise<void> {
  await t.pg.query(
    `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at)
     values ($1, 'explorer', 'monthly', $2, 1000, now())`,
    [memberId, status],
  );
}

describe('migrations (M1.2)', () => {
  it('create every table in the private app schema', async () => {
    const tables = await rows<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'app' order by tablename`,
    );
    expect(tables.map((r) => r.tablename)).toEqual([
      'admin_audit_log',
      'admin_users',
      'auth_tokens',
      'billing_events',
      'checkout_attempts',
      'consents',
      'content_config',
      'email_log',
      'entry_adjustments',
      'entry_lines',
      'entry_runs',
      'exports',
      'members',
      'membership_changes',
      'memberships',
      'outbox',
      'payments',
      'rate_limits',
      'rule_settings',
      'sessions',
      'sweepstakes',
      'tiers',
      'waitlist_events',
      'waitlist_subscribers',
    ]);
  });

  it('put nothing in the public schema (the Data API exposes it)', async () => {
    const tables = await rows(`select tablename from pg_tables where schemaname = 'public'`);
    expect(tables).toEqual([]);
  });
});

describe('security (REQ-SEC-3, D33)', () => {
  it('enables RLS on every table', async () => {
    const withoutRls = await rows<{ relname: string }>(
      `select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'app' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(withoutRls).toEqual([]);
  });

  it.each(['anon', 'authenticated'])(
    'gives the %s role no access to the app schema',
    async (role) => {
      const [access] = await rows<{ usage: boolean }>(
        `select has_schema_privilege($1, 'app', 'USAGE') as usage`,
        [role],
      );
      expect(access!.usage).toBe(false);

      await t.pg.exec(`set role ${role}`);
      try {
        await expect(t.pg.query('select * from app.tiers')).rejects.toThrow(/permission denied/);
      } finally {
        await t.pg.exec('reset role');
      }
    },
  );
});

describe('reference data matches the Official Rules', () => {
  it('has the 3 tiers with prices in cents and entries (REQ-PLAN-1, REQ-ENT-1/3)', async () => {
    const tiers = await rows(
      `select code, monthly_price_cents, annual_price_cents, entries_per_month, annual_bonus
       from app.tiers order by sort`,
    );
    expect(tiers).toEqual([
      {
        code: 'explorer',
        monthly_price_cents: 1000,
        annual_price_cents: 10000,
        entries_per_month: 10,
        annual_bonus: 10,
      },
      {
        code: 'patron',
        monthly_price_cents: 2500,
        annual_price_cents: 25000,
        entries_per_month: 25,
        annual_bonus: 25,
      },
      {
        code: 'ambassador',
        monthly_price_cents: 5000,
        annual_price_cents: 50000,
        entries_per_month: 50,
        annual_bonus: 50,
      },
    ]);
  });

  it('has the Q2 2027 periods in CT as half-open ranges', async () => {
    const [s] = await rows(
      `select
         to_char(period_start_at       at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as period_start,
         to_char(period_end_at         at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as period_end,
         to_char(email_period_start_at at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as email_start,
         to_char(email_period_end_at   at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as email_end,
         to_char(enrollment_start_at   at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as enroll_start,
         to_char(enrollment_end_at     at time zone 'America/Chicago', 'YYYY-MM-DD HH24:MI:SS') as enroll_end,
         effective_end_at, per_person_cap, draw_date::text as draw_date
       from app.sweepstakes where code = 'q2-2027'`,
    );
    expect(s).toEqual({
      period_start: '2027-02-01 00:00:00',
      period_end: '2027-07-01 00:00:00',
      email_start: '2027-02-01 00:00:00',
      email_end: '2027-04-01 00:00:00',
      enroll_start: '2027-04-01 00:00:00',
      enroll_end: '2027-07-01 00:00:00',
      effective_end_at: null,
      per_person_cap: 350,
      draw_date: '2027-07-14',
    });
  });

  it('puts the Early Bird boundaries on the right side (T15, T16, T28)', async () => {
    const [r] = await rows<Record<string, boolean>>(
      `select
         timestamptz '2027-03-31 23:59:30 America/Chicago' >= email_period_start_at
           and timestamptz '2027-03-31 23:59:30 America/Chicago' < email_period_end_at as t15_in,
         timestamptz '2027-04-01 00:00:10 America/Chicago' < email_period_end_at as t16_in,
         timestamptz '2027-04-01 04:59:59Z' < email_period_end_at as t28_utc_in
       from app.sweepstakes where code = 'q2-2027'`,
    );
    expect(r).toEqual({ t15_in: true, t16_in: false, t28_utc_in: true });
  });

  it('has every rule setting from 03 §4 with its default', async () => {
    const settings = await rows<{ key: string; value: unknown }>(
      `select key, value from app.rule_settings order by key`,
    );
    expect(Object.fromEntries(settings.map((s) => [s.key, s.value]))).toEqual({
      annual_bonus_scope: 'once_per_person_per_sweepstakes',
      annual_tier_upgrade_extra_bonus: false,
      bonus_on_switch_to_annual: true,
      cancel_policy: 'paid_through_deadline_keeps',
      downgrades_allowed: true,
      eb_email_match: 'trim_lowercase',
      eb_pre_window_signups_qualify: false,
      eb_requires_continuous_email: true,
      eb_requires_verified_email: true,
      eb_resubscribe_restores: false,
      eb_sources: ['website'],
      export_include_forfeited: false,
      forfeit_ended_membership_months: true,
      lapse_policy: 'current_on_deadline',
      month_tier_rule: 'tier_at_last_active_day',
      partial_month_min_days: 1,
      refund_after_deadline_policy: 'forfeit_if_refunded_before_export',
      upgrade_effective: 'next_cycle',
    });
  });
});

describe('constraints', () => {
  it('allows only one live membership per member (REQ-ELIG-4)', async () => {
    const memberId = await insertMember('one.live@example.com');
    await insertMembership(memberId, 'canceled');
    await insertMembership(memberId, 'active');

    await expect(insertMembership(memberId, 'past_due')).rejects.toThrow(
      /memberships_one_live_per_member/,
    );
    await expect(insertMembership(memberId, 'pending_review')).rejects.toThrow(
      /memberships_one_live_per_member/,
    );
  });

  it('rejects a non-US country and a malformed state or ZIP', async () => {
    const memberId = await insertMember('format.check@example.com');

    await expect(
      t.pg.query(`update app.members set country = 'CA' where id = $1`, [memberId]),
    ).rejects.toThrow(/members_country_us/);
    await expect(
      t.pg.query(`update app.members set state = 'tx' where id = $1`, [memberId]),
    ).rejects.toThrow(/members_state_format/);
    await expect(
      t.pg.query(`update app.members set zip = '7870' where id = $1`, [memberId]),
    ).rejects.toThrow(/members_zip_format/);
  });

  it('needs a disqualification code exactly when a member is disqualified (REQ-ELIG-7)', async () => {
    const memberId = await insertMember('dq.check@example.com');

    await expect(
      t.pg.query(`update app.members set eligibility_status = 'disqualified' where id = $1`, [
        memberId,
      ]),
    ).rejects.toThrow(/members_disqualified_consistent/);
    await t.pg.query(
      `update app.members set eligibility_status = 'disqualified', disqualified_code = 'automated_entry'
       where id = $1`,
      [memberId],
    );
  });
});

describe('triggers', () => {
  it('sets updated_at on update', async () => {
    const memberId = await insertMember('updated.at@example.com');
    await t.pg.query(`update app.members set updated_at = '2000-01-01' where id = $1`, [memberId]);

    const [r] = await rows<{ recent: boolean }>(
      `select updated_at > now() - interval '1 minute' as recent from app.members where id = $1`,
      [memberId],
    );
    expect(r!.recent).toBe(true);
  });

  it('has the updated_at trigger on every table with an updated_at column', async () => {
    const missing = await rows<{ table_name: string }>(
      `select c.table_name from information_schema.columns c
       where c.table_schema = 'app' and c.column_name = 'updated_at'
         and not exists (
           select 1 from information_schema.triggers tr
           where tr.event_object_schema = 'app' and tr.event_object_table = c.table_name
             and tr.trigger_name = 'set_updated_at')`,
    );
    expect(missing).toEqual([]);
  });

  it('keeps entry adjustments append-only (REQ-ENT-8)', async () => {
    const memberId = await insertMember('append.only@example.com');
    const [adj] = await rows<{ id: string }>(
      `insert into app.entry_adjustments (member_id, sweepstakes_id, amount, reason, actor)
       select $1, id, 20, 'Test adjustment', 'admin:test' from app.sweepstakes where code = 'q2-2027'
       returning id`,
      [memberId],
    );

    await expect(
      t.pg.query(`update app.entry_adjustments set amount = 999 where id = $1`, [adj!.id]),
    ).rejects.toThrow(/append-only/);
  });
});
