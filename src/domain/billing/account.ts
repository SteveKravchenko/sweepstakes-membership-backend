/**
 * The member's account page (M2.4, REQ-SUB-2…4, REQ-SUB-7): the subscription summary and the
 * card update. Renewal off/on and plan changes are in lifecycle.ts; every charge goes through
 * renewals.ts (one try per billing date, D46/D47).
 */
import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { findTier } from '../../db/queries/catalog.js';
import { members, memberships, outbox } from '../../db/schema.js';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client.js';
import type {
  NewStoredCard,
  ProfileCreateOutcome,
  ProfileIds,
  StoredPaymentProfile,
} from '../../integrations/authorizenet/gateway.js';
import { ApiError } from '../../lib/errors.js';
import { billToName } from '../checkout/input.js';
import { log } from '../../lib/log.js';
import { formatUsd } from '../../lib/money.js';
import {
  chargeTry,
  DEFAULT_BILLING_POLICY,
  fixDeadline,
  type BillingDeps,
  type BillingPolicy,
  type TryResult,
} from './renewals.js';

type Membership = typeof memberships.$inferSelect;

const LIVE = ['active', 'past_due'] as const;

/** The membership the account page acts on: the live one (active or past due), or none. */
export async function liveMembership(db: Db, memberId: string): Promise<Membership | null> {
  const [m] = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), inArray(memberships.status, [...LIVE])))
    .orderBy(desc(memberships.startedAt))
    .limit(1);
  return m ?? null;
}

export async function requireLiveMembership(db: Db, memberId: string): Promise<Membership> {
  const m = await liveMembership(db, memberId);
  if (!m) throw new ApiError(409, 'NO_ACTIVE_MEMBERSHIP', 'You have no active membership.');
  return m;
}

export interface SubscriptionView {
  status: Membership['status'];
  tierCode: string;
  tierName: string;
  billingPeriod: Membership['billingPeriod'];
  priceCents: number;
  price: string;
  /** Renewal is off: access until `accessUntil`, never charged again (REQ-SUB-2). */
  cancelAtPeriodEnd: boolean;
  accessUntil: string | null;
  /** The next charge (CT date); null when renewal is off, past due or ended. */
  nextBillingDate: string | null;
  /** A plan change waiting for the next billing date (A11). */
  pendingChange: {
    tierCode: string;
    tierName: string;
    billingPeriod: string;
    priceCents: number;
    /** null while past due: the change waits for the payment to be fixed. */
    effectiveOn: string | null;
  } | null;
  /** A failed charge that can still be fixed: update the card before `fixBefore` (REQ-SUB-7). */
  pastDue: { dueDate: string; fixBefore: string } | null;
  card: { brand: string | null; last4: string | null } | null;
  /** False for legacy ARB memberships: changes go through support (D46). */
  selfService: boolean;
}

/** The summary for the account page: the live membership, else the most recent one. */
export async function subscriptionView(
  deps: { db: Db; policy?: BillingPolicy },
  memberId: string,
): Promise<SubscriptionView | null> {
  const { db } = deps;
  const isLive = sql<number>`case when ${memberships.status} in ('active', 'past_due') then 1 else 0 end`;
  const [m] = await db
    .select()
    .from(memberships)
    .where(eq(memberships.memberId, memberId))
    .orderBy(desc(isLive), desc(memberships.startedAt))
    .limit(1);
  if (!m) return null;
  const [card] = await db
    .select({ brand: members.cardBrand, last4: members.cardLast4 })
    .from(members)
    .where(eq(members.id, memberId));
  const tier = await findTier(db, m.tierCode);
  const pendingTier = m.pendingTierCode ? await findTier(db, m.pendingTierCode) : undefined;

  const renewing = m.status === 'active' && !m.cancelAtPeriodEnd;
  let pastDue: SubscriptionView['pastDue'] = null;
  if (m.status === 'past_due' && m.pastDueDate) {
    const deadline = await fixDeadline(
      db,
      m.id,
      m.pastDueDate,
      deps.policy ?? DEFAULT_BILLING_POLICY,
    );
    pastDue = { dueDate: m.pastDueDate, fixBefore: deadline.toISOString() };
  }
  return {
    status: m.status,
    tierCode: m.tierCode,
    tierName: tier?.name ?? m.tierCode,
    billingPeriod: m.billingPeriod,
    priceCents: m.priceCents,
    price: formatUsd(m.priceCents),
    cancelAtPeriodEnd: m.cancelAtPeriodEnd,
    // Past due: the paid time is over; the membership ends unless the payment is fixed.
    accessUntil:
      m.cancelAtPeriodEnd && m.status === 'active' && m.currentPeriodEndAt
        ? m.currentPeriodEndAt.toISOString()
        : null,
    nextBillingDate: renewing ? m.nextBillingDate : null,
    pendingChange:
      m.pendingTierCode && m.pendingBillingPeriod && m.nextBillingDate && pendingTier
        ? {
            tierCode: m.pendingTierCode,
            tierName: pendingTier.name,
            billingPeriod: m.pendingBillingPeriod,
            priceCents:
              m.pendingBillingPeriod === 'monthly'
                ? pendingTier.monthlyPriceCents
                : pendingTier.annualPriceCents,
            effectiveOn: m.status === 'active' ? m.nextBillingDate : null,
          }
        : null,
    pastDue,
    card: card && (card.brand || card.last4) ? { brand: card.brand, last4: card.last4 } : null,
    selfService: m.billingOwner === 'backend',
  };
}

