import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ENTRY_SETTINGS, parseEntrySettings } from '../../src/domain/entries/settings';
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
  // A past-due membership always carries the failed due date (D46).
  await t.pg.query(
    `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at, past_due_date)
     values ($1, 'explorer', 'monthly', $2, 1000, now(), $3)`,
    [memberId, status, status === 'past_due' ? '2027-05-01' : null],
  );
}

describe('migrations (M1.2)', () => {
  it('create every table in the private app schema', async () => {
    const tables = await rows<{ tablename: string }>(
      `select tablename from pg_tables where schemaname = 'app' order by tablename`,
    );
    expect(tables.map((r) => r.tablename)).toEqual([
      'admin_audit_log',
      'admin_sessions',
      'admin_users',
      'alerts',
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
      'reconciliation_runs',
      'renewal_attempts',
      'rule_settings',
      'sessions',
      'staging_mailbox',
      'subscriber_list_emails',
      'subscriber_list_uploads',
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

  it('has every rule setting from 03 §4 (version 2.2) with its default', async () => {
    const settings = await rows<{ key: string; value: unknown }>(
      `select key, value from app.rule_settings order by key`,
    );
    expect(Object.fromEntries(settings.map((s) => [s.key, s.value]))).toEqual({
      annual_bonus_scope: 'once_per_person_per_sweepstakes',
      annual_month_accrual: 'first_of_month_if_active',
      annual_plan_change: 'at_renewal',
      billing_error_mark_restores: true,
      bonus_on_annual_renewal: false,
      bonus_on_switch_to_annual: true,
      cap_at_plan_max: true,
      chargeback_ends_membership: true,
      downgrades_allowed: true,
      eb_email_match: 'trim_lowercase',
      eb_lost_doubling: 'keep_earned',
      eb_lost_if_membership_ends: true,
      eb_pre_window_signups_qualify: false,
      eb_rejoin_restores: false,
      eb_requires_continuous_email: true,
      eb_requires_verified_email: true,
      eb_resubscribe_restores: false,
      eb_sources: ['website'],
      eb_subscriber_list_check: 'july_1_upload',
      eb_unlisted_lost_from: 'end',
      eb_verify_by: 'close',
      export_include_zero_entries: false,
      failed_payment_cure_days: 7,
      failed_payment_retry_days: [3],
      fix_after_end_counts: true,
      month_credit_rule: 'charge_start_month',
      month_tier_rule: 'highest_credited_tier',
      partial_month_min_days: 1,
      partial_refund_counts: true,
      post_export_policy: 'freeze',
      refund_ends_membership: false,
      refund_removes_payment_entries: true,
      retention_model: 'paid_months',
      upgrade_effective: 'next_cycle',
    });
  });

  it('parses into exactly the entry engine defaults (M2.1)', async () => {
    const settings = await rows<{ key: string; value: unknown }>(
      `select key, value from app.rule_settings`,
    );
    expect(parseEntrySettings(settings)).toEqual(DEFAULT_ENTRY_SETTINGS);
  });

  it('links every rule setting to its question or assumption', async () => {
    const missing = await rows(`select key from app.rule_settings where question is null`);
    expect(missing).toEqual([]);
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

  it('needs a disqualification code and time exactly when a member is disqualified (REQ-ELIG-7, D50)', async () => {
    const memberId = await insertMember('dq.check@example.com');

    await expect(
      t.pg.query(`update app.members set eligibility_status = 'disqualified' where id = $1`, [
        memberId,
      ]),
    ).rejects.toThrow(/members_disqualified_(consistent|at)/);
    // The entry ledger needs the time (members_disqualified_at).
    await expect(
      t.pg.query(
        `update app.members set eligibility_status = 'disqualified', disqualified_code = 'automated_entry'
         where id = $1`,
        [memberId],
      ),
    ).rejects.toThrow(/members_disqualified_at/);
    await t.pg.query(
      `update app.members set eligibility_status = 'disqualified', disqualified_code = 'automated_entry',
         disqualified_at = now()
       where id = $1`,
      [memberId],
    );
  });

  describe('payments (03 v2.1 §2, D44)', () => {
    async function membershipId(email: string): Promise<string> {
      const memberId = await insertMember(email);
      const [m] = await rows<{ id: string }>(
        `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at)
         values ($1, 'explorer', 'monthly', 'canceled', 1000, now()) returning id`,
        [memberId],
      );
      return m!.id;
    }

    function insertPayment(fields: Record<string, unknown>): Promise<unknown> {
      const columns = Object.keys(fields);
      return t.pg.query(
        `insert into app.payments (${columns.join(', ')})
         values (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
        Object.values(fields),
      );
    }

    it('needs the plan and the period on every charge', async () => {
      const membership = await membershipId('charge.plan@example.com');
      const charge = {
        membership_id: membership,
        anet_transaction_id: 'T-plan-1',
        kind: 'recurring',
        status: 'captured',
        amount_cents: 1000,
        period_start_at: '2027-05-01T05:00:00Z',
        period_end_at: '2027-06-01T05:00:00Z',
        submitted_at: '2027-05-01T09:00:00Z',
        approved_at: '2027-05-01T09:00:00Z',
        due_date: '2027-05-01',
      };

      await expect(insertPayment(charge)).rejects.toThrow(/payments_charge_plan/);
      await insertPayment({ ...charge, tier_code: 'explorer', billing_period: 'monthly' });
    });

    it('ties approval, voiding and the due date to the status and kind (D45)', async () => {
      const membership = await membershipId('status.times@example.com');
      const charge = {
        membership_id: membership,
        kind: 'recurring',
        status: 'captured',
        amount_cents: 1000,
        tier_code: 'explorer',
        billing_period: 'monthly',
        period_start_at: '2027-05-01T05:00:00Z',
        period_end_at: '2027-06-01T05:00:00Z',
        submitted_at: '2027-05-01T09:00:00Z',
        approved_at: '2027-05-01T09:00:00Z',
        due_date: '2027-05-01',
      };

      await expect(
        insertPayment({ ...charge, anet_transaction_id: 'T-st-1', approved_at: null }),
      ).rejects.toThrow(/payments_approved_matches_status/);
      await expect(
        insertPayment({ ...charge, anet_transaction_id: 'T-st-2', status: 'voided' }),
      ).rejects.toThrow(/payments_voided_matches_status/);
      await expect(
        insertPayment({ ...charge, anet_transaction_id: 'T-st-3', due_date: null }),
      ).rejects.toThrow(/payments_due_date_on_renewals/);
      await expect(
        insertPayment({
          membership_id: membership,
          anet_transaction_id: 'T-st-4',
          kind: 'refund',
          status: 'settled',
          amount_cents: 1000,
          submitted_at: '2027-05-10T15:00:00Z',
          approved_at: '2027-05-10T15:00:00Z',
        }),
      ).rejects.toThrow(/payments_reversal_fields_only/);

      await insertPayment({ ...charge, anet_transaction_id: 'T-st-5' });
      await insertPayment({
        ...charge,
        anet_transaction_id: 'T-st-6',
        status: 'voided',
        voided_at: '2027-05-02T15:00:00Z',
      });
      await insertPayment({
        ...charge,
        anet_transaction_id: 'T-st-7',
        status: 'held_for_review',
        approved_at: null,
      });
    });

    it('allows the billing-error mark only on refunds, with who and why (A12)', async () => {
      const membership = await membershipId('billing.error@example.com');
      const refund = {
        membership_id: membership,
        anet_transaction_id: 'T-refund-1',
        kind: 'refund',
        status: 'settled',
        amount_cents: 1000,
        submitted_at: '2027-05-10T15:00:00Z',
        billing_error_at: '2027-05-11T15:00:00Z',
      };

      await expect(insertPayment(refund)).rejects.toThrow(/payments_billing_error_refund_only/);
      // A missing reason must not slip through as NULL (review fix, D45).
      await expect(insertPayment({ ...refund, billing_error_by: 'admin:test' })).rejects.toThrow(
        /payments_billing_error_refund_only/,
      );
      await insertPayment({
        ...refund,
        billing_error_by: 'admin:test',
        billing_error_reason: 'Charged twice by mistake',
      });
      await expect(
        insertPayment({
          ...refund,
          anet_transaction_id: 'T-refund-2',
          kind: 'chargeback',
          billing_error_by: 'admin:test',
          billing_error_reason: 'Not allowed on a chargeback',
        }),
      ).rejects.toThrow(/payments_billing_error_refund_only/);
    });

    it('allows a reversal only on chargebacks', async () => {
      const membership = await membershipId('reversal@example.com');
      await expect(
        insertPayment({
          membership_id: membership,
          anet_transaction_id: 'T-refund-3',
          kind: 'refund',
          status: 'settled',
          amount_cents: 1000,
          submitted_at: '2027-05-10T15:00:00Z',
          reversed_at: '2027-06-10T15:00:00Z',
        }),
      ).rejects.toThrow(/payments_reversed_chargeback_only/);
    });
  });

  it('needs the end time, when it became known and why, together (D45)', async () => {
    const memberId = await insertMember('end.facts@example.com');

    await expect(
      t.pg.query(
        `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at, ended_at)
         values ($1, 'explorer', 'monthly', 'expired', 1000, now(), now())`,
        [memberId],
      ),
    ).rejects.toThrow(/memberships_end_complete/);
    await expect(
      t.pg.query(
        `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at, ended_at, end_known_at, end_reason)
         values ($1, 'explorer', 'monthly', 'expired', 1000, now(), now(), now(), 'bored')`,
        [memberId],
      ),
    ).rejects.toThrow(/memberships_end_reason/);
    await t.pg.query(
      `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at, ended_at, end_known_at, end_reason, cancel_requested_at)
       values ($1, 'explorer', 'monthly', 'expired', 1000, now(), now(), now(), 'renewal_off', now())`,
      [memberId],
    );
  });

  it('no longer allows the "forfeited" run status (D43)', async () => {
    const memberId = await insertMember('no.forfeit@example.com');
    await expect(
      t.pg.query(
        `insert into app.entry_runs (sweepstakes_id, member_id, inputs_hash, settings, rules_version, status, total, computed_at)
         select id, $1, 'h', '{}', 'v', 'forfeited', 0, now() from app.sweepstakes where code = 'q2-2027'`,
        [memberId],
      ),
    ).rejects.toThrow(/entry_runs_status/);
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

  it('keeps the July 1 subscriber-list upload append-only (D39)', async () => {
    const [upload] = await rows<{ id: string }>(
      `insert into app.subscriber_list_uploads (sweepstakes_id, file_sha256, row_count, uploaded_at, uploaded_by)
       select id, repeat('a', 64), 1, '2027-07-01T15:00:00Z', 'admin:test' from app.sweepstakes where code = 'q2-2027'
       returning id`,
    );
    await t.pg.query(
      `insert into app.subscriber_list_emails (upload_id, email_hmac) values ($1, 'hmac-1')`,
      [upload!.id],
    );

    await expect(
      t.pg.query(`update app.subscriber_list_uploads set row_count = 2 where id = $1`, [
        upload!.id,
      ]),
    ).rejects.toThrow(/append-only/);
    await expect(
      t.pg.query(`update app.subscriber_list_emails set email_hmac = 'x' where upload_id = $1`, [
        upload!.id,
      ]),
    ).rejects.toThrow(/append-only/);
  });
});
