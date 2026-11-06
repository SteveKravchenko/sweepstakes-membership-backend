/**
 * The email worker (M3.2, REQ-MAIL-1…7, D66) on a real (in-memory) database with the memory
 * mailer: each queued email is sent once with the current facts, failures retry with backoff
 * and are given up with an ALERT, stale jobs are skipped, the welcome email is a fallback for
 * the set-password link, and the new triggers (renewal reminder, plan change, VIP) queue once.
 * Synthetic members only; nothing is ever sent for real.
 */
import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, ne, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  authTokens,
  emailLog,
  members,
  memberships,
  outbox,
  payments,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { eraseWaitlistPerson } from '../../src/domain/admin/privacy';
import { sendWelcomePasswordLink } from '../../src/domain/auth';
import {
  cancelPlanChange,
  recordRefund,
  requestPlanChange,
  turnRenewalOff,
  turnRenewalOn,
} from '../../src/domain/billing/lifecycle';
import {
  MAX_EMAIL_ATTEMPTS,
  processEmailJobs,
  queueRenewalReminders,
  retryDelaySeconds,
} from '../../src/domain/email/worker';
import {
  emailLookupHmac,
  markEntriesDirty,
  processEntryJobs,
} from '../../src/domain/entries/ledger';
import { EmailSendError, StagingMailbox } from '../../src/integrations/mail';
import { FieldCipher } from '../../src/lib/crypto';
import { authDepsFrom } from '../../src/routes/auth';
import { emailDepsFrom, ledgerDepsFrom } from '../../src/routes/deps';
import { createTestApp, postJson, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

const CRON = 'e'.repeat(40);
let template: TestDb;
let t: TestApp;
let seq = 0;

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t?.pg.close();
});

async function app(env: Record<string, string> = {}) {
  t = await createTestApp({
    now: ct('2027-04-10', '12:00:00').toISOString(),
    env: { CRON_SECRET: CRON, ...env },
    testDb: await cloneTestDb(template),
  });
}

const run = () => processEmailJobs(emailDepsFrom(t));
const fresh = () => ({ 'x-real-ip': `198.51.100.${(++seq % 200) + 1}` });

/** A Patron monthly checkout on Apr 10, 2027 (fake gateway: approved, Visa ending 1111). */
async function checkout(
  email = `buyer.${++seq}@example.com`,
  period: 'monthly' | 'annual' = 'monthly',
) {
  const res = await postJson(
    t.app,
    '/v1/checkout',
    {
      tier: 'patron',
      period,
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
    { 'Idempotency-Key': `idem-${seq}-${randomBytes(6).toString('hex')}`, ...fresh() },
  );
  expect(res.status).toBe(201);
  const [row] = await t.db
    .select({ memberId: members.id, membershipId: memberships.id })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(eq(members.emailNormalized, email));
  return { email, ...row! };
}

/** Pending email jobs become due now (job times use the database clock). */
const dueNow = () =>
  t.db
    .update(outbox)
    .set({ nextAttemptAt: sql`now() - interval '1 second'` })
    .where(isNull(outbox.doneAt));

async function job(type: string) {
  const [row] = await t.db
    .select()
    .from(outbox)
    .where(eq(outbox.type, type))
    .orderBy(desc(outbox.createdAt))
    .limit(1);
  return row;
}

const logs = () => t.db.select().from(emailLog);

describe('checkout emails (REQ-MAIL-1, MAIL-2)', () => {
  it('the set-password link goes out at once; the queued welcome is then a no-op; the receipt once', async () => {
    await app();
    const b = await checkout();
    expect(t.mailer.passwordLinks).toHaveLength(1); // sent by the checkout route itself

    // The queued welcome (the fallback) waits 10 minutes: a send still in progress finishes
    // first (review of 86c180d). The receipt goes out now.
    const first = await run();
    expect(first).toMatchObject({ sent: 1, skipped: 0, retry: 0, failed: 0 });
    const welcome = await job('email.welcome');
    expect(welcome!.doneAt).toBeNull();
    expect(welcome!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(9 * 60_000);
    await dueNow();
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 }); // the link is open: nothing
    const receipts = t.mailer.ofTemplate('receipt');
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.to).toBe(b.email);
    expect(receipts[0]!.email.text).toContain('We received $25.00 for your membership');
    expect(receipts[0]!.email.text).toContain('Plan: Patron (monthly)');
    expect(receipts[0]!.email.text).toContain('Visa ending 1111');
    expect(receipts[0]!.email.text).toContain('next payment is due on May 10, 2027');
    expect(receipts[0]!.email.text).toContain('not a tax-deductible donation');
    expect((await job('email.welcome'))?.lastError).toBe('skipped:password_set_or_link_open');
    expect(await logs()).toEqual([
      expect.objectContaining({
        template: 'receipt',
        status: 'sent',
        memberId: b.memberId,
        postmarkMessageId: 'mem-2',
      }),
    ]);

    expect(await run()).toMatchObject({ sent: 0, skipped: 0 }); // nothing twice
    expect(t.mailer.ofTemplate('receipt')).toHaveLength(1);
  });
});

