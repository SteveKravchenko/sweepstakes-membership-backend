import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ARB_RETRY_DELAY_MS, ARB_UNKNOWN_DELAY_MS } from '../../src/domain/billing/recurring';
import { GatewayUnknownOutcomeError } from '../../src/integrations/authorizenet/client';
import { MAX_JOB_ATTEMPTS, runDueJobs } from '../../src/jobs';
import { ctToInstant } from '../../src/lib/time';
import { createTestApp, postJson, type TestApp } from '../helpers/app';

// D36: Authorize.Net refuses a subscription for a just-created profile (E00040) until the
// profile has replicated; the arb.create job finishes it. Synthetic data only.
const BASE_TIME = ctToInstant('2027-04-10', '12:00:00').toISOString();
let t: TestApp;
let seq = 0;
let errors: string[];
let warnings: string[];

beforeAll(async () => {
  t = await createTestApp({ now: BASE_TIME });
});

afterAll(async () => {
  await t.pg.close();
});

beforeEach(async () => {
  vi.restoreAllMocks();
  t.clock.set(BASE_TIME);
  t.gateway.reset();
  // Each test sees only its own jobs (the database is shared within this file).
  await t.pg.query(`update app.outbox set done_at = now() where done_at is null`);
  errors = [];
  warnings = [];
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errors.push(String(line));
  });
  vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
    warnings.push(String(line));
  });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

const jobs = () => runDueJobs({ db: t.db, clock: t.clock, gateway: t.gateway });
const notReady = () => ({ kind: 'error' as const, code: 'E00040' });

async function buy(): Promise<string> {
  seq += 1;
  const email = `arb.job.${seq}@example.com`;
  const res = await postJson(
    t.app,
    '/v1/checkout',
    {
      tier: 'explorer',
      period: 'monthly',
      member: {
        email,
        firstName: 'Avery',
        lastName: 'Lane',
        dob: '1985-06-15',
        phone: '(512) 555-0142',
        addressLine1: '1 Test St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
      },
      consents: { version: 'v1', termsRulesRefund: true, ageResidency: true, recurringAuth: true },
      payment: {
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: `nonce-${seq}` },
      },
    },
    { 'Idempotency-Key': `arb-job-key-${seq}-${Date.now()}`, 'x-real-ip': `198.51.100.${seq}` },
  );
  expect(res.status).toBe(201);
  const [row] = (
    await t.pg.query<{ id: string }>(
      `select ms.id from app.memberships ms join app.members m on m.id = ms.member_id
       where m.email_normalized = $1`,
      [email],
    )
  ).rows;
  return row!.id;
}

async function state(membershipId: string) {
  const [membership] = (
    await t.pg.query<{ anet_subscription_id: string | null }>(
      `select anet_subscription_id from app.memberships where id = $1`,
      [membershipId],
    )
  ).rows;
  const [job] = (
    await t.pg.query<{
      attempts: number;
      next_attempt_at: Date;
      done_at: Date | null;
      last_error: string | null;
    }>(
      `select attempts, next_attempt_at, done_at, last_error from app.outbox
       where type = 'arb.create' and payload->>'membershipId' = $1`,
      [membershipId],
    )
  ).rows;
  return { subscriptionId: membership!.anet_subscription_id, job: job! };
}

