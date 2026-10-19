/**
 * Nightly reconciliation with Authorize.Net (M2.5, D28, REQ-SUB-6). Never charges: it reads the
 * unsettled list and the batches settled in the last days, compares them with `payments` and
 * `renewal_attempts`, fixes the gaps that are safe to fix with the code that already owns them,
 * and reports the rest as ALERTs. Missed webhooks, lost answers and charges no record of ours
 * holds are all caught here at the latest. The report is stored in `reconciliation_runs` for the
 * admin page (M4).
 *
 * Safe fixes: captured → settled; a missed void (`recordVoid`); a missed refund
 * (`recordRefund`); a held payment the review decided; a lost checkout or renewal answer; a
 * checkout or renewal try that was ended "not charged" but did charge (revived, unless the member
 * bought again). A settlement error is only reported: Authorize.Net can reset the batch and
 * settle it later, so a person confirms a real failure (T38) before anything is undone (review
 * of D52). Everything else needs a person: ALERT.
 */
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  checkoutAttempts,
  payments,
  reconciliationRuns,
  renewalAttempts,
} from '../../db/schema.js';
import type { ListedTransaction } from '../../integrations/authorizenet/gateway.js';
import { log } from '../../lib/log.js';
import {
  DOUBLE_CHARGE,
  resolveCheckoutWithTransaction,
  resolveStuckCheckouts,
  reviveCheckoutAttempt,
  settleHeldCheckout,
} from '../checkout/service.js';
import { recordRefund, recordVoid } from './lifecycle.js';
import {
  resolveHeldTry,
  resolveTryWithTransaction,
  reviveFailedTry,
  type BillingDeps,
} from './renewals.js';
import { WEBHOOK_EVENT_TYPES, type EventDeps } from './webhooks.js';

export interface Finding {
  kind: string;
  severity: 'fixed' | 'alert';
  transId?: string | null;
  paymentId?: string | null;
  detail?: string;
}

export interface ReconcileReport {
  runId: string;
  settledFrom: Date;
  seen: number;
  compared: number;
  settled: number;
  fixed: number;
  alerts: number;
  error: string | null;
  stuckCheckouts: { checked: number; finished: number };
  findings: Finding[];
}

/** How far back settled batches are compared (late settlements, missed webhooks). */
export const RECONCILE_LOOKBACK_DAYS = 3;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const REFUND_DONE = new Set(['refundPendingSettlement', 'refundSettledSuccessfully']);
const REFUND_FAILED = new Set(['declined', 'voided', 'expired', 'generalError', 'failedReview']);
const CHARGEBACK = new Set(['chargeback', 'returnedItem']);

type Payment = typeof payments.$inferSelect;

class Run {
  readonly findings: Finding[] = [];
  settled = 0;

  fixed(kind: string, f: Omit<Finding, 'kind' | 'severity'> = {}): void {
    this.findings.push({ kind, severity: 'fixed', ...f });
    log.info(`Reconciliation fixed: ${kind}`, { ...f });
  }

  alert(kind: string, f: Omit<Finding, 'kind' | 'severity'> = {}): void {
    this.findings.push({ kind, severity: 'alert', ...f });
    log.error(`ALERT: reconciliation: ${kind}`, { ...f });
  }
}

const billingDeps = (deps: EventDeps): BillingDeps => ({
  db: deps.db,
  clock: deps.clock,
  gateway: deps.gateway,
});

const counted = (p: Payment) => p.status === 'captured' || p.status === 'settled';

/** Our payments for these transactions, in a few queries (not one per transaction). */
async function paymentsByTransId(db: Db, transIds: string[]): Promise<Map<string, Payment>> {
  const found = new Map<string, Payment>();
  for (let i = 0; i < transIds.length; i += 500) {
    const rows = await db
      .select()
      .from(payments)
      .where(inArray(payments.anetTransactionId, transIds.slice(i, i + 500)));
    for (const p of rows) if (p.anetTransactionId) found.set(p.anetTransactionId, p);
  }
  return found;
}