describe('retries and giving up', () => {
  it('a failed send is retried later; then it goes out once', async () => {
    await app();
    await checkout();
    t.mailer.failNext.push(new EmailSendError(false, 'postmark_503_none', 'down'));
    expect(await run()).toMatchObject({ sent: 0, retry: 1 });
    const queued = await job('email.receipt');
    expect(queued).toMatchObject({ attempts: 1, lastError: 'postmark_503_none', doneAt: null });
    expect(queued!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(await run()).toMatchObject({ sent: 0, retry: 0 }); // not due yet

    await dueNow();
    expect(await run()).toMatchObject({ sent: 1 });
    expect(t.mailer.ofTemplate('receipt')).toHaveLength(1);
  });

  it('an address that bounced before is given up at once; anything else after the limit', async () => {
    await app();
    const a = await checkout();
    t.mailer.failNext.push(new EmailSendError(true, 'postmark_422_406', 'inactive'));
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await logs()).toEqual([
      expect.objectContaining({ template: 'receipt', status: 'failed', error: 'postmark_422_406' }),
    ]);
    expect((await job('email.receipt'))?.doneAt).not.toBeNull();

    // Card updated, already tried MAX - 1 times: the last failure gives up with an ALERT.
    await t.db.insert(outbox).values({
      type: 'email.card_updated',
      payload: { memberId: a.memberId, membershipId: a.membershipId },
      dedupeKey: `email.card_updated:test`,
      attempts: MAX_EMAIL_ATTEMPTS - 1,
    });
    t.mailer.failNext.push(new EmailSendError(false, 'postmark_500_none', 'oops'));
    expect(await run()).toMatchObject({ failed: 1 });
    expect((await job('email.card_updated'))?.lastError).toBe('failed:postmark_500_none');
  });
});

describe('the welcome email is a fallback for the set-password link (D40)', () => {
  it('a link whose email failed is cancelled, so the queued welcome sends a fresh one', async () => {
    await app();
    const m = await insertMember(t.db, t.config, { firstName: 'Blake' });
    t.mailer.failNext.push(new EmailSendError(false, 'postmark_unreachable', 'down'));
    await expect(sendWelcomePasswordLink(authDepsFrom(t), m.id, t.clock.now())).rejects.toThrow();
    const tokens = await t.db.select().from(authTokens).where(eq(authTokens.memberId, m.id));
    expect(tokens).toHaveLength(1);
    expect(tokens[0]!.consumedAt).not.toBeNull(); // never usable, never blocking

    await t.db.insert(outbox).values({
      type: 'email.welcome',
      payload: { memberId: m.id },
      dedupeKey: `email.welcome:test-${m.id}`,
    });
    expect(await run()).toMatchObject({ sent: 1 });
    expect(t.mailer.passwordLinks).toHaveLength(1);
    expect(await logs()).toEqual([
      expect.objectContaining({ template: 'password_set', status: 'sent' }),
    ]);
  });
});

describe('account emails: sent with current facts, skipped when no longer true', () => {
  it('renewal off → the cancellation email; turned back on first → skipped', async () => {
    await app();
    const a = await checkout();
    const b = await checkout();
    await run();
    await turnRenewalOff({ db: t.db, clock: t.clock }, a.membershipId);
    await turnRenewalOff({ db: t.db, clock: t.clock }, b.membershipId);
    await turnRenewalOn({ db: t.db, clock: t.clock }, b.membershipId);
    expect(await run()).toMatchObject({ sent: 1, skipped: 1 });
    const [mail] = t.mailer.ofTemplate('cancellation');
    expect(mail!.to).toBe(a.email);
    expect(mail!.email.text).toContain('active through May 9, 2027');
  });

  it('plan change scheduled → email with the new price and date; undone first → skipped', async () => {
    await app();
    const a = await checkout();
    const b = await checkout();
    await run();
    const deps = { db: t.db, clock: t.clock, downgradesAllowed: true };
    await requestPlanChange(deps, a.membershipId, {
      tierCode: 'ambassador',
      billingPeriod: 'monthly',
    });
    await requestPlanChange(deps, b.membershipId, {
      tierCode: 'ambassador',
      billingPeriod: 'monthly',
    });
    await cancelPlanChange(deps, b.membershipId);
    expect(await run()).toMatchObject({ sent: 1, skipped: 1 });
    const [mail] = t.mailer.ofTemplate('plan_changed');
    expect(mail!.email.text).toContain(
      'From May 10, 2027, your plan is Ambassador (monthly) at $50.00',
    );
  });

  it('payment failed → the fix-by date and the card link; already fixed → skipped', async () => {
    await app();
    const a = await checkout();
    await run();
    await t.db
      .update(memberships)
      .set({ status: 'past_due', pastDueDate: '2027-05-10' })
      .where(eq(memberships.id, a.membershipId));
    await t.db.insert(payments).values({
      membershipId: a.membershipId,
      anetTransactionId: `D${seq}`,
      kind: 'recurring',
      status: 'declined',
      amountCents: 2500,
      periodStartAt: ct('2027-05-10'),
      periodEndAt: ct('2027-06-10'),
      tierCode: 'patron',
      billingPeriod: 'monthly',
      dueDate: '2027-05-10',
      submittedAt: ct('2027-05-10', '04:00:00'),
    });
    await t.db.insert(outbox).values([
      {
        type: 'email.payment_failed',
        payload: { membershipId: a.membershipId, dueDate: '2027-05-10' },
        dedupeKey: 'email.payment_failed:test',
      },
    ]);
    t.clock.set(ct('2027-05-10', '06:00:00'));
    expect(await run()).toMatchObject({ sent: 1 });
    const [mail] = t.mailer.ofTemplate('payment_failed');
    expect(mail!.email.text).toContain(
      "We couldn't charge $25.00 for your Patron membership on May 10, 2027",
    );
    expect(mail!.email.text).toContain('update your card by May 17, 2027');
    expect(mail!.email.text).toContain('https://voyageforgood.org/account');

    // Fixed before a second notice went out: skipped.
    await t.db
      .update(memberships)
      .set({ status: 'active', pastDueDate: null })
      .where(eq(memberships.id, a.membershipId));
    await t.db.insert(outbox).values({
      type: 'email.payment_failed',
      payload: { membershipId: a.membershipId, dueDate: '2027-05-10' },
      dedupeKey: 'email.payment_failed:test-2',
    });
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
  });

  it('card updated → brand and last 4 only', async () => {
    await app();
    const a = await checkout();
    await run();
    await t.db.insert(outbox).values({
      type: 'email.card_updated',
      payload: { memberId: a.memberId, membershipId: a.membershipId },
      dedupeKey: 'email.card_updated:test',
    });
    expect(await run()).toMatchObject({ sent: 1 });
    expect(t.mailer.ofTemplate('card_updated')[0]!.email.text).toContain('Visa ending 1111');
  });
});

