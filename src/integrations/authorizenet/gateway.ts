/**
 * Domain-level payment gateway (M1.6). The checkout and billing code depend on the
 * `PaymentGateway` interface; `AuthorizeNetGateway` maps it to the JSON API. Every request
 * body is built in XSD element order (docs/08-authorize-net-reference.md).
 */
import { centsToDecimal, decimalToCents } from '../../lib/money.js';
import {
  AuthorizeNetClient,
  GatewayUnknownOutcomeError,
  isObject,
  listOf,
  str,
  type AnetClientOptions,
  type AnetResponse,
} from './client.js';

/** Seconds Authorize.Net treats the same card + amount + invoice as a duplicate (max, 08 §3). */
export const DUPLICATE_WINDOW_SECONDS = 28_800;

/** Card problems the member can fix by using another card (08 §2.4 reason codes). */
const CARD_PROBLEM_REASONS = new Set([
  '2',
  '3',
  '4',
  '6',
  '7',
  '8',
  '17',
  '27',
  '28',
  '44',
  '45',
  '65',
]);

export interface BillTo {
  firstName: string;
  lastName: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  phoneNumber?: string;
}

export interface CardSummary {
  /** Masked, e.g. XXXX1111. */
  accountNumber: string | null;
  accountType: string | null;
}

export interface ProfileIds {
  customerProfileId: string;
  paymentProfileId: string;
}

export interface ChargeInput {
  /** ≤ 20 chars; echoed in webhooks as merchantReferenceId. */
  refId: string;
  /** ≤ 20 chars; how we find the charge again after an unknown outcome. */
  invoiceNumber: string;
  description: string;
  amountCents: number;
  opaqueData: { dataDescriptor: string; dataValue: string };
  /** ≤ 20 alphanumeric chars (merchantCustomerId). */
  customerId: string;
  email: string;
  billTo: BillTo;
  customerIp?: string;
}

export type ChargeOutcome =
  | ({
      kind: 'approved';
      transId: string;
      authCode: string | null;
      profile: ProfileIds | null;
    } & CardSummary)
  | ({ kind: 'held_for_review'; transId: string; profile: ProfileIds | null } & CardSummary)
  /** Not charged. `cardProblem`: the member should try another card. */
  | { kind: 'declined'; transId: string | null; reasonCode: string; cardProblem: boolean }
  /**
   * We can't tell if money moved. Never charge again; look it up (08 §13). Reasons:
   * `duplicate` = reason 11, an identical charge exists (its transId, if any, is the original);
   * `processor_timeout` = reasons 120–122, the processor timed out and the system void failed;
   * `missing_trans_id` / `no_transaction_response` = an "Ok" we can't read.
   */
  | {
      kind: 'unknown';
      transId: string | null;
      reason: 'duplicate' | 'processor_timeout' | 'missing_trans_id' | 'no_transaction_response';
    }
  /** Not charged (request rejected: expired nonce E00114, bad credentials, test mode…). */
  | { kind: 'error'; code: string };

export interface ProfileChargeInput {
  /** ≤ 20 chars; echoed in webhooks as merchantReferenceId. */
  refId: string;
  /** ≤ 20 chars; how we find the charge again after an unknown outcome. */
  invoiceNumber: string;
  description: string;
  amountCents: number;
  /** The customer profile saved at checkout (D46: renewals charge it, no ARB). */
  profile: ProfileIds;
}

/**
 * What a transaction status means for "did money move?". Only a short DENY-list counts as
 * not charged; any status we don't recognise is `unclear` and must never be read as
 * "not charged" (review 2026-10-08).
 */
export type TransactionOutcome = 'charged' | 'held' | 'not_charged' | 'unclear';

const NOT_CHARGED_STATUSES = new Set(['declined', 'voided', 'expired', 'failedReview']);
const HELD_STATUSES = new Set(['FDSPendingReview', 'FDSAuthorizedPendingReview']);
const CHARGED_STATUSES = new Set([
  'authorizedPendingCapture',
  'capturedPendingSettlement',
  'pendingSettlement',
  'pendingFinalSettlement',
  'updatingSettlement',
  'settledSuccessfully',
  'approvedReview',
]);