describe('arb.create job (D36)', () => {
  it('E00040 at checkout: a warning, not an ALERT; the job sets up ARB a minute later', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();

    expect(errors.join('\n')).not.toMatch(/ALERT/);
    expect(warnings.join('\n')).toMatch(/Recurring billing not ready yet/);
    let s = await state(membershipId);
    expect(s.subscriptionId).toBeNull();
    expect(s.job.next_attempt_at.getTime()).toBe(Date.parse(BASE_TIME) + ARB_RETRY_DELAY_MS);

    // Not due yet.
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(1);

    t.gateway.onSubscribe = () => t.gateway.created();
    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 1, retried: 0, gaveUp: 0 });

    // The same request as at checkout: same invoice, amount, and start date.
    expect(t.gateway.profileLookups).toHaveLength(1);
    expect(t.gateway.subscriptions).toHaveLength(2);
    const [atCheckout, byJob] = t.gateway.subscriptions;
    expect(byJob).toEqual(atCheckout);
    expect(byJob).toMatchObject({ startDate: '2027-05-10', amountCents: 1000, intervalMonths: 1 });

    s = await state(membershipId);
    expect(s.subscriptionId).toMatch(/^SUB/);
    expect(s.job.done_at).not.toBeNull();
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 0 });
  });

  it('keeps retrying with growing waits, then stops with an ALERT', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 1, gaveUp: 0 });
    let s = await state(membershipId);
    expect(s.job).toMatchObject({ attempts: 1, last_error: 'E00040', done_at: null });
    expect(s.job.next_attempt_at.getTime()).toBe(t.clock.now().getTime() + 60_000);

    t.clock.advance(60_000);
    await jobs();
    s = await state(membershipId);
    expect(s.job.next_attempt_at.getTime()).toBe(t.clock.now().getTime() + 2 * 60_000);

    for (let run = 3; run <= MAX_JOB_ATTEMPTS; run += 1) {
      t.clock.advance(24 * 60 * 60_000);
      await jobs();
    }
    s = await state(membershipId);
    expect(s.job).toMatchObject({ attempts: MAX_JOB_ATTEMPTS, last_error: 'gave up: E00040' });
    expect(errors.join('\n')).toMatch(/ALERT: recurring billing could not be set up/);

    const calls = t.gateway.subscriptions.length;
    t.clock.advance(24 * 60 * 60_000);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(calls);
    expect(calls).toBe(1 + MAX_JOB_ATTEMPTS);
  });

  it('a subscription whose create answer was lost is adopted after 10 min, never created twice', async () => {
    t.gateway.onSubscribe = (input) => {
      t.gateway.addProfileSubscription(input.profile, 'SUB-LOST');
      throw new GatewayUnknownOutcomeError('ARBCreateSubscription', 'timeout');
    };
    const membershipId = await buy();
    expect(t.gateway.subscriptions).toHaveLength(1);

    t.clock.advance(ARB_UNKNOWN_DELAY_MS - 1000);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 0 });

    t.clock.advance(1000);
    expect(await jobs()).toEqual({ done: 1, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(1);
    expect((await state(membershipId)).subscriptionId).toBe('SUB-LOST');
  });

  it('a failed profile lookup creates nothing and retries soon', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    t.gateway.onProfileSubscriptions = () => {
      throw new GatewayUnknownOutcomeError('getCustomerProfile', 'lookup failed (E00040)');
    };

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 1, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(1);
    const s = await state(membershipId);
    expect(s.job.next_attempt_at.getTime()).toBe(t.clock.now().getTime() + 60_000);
  });

  it('a create that times out in the job waits 10 min before the next look', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    t.gateway.onSubscribe = () => {
      throw new GatewayUnknownOutcomeError('ARBCreateSubscription', 'timeout');
    };

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 1, gaveUp: 0 });
    const s = await state(membershipId);
    expect(s.job.next_attempt_at.getTime()).toBe(t.clock.now().getTime() + ARB_UNKNOWN_DELAY_MS);
  });

  it('two workers at once set it up only once', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    t.gateway.onSubscribe = () => t.gateway.created();

    t.clock.advance(ARB_RETRY_DELAY_MS);
    const [a, b] = await Promise.all([jobs(), jobs()]);
    expect(a.done + b.done).toBe(1);
    expect(t.gateway.subscriptions).toHaveLength(2);
    expect((await state(membershipId)).subscriptionId).toMatch(/^SUB/);
  });

  it('a membership that is no longer active needs no recurring billing', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    await t.pg.query(`update app.memberships set status = 'canceled' where id = $1`, [
      membershipId,
    ]);

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 1, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(1);
    // It still looked: a lost subscription would bill an ended membership.
    expect(t.gateway.profileLookups).toHaveLength(1);
  });

  it('review 1: a lost subscription on a membership cancelled meanwhile raises an ALERT', async () => {
    t.gateway.onSubscribe = (input) => {
      t.gateway.addProfileSubscription(input.profile, 'SUB-ORPHAN');
      throw new GatewayUnknownOutcomeError('ARBCreateSubscription', 'timeout');
    };
    const membershipId = await buy();
    await t.pg.query(`update app.memberships set status = 'canceled' where id = $1`, [
      membershipId,
    ]);

    t.clock.advance(ARB_UNKNOWN_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 1 });
    expect((await state(membershipId)).job.last_error).toBe(
      'gave up: SUBSCRIPTION_ON_ENDED_MEMBERSHIP',
    );
    expect(errors.join('\n')).toMatch(/ALERT: recurring billing could not be set up.*SUB-ORPHAN/);
  });

  it('review 1: a cancel during the run leaves the new subscription unstored, with an ALERT', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    t.gateway.onSubscribe = async () => {
      await t.pg.query(`update app.memberships set status = 'canceled' where id = $1`, [
        membershipId,
      ]);
      return { kind: 'created', subscriptionId: 'SUB-RACE' };
    };

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 1 });
    const s = await state(membershipId);
    expect(s.subscriptionId).toBeNull();
    expect(s.job.last_error).toBe('gave up: NOT_STORED');
    expect(errors.join('\n')).toMatch(/SUB-RACE/);
  });

  it.each([
    ['E00012 (duplicate)', 'E00012'],
    ['an unfamiliar code', 'E00001'],
  ])('review 2: %s may hide a subscription: wait 10 min, then adopt it', async (_, code) => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    t.gateway.onSubscribe = (input) => {
      t.gateway.addProfileSubscription(input.profile, `SUB-${code}`);
      return { kind: 'error', code };
    };

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 1, gaveUp: 0 });
    const s = await state(membershipId);
    expect(s.job.next_attempt_at.getTime()).toBe(t.clock.now().getTime() + ARB_UNKNOWN_DELAY_MS);

    t.clock.advance(ARB_UNKNOWN_DELAY_MS);
    expect(await jobs()).toEqual({ done: 1, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(2);
    expect((await state(membershipId)).subscriptionId).toBe(`SUB-${code}`);
  });

  it('review 3: a worker whose claim was taken over does not create', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    // While this worker looks at the profile, another worker re-claims the job.
    t.gateway.onProfileSubscriptions = async () => {
      await t.pg.query(
        `update app.outbox set attempts = attempts + 1 where payload->>'membershipId' = $1`,
        [membershipId],
      );
      return [];
    };

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 0 });
    expect(t.gateway.subscriptions).toHaveLength(1);
    expect(warnings.join('\n')).toMatch(/taken over by another worker/);
  });

  it('review 7: a listed subscription that is not active is not adopted', async () => {
    t.gateway.onSubscribe = (input) => {
      t.gateway.addProfileSubscription(input.profile, 'SUB-OLD');
      throw new GatewayUnknownOutcomeError('ARBCreateSubscription', 'timeout');
    };
    const membershipId = await buy();
    t.gateway.onSubscriptionStatus = () => 'canceled';

    t.clock.advance(ARB_UNKNOWN_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 1 });
    const s = await state(membershipId);
    expect(s.subscriptionId).toBeNull();
    expect(s.job.last_error).toBe('gave up: SUBSCRIPTION_NOT_ACTIVE');
  });

  it('two subscriptions on the profile: stops with an ALERT, adopts neither', async () => {
    t.gateway.onSubscribe = (input) => {
      t.gateway.addProfileSubscription(input.profile, 'SUB-A');
      t.gateway.addProfileSubscription(input.profile, 'SUB-B');
      throw new GatewayUnknownOutcomeError('ARBCreateSubscription', 'timeout');
    };
    const membershipId = await buy();

    t.clock.advance(ARB_UNKNOWN_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 1 });
    expect((await state(membershipId)).job.last_error).toBe('gave up: MULTIPLE_SUBSCRIPTIONS');
  });

  it('review 6: a worker that died on the last run still raises the ALERT', async () => {
    t.gateway.onSubscribe = notReady;
    const membershipId = await buy();
    await t.pg.query(
      `update app.outbox set attempts = $2, last_error = 'E00040', next_attempt_at = $3
       where payload->>'membershipId' = $1`,
      [membershipId, MAX_JOB_ATTEMPTS, t.clock.now()],
    );

    await jobs();
    expect((await state(membershipId)).job.last_error).toBe('gave up: CRASHED');
    expect(errors.join('\n')).toMatch(/ALERT: recurring billing could not be set up.*CRASHED/);

    errors = [];
    await jobs();
    expect(errors).toHaveLength(0);
  });

  it('no payment profile: stops at once with an ALERT, no ARB call', async () => {
    t.gateway.onCharge = () => t.gateway.approve({ profile: null });
    const membershipId = await buy();
    expect(t.gateway.subscriptions).toHaveLength(0);

    t.clock.advance(ARB_RETRY_DELAY_MS);
    expect(await jobs()).toEqual({ done: 0, retried: 0, gaveUp: 1 });
    expect(t.gateway.subscriptions).toHaveLength(0);
    expect((await state(membershipId)).job.last_error).toBe('gave up: NO_PROFILE');
    expect(errors.join('\n')).toMatch(/ALERT: recurring billing could not be set up/);
  });
});
