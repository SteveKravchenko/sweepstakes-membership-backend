/**
 * Authorize.Net webhooks (M2.3, 08 §10). A notification is verified (HMAC-SHA512 of the raw
 * body), stored once by its `notificationId` BEFORE we answer 200, then processed. Processing
 * never charges: it reads the transaction back from Authorize.Net and hands it to the code that
 * already owns that state (checkout, renewal tries, refunds), all of which are idempotent and
 * lease-protected. A fact that can't apply yet (a refund before its charge is recorded, a try
 * another worker holds) is retried with backoff by the hourly cron; order doesn't matter.
 * Proof of a charge that no record of ours holds is never dropped: it raises an ALERT, and a
 * renewal try wrongly ended `failed` is revived before anything can charge its due date again.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AppConfig } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { billingEvents, members, memberships, payments, renewalAttempts } from '../../db/schema.js';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client.js';
import type {
  PaymentGateway,
  TransactionDetails,
} from '../../integrations/authorizenet/gateway.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { resolveCheckoutWithTransaction, settleHeldCheckout } from '../checkout/service.js';
import { rowsOf } from '../security/rate-limit.js';
import { recordRefund, recordVoid } from './lifecycle.js';
import {
  correctApprovalTime,
  resolveHeldTry,
  trustedApprovalTime,
  resolveTryWithTransaction,
  reviveFailedTry,
  type BillingDeps,
} from './renewals.js';

/**
 * The notices the webhook must be registered for (runbook §2): payments, fraud review, refunds,
 * voids and the stored-card notices (D59). The nightly check flags a registration without one.
 */
export const WEBHOOK_EVENT_TYPES = [
  'net.authorize.payment.authcapture.created',
  'net.authorize.payment.fraud.held',
  'net.authorize.payment.fraud.approved',
  'net.authorize.payment.fraud.declined',
  'net.authorize.payment.refund.created',
  'net.authorize.payment.void.created',
  'net.authorize.customer.paymentProfile.updated',
  'net.authorize.customer.paymentProfile.deleted',
  'net.authorize.customer.deleted',
] as const;

// ---------------------------------------------------------------------------
// Signature and payload
// ---------------------------------------------------------------------------

const sha512 = (key: string | Buffer, body: Uint8Array) =>
  createHmac('sha512', key).update(body).digest('hex').toUpperCase();

