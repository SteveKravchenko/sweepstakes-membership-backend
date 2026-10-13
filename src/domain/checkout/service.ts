/**
 * Checkout orchestration (REQ-CHK-4/5/6, REQ-CHK-10, 04 §6, docs/08 §13, D34).
 *
 * The rules this file exists to keep:
 * 1. NEVER CHARGE TWICE. One attempt per Idempotency-Key; one request works on it at a time
 *    (a lease with a token that every write checks); a charge whose outcome is unknown is
 *    looked up by invoice number, and only a SUCCESSFUL lookup that finds nothing, made long
 *    enough after the call, allows another charge. A new checkout for the same email settles
 *    any open attempt first.
 * 2. NO CHARGE WITHOUT A RECORD. The charge result is saved right after the gateway answers,
 *    and the member details travel with the attempt (encrypted), so any later request can
 *    finish recording the membership.
 *
 * States: charging → charged | held_for_review | declined | failed → recorded → completed.
 * Hardened after the independent review of 2026-10-08 (findings referenced as "Rn").
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppConfig } from '../../config/env';
import type { Db } from '../../db/client';
import { findTier, getCurrentSweepstakes, type TierRecord } from '../../db/queries/catalog';
import {
  checkoutAttempts,
  consents,
  LIVE_MEMBERSHIP_STATUSES,
  members,
  membershipChanges,
  memberships,
  outbox,
  payments,
} from '../../db/schema';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client';
import {
  MAX_LOOKUP_AGE_MS,
  type PaymentGateway,
  type ProfileIds,
  type TransactionDetails,
} from '../../integrations/authorizenet/gateway';
import { FieldCipher } from '../../lib/crypto';
import { ApiError, type ErrorCode } from '../../lib/errors';
import { log } from '../../lib/log';
import type { Clock } from '../../lib/time';
import { firstPeriod, PERIOD_MONTHS, type BillingPeriod } from '../billing/periods';
import {
  ARB_RETRY_DELAY_MS,
  ARB_UNKNOWN_DELAY_MS,
  mayHaveCreated,
  planName,
  PROFILE_NOT_READY,
  type ArbCreatePayload,
} from '../billing/recurring';
import { assertEligible, assertEnrollmentOpen } from '../eligibility';
import { formatUsPhone, normalizeEmail } from '../members/contact';
import { planVariant } from '../plans';
import { consentRecords } from './consents';
import { checkoutRequestHash, type CheckoutInput } from './input';

/**
 * How long one request may work on an attempt before another may take over. Every gateway
 * call is renewed first and is bounded by the client timeout (25 s), so a holder never works
 * past its lease. The function's maxDuration must stay below this (deploy, M4.6).
 */
export const LEASE_MS = 120_000;
/**
 * Wait this long after a charge call STARTED before trusting "not found" from a lookup: the
 * call can take up to the 25 s client timeout, Authorize.Net can be slower than that, and its
 * lists can lag (08 §1, §13; R3).
 */
export const LOOKUP_DELAY_MS = 10 * 60_000;
/** A completed key replays its answer (and a new session) only this long (R11). */
export const REPLAY_WINDOW_MS = 60 * 60_000;

const TERMINAL_STATES: Array<Attempt['state']> = ['completed', 'declined', 'failed'];
const PAYLOAD_CONTEXT = 'checkout_attempts.payload';

type Attempt = typeof checkoutAttempts.$inferSelect;
type OpaqueData = CheckoutInput['payment']['opaqueData'];
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Saved on the attempt as soon as the gateway answers. No card data. */
export interface ChargeRecord {
  transId: string;
  authCode: string | null;
  accountNumber: string | null;
  accountType: string | null;
  profile: ProfileIds | null;
  chargedAt: string;
  held: boolean;
}

/** Travels with the attempt, encrypted, until it ends (REQ-CHK-6). */
interface AttemptPayload {
  member: CheckoutInput['member'];
  consentsVersion: string;
  ip: string;
  userAgent: string | null;
}

/** The response body. Contains no PII, so it is stored for replays. */
export interface CheckoutResponse {
  status: 'active' | 'pending_review';
  membership: {
    tier: string;
    tierName: string;
    billingPeriod: BillingPeriod;
    priceCents: number;
    currentPeriodEndAt: string;
    nextBillingDate: string;
  };
  emailVerified: boolean;
}