export function classifyStatus(status: string): TransactionOutcome {
  if (NOT_CHARGED_STATUSES.has(status)) return 'not_charged';
  if (HELD_STATUSES.has(status)) return 'held';
  if (CHARGED_STATUSES.has(status)) return 'charged';
  return 'unclear';
}

export interface FoundTransaction {
  transId: string;
  status: string;
  outcome: TransactionOutcome;
}

/** One transaction from Authorize.Net's lists (reconciliation, M2.5). */
export interface ListedTransaction {
  transId: string;
  status: string;
  outcome: TransactionOutcome;
  invoiceNumber: string | null;
  submittedAt: Date | null;
  /** Settled amount (unsettled: the amount so far), null if unreadable. */
  amountCents: number | null;
  /** Set for transactions an ARB subscription made (legacy, D46). */
  subscriptionId: string | null;
}

export interface WebhookInfo {
  url: string;
  status: string;
  /** The events it is registered for; null if the listing doesn't say. */
  eventTypes: string[] | null;
}

export interface TransactionDetails extends CardSummary {
  transId: string;
  status: string;
  outcome: TransactionOutcome;
  invoiceNumber: string | null;
  profile: ProfileIds | null;
  /** For a refund (or void of one): the transaction it refers to (M2.3 webhooks). */
  refTransId: string | null;
  /** Settled amount if known, else the authorized amount; null if neither is readable. */
  amountCents: number | null;
}

/** A stored payment profile as Authorize.Net returns it: the card is masked (08 §8). */
export interface StoredPaymentProfile extends CardSummary {
  customerType: string | null;
  /** The billTo fields received, in their API names: resent on update, or they are erased. */
  billTo: Record<string, string>;
  defaultPaymentProfile: boolean;
}

export interface CardUpdateInput {
  profile: ProfileIds;
  /** What getPaymentProfile returned just before (fields we don't hold are resent as received). */
  previous: StoredPaymentProfile;
  /** Name and address of record (D48). A missing phone keeps the received one. */
  billTo: BillTo;
  opaqueData: { dataDescriptor: string; dataValue: string };
}

export type CardUpdateOutcome =
  | { kind: 'updated' }
  /** The bank refused the new card in the $0 check (`liveMode`): the old card stays. */
  | { kind: 'declined'; code: string }
  /** The request was refused (bad or expired nonce, profile gone…): nothing changed. */
  | { kind: 'error'; code: string };

/** A new card for a new stored payment profile (the old one is gone, or there never was one). */
export interface NewStoredCard {
  /** Name and address of record (D48). */
  billTo: BillTo;
  opaqueData: { dataDescriptor: string; dataValue: string };
}

export type ProfileCreateOutcome =
  | { kind: 'created'; profile: ProfileIds }
  /** The bank refused the card in the $0 check (`liveMode`): nothing stored. */
  | { kind: 'declined'; code: string }
  /** The customer profile itself doesn't exist (E00040): create a whole new one. */
  | { kind: 'gone' }
  | { kind: 'error'; code: string };