function sameHex(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * `X-ANET-Signature: sha512=<HEX>` over the raw body bytes (08 §10). The prefix and the hex case
 * are tolerated. Whether Authorize.Net uses the Signature Key as text or hex-decoded is not
 * confirmed yet (08, open points): both are accepted until the sandbox shows which.
 */
export function verifyAnetSignature(
  rawBody: Uint8Array,
  header: string | undefined,
  signatureKey: string,
): boolean {
  if (!header) return false;
  const received = header
    .trim()
    .replace(/^sha512=/i, '')
    .toUpperCase();
  if (!/^[0-9A-F]{128}$/.test(received)) return false;
  if (sameHex(received, sha512(signatureKey, rawBody))) return true;
  return (
    /^([0-9a-fA-F]{2})+$/.test(signatureKey) &&
    sameHex(received, sha512(Buffer.from(signatureKey, 'hex'), rawBody))
  );
}

export const anetNotification = z.object({
  notificationId: z.string().min(1).max(100),
  eventType: z.string().min(1).max(200),
  eventDate: z.string().max(40).optional(),
  webhookId: z.string().max(100).optional(),
  payload: z.record(z.string(), z.unknown()),
});
export type AnetNotification = z.infer<typeof anetNotification>;

/** Stores a verified notification once. A repeat delivery is recognised, not stored again. */
export async function storeNotification(
  db: Db,
  notification: AnetNotification,
  receivedAt: Date,
): Promise<{ id: string; duplicate: boolean }> {
  const [row] = await db
    .insert(billingEvents)
    .values({
      source: 'webhook',
      externalId: notification.notificationId,
      eventType: notification.eventType,
      payload: notification,
      receivedAt,
    })
    .onConflictDoNothing({ target: [billingEvents.source, billingEvents.externalId] })
    .returning({ id: billingEvents.id });
  if (row) return { id: row.id, duplicate: false };
  const [existing] = await db
    .select({ id: billingEvents.id })
    .from(billingEvents)
    .where(
      and(
        eq(billingEvents.source, 'webhook'),
        eq(billingEvents.externalId, notification.notificationId),
      ),
    );
  return { id: existing!.id, duplicate: true };
}

/**
 * A correctly signed notification we can't read: kept (as text) with an ALERT and answered 200,
 * so Authorize.Net doesn't retry it for days and switch the webhook off.
 */
export async function storeUnreadable(
  db: Db,
  rawBody: Uint8Array,
  receivedAt: Date,
): Promise<void> {
  const text = Buffer.from(rawBody).toString('utf8').slice(0, 8000);
  await db
    .insert(billingEvents)
    .values({
      source: 'webhook',
      externalId: `unreadable:${createHash('sha256').update(rawBody).digest('hex')}`,
      eventType: 'unreadable',
      payload: { raw: text },
      receivedAt,
      processedAt: receivedAt,
      outcome: 'alert_unreadable',
    })
    .onConflictDoNothing({ target: [billingEvents.source, billingEvents.externalId] });
  log.error('ALERT: signed Authorize.Net notification could not be read; stored for review');
}

// ---------------------------------------------------------------------------
// Processing
// ---------------------------------------------------------------------------

export interface EventDeps {
  db: Db;
  clock: Clock;
  gateway: PaymentGateway;
  config: AppConfig;
  /** A held or lost checkout just became an active membership: send the set-password link. */
  onActivated: (memberId: string) => Promise<void>;
}

/** What a handler decided: done (with an audit word and maybe a member), or try again later. */
type Handled =
  { done: true; outcome: string; memberId?: string | null } | { done: false; reason: string };

const done = (outcome: string, memberId?: string | null): Handled => ({
  done: true,
  outcome,
  memberId,
});
const later = (reason: string): Handled => ({ done: false, reason });

/** After this many tries a notification is given up with an ALERT (about 2 days of backoff). */
const MAX_ATTEMPTS = 12;
const CLAIM_SECONDS = 120;
/** A charge with no record of ours may simply not be recorded yet: wait this many tries first. */
const UNTRACKED_PATIENCE = 3;

/** `eventDate` comes with and without a zone: read as UTC (08 §10). */
export function eventTime(notification: AnetNotification, fallback: Date): Date {
  const raw = notification.eventDate;
  if (!raw) return fallback;
  const parsed = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw) ? raw : `${raw}Z`);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim()
    ? value.trim()
    : typeof value === 'number'
      ? String(value)
      : null;

/** The member a membership belongs to (to recompute their entries right away). */
async function memberOf(db: Db, membershipId: string): Promise<string | null> {
  const [row] = await db
    .select({ memberId: memberships.memberId })
    .from(memberships)
    .where(eq(memberships.id, membershipId));
  return row?.memberId ?? null;
}

async function paymentByTransId(db: Db, transId: string) {
  const [row] = await db.select().from(payments).where(eq(payments.anetTransactionId, transId));
  return row ?? null;
}

const billingDeps = (deps: EventDeps): BillingDeps => ({
  db: deps.db,
  clock: deps.clock,
  gateway: deps.gateway,
});

const details = (deps: EventDeps, transId: string): Promise<TransactionDetails | null> =>
  deps.gateway.getTransactionDetails(transId).catch(() => null);

const moneyMoved = (d: TransactionDetails | null) =>
  d?.outcome === 'charged' || d?.outcome === 'held';

/**
 * A transaction no record of ours holds (an unknown or reused invoice, a finished attempt that
 * recorded another transaction): if it charged, never drop it silently (review of D51).
 */