export interface CheckoutDeps {
  db: Db;
  clock: Clock;
  config: AppConfig;
  gateway: PaymentGateway;
}

export interface CheckoutMeta {
  idempotencyKey: string;
  ip: string;
  userAgent: string | undefined;
  /** The logged-in member making this request, if any (a returning email must be logged in). */
  sessionMemberId: string | null;
}

const FAILURES: Partial<Record<ErrorCode, [ContentfulStatusCode, string]>> = {
  CARD_DECLINED: [402, 'Your card was declined. Please check the details or use another card.'],
  PAYMENT_PROVIDER_ERROR: [
    502,
    'We could not process your payment. Please re-enter your card details and try again.',
  ],
  PAYMENT_UNCONFIRMED: [
    503,
    'We could not confirm your payment yet. Please wait a few minutes and submit again, or contact support. Do not start a new checkout.',
  ],
  CHECKOUT_IN_PROGRESS: [409, 'Your checkout is still being processed. Please wait a moment.'],
  ALREADY_MEMBER: [409, 'This email already has a membership. Please log in instead.'],
  LOGIN_REQUIRED: [
    409,
    'You already have an account with this email. Please log in first, then join again.',
  ],
};

function failure(code: ErrorCode): ApiError {
  const [status, message] = FAILURES[code] ?? FAILURES.PAYMENT_PROVIDER_ERROR!;
  return new ApiError(status, code, message);
}

/** This request no longer holds the attempt's lease: stop and let the holder finish (R4). */
class LeaseLostError extends Error {
  override name = 'LeaseLostError';
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function runCheckout(
  deps: CheckoutDeps,
  input: CheckoutInput,
  meta: CheckoutMeta,
): Promise<{ memberId: string; body: CheckoutResponse }> {
  try {
    return await checkout(deps, input, meta);
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    log.warn('Checkout lost its lease; another request is finishing it');
    throw failure('CHECKOUT_IN_PROGRESS');
  }
}

async function checkout(
  deps: CheckoutDeps,
  input: CheckoutInput,
  meta: CheckoutMeta,
): Promise<{ memberId: string; body: CheckoutResponse }> {
  const requestHash = checkoutRequestHash(input, deps.config.LOOKUP_HMAC_KEY);
  const [existing] = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.idempotencyKey, meta.idempotencyKey))
    .limit(1);

  if (existing) {
    // A repeat of an earlier request (double-click, network retry): T26.
    if (existing.requestHash !== requestHash) {
      throw new ApiError(
        422,
        'VALIDATION',
        'This Idempotency-Key was already used for a different checkout.',
        'Idempotency-Key',
      );
    }
    return finish(
      deps,
      await afterMoneyMayMove(existing.id, () => resume(deps, existing, input.payment.opaqueData)),
    );
  }

  // Server-side checks, before any money moves (REQ-ELIG-1/2/5).
  const now = deps.clock.now();
  const tier = await findTier(deps.db, input.tier);
  if (!tier?.active) throw new ApiError(422, 'VALIDATION', 'tier is not a valid tier', 'tier');
  assertEnrollmentOpen(
    await getCurrentSweepstakes(deps.db, now),
    now,
    deps.config.ENROLLMENT_FORCE_OPEN,
  );
  assertEligible({ dob: input.member.dob, state: input.member.state }, now);

  const email = normalizeEmail(input.member.email);
  // An earlier attempt for this email may have charged without us knowing: settle it first.
  await settleOpenAttempts(deps, email);
  const attempt = await createAttempt(deps, input, meta, requestHash, tier, email);
  return finish(
    deps,
    await afterMoneyMayMove(attempt.id, () =>
      chargeAttempt(deps, attempt, input.payment.opaqueData),
    ),
  );
}

/**
 * Once a charge may have happened, an unexpected error must not look like "nothing happened":
 * alert a human and tell the member to wait / contact support, not to retry with a new card (R8).
 */
async function afterMoneyMayMove(attemptId: string, run: () => Promise<Attempt>): Promise<Attempt> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ApiError || error instanceof LeaseLostError) throw error;
    log.error('ALERT: checkout failed after the charge step began', { attemptId, error });
    throw failure('PAYMENT_UNCONFIRMED');
  }
}