export interface PaymentGateway {
  chargeWithNewProfile(input: ChargeInput): Promise<ChargeOutcome>;
  /**
   * Adds a new stored card to an existing customer profile (its old card is gone). A duplicate
   * of a card already stored there (E00039) returns that card's id. Throws
   * GatewayUnknownOutcomeError if the answer is lost.
   */
  addPaymentProfile(customerProfileId: string, card: NewStoredCard): Promise<ProfileCreateOutcome>;
  /**
   * A whole new customer profile with the card (no customer profile left, or never stored at
   * checkout). `merchantCustomerId` (≤ 20 chars) must be new each time, so it can't be a
   * duplicate. Throws GatewayUnknownOutcomeError if the answer is lost.
   */
  createCustomerProfile(
    input: NewStoredCard & { merchantCustomerId: string; email: string },
  ): Promise<ProfileCreateOutcome>;
  /**
   * The stored payment profile; null if Authorize.Net no longer has it (E00040). Throws
   * GatewayUnknownOutcomeError if the call fails.
   */
  getPaymentProfile(profile: ProfileIds): Promise<StoredPaymentProfile | null>;
  /**
   * Puts a new card on the stored payment profile (card update, REQ-SUB-3): the profile keeps
   * its ids, so renewals charge the new card. Throws GatewayUnknownOutcomeError if the answer
   * is lost; trying again is harmless (it only sets the card again).
   */
  updatePaymentProfile(input: CardUpdateInput): Promise<CardUpdateOutcome>;
  getTransactionDetails(transId: string): Promise<TransactionDetails | null>;
  createProfileFromTransaction(transId: string): Promise<ProfileIds | null>;
  /**
   * Charges a stored customer profile (renewals, D46). Same outcomes and the same "never say
   * not charged unless the API said so" rule as the checkout charge.
   */
  chargeProfile(input: ProfileChargeInput): Promise<ChargeOutcome>;
  /**
   * The ARB subscription ids linked to a customer profile (08 §8). Used only to hand legacy ARB
   * memberships over to our scheduler (D46). Throws GatewayUnknownOutcomeError if the call
   * fails: a failed lookup is never "none".
   */
  findProfileSubscriptions(customerProfileId: string): Promise<string[]>;
  cancelSubscription(subscriptionId: string): Promise<{ ok: boolean; code: string | null }>;
  getSubscriptionStatus(subscriptionId: string): Promise<string | null>;
  /**
   * Every transaction with this invoice number submitted since `since`: unsettled AND settled
   * (a charge can settle minutes after it is made if the daily cut-off passes; 08 §9, §13).
   * Throws GatewayUnknownOutcomeError if ANY list call fails: a failed lookup is never
   * "nothing found".
   */
  findTransactionsByInvoice(
    invoiceNumber: string,
    since: Date,
    now: Date,
  ): Promise<FoundTransaction[]>;
  /**
   * Every unsettled transaction, and every transaction in batches settled from `settledFrom`
   * to `now` (≤ 25 days). Throws GatewayUnknownOutcomeError if ANY call fails: a partial list
   * must never look like "missing".
   */
  listTransactions(settledFrom: Date, now: Date): Promise<ListedTransaction[]>;
  /** The webhooks registered for this account (REST API). Throws if the call fails. */
  listWebhooks(): Promise<WebhookInfo[]>;
}

// ---------------------------------------------------------------------------
// Request bodies (exported for order snapshot tests). Keys in XSD order.
// ---------------------------------------------------------------------------

export function chargeRequest(input: ChargeInput): Record<string, unknown> {
  const b = input.billTo;
  return {
    refId: input.refId,
    transactionRequest: {
      transactionType: 'authCaptureTransaction',
      amount: centsToDecimal(input.amountCents),
      payment: {
        opaqueData: {
          dataDescriptor: input.opaqueData.dataDescriptor,
          dataValue: input.opaqueData.dataValue,
        },
      },
      profile: { createProfile: true },
      order: { invoiceNumber: input.invoiceNumber, description: input.description.slice(0, 255) },
      customer: { type: 'individual', id: input.customerId, email: input.email },
      billTo: {
        ...(b.firstName ? { firstName: cut(b.firstName, 50) } : {}),
        lastName: cut(b.lastName, 50),
        address: cut(b.address, 60),
        city: cut(b.city, 40),
        state: b.state,
        zip: b.zip,
        country: 'US',
        ...(b.phoneNumber ? { phoneNumber: b.phoneNumber.slice(0, 25) } : {}),
      },
      ...(input.customerIp && /^\d{1,3}(\.\d{1,3}){3}$/.test(input.customerIp)
        ? { customerIP: input.customerIp }
        : {}),
      transactionSettings: {
        setting: [
          { settingName: 'duplicateWindow', settingValue: String(DUPLICATE_WINDOW_SECONDS) },
        ],
      },
    },
  };
}