async function untracked(
  deps: EventDeps,
  transId: string,
  why: string,
  attempts: number,
): Promise<Handled> {
  const found = await details(deps, transId);
  if (!found) return later('details_unavailable');
  if (!moneyMoved(found)) return done('ignored_not_charged');
  if (attempts < UNTRACKED_PATIENCE) return later('charge_not_recorded');
  log.error('ALERT: Authorize.Net charge that no record of ours holds; check for a double charge', {
    transId,
    why,
    status: found.status,
  });
  return done('alert_untracked_charge');
}

/** A charge was made (or we lost its answer): finish whatever of ours it belongs to. */
async function onCharge(deps: EventDeps, n: AnetNotification, attempts: number): Promise<Handled> {
  const transId = text(n.payload.id);
  if (!transId) return done('ignored_no_transaction');
  if (await paymentByTransId(deps.db, transId)) return done('known_payment');

  // Which payload field carries our refId isn't confirmed (08): fall back to the invoice.
  let reference = text(n.payload.merchantReferenceId) ?? text(n.payload.invoiceNumber);
  if (!reference) {
    const found = await details(deps, transId);
    if (!found) return later('details_unavailable');
    reference = found.invoiceNumber;
  }

  if (reference?.startsWith('VFG')) {
    const result = await resolveCheckoutWithTransaction(deps, reference, transId);
    if (!result) return untracked(deps, transId, 'unknown checkout invoice', attempts);
    if (result.outcome === 'open') return later('checkout_open');
    if (result.transId !== transId) {
      return untracked(deps, transId, `checkout ${result.outcome} without it`, attempts);
    }
    if (result.activated && result.memberId) await deps.onActivated(result.memberId);
    return done(`checkout_${result.outcome}`, result.memberId);
  }

  if (reference?.startsWith('VFR')) {
    const [attempt] = await deps.db
      .select()
      .from(renewalAttempts)
      .where(eq(renewalAttempts.invoiceNumber, reference));
    if (!attempt) return untracked(deps, transId, 'unknown renewal invoice', attempts);
    const member = () => memberOf(deps.db, attempt.membershipId);

    if (attempt.state === 'charging') {
      const result = await resolveTryWithTransaction(billingDeps(deps), attempt.id, transId);
      if (result.kind === 'unknown' || result.kind === 'skipped') return later('renewal_open');
      return done(`renewal_${result.kind}`, await member());
    }
    if (attempt.state === 'failed') {
      // Ended "nothing charged" after a lookup, but this proves otherwise: apply it before the
      // daily run takes the due date over with a new invoice and charges again.
      if (!moneyMoved(await details(deps, transId))) return done('renewal_already_failed');
      const result = await reviveFailedTry(billingDeps(deps), attempt.id, transId);
      if (result.kind === 'conflict') {
        log.error('ALERT: renewal charged twice for one due date; refund one', {
          attemptId: attempt.id,
          transId,
        });
        return done('alert_double_charge', await member());
      }
      if (result.kind === 'unknown' || result.kind === 'skipped') return later('renewal_open');
      return done(`renewal_revived_${result.kind}`, await member());
    }
    if (attempt.anetTransactionId === transId) return done(`renewal_already_${attempt.state}`);
    return untracked(
      deps,
      transId,
      `renewal try ${attempt.state} with another transaction`,
      attempts,
    );
  }

  // Not from our checkout or scheduler: e.g. a legacy ARB subscription still charging (D46).
  return untracked(deps, transId, 'not our invoice (legacy ARB?)', attempts);
}