function finish(
  deps: CheckoutDeps,
  attempt: Attempt,
): { memberId: string; body: CheckoutResponse } {
  if (attempt.state === 'completed' && attempt.memberId && attempt.result) {
    const age = deps.clock.now().getTime() - (attempt.completedAt?.getTime() ?? 0);
    // An old key no longer hands out a session: log in instead (R11).
    if (age > REPLAY_WINDOW_MS) throw failure('ALREADY_MEMBER');
    return { memberId: attempt.memberId, body: attempt.result as CheckoutResponse };
  }
  if (attempt.state === 'declined' || attempt.state === 'failed') {
    throw failure((attempt.errorCode as ErrorCode | null) ?? 'PAYMENT_PROVIDER_ERROR');
  }
  throw failure('CHECKOUT_IN_PROGRESS');
}

// ---------------------------------------------------------------------------
// Attempts, leases, guarded writes
// ---------------------------------------------------------------------------

function cipherFor(config: AppConfig): FieldCipher {
  return new FieldCipher(config.FIELD_ENCRYPTION_KEYS);
}

/** `VFG` + 16 hex = 19 alphanumeric chars: fits invoiceNumber, refId and customer id (≤ 20). */
function newInvoiceNumber(): string {
  return `VFG${randomBytes(8).toString('hex').toUpperCase()}`;
}

function tooEarlyToLookUp(deps: CheckoutDeps, attempt: Attempt): boolean {
  const started = attempt.chargeAttemptedAt;
  return Boolean(started && deps.clock.now().getTime() - started.getTime() < LOOKUP_DELAY_MS);
}

/**
 * Writes to an attempt only while this request still holds its lease (and, if given, the
 * attempt is still in `expectedState`). Throws LeaseLostError otherwise (R4).
 */
async function updateAttempt(
  db: Db | Tx,
  attempt: Attempt,
  set: Partial<typeof checkoutAttempts.$inferInsert>,
  expectedState?: Attempt['state'],
): Promise<Attempt> {
  const [row] = await db
    .update(checkoutAttempts)
    .set(set)
    .where(
      and(
        eq(checkoutAttempts.id, attempt.id),
        attempt.leaseToken
          ? eq(checkoutAttempts.leaseToken, attempt.leaseToken)
          : isNull(checkoutAttempts.leaseToken),
        expectedState ? eq(checkoutAttempts.state, expectedState) : undefined,
      ),
    )
    .returning();
  if (!row) throw new LeaseLostError(`Lease lost on checkout attempt ${attempt.id}`);
  return row;
}

/** Extends the lease before a gateway call, so the call always finishes inside it. */
function renewLease(deps: CheckoutDeps, attempt: Attempt): Promise<Attempt> {
  return updateAttempt(deps.db, attempt, {
    lockedUntil: new Date(deps.clock.now().getTime() + LEASE_MS),
  });
}

async function createAttempt(
  deps: CheckoutDeps,
  input: CheckoutInput,
  meta: CheckoutMeta,
  requestHash: string,
  tier: TierRecord,
  email: string,
): Promise<Attempt> {
  const now = deps.clock.now();
  const payload: AttemptPayload = {
    member: input.member,
    consentsVersion: input.consents.version,
    ip: meta.ip,
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
  };
  return deps.db.transaction(async (tx) => {
    // Serialize checkouts for the same email, so two tabs can't both pass the checks below.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`checkout:${email}`}))`);

    const [live] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .innerJoin(members, eq(members.id, memberships.memberId))
      .where(
        and(
          eq(members.emailNormalized, email),
          inArray(memberships.status, LIVE_MEMBERSHIP_STATUSES),
        ),
      )
      .limit(1);
    if (live) throw failure('ALREADY_MEMBER');

    // A returning email (ended membership) may only buy again while logged in as that account,
    // or a stranger could take it over: get a session and overwrite its details (D40 review).
    const [account] = await tx
      .select({ id: members.id })
      .from(members)
      .where(eq(members.emailNormalized, email))
      .limit(1);
    if (account && account.id !== meta.sessionMemberId) throw failure('LOGIN_REQUIRED');

    const [open] = await tx
      .select({ id: checkoutAttempts.id })
      .from(checkoutAttempts)
      .where(
        and(
          eq(checkoutAttempts.emailNormalized, email),
          notInArray(checkoutAttempts.state, TERMINAL_STATES),
        ),
      )
      .limit(1);
    if (open) throw failure('CHECKOUT_IN_PROGRESS');

    const [row] = await tx
      .insert(checkoutAttempts)
      .values({
        idempotencyKey: meta.idempotencyKey,
        requestHash,
        emailNormalized: email,
        tierCode: tier.code,
        billingPeriod: input.period,
        amountCents: planVariant(tier, input.period).priceCents,
        invoiceNumber: newInvoiceNumber(),
        state: 'charging',
        lockedUntil: new Date(now.getTime() + LEASE_MS),
        leaseToken: randomUUID(),
        payloadEnc: cipherFor(deps.config).encrypt(JSON.stringify(payload), PAYLOAD_CONTEXT),
      })
      .onConflictDoNothing({ target: checkoutAttempts.idempotencyKey })
      .returning();
    // The same key raced us in another request.
    if (!row) throw failure('CHECKOUT_IN_PROGRESS');
    return row;
  });
}