describe('renewal reminders (REQ-MAIL-3, A14)', () => {
  it('annual charges: 30 days before (Elena, D69); monthly: 5 days', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const annual = await checkout(undefined, 'annual'); // next charge 2028-04-10
    await run();
    expect(await queueRenewalReminders(t.db, ct('2028-03-10', '12:00:00'))).toBe(0); // 31 days
    expect(await queueRenewalReminders(t.db, ct('2028-03-11', '12:00:00'))).toBe(1); // 30 days
    t.clock.set(ct('2028-03-11', '12:05:00'));
    expect(await run()).toMatchObject({ sent: 1 });
    const [mail] = t.mailer.ofTemplate('renewal_reminder');
    expect(mail!.to).toBe(annual.email);
    expect(mail!.email.text).toContain('Patron (annual) membership renews on April 10, 2028');
  });

  it('a waiting change to an annual plan gets the 30-day reminder (the plan charged decides)', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const a = await checkout(); // monthly, next charge 2027-05-10
    await requestPlanChange({ db: t.db, clock: t.clock, downgradesAllowed: true }, a.membershipId, {
      tierCode: 'patron',
      billingPeriod: 'annual',
    });
    // 30 days before May 10: too early for a monthly reminder, right for the annual charge.
    expect(await queueRenewalReminders(t.db, ct('2027-04-10', '13:00:00'))).toBe(1);
  });

  it('5 days before the charge, once; not while renewal is off; skipped if the date moved', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const a = await checkout();
    const off = await checkout();
    await turnRenewalOff({ db: t.db, clock: t.clock }, off.membershipId);
    await run();

    expect(await queueRenewalReminders(t.db, ct('2027-05-04', '12:00:00'))).toBe(0); // 6 days
    expect(await queueRenewalReminders(t.db, ct('2027-05-05', '12:00:00'))).toBe(1);
    expect(await queueRenewalReminders(t.db, ct('2027-05-06', '12:00:00'))).toBe(0); // once
    t.clock.set(ct('2027-05-05', '12:05:00'));
    expect(await run()).toMatchObject({ sent: 1 });
    const [mail] = t.mailer.ofTemplate('renewal_reminder');
    expect(mail!.to).toBe(a.email);
    expect(mail!.email.text).toContain('renews on May 10, 2027, and we will charge $25.00');

    // A queued reminder whose due date has moved since is not sent.
    await t.db.insert(outbox).values({
      type: 'email.renewal_reminder',
      payload: { membershipId: a.membershipId, dueDate: '2027-05-11' },
      dedupeKey: 'email.renewal_reminder:test',
    });
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
  });

  it('the email cron needs CRON_SECRET; it queues reminders only while renewal charges are on', async () => {
    await app();
    const call = (secret?: string) =>
      t.app.request('/v1/cron/emails', {
        headers: secret ? { Authorization: `Bearer ${secret}` } : {},
      });
    expect((await call()).status).toBe(401);
    expect((await call('wrong'.repeat(10))).status).toBe(401);
    await checkout();
    await run(); // the checkout's own emails
    t.clock.set(ct('2027-05-06', '12:00:00'));
    let res = await call(CRON);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, reminders: 0, emails: { sent: 0 } });

    await t.pg.close();
    await app({ BILLING_RUN_ENABLED: 'true' });
    await checkout();
    await run();
    t.clock.set(ct('2027-05-06', '12:00:00'));
    res = await call(CRON);
    expect(await res.json()).toMatchObject({ ok: true, reminders: 1, emails: { sent: 1 } });
  });
});