/** The fraud review decided on a held payment: start or end what it belongs to. */
async function onFraudDecision(deps: EventDeps, n: AnetNotification): Promise<Handled> {
  const transId = text(n.payload.id);
  if (!transId) return done('ignored_no_transaction');

  const payment = await paymentByTransId(deps.db, transId);
  const evidence = approvalEvidence(n);
  if (payment?.kind === 'initial') {
    if (payment.status !== 'held_for_review') {
      // Settled already (e.g. by the hourly sweep, which knows no decision time).
      const fixed =
        evidence &&
        (await correctApprovalTime(
          deps.db,
          payment.id,
          evidence,
          payment.submittedAt,
          deps.clock.now(),
        ));
      return done(fixed ? 'checkout_approval_time_corrected' : 'checkout_already_settled');
    }
    // The decision time, never in the future or before the charge (D64).
    const now = deps.clock.now();
    return settleHeld(
      deps,
      payment.id,
      trustedApprovalTime(eventTime(n, now), payment.submittedAt, now),
    );
  }

  const [attempt] = await deps.db
    .select()
    .from(renewalAttempts)
    .where(eq(renewalAttempts.anetTransactionId, transId));
  if (attempt) return settleHeldRenewal(deps, attempt, evidence);
  // Our checkout may not have recorded the held charge yet.
  return later('payment_not_recorded');
}

async function settleHeld(deps: EventDeps, paymentId: string, decidedAt?: Date): Promise<Handled> {
  const result = await settleHeldCheckout(deps, paymentId, decidedAt);
  if (result.outcome === 'open') return later('review_not_final');
  if (result.outcome === 'approved') await deps.onActivated(result.memberId);
  if (result.outcome === 'approved_needs_review') {
    return done('alert_approved_needs_review', result.memberId);
  }
  return done(`checkout_${result.outcome}`, result.memberId);
}

/**
 * The signed time Authorize.Net approved a reviewed charge: the eventDate of a
 * `payment.fraud.approved` notice (verified with the Signature Key). Anything else is no
 * approval evidence, and no time is invented (audit 2026-10-19, D64).
 */
function approvalEvidence(n: AnetNotification): Date | undefined {
  if (n.eventType.replace(/^net\.authorize\./, '') !== 'payment.fraud.approved') return undefined;
  if (!n.eventDate) return undefined;
  const at = eventTime(n, new Date(Number.NaN));
  return Number.isNaN(at.getTime()) ? undefined : at;
}

async function settleHeldRenewal(
  deps: EventDeps,
  attempt: typeof renewalAttempts.$inferSelect,
  evidence?: Date,
): Promise<Handled> {
  if (attempt.state === 'approved' && evidence && attempt.paymentId) {
    // Approved already by the daily run's lookup (no decision time): use the signed one.
    const fixed = await correctApprovalTime(
      deps.db,
      attempt.paymentId,
      evidence,
      attempt.chargeAttemptedAt,
      deps.clock.now(),
    );
    return done(
      fixed ? 'renewal_approval_time_corrected' : 'renewal_already_approved',
      await memberOf(deps.db, attempt.membershipId),
    );
  }
  if (attempt.state !== 'held') return done(`renewal_already_${attempt.state}`);
  const result = await resolveHeldTry(billingDeps(deps), attempt.id, evidence);
  if (result.kind === 'unknown' || result.kind === 'skipped') return later('review_not_final');
  return done(`renewal_${result.kind}`, await memberOf(deps.db, attempt.membershipId));
}

/** Refund transaction statuses that mean the money went back. */
const REFUND_DONE = new Set(['refundPendingSettlement', 'refundSettledSuccessfully']);
const REFUND_FAILED = new Set(['declined', 'voided', 'expired', 'generalError', 'failedReview']);

/** A refund made in Authorize.Net: recorded against the charge it refers to (REQ-SUB-8). */
async function onRefund(deps: EventDeps, n: AnetNotification): Promise<Handled> {
  const refundTransId = text(n.payload.id);
  if (!refundTransId) return done('ignored_no_transaction');
  if (await paymentByTransId(deps.db, refundTransId)) return done('refund_already_recorded');

  const found = await details(deps, refundTransId);
  if (!found?.refTransId) return later('refund_details_unavailable');
  if (REFUND_FAILED.has(found.status)) return done('refund_not_completed');
  if (!REFUND_DONE.has(found.status)) return later('refund_status_unclear');
  const charge = await paymentByTransId(deps.db, found.refTransId);
  if (!charge) return later('charge_not_recorded');
  await recordRefund(deps, {
    chargeTransId: found.refTransId,
    refundTransId,
    amountCents: found.amountCents ?? charge.amountCents,
    at: eventTime(n, deps.clock.now()),
  });
  return done('refund_recorded', await memberOf(deps.db, charge.membershipId));
}