/**
 * A renewal charge on the stored profile (D46): `profile` instead of `payment`, no billTo or
 * customer (the profile holds them). Stored-credential flags (`processingOptions`,
 * `subsequentAuthInformation`) are not sent: Authorize.Net is said to add them for profile
 * charges itself (unconfirmed, 08 §6b; check with PaymentCloud before production, P6).
 */
export function profileChargeRequest(input: ProfileChargeInput): Record<string, unknown> {
  return {
    refId: input.refId,
    transactionRequest: {
      transactionType: 'authCaptureTransaction',
      amount: centsToDecimal(input.amountCents),
      profile: {
        customerProfileId: input.profile.customerProfileId,
        paymentProfile: { paymentProfileId: input.profile.paymentProfileId },
      },
      order: { invoiceNumber: input.invoiceNumber, description: input.description.slice(0, 255) },
      transactionSettings: {
        setting: [
          { settingName: 'duplicateWindow', settingValue: String(DUPLICATE_WINDOW_SECONDS) },
        ],
      },
    },
  };
}

/** `customerAddressType` children in XSD order (08 §8). */
const BILL_TO_FIELDS = [
  'firstName',
  'lastName',
  'company',
  'address',
  'city',
  'state',
  'zip',
  'country',
  'phoneNumber',
  'faxNumber',
  'email',
] as const;

/**
 * updateCustomerPaymentProfile (08 §8): omitted fields are ERASED, so everything received is
 * resent; the name and address are ours (address of record, D48). `liveMode` has the bank
 * check the new card with a $0 (or $0.01, voided) authorization before it is stored.
 */
export function paymentProfileUpdateRequest(input: CardUpdateInput): Record<string, unknown> {
  const ours = input.billTo;
  const received = input.previous.billTo;
  const values: Record<string, string | undefined> = {
    ...received,
    firstName: cut(ours.firstName, 50),
    lastName: cut(ours.lastName, 50),
    address: cut(ours.address, 60),
    city: cut(ours.city, 40),
    state: ours.state,
    zip: ours.zip,
    country: 'US',
    phoneNumber: ours.phoneNumber?.slice(0, 25) ?? received.phoneNumber,
  };
  const billTo: Record<string, string> = {};
  for (const field of BILL_TO_FIELDS) {
    const value = values[field];
    if (value) billTo[field] = value;
  }
  return {
    customerProfileId: input.profile.customerProfileId,
    paymentProfile: {
      ...(input.previous.customerType ? { customerType: input.previous.customerType } : {}),
      billTo,
      payment: {
        opaqueData: {
          dataDescriptor: input.opaqueData.dataDescriptor,
          dataValue: input.opaqueData.dataValue,
        },
      },
      ...(input.previous.defaultPaymentProfile ? { defaultPaymentProfile: true } : {}),
      customerPaymentProfileId: input.profile.paymentProfileId,
    },
    validationMode: 'liveMode',
  };
}

/** `billTo` from our address of record, in XSD order (no phone: optional, kept encrypted). */
/**
 * Cuts to `max` characters without splitting one (an emoji is two UTF-16 units; half of one
 * would make the JSON request invalid).
 */
export function cut(value: string, max: number): string {
  return Array.from(value).slice(0, max).join('');
}

function recordBillTo(b: BillTo): Record<string, string> {
  return {
    // A one-word name on the card has no first name (K10): left out, not sent empty.
    ...(b.firstName ? { firstName: cut(b.firstName, 50) } : {}),
    lastName: cut(b.lastName, 50),
    address: cut(b.address, 60),
    city: cut(b.city, 40),
    state: b.state,
    zip: b.zip,
    country: 'US',
  };
}

const newPaymentProfile = (card: NewStoredCard) => ({
  customerType: 'individual',
  billTo: recordBillTo(card.billTo),
  payment: {
    opaqueData: {
      dataDescriptor: card.opaqueData.dataDescriptor,
      dataValue: card.opaqueData.dataValue,
    },
  },
  defaultPaymentProfile: true,
});

