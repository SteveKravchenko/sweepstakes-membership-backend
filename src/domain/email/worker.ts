/**
 * The email worker (M3.2, REQ-MAIL-1…7, D66). Checkout, billing, account actions, the ledger and
 * the waitlist queue `email.*` jobs in `app.outbox` (each with a dedupe key, so an email is
 * queued once). This sends them: it reads the current records, renders the template and sends
 * through the Mailer, writes `email_log`, and retries a failed send with backoff. A job whose
 * reason is gone (renewal back on before the email, the missed payment already fixed, a plan
 * change undone) is skipped, never sent late. Nothing here charges or changes billing.
 */
import { and, desc, eq, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { findTier } from '../../db/queries/catalog.js';
import {
  emailLog,
  members,
  memberships,
  outbox,
  payments,
  renewalAttempts,
  sweepstakes,
  tiers,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { EmailSendError, type Mailer, type RenderedEmail } from '../../integrations/mail/index.js';
import {
  renderCancellation,
  renderCardUpdated,
  renderPaymentFailed,
  renderPlanChanged,
  renderReceipt,
  renderRenewalReminder,
  renderVipConfirmed,
  renderWaitlistNotice,
} from '../../integrations/mail/templates.js';
import { FieldCipher } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import { formatUsd } from '../../lib/money.js';
import { addDays, ctDate, type Clock } from '../../lib/time.js';
import { fixDeadline, loadBillingPolicy } from '../billing/renewals.js';
import { planVariant } from '../plans/index.js';
import { rowsOf } from '../security/rate-limit.js';

export const EMAIL_JOB_TYPES = [
  'email.welcome',
  'email.receipt',
  'email.payment_failed',
  'email.renewal_reminder',
  'email.cancellation',
  'email.card_updated',
  'email.plan_changed',
  'email.vip_confirmed',
  'email.waitlist_notice',
] as const;

export interface EmailDeps {
  db: Db;
  clock: Clock;
  config: AppConfig;
  mailer: Mailer;
  /**
   * The welcome email = the set-password link (D40): issues a fresh link and sends it, unless
   * the member already has a password or an open link (then false). Injected by the route layer.
   */
  sendWelcome: (memberId: string, now: Date) => Promise<boolean>;
}

/** Tries before a job is given up (with an ALERT): about a day and a half with the backoff. */
export const MAX_EMAIL_ATTEMPTS = 10;
const CLAIM_SECONDS = 120;

type Built =
  | { kind: 'send'; to: string; memberId: string | null; email: RenderedEmail }
  | { kind: 'skip'; reason: string }
  | { kind: 'sent_elsewhere'; memberId: string; template: RenderedEmail['template'] };

type Payload = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** 'YYYY-MM-DD' → 'June 30, 2027'. */
export function longDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(y!, m! - 1, d)));
}

/** The last CT day before an exclusive end instant. */
const lastDayBefore = (end: Date): string => ctDate(new Date(end.getTime() - 1));

function accountUrl(config: AppConfig): string {
  return new URL('/account', config.SITE_URL ?? config.ALLOWED_ORIGINS[0]!).toString();
}

async function memberOf(db: Db, memberId: string) {
  const [m] = await db
    .select({
      id: members.id,
      email: members.email,
      firstName: members.firstName,
      cardBrand: members.cardBrand,
      cardLast4: members.cardLast4,
    })
    .from(members)
    .where(eq(members.id, memberId));
  return m ?? null;
}

async function membershipOf(db: Db, membershipId: string) {
  const [m] = await db.select().from(memberships).where(eq(memberships.id, membershipId));
  return m ?? null;
}

async function tierName(db: Db, code: string): Promise<string> {
  const [t] = await db.select({ name: tiers.name }).from(tiers).where(eq(tiers.code, code));
  return t?.name ?? code;
}

/** The price of a plan from the database (prices are never in code, REQ-PLAN-3). */
async function planPrice(db: Db, code: string, period: 'monthly' | 'annual'): Promise<number> {
  const tier = await findTier(db, code);
  if (!tier) throw new Error(`Unknown tier ${code}`);
  return planVariant(tier, period).priceCents;
}