// ---------------------------------------------------------------------------
// Card update (REQ-SUB-3)
// ---------------------------------------------------------------------------

export interface CardDeps extends BillingDeps {
  /** BILLING_RUN_ENABLED: off means our backend makes no renewal charges, the fix included. */
  billingEnabled: boolean;
  /** Pause between reads of the updated profile (tests pass a no-op). */
  wait?: (ms: number) => Promise<void>;
}

/** Reads of the profile after an update, until the new card shows (CIM can lag, 08 §2). */
const CARD_READ_DELAYS_MS = [0, 1000, 2000];

/**
 * What happened to the missed payment (past due only): `paid`; `held` (fraud review);
 * `declined` (refused); `not_charged` (nothing moved: try again); `processing` (an answer is not
 * in yet, never charged twice: check GET /me/subscription again shortly); `retry_later` (the
 * new card isn't visible at Authorize.Net yet, or something failed before any charge: use
 * POST /me/subscription/fix in a minute); `window_over` (the 7 days have passed: the membership
 * ends); `nothing_due`; `not_attempted` (renewal charges are switched off).
 */
export type FixStatus =
  | 'paid'
  | 'held'
  | 'declined'
  | 'not_charged'
  | 'processing'
  | 'retry_later'
  | 'window_over'
  | 'nothing_due'
  | 'not_attempted';

export interface CardUpdateResult {
  card: { brand: string | null; last4: string | null };
  fix: FixStatus | null;
}

/** The Accept.js nonce was refused (expired, used, malformed): the member enters the card again. */
const NONCE_PROBLEMS = new Set(['E00114', 'E00117']);
/** Our request was refused: a bug, or an address of record Authorize.Net won't take. */
const REQUEST_PROBLEMS = new Set(['E00003', 'E00013', 'E00015']);

function last4(accountNumber: string | null): string | null {
  const match = accountNumber ? /(\d{4})$/.exec(accountNumber) : null;
  return match ? match[1]! : null;
}

type Refusal = { kind: 'declined'; code: string } | { kind: 'error'; code: string };

/** Turns a refusal from Authorize.Net into the member's error (and the right log line). */
function refuse(memberId: string, outcome: Refusal): never {
  if (outcome.kind === 'declined') {
    log.warn('Card update declined', { memberId, code: outcome.code });
    throw new ApiError(
      402,
      'CARD_DECLINED',
      'Your card was declined. Please check the details or use another card.',
    );
  }
  if (NONCE_PROBLEMS.has(outcome.code)) {
    log.warn('Card update: card details refused', { memberId, code: outcome.code });
    throw new ApiError(
      400,
      'CARD_DATA_INVALID',
      'We could not read the card details. Please enter them again.',
    );
  }
  // Every card update would fail the same way, past-due fixes included: someone must look.
  log.error(
    REQUEST_PROBLEMS.has(outcome.code)
      ? 'ALERT: card update request refused'
      : 'Card update refused',
    { memberId, code: outcome.code },
  );
  throw new ApiError(
    502,
    'PAYMENT_PROVIDER_ERROR',
    'The card could not be updated. Please try again later.',
  );
}

/** A lost answer while changing the stored card: the member simply tries again. */
async function unconfirmedOnLoss<T>(memberId: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    log.warn('Card update answer lost', { memberId });
    throw new ApiError(
      503,
      'CARD_UPDATE_UNCONFIRMED',
      'We could not confirm the card update. Please try again.',
    );
  }
}