/** A transaction we hold a payment for: bring our status in line with Authorize.Net's. */
async function knownPayment(deps: EventDeps, run: Run, t: ListedTransaction, p: Payment) {
  const ids = { transId: t.transId, paymentId: p.id };
  const at = deps.clock.now();

  if (p.kind === 'refund') {
    if (counted(p) && REFUND_FAILED.has(t.status)) {
      await recordVoid(deps, {
        transId: t.transId,
        at,
        as: t.status === 'voided' ? 'voided' : 'error',
      });
      run.fixed('refund_not_completed', { ...ids, detail: t.status });
    }
    return;
  }
  if (p.kind === 'chargeback') return;

  if (p.status === 'held_for_review') {
    if (t.outcome === 'held' || t.outcome === 'unclear') return;
    if (p.kind === 'initial') {
      const result = await settleHeldCheckout(deps, p.id);
      if (result.outcome === 'approved') await deps.onActivated(result.memberId);
      if (result.outcome === 'approved_needs_review') run.alert('held_approved_after_end', ids);
      else if (result.outcome !== 'open') run.fixed(`held_${result.outcome}`, ids);
      return;
    }
    const [attempt] = await deps.db
      .select()
      .from(renewalAttempts)
      .where(eq(renewalAttempts.paymentId, p.id));
    if (attempt?.state === 'held') {
      const result = await resolveHeldTry(billingDeps(deps), attempt.id);
      if (result.kind !== 'unknown' && result.kind !== 'skipped') {
        run.fixed(`held_renewal_${result.kind}`, ids);
      }
    }
    return;
  }

  if (counted(p)) {
    if (t.status === 'settledSuccessfully') {
      if (p.status === 'captured') {
        await deps.db
          .update(payments)
          .set({ status: 'settled' })
          .where(and(eq(payments.id, p.id), eq(payments.status, 'captured')));
        run.settled++;
      }
      return;
    }
    if (t.status === 'voided') {
      const result = await recordVoid(deps, { transId: t.transId, at, as: 'voided' });
      if (result.outcome === 'review') run.alert('void_needs_review', ids);
      else run.fixed('void_missed', { ...ids, detail: result.outcome });
      return;
    }
    if (t.status === 'settlementError') {
      // Batches with a settlement error can be reset and settle later: a person confirms.
      run.alert('settlement_error', ids);
      return;
    }
    if (CHARGEBACK.has(t.status)) {
      // Recorded by the admin (P2): the chargeback ends the membership.
      run.alert('chargeback_to_record', { ...ids, detail: t.status });
      return;
    }
    if (t.outcome === 'not_charged') {
      run.alert('status_mismatch', { ...ids, detail: t.status });
      return;
    }
    if (t.outcome === 'unclear') run.alert('status_unrecognised', { ...ids, detail: t.status });
    return;
  }

  // We hold it as not charged (declined, voided, failed to settle), Authorize.Net says charged.
  if (t.outcome === 'charged') {
    run.alert('charged_but_recorded_as_not', { ...ids, detail: t.status });
  }
}

/** A transaction no payment of ours holds. */
async function unknownTransaction(deps: EventDeps, run: Run, t: ListedTransaction) {
  const ids = { transId: t.transId };

  if (REFUND_DONE.has(t.status)) {
    const details = await deps.gateway.getTransactionDetails(t.transId).catch(() => null);
    if (!details?.refTransId) {
      run.alert('refund_details_unavailable', ids);
      return;
    }
    const [charge] = await deps.db
      .select()
      .from(payments)
      .where(eq(payments.anetTransactionId, details.refTransId));
    const amountCents = details.amountCents ?? t.amountCents;
    if (!charge) {
      run.alert('refund_for_unknown_charge', { ...ids, detail: details.refTransId });
      return;
    }
    if (!amountCents) {
      run.alert('refund_amount_unknown', ids);
      return;
    }
    await recordRefund(deps, {
      chargeTransId: details.refTransId,
      refundTransId: t.transId,
      amountCents,
      at: t.submittedAt ?? deps.clock.now(),
    });
    run.fixed('refund_missed', ids);
    return;
  }
  if (t.outcome !== 'charged' && t.outcome !== 'held') return;

  const invoice = t.invoiceNumber ?? '';
  if (invoice.startsWith('VFG')) {
    const [attempt] = await deps.db
      .select()
      .from(checkoutAttempts)
      .where(eq(checkoutAttempts.invoiceNumber, invoice));
    if (attempt?.errorCode === DOUBLE_CHARGE) {
      run.alert('double_charge_checkout', ids);
      return;
    }
    if (attempt && (attempt.state === 'failed' || attempt.state === 'declined')) {
      const revived = await reviveCheckoutAttempt(deps, invoice, t.transId);
      if (revived && 'conflict' in revived) run.alert('double_charge_checkout', ids);
      else if (revived?.outcome === 'completed') {
        if (revived.activated && revived.memberId) await deps.onActivated(revived.memberId);
        run.fixed('checkout_charge_recorded', ids);
      } else if (!revived || revived.outcome !== 'open') {
        run.alert('untracked_charge', { ...ids, detail: 'checkout ended without it' });
      }
      return;
    }
    const result = attempt ? await resolveCheckoutWithTransaction(deps, invoice, t.transId) : null;
    if (result && result.outcome !== 'open' && result.transId === t.transId) {
      if (result.activated && result.memberId) await deps.onActivated(result.memberId);
      run.fixed(`checkout_${result.outcome}`, ids);
    } else if (!result || result.outcome !== 'open') {
      run.alert('untracked_charge', { ...ids, detail: 'checkout invoice' });
    }
    return;
  }

  if (invoice.startsWith('VFR')) {
    const [attempt] = await deps.db
      .select()
      .from(renewalAttempts)
      .where(eq(renewalAttempts.invoiceNumber, invoice));
    if (attempt?.state === 'charging') {
      const result = await resolveTryWithTransaction(billingDeps(deps), attempt.id, t.transId);
      if (result.kind !== 'unknown' && result.kind !== 'skipped') {
        run.fixed(`renewal_${result.kind}`, ids);
      }
      return;
    }
    if (attempt?.state === 'failed') {
      const result = await reviveFailedTry(billingDeps(deps), attempt.id, t.transId);
      if (result.kind === 'conflict') run.alert('double_charge_renewal', ids);
      else if (result.kind !== 'unknown' && result.kind !== 'skipped') {
        run.fixed(`renewal_revived_${result.kind}`, ids);
      }
      return;
    }
    run.alert('untracked_charge', { ...ids, detail: 'renewal invoice' });
    return;
  }

  if (t.subscriptionId) {
    run.alert('legacy_arb_charge', { ...ids, detail: `subscription ${t.subscriptionId}` });
    return;
  }
  run.alert('unknown_charge', { ...ids, detail: invoice || 'no invoice' });
}