/** Takes the lease (with a fresh token) if no other request holds it. */
async function claimLease(deps: CheckoutDeps, id: string): Promise<Attempt | null> {
  const now = deps.clock.now();
  const [row] = await deps.db
    .update(checkoutAttempts)
    .set({ lockedUntil: new Date(now.getTime() + LEASE_MS), leaseToken: randomUUID() })
    .where(
      and(
        eq(checkoutAttempts.id, id),
        notInArray(checkoutAttempts.state, TERMINAL_STATES),
        or(isNull(checkoutAttempts.lockedUntil), lt(checkoutAttempts.lockedUntil, now)),
      ),
    )
    .returning();
  return row ?? null;
}

async function resume(
  deps: CheckoutDeps,
  attempt: Attempt,
  nonce: OpaqueData | null,
): Promise<Attempt> {
  if (TERMINAL_STATES.includes(attempt.state)) return attempt;
  // Don't take the lease just to say "too early" (R9).
  if (attempt.state === 'charging' && tooEarlyToLookUp(deps, attempt)) {
    throw failure('PAYMENT_UNCONFIRMED');
  }
  const claimed = await claimLease(deps, attempt.id);
  if (!claimed) throw failure('CHECKOUT_IN_PROGRESS');
  return advance(deps, claimed, nonce);
}

/** Finishes earlier unfinished attempts for this email before a new one may charge. */
async function settleOpenAttempts(deps: CheckoutDeps, email: string): Promise<void> {
  const open = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(
      and(
        eq(checkoutAttempts.emailNormalized, email),
        notInArray(checkoutAttempts.state, TERMINAL_STATES),
      ),
    );
  for (const attempt of open) {
    try {
      await resume(deps, attempt, null);
    } catch (error) {
      if (error instanceof ApiError || error instanceof LeaseLostError) throw error;
      // A stuck attempt (e.g. charged but can't be recorded) blocks new charges for this
      // email until a human looks at it (R8).
      log.error('ALERT: open checkout attempt could not be settled', {
        attemptId: attempt.id,
        state: attempt.state,
        transId: attempt.anetTransactionId,
        error,
      });
      throw failure('CHECKOUT_IN_PROGRESS');
    }
  }
}

/** Moves a claimed attempt as far as it can go. */
async function advance(
  deps: CheckoutDeps,
  attempt: Attempt,
  nonce: OpaqueData | null,
): Promise<Attempt> {
  let current = attempt;
  if (current.state === 'charging') current = await resolveUnknownCharge(deps, current, nonce);
  if (current.state === 'charged' || current.state === 'held_for_review') {
    current = await record(deps, current);
  }
  if (current.state === 'recorded') current = await subscribe(deps, current);
  return current;
}

async function endAttempt(
  deps: CheckoutDeps,
  attempt: Attempt,
  state: 'declined' | 'failed',
  errorCode: ErrorCode,
  transId: string | null,
  { keepPayload = false }: { keepPayload?: boolean } = {},
): Promise<Attempt> {
  const row = await updateAttempt(
    deps.db,
    attempt,
    {
      state,
      errorCode,
      anetTransactionId: transId,
      completedAt: deps.clock.now(),
      lockedUntil: null,
      // Kept when the end came from a lookup, so reconciliation could still record a charge
      // we missed (R10). Purged by the retention job (M4).
      payloadEnc: keepPayload ? attempt.payloadEnc : null,
    },
    'charging',
  );
  log.info('Checkout ended', { attemptId: attempt.id, state, errorCode });
  return row;
}