/** createCustomerPaymentProfile (08 §8): the bank checks the card first (`liveMode`). */
export function addPaymentProfileRequest(
  customerProfileId: string,
  card: NewStoredCard,
): Record<string, unknown> {
  return {
    customerProfileId,
    paymentProfile: newPaymentProfile(card),
    validationMode: 'liveMode',
  };
}

/** createCustomerProfile with one stored card (08 §8), checked by the bank (`liveMode`). */
export function createCustomerProfileRequest(
  input: NewStoredCard & { merchantCustomerId: string; email: string },
): Record<string, unknown> {
  return {
    profile: {
      merchantCustomerId: input.merchantCustomerId.slice(0, 20),
      email: input.email.slice(0, 255),
      paymentProfiles: newPaymentProfile(input),
    },
    validationMode: 'liveMode',
  };
}

// ---------------------------------------------------------------------------
// Response mapping
// ---------------------------------------------------------------------------

/** A decimal amount from a response (number or text) in cents; null if absent or unreadable. */
function amountOf(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  try {
    return decimalToCents(typeof value === 'number' ? value.toFixed(2) : value);
  } catch {
    return null;
  }
}

function nullable(value: unknown): string | null {
  const s = str(value);
  return s === '' ? null : s;
}

function readProfile(body: Record<string, unknown>): ProfileIds | null {
  const profile = body.profileResponse;
  if (!isObject(profile)) return null;
  const customerProfileId = str(profile.customerProfileId);
  const paymentProfileId = str(listOf(profile.customerPaymentProfileIdList, 'numericString')[0]);
  return customerProfileId && paymentProfileId ? { customerProfileId, paymentProfileId } : null;
}

/** Reasons 120–122: timed out at the processor and the system void failed (money may be held). */
const PROCESSOR_TIMEOUT_REASONS = new Set(['120', '121', '122']);

/** Maps a createTransaction response. Never says "not charged" unless the API said so. */
export function mapChargeResponse(response: AnetResponse): ChargeOutcome {
  const tr = response.body.transactionResponse;
  if (!isObject(tr) || str(tr.responseCode) === '') {
    // An "Error" with no transaction = the request was rejected (bad nonce, credentials,
    // schema): nothing was charged. An "Ok" with no transaction makes no sense: unknown.
    return response.resultCode === 'Error'
      ? { kind: 'error', code: response.messages[0]?.code ?? 'unknown' }
      : { kind: 'unknown', transId: null, reason: 'no_transaction_response' };
  }
  const rawTransId = nullable(tr.transId);
  // "0" is not a transaction (08 §11): never store it (the column is unique) or adopt it.
  const transId = rawTransId === '0' ? null : rawTransId;
  const reasonCode =
    str(listOf(tr.errors, 'error').map((e) => (isObject(e) ? e.errorCode : undefined))[0]) ||
    str(listOf(tr.messages, 'message').map((m) => (isObject(m) ? m.code : undefined))[0]);
  const card: CardSummary = {
    accountNumber: nullable(tr.accountNumber),
    accountType: nullable(tr.accountType),
  };

  switch (str(tr.responseCode)) {
    case '1':
      // Test mode "approves" with transaction id 0 and stores nothing (08 §11): not a charge.
      // Only an APPROVAL with id 0 means that; a duplicate (11) or a processor timeout
      // (120–122) carrying id 0 stays unknown below (review D47).
      if (rawTransId === '0') return { kind: 'error', code: 'TEST_MODE' };
      if (!transId) return { kind: 'unknown', transId: null, reason: 'missing_trans_id' };
      return {
        kind: 'approved',
        transId,
        authCode: nullable(tr.authCode),
        profile: readProfile(response.body),
        ...card,
      };
    case '4':
      if (!transId) return { kind: 'unknown', transId: null, reason: 'missing_trans_id' };
      return { kind: 'held_for_review', transId, profile: readProfile(response.body), ...card };
    case '2':
      return { kind: 'declined', transId, reasonCode, cardProblem: true };
    default:
      if (reasonCode === '11') return { kind: 'unknown', transId, reason: 'duplicate' };
      if (PROCESSOR_TIMEOUT_REASONS.has(reasonCode)) {
        return { kind: 'unknown', transId, reason: 'processor_timeout' };
      }
      return {
        kind: 'declined',
        transId,
        reasonCode,
        cardProblem: CARD_PROBLEM_REASONS.has(reasonCode),
      };
  }
}