/**
 * Our charges that Authorize.Net doesn't list although it must: submitted inside the window
 * and at least an hour before the read (the lists can lag a little behind a charge).
 */
async function missingInAuthorizeNet(
  deps: EventDeps,
  run: Run,
  seen: Set<string>,
  settledFrom: Date,
  readAt: Date,
) {
  const ours = await deps.db
    .select({ id: payments.id, transId: payments.anetTransactionId })
    .from(payments)
    .where(
      and(
        inArray(payments.kind, ['initial', 'recurring', 'recovery']),
        inArray(payments.status, ['captured', 'settled']),
        gte(payments.submittedAt, settledFrom),
        lte(payments.submittedAt, new Date(readAt.getTime() - HOUR_MS)),
      ),
    );
  for (const p of ours) {
    if (p.transId && !seen.has(p.transId)) {
      run.alert('missing_in_authorize_net', { transId: p.transId, paymentId: p.id });
    }
  }
}

/** Renewal tries whose answer has been unknown or held for too long. */
async function stuckRenewals(deps: EventDeps, run: Run) {
  const now = deps.clock.now().getTime();
  const open = await deps.db
    .select()
    .from(renewalAttempts)
    .where(inArray(renewalAttempts.state, ['charging', 'held']));
  for (const a of open) {
    const since = (a.chargeAttemptedAt ?? a.createdAt).getTime();
    if (a.state === 'charging' && now - since > DAY_MS) {
      run.alert('renewal_answer_unknown', { transId: a.anetTransactionId, detail: a.id });
    }
    if (a.state === 'held' && now - since > 3 * DAY_MS) {
      run.alert('renewal_held_long', { transId: a.anetTransactionId, detail: a.id });
    }
  }
}

/**
 * Two webhook addresses are the same endpoint when our router would serve both the same way:
 * same scheme and host (the URL parser lowercases it and drops the default port) and exactly
 * the same path. No slash is stripped: a trailing slash is a 404 here (check of 2026-10-19).
 * The query string is ignored, as the router ignores it.
 */
function sameEndpoint(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host === y.host && x.pathname === y.pathname;
  } catch {
    return false;
  }
}

/**
 * The webhook of THIS environment (ANET_WEBHOOK_URL) must be registered, active, with every
 * event we handle. Another account endpoint being active proves nothing (audit 2026-10-19, D64).
 */
async function webhookActive(deps: EventDeps, run: Run) {
  const expected = deps.config.ANET_WEBHOOK_URL;
  if (!deps.config.ANET_SIGNATURE_KEY) {
    // Webhooks not set up here; but an address without the key means every notice gets a 401.
    if (expected) run.alert('webhook_key_not_configured');
    return;
  }
  if (!expected) {
    run.alert('webhook_url_not_configured');
    return;
  }
  let hooks;
  try {
    hooks = await deps.gateway.listWebhooks();
  } catch {
    run.alert('webhook_check_failed');
    return;
  }
  const ours = hooks.filter((h) => sameEndpoint(h.url, expected));
  if (ours.length === 0) {
    run.alert('webhook_missing', { detail: `${hooks.length} other endpoint(s) registered` });
    return;
  }
  const active = ours.filter((h) => h.status === 'active');
  if (active.length === 0) {
    run.alert('webhook_inactive', { detail: ours.map((h) => h.status || 'unknown').join(', ') });
    return;
  }
  // The events of every active registration of our address; a listing without them (or an
  // empty list, which may mean "all events") can't be judged.
  if (active.some((h) => !h.eventTypes || h.eventTypes.length === 0)) return;
  const registered = new Set(active.flatMap((h) => h.eventTypes!));
  const missing = WEBHOOK_EVENT_TYPES.filter((e) => !registered.has(e));
  if (missing.length > 0) run.alert('webhook_events_missing', { detail: missing.join(', ') });
}

