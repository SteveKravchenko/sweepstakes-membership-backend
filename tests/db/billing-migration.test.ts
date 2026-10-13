/**
 * The D46 transition migration on a database that already has M1 data: one billing owner per
 * membership, the schedule backfill, and the retired ARB retry jobs. Synthetic data only.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrationFiles } from '../helpers/db';

const DIR = fileURLToPath(new URL('../../supabase/migrations/', import.meta.url));
const FIRST_BILLING = '20261012202811';

let pg: PGlite;

async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await pg.query<T>(sql, params)).rows;
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`create role anon nologin; create role authenticated nologin;
                 create role service_role nologin bypassrls;`);
  const files = migrationFiles();
  for (const f of files.filter((name) => name < FIRST_BILLING)) {
    await pg.exec(readFileSync(DIR + f, 'utf8'));
  }

  // M1-era data: memberships in every ARB situation the checkout could leave behind.
  const member = async (n: number) =>
    (
      await rows<{ id: string }>(
        `insert into app.members (email, email_normalized, first_name, last_name, dob_enc, phone_enc,
           address_line1, city, state, zip)
         values ($1, $1, 'Test', 'Member', 'enc', 'enc', '1 Test St', 'Austin', 'TX', '78701') returning id`,
        [`legacy.${n}@example.com`],
      )
    )[0]!.id;
  const membership = async (memberId: string, status: string, subscription: string | null) =>
    (
      await rows<{ id: string }>(
        `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents,
           current_period_start_at, current_period_end_at, started_at, anet_subscription_id)
         values ($1, 'explorer', 'monthly', $2, 1000, '2026-10-09T15:00:00Z', '2026-11-09T06:00:00Z',
           '2026-10-09T15:00:00Z', $3) returning id`,
        [memberId, status, subscription],
      )
    )[0]!.id;

  await membership(await member(1), 'active', 'SUB-1');
  const jobPending = await membership(await member(2), 'active', null);
  await pg.query(
    `insert into app.outbox (type, payload, dedupe_key) values ('arb.create', $1, $2)`,
    [
      { membershipId: jobPending, attemptId: 'x', checkExistingFirst: false },
      `arb.create:${jobPending}`,
    ],
  );
  const asked = await membership(await member(3), 'active', null);
  await pg.query(
    `insert into app.checkout_attempts (idempotency_key, request_hash, email_normalized, tier_code,
       billing_period, amount_cents, invoice_number, state, membership_id, arb_requested_at)
     values ('k3', 'h', 'legacy.3@example.com', 'explorer', 'monthly', 1000, 'VFG0000000000000003',
       'completed', $1, now())`,
    [asked],
  );
  await membership(await member(4), 'pending_review', null);

  for (const f of files.filter((name) => name >= FIRST_BILLING)) {
    await pg.exec(readFileSync(DIR + f, 'utf8'));
  }
});

afterAll(async () => {
  await pg.close();
});

describe('backend billing transition (D46) on M1 data', () => {
  it('gives every membership exactly one billing owner', async () => {
    const owners = await rows<{ email: string; billing_owner: string }>(
      `select m.email, ms.billing_owner from app.memberships ms join app.members m on m.id = ms.member_id
       order by m.email`,
    );
    expect(owners).toEqual([
      { email: 'legacy.1@example.com', billing_owner: 'arb' }, // ARB id stored
      { email: 'legacy.2@example.com', billing_owner: 'review' }, // retry job still open
      { email: 'legacy.3@example.com', billing_owner: 'review' }, // ARB asked, answer lost
      { email: 'legacy.4@example.com', billing_owner: 'backend' }, // held: ARB never asked
    ]);
  });

  it('backfills the schedule from the checkout date (CT) and the paid period end', async () => {
    const schedule = await rows(
      `select distinct billing_anchor_date::text as anchor, next_billing_date::text as next, billing_cycles_paid
       from app.memberships`,
    );
    expect(schedule).toEqual([
      { anchor: '2026-10-09', next: '2026-11-09', billing_cycles_paid: 1 },
    ]);
  });

  it('closes the open ARB retry jobs so nothing can create a subscription any more', async () => {
    const jobs = await rows<{ open: boolean; last_error: string }>(
      `select done_at is null as open, last_error from app.outbox where type = 'arb.create'`,
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.open).toBe(false);
    expect(jobs[0]!.last_error).toMatch(/superseded: backend renewals \(D46\)/);
  });
});
