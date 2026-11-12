/**
 * The email worker (M3.2, REQ-MAIL-1…7, D66). Checkout, billing, account actions, the ledger and
 * the waitlist queue `email.*` jobs in `app.outbox` (each with a dedupe key, so an email is
 * queued once). This sends them: it reads the current records, renders the template and sends
 * through the Mailer, writes `email_log`, and retries a failed send with backoff. A job whose
 * reason is gone (renewal back on before the email, the missed payment already fixed, a plan
 * change undone) is skipped, never sent late. Nothing here charges or changes billing.
 */
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { sitePage, type AppConfig } from '../../config/env.js';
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
  renderWaitlistSummary,
} from '../../integrations/mail/templates.js';
import { FieldCipher } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import { formatUsd } from '../../lib/money.js';
import {
  addDays,
  ctDate,
  ctDayInterval,
  ctToInstant,
  isValidDate,
  type Clock,
} from '../../lib/time.js';
import { buildAlertDigest } from '../alerts/index.js';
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
  'email.waitlist_summary',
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

/**
 * Tries before a job is given up (with an ALERT). With the backoff (2, 4, 8 … minutes, at most
 * 6 hours apart) that is about a day and a half, so a fixed token or a verified sender domain
 * still delivers the emails queued meanwhile.
 */
export const MAX_EMAIL_ATTEMPTS = 14;
/** How long a claimed job is ours. A job takes seconds (Postmark times out at 15 s). */
const CLAIM_SECONDS = 120;
/** Waitlist notices to the client per hour: a bot can't flood the inbox (one email per sign-up). */
const WAITLIST_NOTICES_PER_HOUR = 30;
/** The daily summary goes out from this CT time, for earlier days (D87). */
export const WAITLIST_SUMMARY_FROM = '07:00:00';
/** A day the cron missed is still summarized on one of the next mornings (review L1). */
export const WAITLIST_SUMMARY_CATCH_UP_DAYS = 3;
/** Sign-ups listed by name in one summary; the rest are counted. */
const WAITLIST_SUMMARY_MAX_LINES = 300;

/**
 * Website sign-ups of one CT day that got no email of their own because daily mode was on
 * (their notice job ended `skipped:mode_daily`). Only these go in a summary: a sign-up already
 * notified on its own is never repeated, and none that daily mode held back is lost when the
 * mode changes (review L2).
 */
function heldBackSignUps(day: string) {
  const { start, end } = ctDayInterval(day);
  return and(
    inArray(waitlistEvents.type, ['subscribe', 'resubscribe']),
    eq(waitlistEvents.source, 'website'),
    sql`${waitlistEvents.occurredAt} >= ${start.toISOString()}::timestamptz`,
    sql`${waitlistEvents.occurredAt} < ${end.toISOString()}::timestamptz`,
    sql`exists (select 1 from app.outbox o
      where o.dedupe_key = 'email.waitlist_notice:' || ${waitlistEvents.id}::text
        and o.last_error = 'skipped:mode_daily')`,
  );
}

/**
 * D87: from 07:00 CT, queues one summary per earlier CT day (the last few, for a missed
 * morning) that has sign-ups held back by daily mode; once per day (dedupe key per date).
 * Runs in `each` mode too, so sign-ups held back before a switch still get their summary;
 * never in `off` mode or without a recipient. Called by the email cron every 5 minutes.
 * Returns the dates queued by this call.
 */
export async function queueWaitlistSummary(
  db: Db,
  config: AppConfig,
  now: Date,
): Promise<string[]> {
  if (config.WAITLIST_NOTICE_MODE === 'off' || !config.WAITLIST_NOTICE_TO) return [];
  const today = ctDate(now);
  if (now < ctToInstant(today, WAITLIST_SUMMARY_FROM)) return [];
  const queued: string[] = [];
  for (let back = WAITLIST_SUMMARY_CATCH_UP_DAYS; back >= 1; back -= 1) {
    const day = addDays(today, -back);
    const [held] = await db
      .select({ id: waitlistEvents.id })
      .from(waitlistEvents)
      .where(heldBackSignUps(day))
      .limit(1);
    if (!held) continue;
    const added = await db
      .insert(outbox)
      .values({
        type: 'email.waitlist_summary',
        payload: { date: day },
        dedupeKey: `email.waitlist_summary:${day}`,
      })
      .onConflictDoNothing()
      .returning({ id: outbox.id });
    if (added.length > 0) queued.push(day);
  }
  return queued;
}