/**
 * A transaction voided in Authorize.Net (before it settled). The void is confirmed with
 * Authorize.Net first: this is the one path that frees a due date for another charge (review of
 * D51). Then: a refund that never happened, a cancelled sale, or a failed renewal (`recordVoid`).
 */
async function onVoid(deps: EventDeps, n: AnetNotification, attempts: number): Promise<Handled> {
  const transId = text(n.payload.id);
  if (!transId) return done('ignored_no_transaction');
  const found = await details(deps, transId);
  if (!found) return later('void_details_unavailable');
  if (found.status !== 'voided') {
    log.warn('Void notification not confirmed by Authorize.Net', { transId, status: found.status });
    return done('void_not_confirmed');
  }

  const result = await recordVoid(deps, { transId, at: eventTime(n, deps.clock.now()) });
  switch (result.outcome) {
    case 'not_found':
      // A charge whose answer we lost: its invoice tells us whose it was (resolved as not charged).
      if (found.invoiceNumber?.startsWith('VF')) return onCharge(deps, n, attempts);
      return later('payment_not_recorded');
    case 'held':
      return settleHeld(deps, result.paymentId!);
    case 'held_renewal': {
      const [attempt] = await deps.db
        .select()
        .from(renewalAttempts)
        .where(eq(renewalAttempts.paymentId, result.paymentId!));
      return attempt ? settleHeldRenewal(deps, attempt) : done('void_already');
    }
    case 'review':
      return done('alert_void_needs_review', result.memberId);
    default:
      return done(`void_${result.outcome}`, result.memberId);
  }
}

const last4 = (accountNumber: string | null): string | null =>
  accountNumber ? (/(\d{4})$/.exec(accountNumber)?.[1] ?? null) : null;

const clearCard = (db: Db, memberIds: string[]) =>
  Promise.all(
    memberIds.map((id) =>
      db
        .update(members)
        .set({ cardBrand: null, cardLast4: null, cardExp: null })
        .where(eq(members.id, id)),
    ),
  );

/**
 * A stored card changed outside our account page (REQ-SUB-5, D59): an edit in the Merchant
 * Interface, the Account Updater, or our own card update (harmless: the same card is read
 * again). We show the card as Authorize.Net has it NOW, so the order the notices arrive in
 * doesn't matter. Renewals always charge the stored profile, so nothing here charges.
 */
async function onPaymentProfile(
  deps: EventDeps,
  n: AnetNotification,
  change: 'updated' | 'deleted',
  attempts: number,
): Promise<Handled> {
  const customerProfileId = text(n.payload.customerProfileId);
  const paymentProfileId = text(n.payload.id);
  if (!customerProfileId || !paymentProfileId) return done('ignored_no_profile');
  const [member] = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        eq(members.anetCustomerProfileId, customerProfileId),
        eq(members.anetPaymentProfileId, paymentProfileId),
      ),
    );
  if (!member) return done('ignored_unknown_profile');
  // Stored profiles have been seen to lag right after a change (08 §2): read on the first retry
  // (5 minutes or more later), so the notice of our own card update can't show the old card.
  if (change === 'updated' && attempts === 0) return later('profile_settling');

  let stored = null;
  if (change === 'updated') {
    try {
      stored = await deps.gateway.getPaymentProfile({ customerProfileId, paymentProfileId });
    } catch (error) {
      if (error instanceof GatewayUnknownOutcomeError) return later('profile_read_failed');
      throw error;
    }
  }
  if (!stored) {
    // Deleted (or gone by the time we read it): renewals will fail until the member adds a card.
    await clearCard(deps.db, [member.id]);
    log.error('ALERT: stored card deleted at Authorize.Net; the member must add a card', {
      memberId: member.id,
    });
    return done('alert_card_deleted', member.id);
  }
  await deps.db
    .update(members)
    .set({ cardBrand: stored.accountType, cardLast4: last4(stored.accountNumber), cardExp: null })
    .where(eq(members.id, member.id));
  return done('card_refreshed', member.id);
}