describe('VIP confirmation (REQ-MAIL-5)', () => {
  it('queued once when VIP first applies (confirmed email), with the June 30 condition', async () => {
    await app();
    const a = await checkout();
    const [sub] = await t.db
      .insert(waitlistSubscribers)
      .values({
        emailHmac: emailLookupHmac(t.config.LOOKUP_HMAC_KEY, a.email),
        emailEnc: 'enc',
        firstSubscribedAt: ct('2027-02-15', '12:00:00'),
        status: 'subscribed',
      })
      .returning({ id: waitlistSubscribers.id });
    await t.db.insert(waitlistEvents).values({
      subscriberId: sub!.id,
      type: 'subscribe',
      source: 'website',
      occurredAt: ct('2027-02-15', '12:00:00'),
    });
    await markEntriesDirty(t.db, a.memberId);
    await processEntryJobs(ledgerDepsFrom(t), {});
    expect(await job('email.vip_confirmed')).toBeUndefined(); // email not confirmed yet

    await t.db
      .update(members)
      .set({ emailVerifiedAt: t.clock.now() })
      .where(eq(members.id, a.memberId));
    await processEntryJobs(ledgerDepsFrom(t), {});
    await markEntriesDirty(t.db, a.memberId);
    t.clock.set(ct('2027-04-11', '12:00:00'));
    await processEntryJobs(ledgerDepsFrom(t), {});
    const jobs = await t.db.select().from(outbox).where(eq(outbox.type, 'email.vip_confirmed'));
    expect(jobs).toHaveLength(1);

    await run();
    const [mail] = t.mailer.ofTemplate('vip_confirmed');
    expect(mail!.to).toBe(a.email);
    expect(mail!.email.text).toContain('a member through June 30, 2027');
  });
});

describe('waitlist notices (M3 decision 8)', () => {
  it('skipped without WAITLIST_NOTICE_TO; sent to it with the address and the CT time', async () => {
    for (const [i, to] of [undefined, 'notices@example.com'].entries()) {
      if (i > 0) await t.pg.close();
      await app(to ? { WAITLIST_NOTICE_TO: to } : {});
      t.clock.set(ct('2027-02-15', '12:00:00'));
      const res = await postJson(
        t.app,
        '/v1/waitlist',
        { email: 'new.signup@example.com', sourcePage: '/join', vfg_hp: '' },
        fresh(),
      );
      expect(res.status).toBe(202);
      const summary = await run();
      if (!to) {
        expect(summary).toMatchObject({ sent: 0, skipped: 1 });
        expect((await job('email.waitlist_notice'))?.lastError).toBe('skipped:no_recipient');
        continue;
      }
      expect(summary).toMatchObject({ sent: 1 });
      const [mail] = t.mailer.ofTemplate('waitlist_notice');
      expect(mail!.to).toBe(to);
      expect(mail!.email.text).toContain('New waitlist sign-up: new.signup@example.com');
      expect(mail!.email.text).toContain('February 15, 2027 at 12:00 PM (Central Time) from /join');
      const [logged] = await logs();
      expect(logged).toMatchObject({ template: 'waitlist_notice', memberId: null, status: 'sent' });
    }
  });
});

