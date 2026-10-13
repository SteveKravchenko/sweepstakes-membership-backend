/**
 * Setting up recurring billing (ARB) after a checkout, as a retryable job (D36).
 *
 * Authorize.Net often refuses a subscription for a customer profile created a few seconds
 * earlier with E00040 "The record cannot be found", until the new profile has replicated
 * (seen in the sandbox on 2026-10-09; developer-forum reports say 15–60 s). The checkout
 * tries once; if that fails, the `arb.create` job finishes it. The job ALWAYS looks at the
 * profile's subscriptions first, so a subscription whose create answer was lost is adopted,
 * never created twice. Hardened after an independent review (D37).
 */
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { findTier } from '../../db/queries/catalog';
import { checkoutAttempts, memberships } from '../../db/schema';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client';
import type { PaymentGateway, ProfileIds } from '../../integrations/authorizenet/gateway';
import { firstPeriod, PERIOD_MONTHS, type BillingPeriod } from './periods';

/** The code Authorize.Net returns while a just-created profile isn't usable yet. */
export const PROFILE_NOT_READY = 'E00040';
/**
 * Refusals that mean "no subscription was created". A DENY-list like R2: any other code
 * (including E00012 "duplicate") may hide a subscription, so the next look waits longer.
 */
const NOT_CREATED_CODES = new Set([
  PROFILE_NOT_READY,
  'E00003', // the request could not be parsed
  'E00007', // authentication failed
  'E00013', // a field is invalid
  'E00017', // the start date is in the past
]);
/** First retry after a refused request: a new profile is usually usable within a minute. */
export const ARB_RETRY_DELAY_MS = 60_000;
/**
 * After a request whose outcome is unclear (the subscription may exist), wait as long as for
 * a lost charge answer before trusting "none on the profile" (R3, 08 §13).
 */
export const ARB_UNKNOWN_DELAY_MS = 10 * 60_000;

/** False only for refusals known to create nothing. */
export function mayHaveCreated(code: string): boolean {
  return !NOT_CREATED_CODES.has(code);
}

export interface ArbCreatePayload {
  membershipId: string;
  attemptId: string;
  /** An earlier request may have created it. Informational: the job always checks. */
  checkExistingFirst: boolean;
}

export type ArbJobResult =
  | { kind: 'done'; subscriptionId: string | null; note?: string }
  /** `mayExist`: this run may have created a subscription it didn't hear about. */
  | { kind: 'retry'; code: string; mayExist: boolean }
  /** Retrying can't help; a human has to look (ALERT). */
  | { kind: 'give_up'; code: string; subscriptionId?: string }
  /** Another worker took the job over before the create: this run did nothing. */
  | { kind: 'lost' };

export interface ArbJobOptions {
  /** Re-checks (and extends) this worker's claim right before the create call. */
  keepClaim?: () => Promise<boolean>;
}

export function planName(tier: { name: string }, period: BillingPeriod): string {
  return `Voyage for Good ${tier.name} (${period})`;
}

/** One run of the `arb.create` job for a membership paid at checkout. */
export async function runArbCreateJob(
  deps: { db: Db; gateway: PaymentGateway },
  payload: ArbCreatePayload,
  options: ArbJobOptions = {},
): Promise<ArbJobResult> {
  const [membership] = await deps.db
    .select()
    .from(memberships)
    .where(eq(memberships.id, payload.membershipId))
    .limit(1);
  if (!membership) return { kind: 'give_up', code: 'NO_MEMBERSHIP' };
  if (membership.anetSubscriptionId) {
    return { kind: 'done', subscriptionId: membership.anetSubscriptionId, note: 'already set' };
  }

  const [attempt] = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.id, payload.attemptId))
    .limit(1);
  const charge = attempt?.charge as { profile: ProfileIds | null; chargedAt: string } | null;
  const profile = charge?.profile;
  const active = membership.status === 'active';
  if (!attempt || !charge || !profile) {
    // Without a profile no subscription can exist; an ended membership then needs nothing.
    return active
      ? { kind: 'give_up', code: 'NO_PROFILE' }
      : { kind: 'done', subscriptionId: null, note: `membership ${membership.status}` };
  }
  // The checkout's own values: the plan and price the member paid for.
  const tier = await findTier(deps.db, attempt.tierCode);
  if (!tier) return { kind: 'give_up', code: 'NO_TIER' };

  let subscriptionId: string;
  try {
    const existing = await deps.gateway.findProfileSubscriptions(profile.customerProfileId);
    if (!active) {
      // Ended (e.g. cancelled) before ARB was stored. A subscription from a request whose
      // answer was lost would bill an ended membership: a human must cancel it.
      return existing[0]
        ? { kind: 'give_up', code: 'SUBSCRIPTION_ON_ENDED_MEMBERSHIP', subscriptionId: existing[0] }
        : { kind: 'done', subscriptionId: null, note: `membership ${membership.status}` };
    }
    if (existing.length > 1) {
      // The profile was made by this checkout, so a second subscription would bill twice.
      return { kind: 'give_up', code: 'MULTIPLE_SUBSCRIPTIONS' };
    }
    if (existing[0]) {
      // Adopt only a live one (a human may have cancelled it in the Merchant Interface).
      const status = await deps.gateway.getSubscriptionStatus(existing[0]);
      if (status === null) return { kind: 'retry', code: 'STATUS_UNKNOWN', mayExist: false };
      if (status !== 'active') {
        return { kind: 'give_up', code: 'SUBSCRIPTION_NOT_ACTIVE', subscriptionId: existing[0] };
      }
      subscriptionId = existing[0];
    } else {
      if (options.keepClaim && !(await options.keepClaim())) return { kind: 'lost' };
      // Same request as at checkout: recurring billing starts one period after the charge (D10).
      const period = firstPeriod(new Date(charge.chargedAt), attempt.billingPeriod);
      const result = await deps.gateway.createSubscription({
        refId: `${attempt.invoiceNumber}R`,
        name: planName(tier, attempt.billingPeriod),
        invoiceNumber: `${attempt.invoiceNumber}R`,
        amountCents: attempt.amountCents,
        intervalMonths: PERIOD_MONTHS[attempt.billingPeriod],
        startDate: period.nextBillingDate,
        profile,
      });
      if (result.kind !== 'created') {
        return { kind: 'retry', code: result.code, mayExist: mayHaveCreated(result.code) };
      }
      subscriptionId = result.subscriptionId;
    }
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    // A failed lookup created nothing; a create without an answer may have.
    return { kind: 'retry', code: 'UNKNOWN', mayExist: error.method === 'ARBCreateSubscription' };
  }

  // Stored only while the membership is still active and has no id (never overwrite).
  const [stored] = await deps.db
    .update(memberships)
    .set({ anetSubscriptionId: subscriptionId })
    .where(
      and(
        eq(memberships.id, membership.id),
        isNull(memberships.anetSubscriptionId),
        eq(memberships.status, 'active'),
      ),
    )
    .returning({ id: memberships.id });
  if (!stored) {
    const [now] = await deps.db
      .select({ anetSubscriptionId: memberships.anetSubscriptionId })
      .from(memberships)
      .where(eq(memberships.id, membership.id));
    if (now?.anetSubscriptionId === subscriptionId) return { kind: 'done', subscriptionId };
    // Cancelled during this run, or another id was stored: this subscription is not ours to
    // keep and may bill. A human must check it.
    return { kind: 'give_up', code: 'NOT_STORED', subscriptionId };
  }
  return { kind: 'done', subscriptionId };
}