/** The whole customer profile was deleted at Authorize.Net: no stored card is left. */
async function onCustomerDeleted(deps: EventDeps, n: AnetNotification): Promise<Handled> {
  const customerProfileId = text(n.payload.id);
  if (!customerProfileId) return done('ignored_no_profile');
  const found = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.anetCustomerProfileId, customerProfileId));
  if (found.length === 0) return done('ignored_unknown_profile');
  await clearCard(
    deps.db,
    found.map((m) => m.id),
  );
  log.error('ALERT: customer profile deleted at Authorize.Net; the member must add a card', {
    memberId: found[0]!.id,
  });
  return done('alert_card_deleted', found[0]!.id);
}

async function handle(deps: EventDeps, n: AnetNotification, attempts: number): Promise<Handled> {
  const type = n.eventType.replace(/^net\.authorize\./, '');
  switch (type) {
    case 'payment.authcapture.created':
    case 'payment.capture.created':
    case 'payment.priorAuthCapture.created':
      return onCharge(deps, n, attempts);
    case 'payment.fraud.approved':
    case 'payment.fraud.declined':
      return onFraudDecision(deps, n);
    case 'payment.fraud.held':
      // Our checkout and scheduler record the hold from the charge answer itself.
      return done('noted');
    case 'payment.refund.created':
      return onRefund(deps, n);
    case 'payment.void.created':
      return onVoid(deps, n, attempts);
    case 'customer.paymentProfile.updated':
      return onPaymentProfile(deps, n, 'updated', attempts);
    case 'customer.paymentProfile.deleted':
      return onPaymentProfile(deps, n, 'deleted', attempts);
    case 'customer.deleted':
      return onCustomerDeleted(deps, n);
    default:
      if (type.startsWith('customer.subscription.')) {
        // Legacy ARB only (D46): we never create subscriptions any more.
        log.error('ALERT: Authorize.Net subscription event', {
          eventType: type,
          subscriptionId: text(n.payload.id),
        });
        return done('alert_legacy_subscription');
      }
      // Profile creations (our checkout makes them) and the rest aren't used.
      return done('ignored');
  }
}

/** Claims one stored notification (if due and not held by another worker); the claim time is
 * the worker's token: only the holder may finish or reschedule the event. */
async function claim(db: Db, eventId: string) {
  const rows = rowsOf<{ id: string; payload: unknown; attempts: number; token: string }>(
    await db.execute(sql`
      update app.billing_events
      set locked_until = now() + make_interval(secs => ${CLAIM_SECONDS})
      where id = ${eventId} and processed_at is null
        and (locked_until is null or locked_until < now())
      returning id, payload, attempts, locked_until::text as token`),
  );
  return rows[0] ?? null;
}

export type ProcessResult = 'processed' | 'retry' | 'busy' | 'gave_up';

/**
 * Processes one stored notification. Never throws for a handler problem: the event is kept and
 * tried again later (backoff), and given up with an ALERT after MAX_ATTEMPTS.
 */