describe('daily sign-up summary (WAITLIST_NOTICE_MODE, D87)', () => {
  const TO = 'notices@example.com';
  const signUpOn = async (a: TestApp, email: string, at: Date, sourcePage = '/join') => {
    a.clock.set(at);
    const res = await postJson(a.app, '/v1/waitlist', { email, sourcePage, vfg_hp: '' }, fresh());
    expect(res.status).toBe(202);
  };
  const cronOn = async (a: TestApp, at: Date) => {
    a.clock.set(at);
    const res = await a.app.request('/v1/cron/emails', {
      headers: { Authorization: `Bearer ${CRON}` },
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { waitlistSummaries: string[] }).waitlistSummaries;
  };
  const signUp = (email: string, at: Date, sourcePage?: string) =>
    signUpOn(t, email, at, sourcePage);
  const cron = (at: Date) => cronOn(t, at);
  /** A second app on the same database with another mode (a server setting change). */
  const switchTo = (mode: string) =>
    createTestApp({
      now: t.clock.now().toISOString(),
      // The same server keys: a setting change keeps them.
      env: {
        CRON_SECRET: CRON,
        WAITLIST_NOTICE_TO: TO,
        WAITLIST_NOTICE_MODE: mode,
        FIELD_ENCRYPTION_KEYS: t.config.FIELD_ENCRYPTION_KEYS.map(
          (k) => `${k.version}:${k.key.toString('base64')}`,
        ).join(','),
        LOOKUP_HMAC_KEY: t.config.LOOKUP_HMAC_KEY.toString('base64'),
      },
      testDb: { db: t.db, pg: t.pg },
    });
  const summaries = (a: TestApp = t) =>
    a.mailer
      .ofTemplate('waitlist_notice')
      .filter((m) => m.email.subject.startsWith('Waitlist sign-ups on'));

  it('daily: no email per sign-up; from 07:00 CT one summary per earlier CT day, once', async () => {
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'daily' });
    await signUp('first.one@example.com', ct('2027-02-14', '23:59:00'));
    await signUp('anna.feb15@example.com', ct('2027-02-15', '09:14:00'));
    await signUp('ben.feb15@example.com', ct('2027-02-15', '13:02:00'), '/waitlist');
    await signUp('late.feb15@example.com', ct('2027-02-15', '23:50:00'));
    await signUp('early.feb16@example.com', ct('2027-02-16', '00:10:00'));
    expect(await run()).toMatchObject({ sent: 0 });
    expect((await job('email.waitlist_notice'))?.lastError).toBe('skipped:mode_daily');
    expect(t.mailer.ofTemplate('waitlist_notice')).toHaveLength(0);

    expect(await cron(ct('2027-02-16', '06:59:00'))).toEqual([]);
    expect(await cron(ct('2027-02-16', '07:00:00'))).toEqual(['2027-02-14', '2027-02-15']);
    const mails = summaries();
    expect(mails.map((m) => m.email.subject)).toEqual([
      'Waitlist sign-ups on February 14, 2027: 1',
      'Waitlist sign-ups on February 15, 2027: 3',
    ]);
    expect(mails.every((m) => m.to === TO)).toBe(true);
    const text = mails[1]!.email.text;
    expect(text).toContain('3 new waitlist sign-ups on February 15, 2027 (Central Time):');
    expect(text).toContain('1. anna.feb15@example.com: 9:14 AM, from /join');
    expect(text).toContain('2. ben.feb15@example.com: 1:02 PM, from /waitlist');
    expect(text).toContain('3. late.feb15@example.com: 11:50 PM, from /join');
    expect(text).not.toMatch(/first\.one|early\.feb16/);
    expect(text).toContain('On the list now: 5.');
    // Every 5 minutes after that: nothing new queued, nothing sent again.
    expect(await cron(ct('2027-02-16', '07:05:00'))).toEqual([]);
    expect(await cron(ct('2027-02-16', '18:00:00'))).toEqual([]);
    expect(summaries()).toHaveLength(2);
  });

  it('the CT day is exact on daylight-saving days (UTC instants)', async () => {
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'daily' });
    // Mar 14, 2027 (clocks go forward): 00:00 CST = 06:00Z; Mar 15 00:00 CDT = 05:00Z.
    await signUp('before.dst@example.com', new Date('2027-03-14T05:59:59Z')); // Mar 13 23:59:59
    await signUp('start.dst@example.com', new Date('2027-03-14T06:00:00Z')); // Mar 14 00:00
    await signUp('end.dst@example.com', new Date('2027-03-15T04:59:59Z')); // Mar 14 23:59:59 CDT
    await signUp('after.dst@example.com', new Date('2027-03-15T05:00:00Z')); // Mar 15 00:00 CDT
    await run();
    expect(await cron(new Date('2027-03-15T12:00:00Z'))).toEqual(['2027-03-13', '2027-03-14']);
    const day14 = summaries().find((m) => m.email.subject.includes('March 14'))!.email.text;
    expect(day14).toContain('start.dst@example.com');
    expect(day14).toContain('end.dst@example.com');
    expect(day14).not.toMatch(/before\.dst|after\.dst/);
  });

  it('a quiet day sends nothing; off sends nothing; a missed morning is caught up (3 days)', async () => {
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'daily' });
    expect(await cron(ct('2027-02-20', '08:00:00'))).toEqual([]);
    expect(await job('email.waitlist_summary')).toBeUndefined();
    // Feb 15 sign-up; no cron at all on Feb 16; Feb 17 morning still sends it.
    await signUp('caught.up@example.com', ct('2027-02-15', '10:00:00'));
    await run();
    expect(await cron(ct('2027-02-17', '08:00:00'))).toEqual(['2027-02-15']);
    expect(summaries()[0]!.email.text).toContain('caught.up@example.com');
    await t.pg.close();

    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'off' });
    await signUp('someone@example.com', ct('2027-02-15', '10:00:00'));
    await run();
    expect((await job('email.waitlist_notice'))?.lastError).toBe('skipped:mode_off');
    expect(await cron(ct('2027-02-16', '08:00:00'))).toEqual([]);
    expect(t.mailer.ofTemplate('waitlist_notice')).toHaveLength(0);
  });

  it('switching modes never repeats a notice and never loses a held-back sign-up', async () => {
    // each → daily the same day: the sign-up already notified on its own is not repeated.
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'each' });
    await signUp('sent.alone@example.com', ct('2027-02-15', '09:00:00'));
    await run();
    expect(t.mailer.ofTemplate('waitlist_notice')).toHaveLength(1);
    const daily = await switchTo('daily');
    await signUpOn(daily, 'held.back@example.com', ct('2027-02-15', '15:00:00'));
    await processEmailJobs(emailDepsFrom(daily));
    expect(await cronOn(daily, ct('2027-02-16', '07:00:00'))).toEqual(['2027-02-15']);
    const text = summaries(daily)[0]!.email.text;
    expect(text).toContain('1 new waitlist sign-up on February 15, 2027');
    expect(text).toContain('held.back@example.com');
    expect(text).not.toContain('sent.alone@example.com');

    // daily → each: a sign-up held back the day before still gets its summary.
    await signUpOn(daily, 'held.then.each@example.com', ct('2027-02-16', '10:00:00'));
    await processEmailJobs(emailDepsFrom(daily));
    const each = await switchTo('each');
    expect(await cronOn(each, ct('2027-02-17', '07:00:00'))).toEqual(['2027-02-16']);
    expect(summaries(each)[0]!.email.text).toContain('held.then.each@example.com');
  });

  it('300 listed, the rest counted; a resubscribe is marked; other sources, deleted people and an unreadable address handled', async () => {
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'daily' });
    const cipher = new FieldCipher(t.config.FIELD_ENCRYPTION_KEYS);
    const add = async (
      n: number,
      opts: {
        source?: 'website' | 'csv_import';
        type?: 'subscribe' | 'resubscribe';
        enc?: string;
      } = {},
    ) => {
      const email = `bulk.${n}@example.com`;
      const [s] = await t.db
        .insert(waitlistSubscribers)
        .values({
          emailHmac: emailLookupHmac(t.config.LOOKUP_HMAC_KEY, email),
          emailEnc: opts.enc ?? cipher.encrypt(email, 'waitlist_subscribers.email'),
          firstSubscribedAt: ct('2027-02-15', '10:00:00'),
          status: 'subscribed',
        })
        .returning({ id: waitlistSubscribers.id });
      const [e] = await t.db
        .insert(waitlistEvents)
        .values({
          subscriberId: s!.id,
          type: opts.type ?? 'subscribe',
          occurredAt: new Date(ct('2027-02-15', '10:00:00').getTime() + n * 1000),
          source: opts.source ?? 'website',
          sourcePage: '/join',
        })
        .returning({ id: waitlistEvents.id });
      await t.db.insert(outbox).values({
        type: 'email.waitlist_notice',
        payload: { subscriberId: s!.id, eventId: e!.id },
        dedupeKey: `email.waitlist_notice:${e!.id}`,
        doneAt: ct('2027-02-15', '11:00:00'),
        lastError: 'skipped:mode_daily',
      });
      return email;
    };
    await add(0, { type: 'resubscribe' });
    await add(1, { enc: 'not-a-real-ciphertext' });
    for (let n = 2; n < 302; n += 1) await add(n);
    await add(400, { source: 'csv_import' }); // never a website sign-up: never listed
    const gone = await add(401);
    await eraseWaitlistPerson(
      {
        db: t.db,
        clock: t.clock,
        fieldKeys: t.config.FIELD_ENCRYPTION_KEYS,
        lookupKey: t.config.LOOKUP_HMAC_KEY,
      },
      'admin:test',
      gone,
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cron(ct('2027-02-16', '08:00:00'))).toEqual(['2027-02-15']);
    const text = summaries()[0]!.email.text;
    expect(summaries()[0]!.email.subject).toBe('Waitlist sign-ups on February 15, 2027: 302');
    expect(text).toContain('1. bulk.0@example.com: 10:00 AM, from /join, signed up again');
    expect(text).toContain('2. (address unreadable): 10:00 AM, from /join');
    expect(text).toContain('300. bulk.299@example.com');
    expect(text).not.toContain('301.');
    expect(text).toContain('…and 2 more, not listed here.');
    expect(text).not.toMatch(/bulk\.400@|bulk\.401@/);
    expect(errors.mock.calls.map((c) => String(c[0]))).toContainEqual(
      expect.stringContaining('could not be decrypted'),
    );
    expect(JSON.stringify(errors.mock.calls)).not.toMatch(/@example\.com/);
  });

  it('daily mode without a recipient queues nothing; a bad date is skipped', async () => {
    await app({ WAITLIST_NOTICE_MODE: 'daily' });
    await signUp('nobody.told@example.com', ct('2027-02-15', '10:00:00'));
    await run();
    expect(await cron(ct('2027-02-16', '08:00:00'))).toEqual([]);
    await t.pg.close();
    await app({ WAITLIST_NOTICE_TO: TO, WAITLIST_NOTICE_MODE: 'daily' });
    await t.db
      .insert(outbox)
      .values({ type: 'email.waitlist_summary', payload: { date: '2027-02-30' } });
    await run();
    expect((await job('email.waitlist_summary'))?.lastError).toBe('skipped:bad_payload');
  });
});