/** Builds one queued email from the current records (or says why it is skipped). */
async function build(deps: EmailDeps, type: string, payload: Payload): Promise<Built> {
  const { db, config } = deps;
  const now = deps.clock.now();
  const account = accountUrl(config);

  switch (type) {
    case 'email.welcome': {
      const memberId = str(payload.memberId);
      if (!memberId) return { kind: 'skip', reason: 'bad_payload' };
      const sent = await deps.sendWelcome(memberId, now);
      return sent
        ? { kind: 'sent_elsewhere', memberId, template: 'password_set' }
        : { kind: 'skip', reason: 'password_set_or_link_open' };
    }

    case 'email.receipt': {
      let paymentId = str(payload.paymentId);
      const attemptId = str(payload.attemptId);
      if (!paymentId && attemptId) {
        const [a] = await db
          .select({ paymentId: renewalAttempts.paymentId })
          .from(renewalAttempts)
          .where(eq(renewalAttempts.id, attemptId));
        paymentId = a?.paymentId ?? null;
      }
      if (!paymentId) return { kind: 'skip', reason: 'no_payment' };
      const [p] = await db.select().from(payments).where(eq(payments.id, paymentId));
      if (!p || p.voidedAt || (p.status !== 'captured' && p.status !== 'settled')) {
        return { kind: 'skip', reason: 'not_paid' };
      }
      const ms = await membershipOf(db, p.membershipId);
      const m = ms && (await memberOf(db, ms.memberId));
      if (!ms || !m) return { kind: 'skip', reason: 'no_member' };
      const kind = p.kind === 'initial' ? 'first' : p.kind === 'recovery' ? 'fix' : 'renewal';
      const live = ms.status === 'active' && !ms.cancelAtPeriodEnd && ms.nextBillingDate;
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderReceipt({
          firstName: m.firstName,
          kind,
          planName: await tierName(db, p.tierCode ?? ms.tierCode),
          period: p.billingPeriod ?? ms.billingPeriod,
          amount: formatUsd(p.amountCents),
          paidOn: longDate(ctDate(p.approvedAt ?? p.createdAt)),
          card: m.cardLast4 ? { brand: m.cardBrand, last4: m.cardLast4 } : null,
          nextBillingDate: live ? longDate(ms.nextBillingDate!) : null,
          accountUrl: account,
        }),
      };
    }

    case 'email.payment_failed': {
      const membershipId = str(payload.membershipId);
      const dueDate = str(payload.dueDate);
      if (!membershipId || !dueDate) return { kind: 'skip', reason: 'bad_payload' };
      const ms = await membershipOf(db, membershipId);
      if (!ms || ms.status !== 'past_due') return { kind: 'skip', reason: 'resolved' };
      const m = await memberOf(db, ms.memberId);
      if (!m) return { kind: 'skip', reason: 'no_member' };
      const [failed] = await db
        .select({ amountCents: payments.amountCents, tierCode: payments.tierCode })
        .from(payments)
        .where(and(eq(payments.membershipId, ms.id), eq(payments.dueDate, dueDate)))
        .orderBy(desc(payments.createdAt))
        .limit(1);
      const deadline = await fixDeadline(db, ms.id, dueDate, await loadBillingPolicy(db, now));
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderPaymentFailed({
          firstName: m.firstName,
          planName: await tierName(db, failed?.tierCode ?? ms.tierCode),
          amount: formatUsd(failed?.amountCents ?? ms.priceCents),
          dueDate: longDate(dueDate),
          fixBy: longDate(lastDayBefore(deadline)),
          accountUrl: account,
        }),
      };
    }

    case 'email.renewal_reminder': {
      const membershipId = str(payload.membershipId);
      const dueDate = str(payload.dueDate);
      if (!membershipId || !dueDate) return { kind: 'skip', reason: 'bad_payload' };
      const ms = await membershipOf(db, membershipId);
      if (
        !ms ||
        ms.status !== 'active' ||
        ms.cancelAtPeriodEnd ||
        ms.billingOwner !== 'backend' ||
        ms.nextBillingDate !== dueDate ||
        dueDate <= ctDate(now)
      ) {
        return { kind: 'skip', reason: 'not_due' };
      }
      const m = await memberOf(db, ms.memberId);
      if (!m) return { kind: 'skip', reason: 'no_member' };
      // From the due date the waiting plan change applies (A11), at its own price.
      const code = ms.pendingTierCode ?? ms.tierCode;
      const period = ms.pendingBillingPeriod ?? ms.billingPeriod;
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderRenewalReminder({
          firstName: m.firstName,
          planName: await tierName(db, code),
          period,
          amount: formatUsd(await planPrice(db, code, period)),
          renewsOn: longDate(dueDate),
          accountUrl: account,
        }),
      };
    }

    case 'email.cancellation': {
      const membershipId = str(payload.membershipId);
      if (!membershipId) return { kind: 'skip', reason: 'bad_payload' };
      const ms = await membershipOf(db, membershipId);
      if (!ms?.cancelAtPeriodEnd || !ms.currentPeriodEndAt) {
        return { kind: 'skip', reason: 'renewal_back_on' };
      }
      const m = await memberOf(db, ms.memberId);
      if (!m) return { kind: 'skip', reason: 'no_member' };
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderCancellation({
          firstName: m.firstName,
          planName: await tierName(db, ms.tierCode),
          accessUntil: longDate(lastDayBefore(ms.currentPeriodEndAt)),
          accountUrl: account,
        }),
      };
    }

    case 'email.card_updated': {
      const memberId = str(payload.memberId);
      const m = memberId ? await memberOf(db, memberId) : null;
      if (!m?.cardLast4) return { kind: 'skip', reason: 'no_card' };
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderCardUpdated({
          firstName: m.firstName,
          brand: m.cardBrand,
          last4: m.cardLast4,
          accountUrl: account,
        }),
      };
    }

    case 'email.plan_changed': {
      const membershipId = str(payload.membershipId);
      const ms = membershipId ? await membershipOf(db, membershipId) : null;
      if (!ms || (!ms.pendingTierCode && !ms.pendingBillingPeriod) || !ms.nextBillingDate) {
        return { kind: 'skip', reason: 'change_undone' };
      }
      const m = await memberOf(db, ms.memberId);
      if (!m) return { kind: 'skip', reason: 'no_member' };
      const code = ms.pendingTierCode ?? ms.tierCode;
      const period = ms.pendingBillingPeriod ?? ms.billingPeriod;
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderPlanChanged({
          firstName: m.firstName,
          planName: await tierName(db, code),
          period,
          amount: formatUsd(await planPrice(db, code, period)),
          effectiveOn: longDate(ms.nextBillingDate),
          accountUrl: account,
        }),
      };
    }

    case 'email.vip_confirmed': {
      const memberId = str(payload.memberId);
      const sweepstakesId = str(payload.sweepstakesId);
      const m = memberId ? await memberOf(db, memberId) : null;
      const [s] = sweepstakesId
        ? await db.select().from(sweepstakes).where(eq(sweepstakes.id, sweepstakesId))
        : [];
      if (!m || !s) return { kind: 'skip', reason: 'bad_payload' };
      const end =
        s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;
      if (now >= end) return { kind: 'skip', reason: 'after_the_end' };
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderVipConfirmed({
          firstName: m.firstName,
          keepThrough: longDate(lastDayBefore(end)),
          accountUrl: new URL('/dashboard', account).toString(),
        }),
      };
    }

    case 'email.waitlist_notice': {
      const to = config.WAITLIST_NOTICE_TO;
      if (!to) return { kind: 'skip', reason: 'no_recipient' };
      const subscriberId = str(payload.subscriberId);
      const eventId = str(payload.eventId);
      const [sub] = subscriberId
        ? await db
            .select({ emailEnc: waitlistSubscribers.emailEnc })
            .from(waitlistSubscribers)
            .where(eq(waitlistSubscribers.id, subscriberId))
        : [];
      const [event] = eventId
        ? await db
            .select({
              occurredAt: waitlistEvents.occurredAt,
              sourcePage: waitlistEvents.sourcePage,
            })
            .from(waitlistEvents)
            .where(eq(waitlistEvents.id, eventId))
        : [];
      if (!sub || !event) return { kind: 'skip', reason: 'bad_payload' };
      const email = new FieldCipher(config.FIELD_ENCRYPTION_KEYS).decrypt(
        sub.emailEnc,
        'waitlist_subscribers.email',
      );
      const at = event.occurredAt;
      const time = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        hour: 'numeric',
        minute: '2-digit',
      }).format(at);
      return {
        kind: 'send',
        to,
        memberId: null,
        email: renderWaitlistNotice({
          email,
          signedUpAt: `${longDate(ctDate(at))} at ${time}`,
          sourcePage: event.sourcePage,
        }),
      };
    }

    default:
      return { kind: 'skip', reason: 'unknown_type' };
  }
}

