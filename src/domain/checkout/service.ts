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
import { and, asc, eq, inArray, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppConfig } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import { findTier, type TierRecord } from '../../db/queries/catalog.js';
import {
  checkoutAttempts,
  consents,
  LIVE_MEMBERSHIP_STATUSES,
  members,
  membershipChanges,
  memberships,
  outbox,
  payments,
} from '../../db/schema.js';
import { GatewayUnknownOutcomeError } from '../../integrations/authorizenet/client.js';
import {
  MAX_LOOKUP_AGE_MS,
  type PaymentGateway,
  type ProfileIds,
  type TransactionDetails,
} from '../../integrations/authorizenet/gateway.js';
import { FieldCipher } from '../../lib/crypto.js';
import { ApiError, type ErrorCode } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { firstPeriod, type BillingPeriod } from '../billing/periods.js';
import { billingDay, planName } from '../billing/schedule.js';
import { assertEligible } from '../eligibility/index.js';
import { salesState } from '../sweepstakes/sales.js';
import { formatUsPhone, normalizeEmail } from '../members/contact.js';
import { planVariant } from '../plans/index.js';
import { consentRecords } from './consents.js';
import { billToName, checkoutRequestHash, type CheckoutInput } from './input.js';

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
  /**
   * The name on the card of the FIRST try (K10, D70): Authorize.Net's bill-to name. Every repeat
   * of this attempt sends the same name, so Authorize.Net's duplicate check (which compares the
   * billing name) still matches if a member retypes it. Absent = the member's name.
   */
  nameOnCard?: string;
  consentsVersion: string;
  /** Bought between drawings: the "no entries now" box was ticked (D93). */
  noEntriesNow?: boolean;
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