describe('job types', () => {
  it('the worker only takes email jobs (never the email-tool or entries jobs)', async () => {
    await app();
    await t.db.insert(outbox).values([
      { type: 'emailtool.add', payload: {}, dedupeKey: 'emailtool.add:test' },
      { type: 'entries.recompute', payload: {}, dedupeKey: 'entries:test' },
    ]);
    expect(await run()).toMatchObject({ sent: 0, skipped: 0 });
    const untouched = await t.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.dedupeKey, 'emailtool.add:test'), isNull(outbox.doneAt)));
    expect(untouched).toHaveLength(1);
  });
});

/** Review of 86c180d (M3.2): the cases it asked to cover. */
describe('email worker: edge cases from the review', () => {
  it('two runs at once send each email once', async () => {
    await app();
    await checkout();
    await checkout();
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.sent + b.sent).toBe(2);
    expect(t.mailer.ofTemplate('receipt')).toHaveLength(2);
    expect(new Set(t.mailer.ofTemplate('receipt').map((m) => m.to)).size).toBe(2);
  });

  it('a job another worker took meanwhile is not sent by this one', async () => {
    await app();
    await checkout();
    await checkout();
    const realSend = t.mailer.send.bind(t.mailer);
    let first = true;
    vi.spyOn(t.mailer, 'send').mockImplementation(async (to, email) => {
      if (first) {
        first = false;
        // While the first receipt is sent, another worker claims the OTHER one.
        const [inFlight] = await t.db
          .select({ id: payments.id })
          .from(payments)
          .innerJoin(memberships, eq(memberships.id, payments.membershipId))
          .innerJoin(members, eq(members.id, memberships.memberId))
          .where(eq(members.email, to));
        await t.db
          .update(outbox)
          .set({ nextAttemptAt: sql`now() + interval '1 hour'` })
          .where(
            and(
              eq(outbox.type, 'email.receipt'),
              isNull(outbox.doneAt),
              ne(outbox.dedupeKey, `email.receipt:${inFlight!.id}`),
            ),
          );
      }
      return realSend(to, email);
    });
    const summary = await run();
    expect(summary.sent).toBe(1);
    const pending = await t.db
      .select()
      .from(outbox)
      .where(and(eq(outbox.type, 'email.receipt'), isNull(outbox.doneAt)));
    expect(pending).toHaveLength(1); // left to the worker that holds it
  });

  it('retries span about a day and a half; a setup problem ALERTs on its first failure', async () => {
    const total = Array.from({ length: MAX_EMAIL_ATTEMPTS - 1 }, (_, i) =>
      retryDelaySeconds(i + 1),
    ).reduce((a, b) => a + b, 0);
    expect(total / 3600).toBeGreaterThan(30);
    expect(total / 3600).toBeLessThan(48);

    await app();
    await checkout();
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
      errors.push(String(line));
    });
    t.mailer.failNext.push(new EmailSendError(false, 'postmark_401_10', 'bad token', true));
    expect(await run()).toMatchObject({ retry: 1 });
    expect(errors.join('\n')).toContain('email setup problem');
    expect(errors.join('\n')).not.toContain('given up');
  });

  it('no receipt for a payment refunded before the email went out', async () => {
    await app();
    const a = await checkout();
    const [p] = await t.db
      .select()
      .from(payments)
      .innerJoin(memberships, eq(memberships.id, payments.membershipId))
      .where(eq(memberships.id, a.membershipId));
    await recordRefund(
      { db: t.db, clock: t.clock },
      {
        chargeTransId: p!.payments.anetTransactionId!,
        refundTransId: `F${seq}`,
        amountCents: p!.payments.amountCents,
        at: t.clock.now(),
      },
    );
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await job('email.receipt'))?.lastError).toBe('skipped:reversed');
  });

  it('the reminder states what the renewal charges: the kept price, or the new plan price', async () => {
    await app({ BILLING_RUN_ENABLED: 'true' });
    const a = await checkout(); // kept an older price
    const b = await checkout(); // a change to Ambassador is waiting
    await run();
    await t.db
      .update(memberships)
      .set({ priceCents: 2000 })
      .where(eq(memberships.id, a.membershipId));
    await requestPlanChange({ db: t.db, clock: t.clock, downgradesAllowed: true }, b.membershipId, {
      tierCode: 'ambassador',
      billingPeriod: 'monthly',
    });
    expect(await queueRenewalReminders(t.db, ct('2027-05-05', '12:00:00'))).toBe(2);
    t.clock.set(ct('2027-05-05', '12:05:00'));
    await run();
    const reminders = t.mailer.ofTemplate('renewal_reminder');
    const to = (email: string) => reminders.find((r) => r.to === email)!.email.text;
    expect(to(a.email)).toContain('Patron (monthly) membership renews');
    expect(to(a.email)).toContain('we will charge $20.00');
    expect(to(b.email)).toContain('Ambassador (monthly) membership renews');
    expect(to(b.email)).toContain('we will charge $50.00');
  });

  it('cancelling while a payment is past due sends no "active through" email', async () => {
    await app();
    const a = await checkout();
    await run();
    await turnRenewalOff({ db: t.db, clock: t.clock }, a.membershipId);
    await t.db
      .update(memberships)
      .set({ status: 'past_due', pastDueDate: '2027-05-10' })
      .where(eq(memberships.id, a.membershipId));
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await job('email.cancellation'))?.lastError).toBe('skipped:not_active');
  });

  it('the same plan change asked twice (undone in between) sends one email', async () => {
    await app();
    const a = await checkout();
    await run();
    const deps = { db: t.db, clock: t.clock, downgradesAllowed: true };
    const plan = { tierCode: 'ambassador', billingPeriod: 'monthly' as const };
    await requestPlanChange(deps, a.membershipId, plan);
    await cancelPlanChange(deps, a.membershipId);
    t.clock.set(ct('2027-04-10', '12:30:00'));
    await requestPlanChange(deps, a.membershipId, plan);
    const jobs = await t.db.select().from(outbox).where(eq(outbox.type, 'email.plan_changed'));
    expect(jobs).toHaveLength(1);
  });

  it('a change undone and skipped by the worker, then asked again, still gets its one email', async () => {
    await app();
    const a = await checkout();
    await run();
    const deps = { db: t.db, clock: t.clock, downgradesAllowed: true };
    const plan = { tierCode: 'ambassador', billingPeriod: 'monthly' as const };
    await requestPlanChange(deps, a.membershipId, plan);
    await cancelPlanChange(deps, a.membershipId);
    await run();
    expect((await job('email.plan_changed'))?.lastError).toBe('skipped:change_undone');
    // Asked again (staging, 2026-11-01: no email at all before this fix).
    t.clock.set(ct('2027-04-10', '12:30:00'));
    await requestPlanChange(deps, a.membershipId, plan);
    await run();
    expect(t.mailer.ofTemplate('plan_changed')).toHaveLength(1);
    // Once it went out, undoing and redoing the same change sends no more.
    await cancelPlanChange(deps, a.membershipId);
    await requestPlanChange(deps, a.membershipId, plan);
    await run();
    expect(t.mailer.ofTemplate('plan_changed')).toHaveLength(1);
    const jobs = await t.db.select().from(outbox).where(eq(outbox.type, 'email.plan_changed'));
    expect(jobs).toHaveLength(1);
  });

  it('a VIP confirmation still queued after the end is not sent', async () => {
    await app();
    const a = await checkout();
    await run();
    const [q2] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
    await t.db.insert(outbox).values({
      type: 'email.vip_confirmed',
      payload: { memberId: a.memberId, sweepstakesId: q2!.id },
      dedupeKey: 'email.vip_confirmed:test',
    });
    t.clock.set(ct('2027-07-02', '12:00:00'));
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await job('email.vip_confirmed'))?.lastError).toBe('skipped:after_the_end');
  });

  it('a reset email that fails: the same 202 for anyone, the link cancelled, the password still works', async () => {
    await app();
    const a = await checkout();
    // Set a password from the checkout's link first.
    const link = t.mailer.lastPasswordLink()!;
    const token = new URLSearchParams(new URL(link.url).hash.slice(1)).get('token')!;
    const password = 'correct horse battery staple 42';
    expect(
      (await postJson(t.app, '/v1/auth/password/reset', { token, password }, fresh())).status,
    ).toBe(200);

    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    t.mailer.failNext.push(new EmailSendError(false, 'postmark_unreachable', 'down'));
    const member = await postJson(t.app, '/v1/auth/password/forgot', { email: a.email }, fresh());
    const stranger = await postJson(
      t.app,
      '/v1/auth/password/forgot',
      { email: 'nobody.here@example.com' },
      fresh(),
    );
    expect([member.status, stranger.status]).toEqual([202, 202]);
    const open = await t.db
      .select()
      .from(authTokens)
      .where(and(eq(authTokens.memberId, a.memberId), isNull(authTokens.consumedAt)));
    expect(open).toEqual([]);
    const login = await postJson(t.app, '/v1/auth/login', { email: a.email, password }, fresh());
    expect(login.status).toBe(200);
  });

  it('waitlist notices pause after 30 in an hour (a bot cannot flood the inbox)', async () => {
    await app({ WAITLIST_NOTICE_TO: 'notices@example.com' });
    await t.db
      .insert(emailLog)
      .values(Array.from({ length: 30 }, () => ({ template: 'waitlist_notice', status: 'sent' })));
    const res = await postJson(
      t.app,
      '/v1/waitlist',
      { email: 'one.more@example.com', sourcePage: '/join', vfg_hp: '' },
      fresh(),
    );
    expect(res.status).toBe(202);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await run()).toMatchObject({ sent: 0, skipped: 1 });
    expect((await job('email.waitlist_notice'))?.lastError).toBe('skipped:too_many_this_hour');
  });

  it('email_log never claims a send that only went to the staging mailbox or the log', async () => {
    await app();
    await checkout();
    const mailbox = new StagingMailbox(t.db, t.clock);
    const deps = { ...emailDepsFrom(t), mailer: mailbox };
    expect(await processEmailJobs(deps)).toMatchObject({ sent: 1 });
    expect(await logs()).toEqual([
      expect.objectContaining({ template: 'receipt', status: 'captured' }),
    ]);
  });
});