/**
 * The nightly run. Each step is isolated (one problem never hides the others) and the
 * comparison stops at the time budget with an `incomplete` ALERT, so the report is always
 * stored within the function's time limit.
 */
export async function reconcile(
  deps: EventDeps,
  options: { lookbackDays?: number; budgetMs?: number } = {},
): Promise<ReconcileReport> {
  const started = Date.now();
  const budget = options.budgetMs ?? 40_000;
  const startedAt = deps.clock.now();
  const settledFrom = new Date(
    startedAt.getTime() - (options.lookbackDays ?? RECONCILE_LOOKBACK_DAYS) * DAY_MS,
  );
  const run = new Run();
  let error: string | null = null;
  let seen = 0;
  let compared = 0;

  const step = async (what: string, work: () => Promise<void>, ids: Partial<Finding> = {}) => {
    try {
      await work();
    } catch (caught) {
      const e = caught as { name?: string };
      log.error('Reconciliation step failed', { step: what, ...ids, error: caught });
      run.alert('error', { ...ids, detail: `${what}: ${e.name ?? 'Error'}` });
    }
  };

  // 1. Checkouts left half-way by their requests (D35).
  let stuck = { checked: 0, finished: 0 };
  await step('stuck checkouts', async () => {
    const result = await resolveStuckCheckouts(deps);
    stuck = { checked: result.checked, finished: result.finished };
    for (const memberId of result.activated) await deps.onActivated(memberId);
    if (result.finished) run.fixed('stuck_checkouts_finished', { detail: String(result.finished) });
    if (result.failed) run.alert('stuck_checkouts_failed', { detail: String(result.failed) });
    for (const id of result.tooOld) run.alert('checkout_unknown_too_old', { detail: id });
  });

  // 2. Authorize.Net's lists against our records. A failed read compares nothing.
  const readAt = deps.clock.now();
  let transactions: ListedTransaction[] | null = null;
  try {
    transactions = await deps.gateway.listTransactions(settledFrom, readAt);
  } catch (caught) {
    error = `listTransactions: ${(caught as Error).message}`;
    log.error('ALERT: reconciliation could not read Authorize.Net; nothing compared', {
      reason: (caught as Error).message,
    });
  }
  if (transactions) {
    seen = transactions.length;
    const ids = new Set(transactions.map((t) => t.transId));
    const ours = await paymentsByTransId(deps.db, [...ids]);
    for (const t of transactions) {
      if (Date.now() - started > budget) {
        run.alert('incomplete', { detail: `${compared} of ${seen} compared` });
        break;
      }
      compared++;
      await step(
        'transaction',
        async () => {
          const payment = ours.get(t.transId);
          if (payment) await knownPayment(deps, run, t, payment);
          else await unknownTransaction(deps, run, t);
        },
        { transId: t.transId },
      );
    }
    await step('missing', () => missingInAuthorizeNet(deps, run, ids, settledFrom, readAt));
  }

  // 3. Renewal answers stuck too long, and the webhook.
  await step('renewals', () => stuckRenewals(deps, run));
  await step('webhook', () => webhookActive(deps, run));

  const fixed = run.findings.filter((f) => f.severity === 'fixed').length;
  const alerts = run.findings.filter((f) => f.severity === 'alert').length;
  const summary = { seen, compared, settled: run.settled, fixed, alerts, stuckCheckouts: stuck };
  const [stored] = await deps.db
    .insert(reconciliationRuns)
    .values({
      startedAt,
      finishedAt: deps.clock.now(),
      settledFrom,
      summary,
      findings: run.findings,
      error,
    })
    .returning({ id: reconciliationRuns.id });
  log.info('Reconciliation finished', { ...summary, error: error !== null });
  return {
    runId: stored!.id,
    settledFrom,
    seen,
    compared,
    settled: run.settled,
    fixed,
    alerts,
    error,
    stuckCheckouts: stuck,
    findings: run.findings,
  };
}

/** Recent reports, newest first (admin page, M4). */
export async function latestReconciliations(db: Db, limit = 10) {
  return db
    .select()
    .from(reconciliationRuns)
    .orderBy(sql`${reconciliationRuns.startedAt} desc`)
    .limit(limit);
}