function readPayload(deps: CheckoutDeps, attempt: Attempt): AttemptPayload {
  if (!attempt.payloadEnc) throw new Error(`Checkout attempt ${attempt.id} has no payload`);
  return JSON.parse(
    cipherFor(deps.config).decrypt(attempt.payloadEnc, PAYLOAD_CONTEXT),
  ) as AttemptPayload;
}

// ---------------------------------------------------------------------------
// Charging
// ---------------------------------------------------------------------------

async function chargeAttempt(
  deps: CheckoutDeps,
  attempt: Attempt,
  nonce: OpaqueData,
): Promise<Attempt> {
  const payload = readPayload(deps, attempt);
  const tier = (await findTier(deps.db, attempt.tierCode))!;
  const m = payload.member;
  const chargedAt = deps.clock.now();
  const current = await updateAttempt(
    deps.db,
    attempt,
    { chargeAttemptedAt: chargedAt, lockedUntil: new Date(chargedAt.getTime() + LEASE_MS) },
    'charging',
  );

  let outcome;
  try {
    outcome = await deps.gateway.chargeWithNewProfile({
      refId: current.invoiceNumber,
      invoiceNumber: current.invoiceNumber,
      description: planName(tier, current.billingPeriod),
      amountCents: current.amountCents,
      opaqueData: nonce,
      // A new CIM customer per attempt avoids duplicate-profile errors on re-enrolment (D34).
      customerId: current.invoiceNumber,
      email: m.email,
      billTo: {
        firstName: m.firstName,
        lastName: m.lastName,
        address: m.addressLine1,
        city: m.city,
        state: m.state,
        zip: m.zip,
        phoneNumber: formatUsPhone(m.phone),
      },
      customerIp: payload.ip,
    });
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    log.error('Checkout charge outcome unknown', { attemptId: current.id, reason: error.message });
    throw failure('PAYMENT_UNCONFIRMED');
  }

  log.info('Checkout charge answered', { attemptId: current.id, outcome: outcome.kind });
  switch (outcome.kind) {
    case 'approved':
    case 'held_for_review':
      return advance(
        deps,
        await saveCharge(deps, current, {
          transId: outcome.transId,
          authCode: outcome.kind === 'approved' ? outcome.authCode : null,
          accountNumber: outcome.accountNumber,
          accountType: outcome.accountType,
          profile: outcome.profile,
          chargedAt: chargedAt.toISOString(),
          held: outcome.kind === 'held_for_review',
        }),
        null,
      );
    case 'declined':
      return endAttempt(
        deps,
        current,
        'declined',
        outcome.cardProblem ? 'CARD_DECLINED' : 'PAYMENT_PROVIDER_ERROR',
        outcome.transId,
      );
    case 'error':
      return endAttempt(deps, current, 'failed', 'PAYMENT_PROVIDER_ERROR', null);
    case 'unknown': {
      // Reason 11 points at the original charge: adopt it if it is ours and went through (R7).
      const original = outcome.transId
        ? await safeDetails(deps, outcome.transId, current.invoiceNumber)
        : null;
      if (original && (original.outcome === 'charged' || original.outcome === 'held')) {
        return advance(deps, await adoptTransaction(deps, current, original, chargedAt), null);
      }
      log.error('Checkout charge outcome unknown', {
        attemptId: current.id,
        reason: outcome.reason,
      });
      throw failure('PAYMENT_UNCONFIRMED');
    }
  }
}

/** Transaction details, only if they belong to this attempt's invoice; never throws. */
async function safeDetails(
  deps: CheckoutDeps,
  transId: string,
  invoiceNumber: string,
): Promise<TransactionDetails | null> {
  const details = await deps.gateway.getTransactionDetails(transId).catch(() => null);
  return details && details.invoiceNumber === invoiceNumber ? details : null;
}

function adoptTransaction(
  deps: CheckoutDeps,
  attempt: Attempt,
  found: Pick<
    TransactionDetails,
    'transId' | 'outcome' | 'accountNumber' | 'accountType' | 'profile'
  >,
  chargedAt: Date,
): Promise<Attempt> {
  log.info('Checkout: adopting the earlier charge, not charging again', {
    attemptId: attempt.id,
  });
  return saveCharge(deps, attempt, {
    transId: found.transId,
    authCode: null,
    accountNumber: found.accountNumber,
    accountType: found.accountType,
    profile: found.profile,
    chargedAt: chargedAt.toISOString(),
    held: found.outcome === 'held',
  });
}

