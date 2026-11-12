/**
 * Scheduled jobs (D28, D46). Vercel Cron calls them with `Authorization: Bearer <CRON_SECRET>`
 * (vercel.json); without CRON_SECRET no cron route exists.
 * - billing: only with BILLING_RUN_ENABLED=true as well (off by default, so the M1 staging demo
 *   can never charge renewals). Locally a person can run it with curl and the same header; it
 *   charges the Authorize.Net sandbox, so only with the user's OK.
 * - entries: works the entry-ledger queue (hourly) and, at night, first re-arms everyone for the
 *   changes that come with time alone (M2.2). They charge nothing.
 * - billing-events: retries stored Authorize.Net webhooks that couldn't apply yet (M2.3). Never
 *   charges: it only reads transactions back.
 * - reconcile: the nightly comparison with Authorize.Net's lists (M2.5). Never charges.
 * With PAYMENTS_ENABLED=false (D68) the two Authorize.Net jobs answer `skipped`; billing can't be on.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { purgeOldAlerts, queueAlertDigest } from '../domain/alerts/index.js';
import type { AppDeps } from '../create-app.js';
import { paymentsOffStatus, reportPaymentsOff } from '../domain/billing/payments-off.js';
import { reconcile } from '../domain/billing/reconcile.js';
import { loadBillingPolicy, runBilling } from '../domain/billing/renewals.js';
import { processDueBillingEvents, sweepHeldCheckouts } from '../domain/billing/webhooks.js';
import {
  processEmailJobs,
  queueRenewalReminders,
  queueWaitlistSummary,
} from '../domain/email/worker.js';
import { processEntryJobs, rearmAllEntries } from '../domain/entries/ledger.js';
import { purgeCheckoutPayloads, purgeErasedMembers } from '../domain/admin/privacy.js';
import { purgeRateLimits } from '../domain/security/rate-limit.js';
import { checkSweepstakes } from '../domain/sweepstakes/manage.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { emailDepsFrom, eventDepsFrom, ledgerDepsFrom } from './deps.js';

/** Constant-time comparison of the whole header (hashes make the lengths equal). */
function authorized(header: string | undefined, secret: string): boolean {
  const given = createHash('sha256')
    .update(header ?? '')
    .digest();
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  return timingSafeEqual(given, expected);
}

/** 404 when the route is off, 401 for a wrong header. */
function guard(c: Context, secret: string | undefined, enabled = true): void {
  if (!enabled || !secret) throw new ApiError(404, 'NOT_FOUND', 'Not found');
  if (!authorized(c.req.header('authorization'), secret)) {
    throw new ApiError(401, 'UNAUTHORIZED', 'Not authorized');
  }
}