interface ClaimedEmailJob {
  id: string;
  type: string;
  payload: Payload;
  attempts: number;
}

async function claim(db: Db, batch: number): Promise<ClaimedEmailJob[]> {
  return rowsOf<ClaimedEmailJob>(
    await db.execute(sql`
      update app.outbox o
      set next_attempt_at = now() + make_interval(secs => ${CLAIM_SECONDS})
      where o.id in (
        select id from app.outbox
        where type like 'email.%' and done_at is null and next_attempt_at <= now()
        order by next_attempt_at, id
        limit ${batch}
        for update skip locked
      )
      returning o.id, o.type, o.payload, o.attempts`),
  );
}

const done = (db: Db, id: string, attempts: number, note: string | null) =>
  db
    .update(outbox)
    .set({ doneAt: sql`now()`, attempts, lastError: note })
    .where(eq(outbox.id, id));

export interface EmailRunSummary {
  sent: number;
  skipped: number;
  retry: number;
  failed: number;
  remaining: boolean;
}

/** Sends the due email jobs until none are left or the time budget is used. */
export async function processEmailJobs(
  deps: EmailDeps,
  options: { budgetMs?: number; batch?: number } = {},
): Promise<EmailRunSummary> {
  const started = Date.now();
  const budget = options.budgetMs ?? 40_000;
  const summary: EmailRunSummary = { sent: 0, skipped: 0, retry: 0, failed: 0, remaining: false };

  for (;;) {
    if (Date.now() - started > budget) {
      summary.remaining = true;
      return summary;
    }
    const jobs = await claim(deps.db, options.batch ?? 20);
    if (jobs.length === 0) return summary;

    for (const job of jobs) {
      const attempts = job.attempts + 1;
      let built: Built;
      try {
        built = await build(deps, job.type, job.payload ?? {});
        if (built.kind === 'skip') {
          await done(deps.db, job.id, attempts, `skipped:${built.reason}`);
          summary.skipped += 1;
          continue;
        }
        const now = deps.clock.now();
        if (built.kind === 'sent_elsewhere') {
          await deps.db.insert(emailLog).values({
            memberId: built.memberId,
            template: built.template,
            status: 'sent',
            sentAt: now,
          });
        } else {
          const { messageId } = await deps.mailer.send(built.to, built.email);
          await deps.db.insert(emailLog).values({
            memberId: built.memberId,
            template: built.email.template,
            postmarkMessageId: messageId,
            status: 'sent',
            sentAt: now,
          });
        }
        await done(deps.db, job.id, attempts, null);
        summary.sent += 1;
      } catch (error) {
        const send = error instanceof EmailSendError ? error : null;
        const code = send?.code ?? (error instanceof Error ? error.name : 'error');
        const memberId = str(job.payload?.memberId);
        if (send?.permanent || attempts >= MAX_EMAIL_ATTEMPTS) {
          log.error('ALERT: email given up', { jobId: job.id, type: job.type, code, attempts });
          await deps.db.insert(emailLog).values({
            memberId,
            template: job.type.replace(/^email\./, ''),
            status: 'failed',
            error: code,
          });
          await done(deps.db, job.id, attempts, `failed:${code}`);
          summary.failed += 1;
        } else {
          log.warn('Email not sent yet; retried later', { jobId: job.id, type: job.type, code });
          // 1, 2, 4 … minutes, at most 6 hours apart.
          const waitSeconds = Math.min(60 * 2 ** (attempts - 1), 6 * 3600);
          await deps.db
            .update(outbox)
            .set({
              attempts,
              lastError: code,
              nextAttemptAt: sql`now() + make_interval(secs => ${waitSeconds})`,
            })
            .where(eq(outbox.id, job.id));
          summary.retry += 1;
        }
      }
    }
  }
}