/** The wait before try `attempts + 1`, in seconds. */
export function retryDelaySeconds(attempts: number): number {
  return Math.min(120 * 2 ** (attempts - 1), 6 * 3600);
}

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
  return sitePage(config, 'account');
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
    // An erased member (privacy request, M4.3) gets nothing, even what was queued before.
    .where(and(eq(members.id, memberId), isNull(members.erasedAt)));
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
      // Refunded or charged back (not reversed) before the email went out: no receipt.
      const [reversal] = await db
        .select({ id: payments.id })
        .from(payments)
        .where(
          and(
            eq(payments.refersToPaymentId, p.id),
            inArray(payments.kind, ['refund', 'chargeback']),
            isNull(payments.reversedAt),
          ),
        )
        .limit(1);
      if (reversal) return { kind: 'skip', reason: 'reversed' };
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
      // Still past due for THIS due date (fixed meanwhile, or a later failure has its own email).
      if (!ms || ms.status !== 'past_due' || ms.pastDueDate !== dueDate) {
        return { kind: 'skip', reason: 'resolved' };
      }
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
      // No charge, no reminder: renewal charges switched off since it was queued.
      if (!config.BILLING_RUN_ENABLED) return { kind: 'skip', reason: 'billing_off' };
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
      // The amount the renewal will charge (renewals.ts): a member keeps their own price; a
      // waiting plan change (A11) takes the new plan's current price.
      const code = ms.pendingTierCode ?? ms.tierCode;
      const period = ms.pendingBillingPeriod ?? ms.billingPeriod;
      const samePlan = code === ms.tierCode && period === ms.billingPeriod;
      const amountCents = samePlan ? ms.priceCents : await planPrice(db, code, period);
      return {
        kind: 'send',
        to: m.email,
        memberId: m.id,
        email: renderRenewalReminder({
          firstName: m.firstName,
          planName: await tierName(db, code),
          period,
          amount: formatUsd(amountCents),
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
      // Only a running membership: past due (the failed-payment email already explains it, and
      // the payment can still be fixed) or already ended gets no "active through" date.
      if (ms.status !== 'active' || ms.currentPeriodEndAt <= now) {
        return { kind: 'skip', reason: 'not_active' };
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
          accountUrl: sitePage(deps.config, 'dashboard'),
        }),
      };
    }

    case 'email.waitlist_notice': {
      const to = config.WAITLIST_NOTICE_TO;
      if (!to) return { kind: 'skip', reason: 'no_recipient' };
      // D87: daily = in the next morning's summary (this skip reason marks it); off = no email.
      if (config.WAITLIST_NOTICE_MODE !== 'each') {
        return { kind: 'skip', reason: `mode_${config.WAITLIST_NOTICE_MODE}` };
      }
      const [recent] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(emailLog)
        .where(
          and(
            eq(emailLog.template, 'waitlist_notice'),
            sql`${emailLog.createdAt} > now() - interval '1 hour'`,
          ),
        );
      if ((recent?.n ?? 0) >= WAITLIST_NOTICES_PER_HOUR) {
        log.warn('Waitlist notices paused: too many sign-ups this hour');
        return { kind: 'skip', reason: 'too_many_this_hour' };
      }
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

    case 'email.waitlist_summary': {
      const to = config.WAITLIST_NOTICE_TO;
      if (!to) return { kind: 'skip', reason: 'no_recipient' };
      // `off` = no notices at all. In `each` a queued summary still goes: its sign-ups were held
      // back by daily mode and got no email of their own (review L2).
      if (config.WAITLIST_NOTICE_MODE === 'off') return { kind: 'skip', reason: 'mode_off' };
      const day = str(payload.date);
      if (!day || !isValidDate(day)) return { kind: 'skip', reason: 'bad_payload' };
      // A sign-up deleted on a privacy request since is gone from these tables: not listed.
      const where = heldBackSignUps(day);
      const rows = await db
        .select({
          emailEnc: waitlistSubscribers.emailEnc,
          occurredAt: waitlistEvents.occurredAt,
          sourcePage: waitlistEvents.sourcePage,
          type: waitlistEvents.type,
        })
        .from(waitlistEvents)
        .innerJoin(waitlistSubscribers, eq(waitlistSubscribers.id, waitlistEvents.subscriberId))
        .where(where)
        .orderBy(waitlistEvents.occurredAt, waitlistEvents.id)
        .limit(WAITLIST_SUMMARY_MAX_LINES);
      if (rows.length === 0) return { kind: 'skip', reason: 'no_signups' };
      const [count] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(waitlistEvents)
        .innerJoin(waitlistSubscribers, eq(waitlistSubscribers.id, waitlistEvents.subscriberId))
        .where(where);
      const cipher = new FieldCipher(config.FIELD_ENCRYPTION_KEYS);
      const clock = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Chicago',
        hour: 'numeric',
        minute: '2-digit',
      });
      let unreadable = 0;
      const lines = rows.map((r, i) => {
        let email = '(address unreadable)';
        try {
          email = cipher.decrypt(r.emailEnc, 'waitlist_subscribers.email');
        } catch {
          // One bad row must not hold back the whole day (review L3).
          unreadable += 1;
        }
        const again = r.type === 'resubscribe' ? ', signed up again' : '';
        const page = r.sourcePage ? `, from ${r.sourcePage}` : '';
        return `${i + 1}. ${email}: ${clock.format(r.occurredAt)}${page}${again}`;
      });
      if (unreadable > 0) {
        log.error('ALERT: waitlist addresses could not be decrypted for the daily summary', {
          day,
          unreadable,
        });
      }
      const [total] = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(waitlistSubscribers)
        .where(eq(waitlistSubscribers.status, 'subscribed'));
      return {
        kind: 'send',
        to,
        memberId: null,
        email: renderWaitlistSummary({
          day: longDate(day),
          lines,
          more: Math.max(0, (count?.n ?? rows.length) - rows.length),
          total: total?.n ?? 0,
        }),
      };
    }

    case 'email.alert_digest': {
      // Q20: the alerts marked with the job's time, so a retry sends the same alerts.
      const queuedAt = new Date(typeof payload.queuedAt === 'string' ? payload.queuedAt : NaN);
      const digest = await buildAlertDigest(db, config, queuedAt);
      if (!digest) return { kind: 'skip', reason: 'no_alerts_or_recipient' };
      return { kind: 'send', to: digest.to, memberId: null, email: digest.email };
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
  /** Our claim: the lease time we set, compared at full precision (like the entry jobs). */
  armed: string;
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
      returning o.id, o.type, o.payload, o.attempts, o.next_attempt_at::text as armed`),
  );
}

/**
 * Renews our claim right before the job is worked, so a long batch never works a job whose
 * claim ran out (another worker may have it now). Null = it isn't ours any more.
 */
async function renew(db: Db, job: ClaimedEmailJob): Promise<string | null> {
  const [row] = rowsOf<{ armed: string }>(
    await db.execute(sql`
      update app.outbox
      set next_attempt_at = now() + make_interval(secs => ${CLAIM_SECONDS})
      where id = ${job.id} and done_at is null and next_attempt_at = ${job.armed}::timestamptz
      returning next_attempt_at::text as armed`),
  );
  return row?.armed ?? null;
}

/** Updates the job only while the claim is still ours. */
const ours = (id: string, armed: string) =>
  and(eq(outbox.id, id), sql`${outbox.nextAttemptAt} = ${armed}::timestamptz`);

const done = (db: Db, id: string, armed: string, attempts: number, note: string | null) =>
  db
    .update(outbox)
    .set({ doneAt: sql`now()`, attempts, lastError: note })
    .where(ours(id, armed));

export interface EmailRunSummary {
  sent: number;
  skipped: number;
  retry: number;
  failed: number;
  remaining: boolean;
}

/**
 * Sends the due email jobs until none are left or the time budget is used (checked before every
 * job). An email is sent at most once by this code: the claim is renewed before each job, and
 * once `send` returned it is never sent again, even if recording it fails. Known limit: a crash
 * right after Postmark accepted an email (before it is recorded) sends it again on the next try;
 * Postmark has no idempotency key.
 */
export async function processEmailJobs(
  deps: EmailDeps,
  options: { budgetMs?: number; batch?: number } = {},
): Promise<EmailRunSummary> {
  const started = Date.now();
  const budget = options.budgetMs ?? 40_000;
  const summary: EmailRunSummary = { sent: 0, skipped: 0, retry: 0, failed: 0, remaining: false };
  const overBudget = () => Date.now() - started > budget;

  for (;;) {
    if (overBudget()) {
      summary.remaining = true;
      return summary;
    }
    const jobs = await claim(deps.db, options.batch ?? 5);
    if (jobs.length === 0) return summary;

    for (const job of jobs) {
      // Unworked jobs simply wait for their claim to run out (2 minutes) and are taken again.
      if (overBudget()) {
        summary.remaining = true;
        return summary;
      }
      const armed = await renew(deps.db, job);
      if (!armed) continue; // another worker has it
      const attempts = job.attempts + 1;
      let sent = false;
      try {
        const built = await build(deps, job.type, job.payload ?? {});
        if (built.kind === 'skip') {
          await done(deps.db, job.id, armed, attempts, `skipped:${built.reason}`);
          summary.skipped += 1;
          continue;
        }
        let entry: typeof emailLog.$inferInsert;
        if (built.kind === 'sent_elsewhere') {
          sent = true;
          entry = { memberId: built.memberId, template: built.template, status: 'sent' };
        } else {
          const result = await deps.mailer.send(built.to, built.email);
          sent = true;
          entry = {
            memberId: built.memberId,
            template: built.email.template,
            postmarkMessageId: result.messageId,
            status: result.delivery,
          };
        }
        await deps.db.insert(emailLog).values({ ...entry, sentAt: deps.clock.now() });
        await done(deps.db, job.id, armed, attempts, null);
        summary.sent += 1;
      } catch (error) {
        const code =
          error instanceof EmailSendError
            ? error.code
            : error instanceof Error
              ? error.name
              : 'error';
        if (sent) {
          // Out already: never send it twice. Close the job as well as we can.
          log.error('ALERT: email sent but not recorded', { jobId: job.id, type: job.type, code });
          await done(deps.db, job.id, armed, attempts, `sent_unrecorded:${code}`).catch(
            () => undefined,
          );
          summary.sent += 1;
          continue;
        }
        await failed(deps, job, armed, attempts, error, code, summary);
      }
    }
  }
}

async function failed(
  deps: EmailDeps,
  job: ClaimedEmailJob,
  armed: string,
  attempts: number,
  error: unknown,
  code: string,
  summary: EmailRunSummary,
): Promise<void> {
  const send = error instanceof EmailSendError ? error : null;
  // The alert email's own failures are logged, not raised as ALERTs: each would go into the
  // next alert email, which fails the same way, every hour (review of D92, L4).
  const prefix = job.type === 'email.alert_digest' ? 'Alert email: ' : 'ALERT: ';
  if (send?.config && attempts === 1) {
    // Our setup (token, sender domain, approval): every email fails until a person fixes it.
    log.error(`${prefix}email setup problem; emails wait and are retried`, {
      type: job.type,
      code,
    });
  }
  if (send?.permanent || attempts >= MAX_EMAIL_ATTEMPTS) {
    log.error(`${prefix}email given up`, { jobId: job.id, type: job.type, code, attempts });
    await deps.db.insert(emailLog).values({
      memberId: str(job.payload?.memberId),
      template: job.type.replace(/^email\./, ''),
      status: 'failed',
      error: code,
    });
    await done(deps.db, job.id, armed, attempts, `failed:${code}`);
    summary.failed += 1;
    return;
  }
  log.warn('Email not sent yet; retried later', { jobId: job.id, type: job.type, code });
  await deps.db
    .update(outbox)
    .set({
      attempts,
      lastError: code,
      nextAttemptAt: sql`now() + make_interval(secs => ${retryDelaySeconds(attempts)})`,
    })
    .where(ours(job.id, armed));
  summary.retry += 1;
}

/**
 * Queues the renewal reminders (REQ-MAIL-3, A14): 5 days before every charge, monthly and annual,
 * for memberships our backend renews. A missed day catches up (any due date in the next 5 days
 * without a reminder yet); the dedupe key makes each one once per due date. Run only while
 * renewal charges are on (no charge, no reminder).
 */
/**
 * Renewal reminders go out this many days before the charge (A14; Elena 2026-10-26, D69: 30 days
 * before annual charges). The plan that will be charged decides: a waiting change counts.
 */
export const REMINDER_DAYS = { monthly: 5, annual: 30 } as const;

export async function queueRenewalReminders(
  db: Db,
  now: Date,
  days: { monthly: number; annual: number } = REMINDER_DAYS,
): Promise<number> {
  const today = ctDate(now);
  const untilMonthly = addDays(today, days.monthly);
  const untilAnnual = addDays(today, days.annual);
  const due = await db
    .select({ id: memberships.id, nextBillingDate: memberships.nextBillingDate })
    .from(memberships)
    .where(
      and(
        eq(memberships.status, 'active'),
        eq(memberships.billingOwner, 'backend'),
        eq(memberships.cancelAtPeriodEnd, false),
        sql`${memberships.nextBillingDate} > ${today}::date`,
        sql`${memberships.nextBillingDate} <= (case coalesce(${memberships.pendingBillingPeriod}, ${memberships.billingPeriod})
          when 'annual' then ${untilAnnual}::date else ${untilMonthly}::date end)`,
        sql`not exists (
          select 1 from app.outbox o
          where o.dedupe_key = 'email.renewal_reminder:' || ${memberships.id} || ':' || ${memberships.nextBillingDate}
        )`,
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
