/**
 * Handing legacy ARB memberships over to our scheduler (D46).
 *
 * Every membership has ONE billing owner (memberships.billing_owner): `backend` is charged by
 * our scheduler; `arb` (a stored ARB subscription) and `review` (an ARB subscription may exist)
 * are charged by nothing on our side. A membership moves to `backend` only after every ARB
 * subscription on its customer profile is confirmed not live, so ARB and our scheduler can
 * never both charge it.
 *
 * Every Authorize.Net call here (read or cancel) needs the user's approval for that step
 * (A5, company policy). `planHandover` only reads; `handOverToBackend` with `cancelArb: true`
 * cancels subscriptions. Both are run by a human (scripts/billing-transition.ts).
 */
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { members, membershipChanges, memberships } from '../../db/schema.js';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client.js';
import type { PaymentGateway } from '../../integrations/authorizenet/gateway.js';
import type { Clock } from '../../lib/time.js';
import { billingDay } from './schedule.js';

interface Deps {
  db: Db;
  clock: Clock;
  gateway: PaymentGateway;
}

/** ARB statuses that can still charge (08 §7: a suspended subscription can be reactivated). */
const LIVE_ARB_STATUSES = new Set(['active', 'suspended']);
const LIVE_MEMBERSHIP = ['active', 'past_due', 'pending_review'];

export interface ArbMembershipRow {
  membershipId: string;
  status: string;
  billingOwner: string;
  anetSubscriptionId: string | null;
  nextBillingDate: string | null;
  hasProfile: boolean;
}

/** Memberships not billed by our scheduler yet (read-only, database only). */
export async function listArbMemberships(db: Db): Promise<ArbMembershipRow[]> {
  const rows = await db
    .select({
      membershipId: memberships.id,
      status: memberships.status,
      billingOwner: memberships.billingOwner,
      anetSubscriptionId: memberships.anetSubscriptionId,
      nextBillingDate: memberships.nextBillingDate,
      customerProfileId: members.anetCustomerProfileId,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(inArray(memberships.billingOwner, ['arb', 'review']))
    .orderBy(memberships.nextBillingDate);
  return rows.map(({ customerProfileId, ...r }) => ({
    ...r,
    hasProfile: Boolean(customerProfileId),
  }));
}

export type HandoverResult =
  | { kind: 'already_backend' }
  /** No live ARB subscription (any more): the membership is now billed by our scheduler. */
  | { kind: 'handed_over'; cancelled: string[] }
  /** Read-only answer: these subscriptions are live and must be cancelled first. */
  | { kind: 'needs_cancel'; live: string[] }
  /** Read-only answer: no live subscription; a handover would switch the owner now. */
  | { kind: 'ready'; notLive: string[] }
  /** Nothing changed; a human must look (reason says why). */
  | { kind: 'refused'; reason: string; subscriptionIds?: string[] };

/**
 * Checks the profile's ARB subscriptions and, if allowed, cancels the live ones and moves the
 * membership to `backend`. Refuses when ARB may already have charged the next period (our
 * records would not show it), or when any answer is unclear.
 */
export async function handOverToBackend(
  deps: Deps,
  membershipId: string,
  options: { cancelArb: boolean; actor: string; readOnly?: boolean },
): Promise<HandoverResult> {
  const [row] = await deps.db
    .select({ m: memberships, customerProfileId: members.anetCustomerProfileId })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(eq(memberships.id, membershipId));
  if (!row) return { kind: 'refused', reason: 'NO_MEMBERSHIP' };
  const { m, customerProfileId } = row;
  if (m.billingOwner === 'backend') return { kind: 'already_backend' };

  const live = LIVE_MEMBERSHIP.includes(m.status);
  if (live && m.nextBillingDate && billingDay(deps.clock.now()) >= m.nextBillingDate) {
    // ARB runs on the start date: it may have charged a period our records don't show.
    return { kind: 'refused', reason: 'ARB_MAY_HAVE_CHARGED' };
  }

  let ids: string[];
  try {
    const onProfile = customerProfileId
      ? await deps.gateway.findProfileSubscriptions(customerProfileId)
      : [];
    ids = [...new Set([m.anetSubscriptionId, ...onProfile].filter((x): x is string => Boolean(x)))];
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    return { kind: 'refused', reason: 'PROFILE_LOOKUP_FAILED' };
  }
  if (!customerProfileId && ids.length === 0 && m.billingOwner === 'review') {
    // Without a profile no ARB subscription can exist for it.
    if (options.readOnly) return { kind: 'ready', notLive: [] };
    return switchOwner(deps, m.id, m.billingOwner, [], options.actor);
  }

  const statuses = await Promise.all(ids.map((id) => deps.gateway.getSubscriptionStatus(id)));
  if (statuses.some((s) => s === null)) {
    return { kind: 'refused', reason: 'STATUS_UNKNOWN', subscriptionIds: ids };
  }
  const liveIds = ids.filter((_, i) => LIVE_ARB_STATUSES.has(statuses[i]!));
  if (liveIds.length > 0 && (options.readOnly || !options.cancelArb)) {
    return { kind: 'needs_cancel', live: liveIds };
  }
  if (options.readOnly) return { kind: 'ready', notLive: ids };

  for (const id of liveIds) {
    const res = await deps.gateway.cancelSubscription(id);
    const after = await deps.gateway.getSubscriptionStatus(id);
    if (!res.ok || after === null || LIVE_ARB_STATUSES.has(after)) {
      return { kind: 'refused', reason: 'CANCEL_NOT_CONFIRMED', subscriptionIds: [id] };
    }
  }
  return switchOwner(deps, m.id, m.billingOwner, liveIds, options.actor);
}

async function switchOwner(
  deps: Deps,
  membershipId: string,
  from: string,
  cancelled: string[],
  actor: string,
): Promise<HandoverResult> {
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(memberships)
      .set({ billingOwner: 'backend' })
      .where(
        and(eq(memberships.id, membershipId), inArray(memberships.billingOwner, ['arb', 'review'])),
      )
      .returning({ id: memberships.id });
    if (!row) return { kind: 'already_backend' as const };
    await tx.insert(membershipChanges).values({
      membershipId,
      type: 'status',
      fromValue: { billingOwner: from },
      toValue: { billingOwner: 'backend', cancelledArb: cancelled },
      effectiveAt: deps.clock.now(),
      actor,
      reason: 'billing handed over from ARB to the backend scheduler (D46)',
    });
    return { kind: 'handed_over' as const, cancelled };
  });
}