/** True when this Idempotency-Key already belongs to a checkout attempt (a repeat, T26). */
export async function attemptExists(db: Db, idempotencyKey: string): Promise<boolean> {
  const [row] = await db
    .select({ id: checkoutAttempts.id })
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.idempotencyKey, idempotencyKey))
    .limit(1);
  return row !== undefined;
}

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
  // The drawing's paid enrollment, or between drawings when the admin setting allows it (Q12).
  const sales = await salesState(deps.db, now, deps.config.ENROLLMENT_FORCE_OPEN);
  if (!sales.open) {
    throw new ApiError(409, 'ENROLLMENT_CLOSED', 'Membership enrollment is not open right now.');
  }
  // Between drawings nobody pays without seeing that there are no entries now (D93).
  if (sales.betweenDrawings && !input.consents.noEntriesNow) {
    throw new ApiError(
      422,
      'VALIDATION',
      'Please confirm that this membership earns no entries in the drawing that has ended.',
      'consents.noEntriesNow',
    );
  }
  assertEligible({ dob: input.member.dob, state: input.member.state }, now);

  const email = normalizeEmail(input.member.email);
  // An earlier attempt for this email may have charged without us knowing: settle it first.
  await settleOpenAttempts(deps, email);
  const attempt = await createAttempt(
    deps,
    input,
    meta,
    requestHash,
    tier,
    email,
    sales.betweenDrawings,
  );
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
  betweenDrawings: boolean,
): Promise<Attempt> {
  const now = deps.clock.now();
  const payload: AttemptPayload = {
    member: input.member,
    ...(input.payment.nameOnCard ? { nameOnCard: input.payment.nameOnCard } : {}),
    consentsVersion: input.consents.version,
    ...(betweenDrawings && input.consents.noEntriesNow ? { noEntriesNow: true } : {}),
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
  // `recorded` is left only by attempts from before D46 (which then asked for ARB): finish them.
  if (current.state === 'recorded') current = await complete(deps, current);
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
      // The name on the card is the bill-to name (K10); the member keeps their own name.
      billTo: {
        ...billToName(payload.nameOnCard, m),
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
  if (!charge.profile && !charge.held) {
    // Paid, but nothing stored to renew from: the first renewal will fail and ask for a card.
    log.error('ALERT: no payment profile stored; renewals will need a card update', {
      attemptId: attempt.id,
    });
  }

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
        // Renewals are charged by our scheduler on the stored profile, never ARB (D46).
        billingOwner: 'backend',
        billingAnchorDate: billingDay(chargedAt),
        billingCyclesPaid: 1,
        nextBillingDate: period.nextBillingDate,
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
        tierCode: tier.code,
        billingPeriod: attempt.billingPeriod,
        // A held payment is approved later by the fraud review (D27, M2.3).
        approvedAt: charge.held ? null : chargedAt,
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

    // Proof of the checkboxes, with the exact wording (REQ-ELIG-3; between drawings also D93).
    await tx.insert(consents).values(
      consentRecords(
        payload.consentsVersion,
        plan.autoRenewLine,
        payload.noEntriesNow === true,
      ).map((c) => ({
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
            // The route sends the set-password link now; this is the fallback (M3.2). Waiting
            // lets a send still in progress finish (or fail and cancel its link) first.
            nextAttemptAt: sql`now() + interval '10 minutes'`,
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

    // Done: renewals are our scheduler's job from here (D46; a held membership is billed only
    // once approved, T33, D27). Guarded: if the lease was lost, the whole transaction rolls
    // back (R4).
    const updated = await updateAttempt(
      tx,
      attempt,
      {
        state: 'completed',
        memberId,
        membershipId,
        result,
        completedAt: now,
        lockedUntil: null,
        payloadEnc: null,
      },
      attempt.state,
    );
    log.info('Checkout recorded', { attemptId: attempt.id, membershipId, status });
    return updated;
  });
}

/**
 * Finishes an attempt left `recorded` by the code before D46 (which asked Authorize.Net for an
 * ARB subscription at this step). Nothing is asked any more: the membership's billing owner
 * was set by the transition migration, and renewals are our scheduler's job.
 */
async function complete(deps: CheckoutDeps, attempt: Attempt): Promise<Attempt> {
  return updateAttempt(
    deps.db,
    attempt,
    { state: 'completed', completedAt: deps.clock.now(), lockedUntil: null, payloadEnc: null },
    'recorded',
  );
}

// ---------------------------------------------------------------------------
// Webhooks (M2.3): finish a checkout from what Authorize.Net tells us. Never charges.
// ---------------------------------------------------------------------------

export interface WebhookCheckoutResult {
  memberId: string | null;
  /** The attempt's state now; `open` = left for the member's retry or the daily resolver. */
  outcome: 'completed' | 'declined' | 'failed' | 'open';
  /** The membership became active through this call: send the set-password link. */
  activated: boolean;
  /** The transaction the attempt recorded (compare with the webhook's). */
  transId: string | null;
}

function webhookResult(attempt: Attempt, activated = false): WebhookCheckoutResult {
  const terminal = TERMINAL_STATES.includes(attempt.state);
  return {
    memberId: attempt.memberId,
    outcome: terminal ? (attempt.state as WebhookCheckoutResult['outcome']) : 'open',
    activated,
    transId: attempt.anetTransactionId,
  };
}

/**
 * A checkout whose answer was lost (`charging`), or that was charged but not recorded yet: the
 * webhook names the transaction for our invoice, so it can be finished now instead of waiting
 * for the invoice search. The transaction is read back by id and must carry this invoice.
 * Anything unclear, or an attempt another request is working on, is left alone.
 */
export async function resolveCheckoutWithTransaction(
  deps: CheckoutDeps,
  invoiceNumber: string,
  transId: string,
): Promise<WebhookCheckoutResult | null> {
  const [attempt] = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.invoiceNumber, invoiceNumber));
  if (!attempt) return null;
  if (TERMINAL_STATES.includes(attempt.state)) return webhookResult(attempt);

  try {
    const claimed = await claimLease(deps, attempt.id);
    if (!claimed) return webhookResult(attempt);
    let current = claimed;
    if (current.state === 'charging') {
      const startedAt = current.chargeAttemptedAt;
      const details = startedAt ? await safeDetails(deps, transId, invoiceNumber) : null;
      if (!startedAt || !details || details.outcome === 'unclear') {
        await updateAttempt(deps.db, current, { lockedUntil: null });
        return webhookResult(current);
      }
      current =
        details.outcome === 'not_charged'
          ? await endAttempt(deps, current, 'declined', 'CARD_DECLINED', transId, {
              keepPayload: true,
            })
          : await adoptTransaction(deps, current, details, startedAt);
    }
    current = await advance(deps, current, null);
    const status = (current.result as CheckoutResponse | null)?.status;
    return webhookResult(current, current.state === 'completed' && status === 'active');
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error;
    return webhookResult(attempt);
  }
}

/**
 * A first payment held by Authorize.Net's fraud filter (D27): once the review decides, the
 * transaction is read back and the membership starts (approved; the approval is when it counts,
 * 03 §2) or ends unpaid (refused or voided). Still held or unreadable: nothing changes. The
 * stored card profile is created now if the held charge couldn't create it (08 §2.6).
 */
export async function settleHeldCheckout(
  deps: CheckoutDeps,
  paymentId: string,
  /** When the review decided (the webhook's event time); the approval is when it counts. */
  decidedAt?: Date,
): Promise<{
  memberId: string;
  outcome: 'approved' | 'approved_needs_review' | 'declined' | 'open';
}> {
  const [row] = await deps.db
    .select({ payment: payments, membership: memberships })
    .from(payments)
    .innerJoin(memberships, eq(memberships.id, payments.membershipId))
    .where(eq(payments.id, paymentId));
  if (!row) throw new Error('settleHeldCheckout: payment not found');
  const { payment, membership } = row;
  const memberId = membership.memberId;
  const transId = payment.anetTransactionId;
  if (payment.kind !== 'initial' || payment.status !== 'held_for_review' || !transId) {
    return { memberId, outcome: 'open' };
  }
  const details = await deps.gateway.getTransactionDetails(transId).catch(() => null);
  if (!details || details.outcome === 'held' || details.outcome === 'unclear') {
    return { memberId, outcome: 'open' };
  }
  const now = deps.clock.now();
  const at = decidedAt && decidedAt < now ? decidedAt : now;
  const stillHeld = and(eq(payments.id, payment.id), eq(payments.status, 'held_for_review'));

  if (details.outcome === 'not_charged') {
    await deps.db.transaction(async (tx) => {
      await tx.update(payments).set({ status: 'declined' }).where(stillHeld);
      const [moved] = await tx
        .update(memberships)
        .set({ status: 'canceled', endedAt: at, endKnownAt: now, endReason: 'fraud_declined' })
        .where(and(eq(memberships.id, membership.id), eq(memberships.status, 'pending_review')))
        .returning({ id: memberships.id });
      if (!moved) return;
      await tx.insert(membershipChanges).values({
        membershipId: membership.id,
        type: 'status',
        fromValue: { status: 'pending_review' },
        toValue: { status: 'canceled', endReason: 'fraud_declined' },
        effectiveAt: at,
        actor: 'system',
        reason: `fraud review refused (${details.status})`,
      });
    });
    log.warn('Held checkout refused by the fraud review', { membershipId: membership.id });
    return { memberId, outcome: 'declined' };
  }

  // Approved. The card profile first, outside the transaction (it calls Authorize.Net).
  let profile = details.profile;
  if (!profile) {
    profile = await deps.gateway.createProfileFromTransaction(transId).catch((error: unknown) => {
      if (error instanceof GatewayUnknownOutcomeError) return null;
      throw error;
    });
    if (!profile) {
      log.error('ALERT: no payment profile stored; renewals will need a card update', {
        membershipId: membership.id,
      });
    }
  }
  const activated = await deps.db.transaction(async (tx) => {
    // The money moved: the payment counts whatever happened to the membership meanwhile.
    await tx.update(payments).set({ status: 'captured', approvedAt: at }).where(stillHeld);
    const [moved] = await tx
      .update(memberships)
      .set({ status: 'active' })
      .where(and(eq(memberships.id, membership.id), eq(memberships.status, 'pending_review')))
      .returning({ id: memberships.id });
    if (!moved) return false;
    await tx
      .update(members)
      .set({
        ...(profile
          ? {
              anetCustomerProfileId: profile.customerProfileId,
              anetPaymentProfileId: profile.paymentProfileId,
            }
          : {}),
        cardLast4: last4(details.accountNumber),
        cardBrand: details.accountType,
      })
      .where(eq(members.id, memberId));
    await tx.insert(membershipChanges).values({
      membershipId: membership.id,
      type: 'status',
      fromValue: { status: 'pending_review' },
      toValue: { status: 'active' },
      effectiveAt: at,
      actor: 'system',
      reason: 'fraud review approved',
    });
    await tx
      .insert(outbox)
      .values([
        {
          type: 'email.welcome',
          payload: { memberId, membershipId: membership.id },
          dedupeKey: `email.welcome:${membership.id}`,
          // Sent now by the webhook's activation; this is the fallback (M3.2).
          nextAttemptAt: sql`now() + interval '10 minutes'`,
        },
        {
          type: 'email.receipt',
          payload: { paymentId: payment.id },
          dedupeKey: `email.receipt:${payment.id}`,
        },
      ])
      .onConflictDoNothing();
    return true;
  });
  if (!activated) {
    // E.g. the admin ended the membership during the review: paid, but nothing to start.
    log.error('ALERT: held first payment approved after the membership moved on; refund?', {
      membershipId: membership.id,
      status: membership.status,
    });
    return { memberId, outcome: 'approved_needs_review' };
  }
  log.info('Held checkout approved', { membershipId: membership.id });
  return { memberId, outcome: 'approved' };
}

// ---------------------------------------------------------------------------
// Reconciliation (M2.5, D35): finish what requests left half-way. Never charges.
// ---------------------------------------------------------------------------

/** A `charging` attempt that never called Authorize.Net is ended only after this long. */
const UNCALLED_GRACE_MS = 60 * 60_000;

/**
 * Attempts no request is working on and that aren't finished: an answer lost (`charging`, once
 * the lookup delay has passed), charged or held but not recorded. Each is moved on exactly like
 * a retry of the same request without a card (`advance` with no nonce): lookups and records
 * only. Returns the members whose membership became active (send the set-password link).
 */
export async function resolveStuckCheckouts(
  deps: CheckoutDeps,
  options: { limit?: number } = {},
): Promise<{
  checked: number;
  finished: number;
  failed: number;
  tooOld: string[];
  activated: string[];
}> {
  const now = deps.clock.now();
  const stuck = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(
      and(
        notInArray(checkoutAttempts.state, TERMINAL_STATES),
        or(isNull(checkoutAttempts.lockedUntil), lt(checkoutAttempts.lockedUntil, now)),
      ),
    )
    .orderBy(asc(checkoutAttempts.createdAt))
    .limit(options.limit ?? 10);
  const summary = {
    checked: 0,
    finished: 0,
    failed: 0,
    tooOld: [] as string[],
    activated: [] as string[],
  };
  for (const attempt of stuck) {
    // Past what the invoice search can reach: only a person can settle it (never "not charged").
    const started = attempt.chargeAttemptedAt;
    if (
      attempt.state === 'charging' &&
      started &&
      now.getTime() - started.getTime() > MAX_LOOKUP_AGE_MS
    ) {
      summary.tooOld.push(attempt.id);
      continue;
    }
    if (attempt.state === 'charging') {
      const waitMore = attempt.chargeAttemptedAt
        ? tooEarlyToLookUp(deps, attempt)
        : now.getTime() - attempt.createdAt.getTime() < UNCALLED_GRACE_MS;
      if (waitMore) continue;
    }
    summary.checked++;
    try {
      const claimed = await claimLease(deps, attempt.id);
      if (!claimed) continue;
      const current = await advance(deps, claimed, null);
      if (TERMINAL_STATES.includes(current.state)) summary.finished++;
      const status = (current.result as CheckoutResponse | null)?.status;
      if (current.state === 'completed' && status === 'active' && current.memberId) {
        summary.activated.push(current.memberId);
      }
    } catch (error) {
      if (error instanceof LeaseLostError) continue;
      // PAYMENT_UNCONFIRMED and the like: still unknown, tried again on the next run.
      if (error instanceof ApiError) continue;
      summary.failed++;
      log.error('ALERT: unfinished checkout could not be moved on', {
        attemptId: attempt.id,
        state: attempt.state,
        error,
      });
    }
  }
  return summary;
}

/** Marks an attempt whose late charge must never be recorded: a person refunds it (ALERT). */
export const DOUBLE_CHARGE = 'DOUBLE_CHARGE';

/**
 * An attempt ended `failed` or `declined` after a lookup found no charge, with its payload kept
 * for exactly this (D35, R10), but Authorize.Net's lists now show a charge with its invoice: the
 * attempt is reopened and the charge recorded. Checked first under this email's checkout lock:
 * if the member has a live membership or another open checkout (they bought again), both may
 * have charged. Then nothing is reopened: the attempt is marked DOUBLE_CHARGE with that
 * transaction, so no later step can turn it into a membership, and `conflict` is returned.
 */
export async function reviveCheckoutAttempt(
  deps: CheckoutDeps,
  invoiceNumber: string,
  transId: string,
): Promise<WebhookCheckoutResult | { conflict: true } | null> {
  const [attempt] = await deps.db
    .select()
    .from(checkoutAttempts)
    .where(eq(checkoutAttempts.invoiceNumber, invoiceNumber));
  if (
    !attempt ||
    (attempt.state !== 'failed' && attempt.state !== 'declined') ||
    !attempt.payloadEnc ||
    !attempt.chargeAttemptedAt
  ) {
    return null;
  }
  if (attempt.errorCode === DOUBLE_CHARGE) return { conflict: true };

  const markDoubleCharge = (db: Db | Tx) =>
    db
      .update(checkoutAttempts)
      .set({
        state: 'failed',
        errorCode: DOUBLE_CHARGE,
        anetTransactionId: transId,
        lockedUntil: null,
      })
      .where(eq(checkoutAttempts.id, attempt.id));

  const reopened = await deps.db.transaction(async (tx) => {
    const email = attempt.emailNormalized;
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
    if (live || open) {
      await markDoubleCharge(tx);
      return false;
    }
    const [row] = await tx
      .update(checkoutAttempts)
      .set({ state: 'charging', lockedUntil: null })
      .where(
        and(
          eq(checkoutAttempts.id, attempt.id),
          inArray(checkoutAttempts.state, ['failed', 'declined']),
        ),
      )
      .returning({ id: checkoutAttempts.id });
    return Boolean(row);
  });
  if (!reopened) {
    log.error('ALERT: checkout ended as not charged did charge, but the member bought again', {
      attemptId: attempt.id,
      transId,
    });
    return { conflict: true };
  }
  log.warn('Checkout ended as not charged was charged after all; recording it', {
    attemptId: attempt.id,
  });
  try {
    return await resolveCheckoutWithTransaction(deps, invoiceNumber, transId);
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    if ((e.code ?? e.cause?.code) !== '23505') throw error;
    // Another membership went live meanwhile: never leave this one half-way (it could still
    // become a membership later and be billed).
    await markDoubleCharge(deps.db);
    log.error('ALERT: checkout ended as not charged did charge, but the member bought again', {
      attemptId: attempt.id,
      transId,
    });
    return { conflict: true };
  }
}