/**
 * The stored card is missing (deleted at Authorize.Net, or never stored at checkout): store the
 * new card as a new payment profile on the member's customer profile, or as a whole new customer
 * profile if that is gone too. The bank checks the card first (`liveMode`). Review of D55 → D62.
 */
async function storeNewCard(
  deps: CardDeps,
  memberId: string,
  member: { email: string; customerProfileId: string | null },
  card: NewStoredCard,
): Promise<ProfileIds> {
  log.warn('Stored card missing: the new card is stored as a new payment profile', { memberId });
  let outcome: ProfileCreateOutcome = { kind: 'gone' };
  if (member.customerProfileId) {
    const customerProfileId = member.customerProfileId;
    outcome = await unconfirmedOnLoss(memberId, () =>
      deps.gateway.addPaymentProfile(customerProfileId, card),
    );
  }
  if (outcome.kind === 'gone') {
    outcome = await unconfirmedOnLoss(memberId, () =>
      deps.gateway.createCustomerProfile({
        ...card,
        // New each time (≤ 20 chars), so it can never be a duplicate of another profile.
        merchantCustomerId: `VFC${randomBytes(8).toString('hex').toUpperCase()}`,
        email: member.email,
      }),
    );
  }
  if (outcome.kind === 'created') return outcome.profile;
  if (outcome.kind === 'gone') refuse(memberId, { kind: 'error', code: 'E00040' });
  return refuse(memberId, outcome);
}

/**
 * Puts the new card (Accept.js nonce) on the member's stored payment profile, or stores it as a
 * new one when the stored card is missing; the billing address is the address of record (D48; a
 * move goes through the profile, which re-checks the state). While past due, the missed payment
 * is charged right after, through the same one-try-per-billing-date rule as the day-3 retry, so
 * the two can never both charge.
 */
export async function updateCard(
  deps: CardDeps,
  memberId: string,
  opaqueData: { dataDescriptor: string; dataValue: string },
  /** The name on the new card: its bill-to name (K10, D70); else the member's name. */
  nameOnCard?: string,
): Promise<CardUpdateResult> {
  const m = await requireLiveMembership(deps.db, memberId);
  if (m.billingOwner !== 'backend') {
    throw new ApiError(409, 'MEMBERSHIP_STATE', 'Please contact support to update your card.');
  }
  const [member] = await deps.db
    .select({
      email: members.email,
      firstName: members.firstName,
      lastName: members.lastName,
      address: members.addressLine1,
      city: members.city,
      state: members.state,
      zip: members.zip,
      customerProfileId: members.anetCustomerProfileId,
      paymentProfileId: members.anetPaymentProfileId,
    })
    .from(members)
    .where(eq(members.id, memberId));
  if (!member) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');
  const billTo = {
    ...billToName(nameOnCard, member),
    address: member.address,
    city: member.city,
    state: member.state,
    zip: member.zip,
  };
  const ids =
    member.customerProfileId && member.paymentProfileId
      ? { customerProfileId: member.customerProfileId, paymentProfileId: member.paymentProfileId }
      : null;

  let previous: StoredPaymentProfile | null = null;
  if (ids) {
    try {
      previous = await deps.gateway.getPaymentProfile(ids);
    } catch (error) {
      if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
      throw new ApiError(
        503,
        'PAYMENT_PROVIDER_ERROR',
        'We could not reach the payment service. Please try again in a few minutes.',
      );
    }
  }

  type Result = {
    profile: ProfileIds;
    stored: StoredPaymentProfile | null;
    changed: boolean;
    replaced: boolean;
  };
  const fresh = async (): Promise<Result> => {
    const created = await storeNewCard(deps, memberId, member, { billTo, opaqueData });
    // A brand-new profile holds only the new card: no stale-card question, no wait.
    const read = await deps.gateway.getPaymentProfile(created).catch(() => null);
    // Not readable yet = Authorize.Net may still be catching up: a fix now could be refused as
    // "profile gone" on a good card, so the member pays a minute later (retry_later).
    return { profile: created, stored: read, changed: read !== null, replaced: true };
  };
  let result: Result;
  if (ids && previous) {
    const current = previous;
    const outcome = await unconfirmedOnLoss(memberId, () =>
      deps.gateway.updatePaymentProfile({ profile: ids, previous: current, billTo, opaqueData }),
    );
    if (outcome.kind === 'error' && outcome.code === 'E00040') {
      result = await fresh(); // gone between the read and the update
    } else if (outcome.kind !== 'updated') {
      refuse(memberId, outcome);
    } else {
      // Stored profiles have been seen to lag right after a change (08 §2): read until the card
      // differs from the one before, so the fix below charges the NEW card. Unchanged after the
      // last read = the same card was entered again, or the change isn't visible yet.
      const read = await readUpdatedCard(deps, ids, current);
      result = { profile: ids, ...read, replaced: false };
    }
  } else {
    result = await fresh();
  }
  const { profile, stored, changed, replaced } = result;

  const card = { brand: stored?.accountType ?? null, last4: last4(stored?.accountNumber ?? null) };
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    await tx
      .update(members)
      .set({
        cardBrand: card.brand,
        cardLast4: card.last4,
        cardExp: null,
        ...(replaced
          ? {
              anetCustomerProfileId: profile.customerProfileId,
              anetPaymentProfileId: profile.paymentProfileId,
            }
          : {}),
      })
      .where(eq(members.id, memberId));
    await tx
      .insert(outbox)
      .values({
        type: 'email.card_updated',
        payload: { memberId, membershipId: m.id },
        dedupeKey: `email.card_updated:${memberId}:${now.toISOString()}`,
      })
      .onConflictDoNothing();
  });
  log.info('Card updated', { memberId, membershipId: m.id, newStoredCard: replaced });

  if (m.status !== 'past_due') return { card, fix: null };
  if (!deps.billingEnabled) {
    log.warn('Card updated while past due, but renewal charges are off', { membershipId: m.id });
    return { card, fix: 'not_attempted' };
  }
  if (!changed) {
    // Charging now could hit the old, declined card: the member pays with
    // POST /me/subscription/fix a minute later (the same card entered again also works then).
    log.warn('Card update not visible yet; fix left to the member', { membershipId: m.id });
    return { card, fix: 'retry_later' };
  }
  return { card, fix: await chargeMissedPayment(deps, m.id) };
}