/** The critical write right after a successful charge, then a profile fallback (08 §2.6). */
async function saveCharge(
  deps: CheckoutDeps,
  attempt: Attempt,
  charge: ChargeRecord,
): Promise<Attempt> {
  const state = charge.held ? 'held_for_review' : 'charged';
  let saved = await updateAttempt(
    deps.db,
    attempt,
    { state, anetTransactionId: charge.transId, charge },
    'charging',
  );

  if (!charge.profile && !charge.held) {
    saved = await renewLease(deps, saved);
    const profile = await deps.gateway
      .createProfileFromTransaction(charge.transId)
      .catch((error: unknown) => {
        if (error instanceof GatewayUnknownOutcomeError) return null;
        throw error;
      });
    if (profile)
      saved = await updateAttempt(deps.db, saved, { charge: { ...charge, profile } }, state);
  }
  return saved;
}

/** `charging` with no answer: find out what happened before doing anything else. */
async function resolveUnknownCharge(
  deps: CheckoutDeps,
  attempt: Attempt,
  nonce: OpaqueData | null,
): Promise<Attempt> {
  const now = deps.clock.now();
  const startedAt = attempt.chargeAttemptedAt;
  // The charge call was never made (we stopped before it): safe to charge, or to drop.
  if (!startedAt) {
    return nonce
      ? chargeAttempt(deps, attempt, nonce)
      : endAttempt(deps, attempt, 'failed', 'PAYMENT_PROVIDER_ERROR', null);
  }
  if (tooEarlyToLookUp(deps, attempt)) throw failure('PAYMENT_UNCONFIRMED');
  if (now.getTime() - startedAt.getTime() > MAX_LOOKUP_AGE_MS) {
    log.error('ALERT: checkout outcome unknown and too old to look up', { attemptId: attempt.id });
    throw failure('PAYMENT_UNCONFIRMED');
  }

  const current = await renewLease(deps, attempt);
  let found;
  try {
    found = await deps.gateway.findTransactionsByInvoice(current.invoiceNumber, startedAt, now);
  } catch (error) {
    if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
    // A failed lookup proves nothing (R1).
    log.error('ALERT: checkout lookup failed', { attemptId: current.id, reason: error.message });
    throw failure('PAYMENT_UNCONFIRMED');
  }

  const hit = found.find((t) => t.outcome === 'charged') ?? found.find((t) => t.outcome === 'held');
  if (hit) {
    const details = await safeDetails(deps, hit.transId, current.invoiceNumber);
    return adoptTransaction(
      deps,
      current,
      {
        transId: hit.transId,
        outcome: hit.outcome,
        accountNumber: details?.accountNumber ?? null,
        accountType: details?.accountType ?? null,
        profile: details?.profile ?? null,
      },
      startedAt,
    );
  }
  // A status we don't recognise is never "not charged" (R2).
  if (found.some((t) => t.outcome === 'unclear')) {
    log.error('ALERT: checkout found a transaction in an unclear state', {
      attemptId: current.id,
      statuses: found.map((t) => t.status),
    });
    throw failure('PAYMENT_UNCONFIRMED');
  }
  if (found.length > 0) {
    return endAttempt(deps, current, 'declined', 'CARD_DECLINED', found[0]!.transId, {
      keepPayload: true,
    });
  }
  // A successful lookup, long after the call, found nothing: nothing was charged. A repeat
  // of the same request may try again; the same invoice number keeps Authorize.Net's
  // duplicate check in play (08 §3).
  return nonce
    ? chargeAttempt(deps, current, nonce)
    : endAttempt(deps, current, 'failed', 'PAYMENT_PROVIDER_ERROR', null, { keepPayload: true });
}

// ---------------------------------------------------------------------------
// Recording (one DB transaction) and recurring billing
// ---------------------------------------------------------------------------

function last4(accountNumber: string | null): string | null {
  const match = accountNumber ? /(\d{4})$/.exec(accountNumber) : null;
  return match ? match[1]! : null;
}