/** Lookups must not mistake a failed call for "no records" (review 2026-10-08, finding 1). */
function expectOk(response: AnetResponse, method: string): AnetResponse {
  if (response.resultCode !== 'Ok') {
    throw new GatewayUnknownOutcomeError(
      method,
      `lookup failed (${response.messages[0]?.code ?? 'no code'})`,
    );
  }
  return response;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

export class AuthorizeNetGateway implements PaymentGateway {
  readonly #client: AuthorizeNetClient;

  constructor(options: AnetClientOptions | AuthorizeNetClient) {
    this.#client =
      options instanceof AuthorizeNetClient ? options : new AuthorizeNetClient(options);
  }

  async chargeWithNewProfile(input: ChargeInput): Promise<ChargeOutcome> {
    return mapChargeResponse(await this.#client.call('createTransaction', chargeRequest(input)));
  }

  async getPaymentProfile(profile: ProfileIds): Promise<StoredPaymentProfile | null> {
    const res = await this.#client.call('getCustomerPaymentProfile', {
      customerProfileId: profile.customerProfileId,
      customerPaymentProfileId: profile.paymentProfileId,
    });
    if (res.resultCode !== 'Ok' && res.messages.some((m) => m.code === 'E00040')) return null;
    const p = expectOk(res, 'getCustomerPaymentProfile').body.paymentProfile;
    if (!isObject(p)) {
      throw new GatewayUnknownOutcomeError('getCustomerPaymentProfile', 'no payment profile');
    }
    const billTo: Record<string, string> = {};
    const received = isObject(p.billTo) ? p.billTo : {};
    for (const field of BILL_TO_FIELDS) {
      const value = nullable(received[field]);
      if (value) billTo[field] = value;
    }
    const card = isObject(p.payment) && isObject(p.payment.creditCard) ? p.payment.creditCard : {};
    return {
      customerType: nullable(p.customerType),
      billTo,
      defaultPaymentProfile: p.defaultPaymentProfile === true || p.defaultPaymentProfile === 'true',
      accountNumber: nullable(card.cardNumber),
      accountType: nullable(card.cardType),
    };
  }

  async addPaymentProfile(
    customerProfileId: string,
    card: NewStoredCard,
  ): Promise<ProfileCreateOutcome> {
    const res = await this.#client.call(
      'createCustomerPaymentProfile',
      addPaymentProfileRequest(customerProfileId, card),
    );
    const code = res.messages[0]?.code ?? 'unknown';
    const paymentProfileId = str(res.body.customerPaymentProfileId);
    // E00039: that card is already stored on this customer; Authorize.Net returns its id.
    if ((res.resultCode === 'Ok' || code === 'E00039') && paymentProfileId) {
      return { kind: 'created', profile: { customerProfileId, paymentProfileId } };
    }
    if (res.resultCode === 'Ok') return { kind: 'error', code: 'NO_ID' };
    if (code === 'E00040') return { kind: 'gone' };
    return code === 'E00027' ? { kind: 'declined', code } : { kind: 'error', code };
  }

  async createCustomerProfile(
    input: NewStoredCard & { merchantCustomerId: string; email: string },
  ): Promise<ProfileCreateOutcome> {
    const res = await this.#client.call(
      'createCustomerProfile',
      createCustomerProfileRequest(input),
    );
    if (res.resultCode === 'Ok') {
      const customerProfileId = str(res.body.customerProfileId);
      const paymentProfileId = str(
        listOf(res.body.customerPaymentProfileIdList, 'numericString')[0],
      );
      return customerProfileId && paymentProfileId
        ? { kind: 'created', profile: { customerProfileId, paymentProfileId } }
        : { kind: 'error', code: 'NO_ID' };
    }
    const code = res.messages[0]?.code ?? 'unknown';
    return code === 'E00027' ? { kind: 'declined', code } : { kind: 'error', code };
  }

  async updatePaymentProfile(input: CardUpdateInput): Promise<CardUpdateOutcome> {
    const res = await this.#client.call(
      'updateCustomerPaymentProfile',
      paymentProfileUpdateRequest(input),
    );
    if (res.resultCode === 'Ok') return { kind: 'updated' };
    const code = res.messages[0]?.code ?? 'unknown';
    // E00027: the validation authorization was declined (08 §8, liveMode).
    return code === 'E00027' ? { kind: 'declined', code } : { kind: 'error', code };
  }

  async getTransactionDetails(transId: string): Promise<TransactionDetails | null> {
    const res = await this.#client.call('getTransactionDetails', { transId });
    const t = res.body.transaction;
    if (res.resultCode !== 'Ok' || !isObject(t)) return null;
    const profile = isObject(t.profile) ? t.profile : {};
    const card = isObject(t.payment) && isObject(t.payment.creditCard) ? t.payment.creditCard : {};
    const order = isObject(t.order) ? t.order : {};
    const customerProfileId = str(profile.customerProfileId);
    const paymentProfileId = str(profile.customerPaymentProfileId);
    const status = str(t.transactionStatus);
    return {
      transId: str(t.transId),
      status,
      outcome: classifyStatus(status),
      invoiceNumber: nullable(order.invoiceNumber),
      profile:
        customerProfileId && paymentProfileId ? { customerProfileId, paymentProfileId } : null,
      accountNumber: nullable(card.cardNumber),
      accountType: nullable(card.cardType),
      refTransId: nullable(t.refTransId),
      amountCents: amountOf(t.settleAmount) ?? amountOf(t.authAmount),
    };
  }

  /** Fallback when the charge worked but the profile wasn't created (08 §2.6). */
  async createProfileFromTransaction(transId: string): Promise<ProfileIds | null> {
    const res = await this.#client.call('createCustomerProfileFromTransaction', { transId });
    if (res.resultCode !== 'Ok') return null;
    const customerProfileId = str(res.body.customerProfileId);
    const paymentProfileId = str(listOf(res.body.customerPaymentProfileIdList, 'numericString')[0]);
    return customerProfileId && paymentProfileId ? { customerProfileId, paymentProfileId } : null;
  }

  async chargeProfile(input: ProfileChargeInput): Promise<ChargeOutcome> {
    return mapChargeResponse(
      await this.#client.call('createTransaction', profileChargeRequest(input)),
    );
  }

  async findProfileSubscriptions(customerProfileId: string): Promise<string[]> {
    const res = expectOk(
      await this.#client.call('getCustomerProfile', { customerProfileId }),
      'getCustomerProfile',
    );
    return listOf(res.body.subscriptionIds, 'subscriptionId').map(str).filter(Boolean);
  }

  async cancelSubscription(subscriptionId: string): Promise<{ ok: boolean; code: string | null }> {
    const res = await this.#client.call('ARBCancelSubscription', { subscriptionId });
    return { ok: res.resultCode === 'Ok', code: res.messages[0]?.code ?? null };
  }

  async getSubscriptionStatus(subscriptionId: string): Promise<string | null> {
    const res = await this.#client.call('ARBGetSubscriptionStatus', { subscriptionId });
    return res.resultCode === 'Ok' ? nullable(res.body.status) : null;
  }

  async findTransactionsByInvoice(
    invoiceNumber: string,
    since: Date,
    now: Date,
  ): Promise<FoundTransaction[]> {
    if (now.getTime() - since.getTime() > MAX_LOOKUP_AGE_MS) {
      // The settled-batch search can't reach that far back (31-day API limit).
      throw new GatewayUnknownOutcomeError('findTransactionsByInvoice', 'too old to search');
    }
    // Settled batches from a day before `since`.
    const all = await this.listTransactions(new Date(since.getTime() - DAY_MS), now);
    return all
      .filter((t) => t.invoiceNumber === invoiceNumber)
      .map(({ transId, status, outcome }) => ({ transId, status, outcome }));
  }

  async listTransactions(settledFrom: Date, now: Date): Promise<ListedTransaction[]> {
    if (now.getTime() - settledFrom.getTime() > MAX_LOOKUP_AGE_MS + DAY_MS) {
      throw new GatewayUnknownOutcomeError('listTransactions', 'too old to search');
    }
    const found: ListedTransaction[] = [];

    // Unsettled first, then batches up to AFTER that read (plus a margin): a batch that settles
    // in between is then in the batch list, never missing from both (review of D52).
    for (let page = 1; ; page += 1) {
      if (page > MAX_PAGES)
        throw new GatewayUnknownOutcomeError('listTransactions', 'too many pages');
      const unsettled = expectOk(
        await this.#client.call('getUnsettledTransactionList', {
          status: 'any',
          sorting: { orderBy: 'submitTimeUTC', orderDescending: 'true' },
          paging: { limit: String(PAGE_SIZE), offset: String(page) },
        }),
        'getUnsettledTransactionList',
      );
      const transactions = listOf(unsettled.body.transactions, 'transaction');
      found.push(...transactions.filter(isObject).map(listed));
      if (transactions.length < PAGE_SIZE) break;
    }

    const batches = expectOk(
      await this.#client.call('getSettledBatchList', {
        includeStatistics: 'false',
        firstSettlementDate: utcStamp(settledFrom),
        lastSettlementDate: utcStamp(new Date(Math.max(now.getTime(), Date.now()) + HOUR_MS)),
      }),
      'getSettledBatchList',
    );
    for (const batch of listOf(batches.body.batchList, 'batch').filter(isObject)) {
      for (let page = 1; ; page += 1) {
        if (page > MAX_PAGES) {
          throw new GatewayUnknownOutcomeError('listTransactions', 'too many pages');
        }
        const list = expectOk(
          await this.#client.call('getTransactionList', {
            batchId: str(batch.batchId),
            sorting: { orderBy: 'submitTimeUTC', orderDescending: 'true' },
            paging: { limit: String(PAGE_SIZE), offset: String(page) },
          }),
          'getTransactionList',
        );
        const transactions = listOf(list.body.transactions, 'transaction');
        found.push(...transactions.filter(isObject).map(listed));
        if (transactions.length < PAGE_SIZE) break;
      }
    }
    return found;
  }

  async listWebhooks(): Promise<WebhookInfo[]> {
    const body = await this.#client.restGet('webhooks');
    return (Array.isArray(body) ? body : []).filter(isObject).map((w) => ({
      url: str(w.url),
      status: str(w.status),
      eventTypes: Array.isArray(w.eventTypes) ? w.eventTypes.map(str).filter(Boolean) : null,
    }));
  }
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PAGE_SIZE = 1000;
/** A list longer than this is refused rather than read partly (it would look like "missing"). */
const MAX_PAGES = 100;
/** Settled batches can be searched 31 days back; keep a margin for the one-day lead. */
export const MAX_LOOKUP_AGE_MS = 25 * DAY_MS;

/** `2027-04-01T05:00:00Z`: the trailing Z makes the API read it as UTC (08 §9). */
function utcStamp(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

function listed(t: Record<string, unknown>): ListedTransaction {
  const status = str(t.transactionStatus);
  const submitted = nullable(t.submitTimeUTC);
  const subscription = isObject(t.subscription) ? nullable(t.subscription.id) : null;
  return {
    transId: str(t.transId),
    status,
    outcome: classifyStatus(status),
    invoiceNumber: nullable(t.invoiceNumber),
    submittedAt: submitted ? new Date(/[zZ]$/.test(submitted) ? submitted : `${submitted}Z`) : null,
    amountCents: amountOf(t.settleAmount),
    subscriptionId: subscription,
  };
}