/**
 * Queues the renewal reminders (REQ-MAIL-3, A14): 5 days before every charge, monthly and annual,
 * for memberships our backend renews. A missed day catches up (any due date in the next 5 days
 * without a reminder yet); the dedupe key makes each one once per due date. Run only while
 * renewal charges are on (no charge, no reminder).
 */
export async function queueRenewalReminders(db: Db, now: Date, daysBefore = 5): Promise<number> {
  const today = ctDate(now);
  const until = addDays(today, daysBefore);
  const due = await db
    .select({ id: memberships.id, nextBillingDate: memberships.nextBillingDate })
    .from(memberships)
    .where(
      and(
        eq(memberships.status, 'active'),
        eq(memberships.billingOwner, 'backend'),
        eq(memberships.cancelAtPeriodEnd, false),
        sql`${memberships.nextBillingDate} > ${today}::date`,
        sql`${memberships.nextBillingDate} <= ${until}::date`,
      ),
    );
  let queued = 0;
  for (const m of due) {
    const rows = await db
      .insert(outbox)
      .values({
        type: 'email.renewal_reminder',
        payload: { membershipId: m.id, dueDate: m.nextBillingDate },
        dedupeKey: `email.renewal_reminder:${m.id}:${m.nextBillingDate}`,
      })
      .onConflictDoNothing({ target: outbox.dedupeKey })
      .returning({ id: outbox.id });
    queued += rows.length;
  }
  return queued;
}