async function record(deps: CheckoutDeps, attempt: Attempt): Promise<Attempt> {
  const charge = attempt.charge as ChargeRecord;
  const payload = readPayload(deps, attempt);
  const tier = (await findTier(deps.db, attempt.tierCode))!;
  const cipher = cipherFor(deps.config);
  const now = deps.clock.now();
  const chargedAt = new Date(charge.chargedAt);
  const period = firstPeriod(chargedAt, attempt.billingPeriod);
  const plan = planVariant(tier, attempt.billingPeriod);
  const m = payload.member;
  const email = normalizeEmail(m.email);

  return deps.db.transaction(async (tx) => {
    const details = {
      email: m.email,
      firstName: m.firstName,
      lastName: m.lastName,
      dobEnc: cipher.encrypt(m.dob, 'members.dob'),
      phoneEnc: cipher.encrypt(m.phone, 'members.phone'),
      addressLine1: m.addressLine1,
      city: m.city,
      state: m.state,
      zip: m.zip,
      anetCustomerProfileId: charge.profile?.customerProfileId ?? null,
      anetPaymentProfileId: charge.profile?.paymentProfileId ?? null,
      cardLast4: last4(charge.accountNumber),
      cardBrand: charge.accountType,
    };

    // A returning member (no live membership, checked before charging) keeps their account.
    const [existing] = await tx
      .select({ id: members.id, emailVerifiedAt: members.emailVerifiedAt })
      .from(members)
      .where(eq(members.emailNormalized, email))
      .limit(1)
      .for('update');
    let memberId: string;
    if (existing) {
      await tx.update(members).set(details).where(eq(members.id, existing.id));
      memberId = existing.id;
    } else {
      const [row] = await tx
        .insert(members)
        .values({ ...details, emailNormalized: email })
        .returning({ id: members.id });
      memberId = row!.id;
    }

    const status = charge.held ? 'pending_review' : 'active';
    const [membership] = await tx
      .insert(memberships)
      .values({
        memberId,
        tierCode: tier.code,
        billingPeriod: attempt.billingPeriod,
        status,
        priceCents: attempt.amountCents,
        currentPeriodStartAt: period.start,
        currentPeriodEndAt: period.end,
        startedAt: chargedAt,
      })
      .returning({ id: memberships.id });
    const membershipId = membership!.id;

    const [payment] = await tx
      .insert(payments)
      .values({
        membershipId,
        anetTransactionId: charge.transId,
        kind: 'initial',
        status: charge.held ? 'held_for_review' : 'captured',
        amountCents: attempt.amountCents,
        periodStartAt: period.start,
        periodEndAt: period.end,
        submittedAt: chargedAt,
      })
      .returning({ id: payments.id });

    await tx.insert(membershipChanges).values({
      membershipId,
      type: 'created',
      toValue: {
        tierCode: tier.code,
        billingPeriod: attempt.billingPeriod,
        priceCents: attempt.amountCents,
        status,
      },
      effectiveAt: chargedAt,
      actor: 'member',
    });

    // Proof of the three checkboxes, with the exact wording (REQ-ELIG-3).
    await tx.insert(consents).values(
      consentRecords(payload.consentsVersion, plan.autoRenewLine).map((c) => ({
        checkoutAttemptId: attempt.id,
        memberId,
        kind: c.kind,
        text: c.text,
        textVersion: payload.consentsVersion,
        acceptedAt: attempt.createdAt,
        ipEnc: cipher.encrypt(payload.ip, 'consents.ip'),
        userAgent: payload.userAgent,
      })),
    );

    // Emails are sent by the outbox (M3). Held payments get nothing yet (D27).
    if (!charge.held) {
      await tx
        .insert(outbox)
        .values([
          {
            type: 'email.welcome',
            payload: { memberId, membershipId },
            dedupeKey: `email.welcome:${membershipId}`,
          },
          {
            type: 'email.receipt',
            payload: { paymentId: payment!.id },
            dedupeKey: `email.receipt:${payment!.id}`,
          },
        ])
        .onConflictDoNothing();
    }

    const result: CheckoutResponse = {
      status,
      membership: {
        tier: tier.code,
        tierName: tier.name,
        billingPeriod: attempt.billingPeriod,
        priceCents: attempt.amountCents,
        currentPeriodEndAt: period.end.toISOString(),
        nextBillingDate: period.nextBillingDate,
      },
      emailVerified: Boolean(existing?.emailVerifiedAt),
    };

    // A held payment stops here: no recurring billing until it is approved (T33, D27).
    // Guarded: if the lease was lost, the whole transaction rolls back (R4).
    const updated = await updateAttempt(
      tx,
      attempt,
      {
        state: charge.held ? 'completed' : 'recorded',
        memberId,
        membershipId,
        result,
        ...(charge.held ? { completedAt: now, lockedUntil: null, payloadEnc: null } : {}),
      },
      attempt.state,
    );
    log.info('Checkout recorded', { attemptId: attempt.id, membershipId, status });
    return updated;
  });
}

