/**
 * Payments off (PAYMENTS_ENABLED=false, D68): the live server before the merchant account. With
 * payments off nothing renews, expires, settles or is reconciled, which is right only while no
 * member and no payment exists. This check makes a wrong switch loud (review of D68): enrollment
 * opening (or about to) while payments are off, and any live membership or open payment record
 * (e.g. payments switched off after launch). The Authorize.Net jobs run it instead of their
 * work, so the hourly and nightly crons fail visibly while something is wrong.
 */
import { inArray, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { getCurrentSweepstakes } from '../../db/queries/catalog.js';
import {
  billingEvents,
  checkoutAttempts,
  LIVE_MEMBERSHIP_STATUSES,
  memberships,
  renewalAttempts,
} from '../../db/schema.js';
import { log } from '../../lib/log.js';
import { salesState } from '../sweepstakes/sales.js';

/** Warn this many days before enrollment opens while payments are still off. */
export const WARN_DAYS_BEFORE_ENROLLMENT = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PaymentsOffStatus {
  liveMemberships: number;
  openCheckouts: number;
  openRenewals: number;
  pendingEvents: number;
  /** 0 = enrollment is open now; 1–14 = it opens in that many days; null = not soon / over. */
  enrollmentInDays: number | null;
}

const count = sql<number>`count(*)::int`;

export async function paymentsOffStatus(db: Db, now: Date): Promise<PaymentsOffStatus> {
  const [[ms], [co], [ra], [ev], s] = await Promise.all([
    db
      .select({ n: count })
      .from(memberships)
      .where(inArray(memberships.status, [...LIVE_MEMBERSHIP_STATUSES])),
    db
      .select({ n: count })
      .from(checkoutAttempts)
      .where(
        inArray(checkoutAttempts.state, ['charging', 'charged', 'held_for_review', 'recorded']),
      ),
    db
      .select({ n: count })
      .from(renewalAttempts)
      .where(inArray(renewalAttempts.state, ['charging', 'held'])),
    db.select({ n: count }).from(billingEvents).where(isNull(billingEvents.processedAt)),
    getCurrentSweepstakes(db, now),
  ]);
  let enrollmentInDays: number | null = null;
  if ((await salesState(db, now, false, s)).open) enrollmentInDays = 0;
  else if (now < s.enrollmentStartAt) {
    const days = Math.ceil((s.enrollmentStartAt.getTime() - now.getTime()) / DAY_MS);
    if (days <= WARN_DAYS_BEFORE_ENROLLMENT) enrollmentInDays = days;
  }
  return {
    liveMemberships: ms?.n ?? 0,
    openCheckouts: co?.n ?? 0,
    openRenewals: ra?.n ?? 0,
    pendingEvents: ev?.n ?? 0,
    enrollmentInDays,
  };
}

/** Logs an ALERT for each problem; true when payments-off is safe right now. */
export function reportPaymentsOff(status: PaymentsOffStatus): boolean {
  let ok = true;
  if (status.enrollmentInDays === 0) {
    log.error('ALERT: payments are off but enrollment is open: nobody can buy (PAYMENTS_ENABLED)');
    ok = false;
  } else if (status.enrollmentInDays !== null) {
    log.error('ALERT: payments are off and enrollment opens soon (PAYMENTS_ENABLED)', {
      days: status.enrollmentInDays,
    });
    ok = false;
  }
  const { liveMemberships, openCheckouts, openRenewals, pendingEvents } = status;
  if (liveMemberships + openCheckouts + openRenewals + pendingEvents > 0) {
    log.error(
      'ALERT: payments are off but members or payments exist: renewals, expiries and reconciliation are stopped',
      { liveMemberships, openCheckouts, openRenewals, pendingEvents },
    );
    ok = false;
  }
  return ok;
}