export async function processBillingEvent(
  deps: EventDeps,
  eventId: string,
): Promise<{ result: ProcessResult; memberId: string | null }> {
  const claimed = await claim(deps.db, eventId);
  if (!claimed) return { result: 'busy', memberId: null };
  const attempts = claimed.attempts + 1;
  const mine = sql`id = ${eventId} and processed_at is null and locked_until = ${claimed.token}::timestamptz`;

  let handled: Handled;
  let error: string | null = null;
  let eventType = 'unreadable';
  try {
    const notification = anetNotification.parse(claimed.payload);
    eventType = notification.eventType;
    handled = await handle(deps, notification, claimed.attempts);
  } catch (caught) {
    const e = caught as { name?: string; code?: string; cause?: { code?: string } };
    const code = e.code ?? e.cause?.code;
    error = `${e.name ?? 'Error'}${code ? `:${code}` : ''}`;
    log.error('Webhook processing failed', { eventId, eventType, error: caught });
    handled = later(e.name === 'ZodError' ? 'unreadable' : 'error');
  }

  if (handled.done) {
    await deps.db.execute(sql`
      update app.billing_events
      set processed_at = now(), outcome = ${handled.outcome}, error = null,
          attempts = ${attempts}, locked_until = null
      where ${mine}`);
    return { result: 'processed', memberId: handled.memberId ?? null };
  }

  if (attempts >= MAX_ATTEMPTS || handled.reason === 'unreadable') {
    log.error('ALERT: webhook could not be applied; given up', {
      eventId,
      eventType,
      reason: handled.reason,
    });
    await deps.db.execute(sql`
      update app.billing_events
      set processed_at = now(), outcome = ${`gave_up:${handled.reason}`}, error = ${error},
          attempts = ${attempts}, locked_until = null
      where ${mine}`);
    return { result: 'gave_up', memberId: null };
  }
  // 5 min, 10, 20, … capped at 6 h (about 2 days in all).
  const waitSeconds = Math.min(300 * 2 ** (attempts - 1), 6 * 3600);
  await deps.db.execute(sql`
    update app.billing_events
    set attempts = ${attempts}, error = ${error ?? handled.reason}, locked_until = null,
        next_attempt_at = now() + make_interval(secs => ${waitSeconds})
    where ${mine}`);
  return { result: 'retry', memberId: null };
}

/** The hourly pass: every stored notification that is due, oldest first, within the budget. */
export async function processDueBillingEvents(
  deps: EventDeps,
  options: { budgetMs?: number } = {},
): Promise<{ processed: number; retry: number; gaveUp: number; remaining: boolean }> {
  const started = Date.now();
  const budget = options.budgetMs ?? 40_000;
  const summary = { processed: 0, retry: 0, gaveUp: 0, remaining: false };
  const due = rowsOf<{ id: string }>(
    await deps.db.execute(sql`
      select id from app.billing_events
      where processed_at is null and next_attempt_at <= now()
        and (locked_until is null or locked_until < now())
      order by next_attempt_at, received_at
      limit 200`),
  );
  for (const { id } of due) {
    if (Date.now() - started > budget) {
      summary.remaining = true;
      break;
    }
    try {
      const { result } = await processBillingEvent(deps, id);
      if (result === 'processed') summary.processed++;
      else if (result === 'retry') summary.retry++;
      else if (result === 'gave_up') summary.gaveUp++;
    } catch (error) {
      // A database problem on one event never stops the others.
      log.error('Webhook event could not be processed', { eventId: id, error });
      summary.retry++;
    }
  }
  return summary;
}

/**
 * Held first payments whose review decision never reached us as a webhook (review of D51): the
 * hourly pass asks Authorize.Net about each one older than an hour. Never charges.
 */
export async function sweepHeldCheckouts(
  deps: EventDeps,
  options: { limit?: number } = {},
): Promise<{ checked: number; settled: number }> {
  const before = new Date(deps.clock.now().getTime() - 60 * 60 * 1000);
  const held = await deps.db
    .select({ id: payments.id })
    .from(payments)
    .where(
      and(
        eq(payments.kind, 'initial'),
        eq(payments.status, 'held_for_review'),
        lt(payments.submittedAt, before),
        isNull(payments.approvedAt),
      ),
    )
    .limit(options.limit ?? 50);
  let settled = 0;
  for (const { id } of held) {
    const result = await settleHeld(deps, id).catch((error: unknown) => {
      log.error('Held checkout check failed', { paymentId: id, error });
      return later('error');
    });
    if (result.done) settled++;
  }
  return { checked: held.length, settled };
}