/**
 * Recurring billing from the next period (D10). Failure never undoes the membership: the
 * `arb.create` job retries (D36).
 */
async function subscribe(deps: CheckoutDeps, attempt: Attempt): Promise<Attempt> {
  const charge = attempt.charge as ChargeRecord;
  const tier = (await findTier(deps.db, attempt.tierCode))!;
  const period = firstPeriod(new Date(charge.chargedAt), attempt.billingPeriod);
  let current = attempt;
  let subscriptionId: string | null = null;
  // A subscription may exist that we didn't hear about: the retry waits longer (D36).
  let mayExist = false;

  if (current.arbRequestedAt) {
    // An earlier request asked for the subscription and we never saw the answer: asking
    // again could create a second one (R6). The job checks the profile first.
    mayExist = true;
    log.error('ALERT: recurring billing request outcome unknown', {
      attemptId: current.id,
      membershipId: current.membershipId,
    });
  } else if (charge.profile) {
    current = await updateAttempt(
      deps.db,
      current,
      {
        arbRequestedAt: deps.clock.now(),
        lockedUntil: new Date(deps.clock.now().getTime() + LEASE_MS),
      },
      'recorded',
    );
    try {
      const result = await deps.gateway.createSubscription({
        refId: `${current.invoiceNumber}R`,
        name: planName(tier, current.billingPeriod),
        invoiceNumber: `${current.invoiceNumber}R`,
        amountCents: current.amountCents,
        intervalMonths: PERIOD_MONTHS[current.billingPeriod],
        startDate: period.nextBillingDate,
        profile: charge.profile,
      });
      if (result.kind === 'created') subscriptionId = result.subscriptionId;
      else if (result.code === PROFILE_NOT_READY)
        // Expected right after the profile was created: the job retries in a minute.
        log.warn('Recurring billing not ready yet; a job will retry', {
          attemptId: current.id,
          membershipId: current.membershipId,
          code: result.code,
        });
      else {
        mayExist = mayHaveCreated(result.code);
        log.error('ALERT: recurring billing not set up', {
          attemptId: current.id,
          membershipId: current.membershipId,
          code: result.code,
        });
      }
    } catch (error) {
      if (!(error instanceof GatewayUnknownOutcomeError)) throw error;
      mayExist = true;
      log.error('ALERT: recurring billing outcome unknown', {
        attemptId: current.id,
        membershipId: current.membershipId,
      });
    }
  } else {
    log.error('ALERT: no payment profile, recurring billing not set up', {
      attemptId: current.id,
      membershipId: current.membershipId,
    });
  }

  const finalAttempt = current;
  return deps.db.transaction(async (tx) => {
    if (subscriptionId) {
      await tx
        .update(memberships)
        .set({ anetSubscriptionId: subscriptionId })
        .where(eq(memberships.id, finalAttempt.membershipId!));
    } else {
      // Retried by the job, which first checks the profile for an existing subscription.
      const payload: ArbCreatePayload = {
        membershipId: finalAttempt.membershipId!,
        attemptId: finalAttempt.id,
        checkExistingFirst: finalAttempt.arbRequestedAt !== null,
      };
      await tx
        .insert(outbox)
        .values({
          type: 'arb.create',
          payload,
          dedupeKey: `arb.create:${finalAttempt.membershipId}`,
          nextAttemptAt: new Date(
            deps.clock.now().getTime() + (mayExist ? ARB_UNKNOWN_DELAY_MS : ARB_RETRY_DELAY_MS),
          ),
        })
        .onConflictDoNothing();
    }
    return updateAttempt(
      tx,
      finalAttempt,
      { state: 'completed', completedAt: deps.clock.now(), lockedUntil: null, payloadEnc: null },
      'recorded',
    );
  });
}
