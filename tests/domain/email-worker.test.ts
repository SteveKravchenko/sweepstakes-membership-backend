/**
 * The email worker (M3.2, REQ-MAIL-1…7, D66) on a real (in-memory) database with the memory
 * mailer: each queued email is sent once with the current facts, failures retry with backoff
 * and are given up with an ALERT, stale jobs are skipped, the welcome email is a fallback for
 * the set-password link, and the new triggers (renewal reminder, plan change, VIP) queue once.
 * Synthetic members only; nothing is ever sent for real.
 */
import { randomBytes } from 'node:crypto';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  authTokens,
  emailLog,
  members,
  memberships,
  outbox,
  payments,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { sendWelcomePasswordLink } from '../../src/domain/auth';
import {
  cancelPlanChange,
  requestPlanChange,
  turnRenewalOff,
  turnRenewalOn,
} from '../../src/domain/billing/lifecycle';
import {
  MAX_EMAIL_ATTEMPTS,
  processEmailJobs,
  queueRenewalReminders,
} from '../../src/domain/email/worker';
import {
  emailLookupHmac,
  markEntriesDirty,
  processEntryJobs,
} from '../../src/domain/entries/ledger';
import { EmailSendError } from '../../src/integrations/mail';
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
async function checkout(email = `buyer.${++seq}@example.com`) {
  const res = await postJson(
    t.app,
    '/v1/checkout',
    {
      tier: 'patron',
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

    const first = await run();
    expect(first).toMatchObject({ sent: 1, skipped: 1, retry: 0, failed: 0 });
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
  it('5 days before the charge, once; not while renewal is off; skipped if the date moved', async () => {
    await app();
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