async function readUpdatedCard(
  deps: CardDeps,
  profile: { customerProfileId: string; paymentProfileId: string },
  previous: StoredPaymentProfile,
): Promise<{ stored: StoredPaymentProfile | null; changed: boolean }> {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let stored: StoredPaymentProfile | null = null;
  for (const delay of CARD_READ_DELAYS_MS) {
    if (delay > 0) await wait(delay);
    stored = await deps.gateway.getPaymentProfile(profile).catch(() => null);
    if (
      stored &&
      (stored.accountNumber !== previous.accountNumber ||
        stored.accountType !== previous.accountType)
    ) {
      return { stored, changed: true };
    }
  }
  return { stored, changed: false };
}

/**
 * Pay the missed charge with the card on file (POST /me/subscription/fix): after `retry_later`,
 * or when the bank refused for a reason that is gone now. The same one-try rule applies.
 */
export async function payMissedPayment(deps: CardDeps, memberId: string): Promise<FixStatus> {
  const m = await requireLiveMembership(deps.db, memberId);
  if (m.status !== 'past_due') {
    throw new ApiError(409, 'MEMBERSHIP_STATE', 'There is no payment to fix.');
  }
  if (m.billingOwner !== 'backend') {
    throw new ApiError(409, 'MEMBERSHIP_STATE', 'Please contact support about this payment.');
  }
  if (!deps.billingEnabled) return 'not_attempted';
  return chargeMissedPayment(deps, m.id);
}

async function chargeMissedPayment(deps: BillingDeps, membershipId: string): Promise<FixStatus> {
  let result: TryResult;
  try {
    result = await chargeTry(deps, membershipId, 'fix');
  } catch (error) {
    // If a try was opened, the daily run finishes it and the one-try rule stops a second
    // charge, so trying again later is always safe.
    log.error('Fix charge failed', { membershipId, error });
    return 'retry_later';
  }
  switch (result.kind) {
    case 'approved':
      return 'paid';
    case 'held':
      return 'held';
    case 'declined':
      return 'declined';
    case 'failed':
      return 'not_charged';
    case 'unknown':
      return 'processing';
    case 'skipped':
      // A charge for this month may be in flight or done: never suggest paying again.
      if (['open_or_done', 'try_exists', 'lease_lost'].includes(result.reason)) return 'processing';
      return result.reason === 'fix_window_over' ? 'window_over' : 'nothing_due';
  }
}