export function cronRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  // Payments off (D68): the two Authorize.Net jobs check instead that this is still safe; any
  // problem (enrollment opening, live members or payments) ALERTs and fails the cron (500).
  const paymentsOff = async (c: Context) => {
    const status = await paymentsOffStatus(deps.db, deps.clock.now());
    const ok = reportPaymentsOff(status);
    return c.json({ ok, skipped: 'payments_off', paymentsOff: status }, ok ? 200 : 500);
  };

  app.get('/cron/billing', async (c) => {
    guard(c, deps.config.CRON_SECRET, deps.config.BILLING_RUN_ENABLED);
    const summary = await runBilling({
      db: deps.db,
      clock: deps.clock,
      gateway: deps.gateway,
      policy: await loadBillingPolicy(deps.db, deps.clock.now()),
    });
    // The charges and declines just recorded re-armed their members' entry jobs. The billing
    // run is already committed: an entries problem must not turn it into an error.
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 20_000 }).catch(
      (error: unknown) => {
        log.error('Entry processing after the billing run failed', { error });
        return null;
      },
    );
    // The receipts and failed-payment emails it queued go out now (the email cron catches up).
    const emails = await processEmailJobs(emailDepsFrom(deps), { budgetMs: 15_000 }).catch(
      (error: unknown) => {
        log.error('Email sending after the billing run failed', { error });
        return null;
      },
    );
    return c.json({ ok: true, summary, entries, emails });
  });

  // Every 5 minutes (M3.2): queued emails (receipts, failed payments, cancellations, card and
  // plan changes, VIP confirmations, waitlist notices, the welcome fallback). Renewal reminders
  // are queued only while renewal charges are on: no charge, no reminder.
  app.get('/cron/emails', async (c) => {
    guard(c, deps.config.CRON_SECRET);
    const reminders = deps.config.BILLING_RUN_ENABLED
      ? await queueRenewalReminders(deps.db, deps.clock.now())
      : 0;
    // D87: sign-ups held back by daily mode, one email per earlier day, from 07:00 CT, once.
    const waitlistSummaries = await queueWaitlistSummary(deps.db, deps.config, deps.clock.now());
    // Q20: the new ALERTs, at most one email an hour. Its failure never stops member emails
    // (review of D92, M1); logged without 'ALERT:', so it can't feed itself.
    const alertEmail = await queueAlertDigest(deps.db, deps.config, deps.clock.now()).catch(
      (error: unknown) => {
        log.error('Alert email could not be queued', { error });
        return false;
      },
    );
    const emails = await processEmailJobs(emailDepsFrom(deps), { budgetMs: 40_000 });
    return c.json({ ok: true, reminders, waitlistSummaries, alertEmail, emails });
  });

  // Hourly: whatever is due (failed retries, anything a request left behind, the nightly backlog).
  app.get('/cron/entries', async (c) => {
    guard(c, deps.config.CRON_SECRET);
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 50_000 });
    return c.json({ ok: true, entries });
  });

  // Hourly: stored webhooks that are due again (order-independent, idempotent).
  app.get('/cron/billing-events', async (c) => {
    guard(c, deps.config.CRON_SECRET);
    if (!deps.config.PAYMENTS_ENABLED) return paymentsOff(c);
    const events = await processDueBillingEvents(eventDepsFrom(deps), { budgetMs: 30_000 });
    // Held first payments whose decision never arrived as a webhook.
    const held = await sweepHeldCheckouts(eventDepsFrom(deps));
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 10_000 });
    return c.json({ ok: true, events, held, entries });
  });

  // Nightly reconciliation with Authorize.Net (D28): fixes safe gaps, reports the rest.
  app.get('/cron/reconcile', async (c) => {
    guard(c, deps.config.CRON_SECRET);
    if (!deps.config.PAYMENTS_ENABLED) return paymentsOff(c);
    const report = await reconcile(eventDepsFrom(deps));
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 15_000 });
    // The findings stay in the stored report (reconciliation_runs); the answer has the counts.
    // A run that could not read Authorize.Net answers 502, so the cron shows as failed.
    const { runId, settledFrom, seen, compared, settled, fixed, alerts, error, stuckCheckouts } =
      report;
    return c.json(
      {
        ok: error === null,
        report: {
          runId,
          settledFrom,
          seen,
          compared,
          settled,
          fixed,
          alerts,
          error,
          stuckCheckouts,
        },
        entries,
      },
      error === null ? 200 : 502,
    );
  });

  // Nightly: annual months on the 1st, the end and the close change results with time alone.
  // Also every sweepstakes' rule settings (M4.0): a missing or broken set ALERTs and fails the
  // cron (500), payments on or off, before the billing run or a member's page stops on it.
  app.get('/cron/entries-nightly', async (c) => {
    guard(c, deps.config.CRON_SECRET);
    const started = Date.now();
    const settingsProblems = await checkSweepstakes(deps.db);
    // Retention (D35, M4.3): finished checkouts' kept payloads are erased after 30 days.
    const purgedPayloads = await purgeCheckoutPayloads(deps.db, deps.clock.now());
    const purgedRateLimits = await purgeRateLimits(deps.db, deps.clock.now());
    const purgedAlerts = await purgeOldAlerts(deps.db, deps.clock.now());
    // Decision 6 (D85): erased members' records go once the admin's retention period is over.
    // Time-boxed, and a member that can't be removed is counted, not thrown (review M1, L3).
    const retention = await purgeErasedMembers(
      { db: deps.db, clock: deps.clock },
      { budgetMs: 15_000 },
    );
    const rearmed = await rearmAllEntries(deps.db);
    // The entries pass gets what is left of the 60 s function limit (with a margin).
    const budgetMs = Math.max(5_000, 50_000 - (Date.now() - started));
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs });
    const ok = settingsProblems.length === 0 && !retention.invalidSetting && retention.failed === 0;
    return c.json(
      {
        ok,
        rearmed,
        entries,
        settingsProblems,
        purgedPayloads,
        purgedRateLimits,
        purgedAlerts,
        purgedErasedMembers: retention.purged,
        purgeFailures: retention.failed,
      },
      ok ? 200 : 500,
    );
  });

  return app;
}
