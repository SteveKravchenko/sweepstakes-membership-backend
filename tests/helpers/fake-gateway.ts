import {
  classifyStatus,
  type CardSummary,
  type CardUpdateInput,
  type CardUpdateOutcome,
  type NewStoredCard,
  type ProfileCreateOutcome,
  type ChargeInput,
  type ChargeOutcome,
  type FoundTransaction,
  type ListedTransaction,
  type PaymentGateway,
  type ProfileChargeInput,
  type ProfileIds,
  type StoredPaymentProfile,
  type TransactionDetails,
  type WebhookInfo,
} from '../../src/integrations/authorizenet/gateway';
import { WEBHOOK_EVENT_TYPES } from '../../src/domain/billing/webhooks';

type Respond<I, O> = (input: I) => O | Promise<O>;

export interface LedgerEntry {
  invoiceNumber: string;
  transId: string;
  status: string;
  profile: ProfileIds | null;
  /** Refunds: the charge they refer to. */
  refTransId?: string | null;
  amountCents?: number | null;
  submittedAt?: Date | null;
  /** Made by a (legacy) ARB subscription. */
  subscriptionId?: string | null;
}

/**
 * In-memory stand-in for Authorize.Net (company policy: tests never call the real API).
 * Records every call; each response can be scripted per test.
 */
export const ACTIVE_WEBHOOK_URL = 'https://staging.example.test/v1/webhooks/authorize-net';

export class FakeGateway implements PaymentGateway {
  readonly charges: ChargeInput[] = [];
  /** Renewal charges on stored profiles (D46). */
  readonly profileCharges: ProfileChargeInput[] = [];
  readonly profileRecoveries: string[] = [];
  readonly lookups: string[] = [];
  readonly profileLookups: string[] = [];
  readonly cancelledSubscriptions: string[] = [];
  /** Card update (REQ-SUB-3): profile reads and updates. */
  readonly paymentProfileReads: ProfileIds[] = [];
  readonly cardUpdates: CardUpdateInput[] = [];
  /** New stored cards (the old one was gone, D62). */
  readonly addedPaymentProfiles: { customerProfileId: string; card: NewStoredCard }[] = [];
  readonly createdCustomerProfiles: (NewStoredCard & {
    merchantCustomerId: string;
    email: string;
  })[] = [];
  #newProfileSeq = 0;
  /** The card on the stored profile (masked); a successful update puts `nextCard` there. */
  storedCard: CardSummary = { accountNumber: 'XXXX1111', accountType: 'Visa' };
  nextCard: CardSummary = { accountNumber: 'XXXX0027', accountType: 'MasterCard' };
  #seq = 0;
  /** ARB subscriptions "on file" per customer profile (legacy, D46 handover). */
  #byProfile = new Map<string, string[]>();
  #subscriptionStatus = new Map<string, string>();

  /** Transactions the lookup can find (e.g. a charge whose answer we "lost"). */
  ledger: LedgerEntry[] = [];

  onCharge: Respond<ChargeInput, ChargeOutcome> = () => this.approve();
  onProfileCharge: Respond<ProfileChargeInput, ChargeOutcome> = () =>
    this.approve({ profile: null });
  onProfileRecovery: Respond<string, ProfileIds | null> = () => null;
  /** Default: the subscriptions put on that profile. Throw to simulate a failed call. */
  onProfileSubscriptions: Respond<string, string[]> = (id) => this.#byProfile.get(id) ?? [];
  /** ARBGetSubscriptionStatus; null = the call failed. */
  onSubscriptionStatus: Respond<string, string | null> = (id) =>
    this.#subscriptionStatus.get(id) ?? 'active';
  /** ARBCancelSubscription. */
  onCancelSubscription: Respond<string, { ok: boolean; code: string | null }> = (id) => {
    this.#subscriptionStatus.set(id, 'canceled');
    return { ok: true, code: null };
  };
  /** Reconciliation's lists: default = the whole ledger. Throw to simulate a failed call. */
  onListTransactions: Respond<{ settledFrom: Date; now: Date }, ListedTransaction[]> = () =>
    this.listLedger();
  /** getCustomerPaymentProfile; null = the profile is gone. Throw to simulate a failed call. */
  onGetPaymentProfile: Respond<ProfileIds, StoredPaymentProfile | null> = () => ({
    customerType: 'individual',
    billTo: {
      firstName: 'Test',
      lastName: 'Member',
      address: '1 Old Rd',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      country: 'US',
      phoneNumber: '(512) 555-0100',
    },
    defaultPaymentProfile: true,
    ...this.storedCard,
  });
  /** updateCustomerPaymentProfile. Throw GatewayUnknownOutcomeError to simulate a lost answer. */
  onUpdatePaymentProfile: Respond<CardUpdateInput, CardUpdateOutcome> = () => {
    this.storedCard = this.nextCard;
    // Each update brings another card (XXXX0027, then XXXX0028, …).
    const next = Number(this.nextCard.accountNumber?.slice(-4) ?? '27') + 1;
    this.nextCard = { ...this.nextCard, accountNumber: `XXXX${String(next).padStart(4, '0')}` };
    return { kind: 'updated' };
  };
  /** createCustomerPaymentProfile: default = a new card id; the new card becomes the stored one. */
  onAddPaymentProfile: Respond<
    { customerProfileId: string; card: NewStoredCard },
    ProfileCreateOutcome
  > = ({ customerProfileId }) => {
    this.storedCard = this.nextCard;
    return {
      kind: 'created',
      profile: { customerProfileId, paymentProfileId: `NEWPP${++this.#newProfileSeq}` },
    };
  };
  /** createCustomerProfile: default = new customer + card ids. */
  onCreateCustomerProfile: Respond<
    NewStoredCard & { merchantCustomerId: string; email: string },
    ProfileCreateOutcome
  > = () => {
    this.storedCard = this.nextCard;
    const n = ++this.#newProfileSeq;
    return {
      kind: 'created',
      profile: { customerProfileId: `NEWCP${n}`, paymentProfileId: `NEWPP${n}` },
    };
  };
  /** Registered webhooks (REST API): one active by default. */
  webhooks: WebhookInfo[] = [
    { url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: [...WEBHOOK_EVENT_TYPES] },
  ];

  listLedger(): ListedTransaction[] {
    return this.ledger.map((t) => ({
      transId: t.transId,
      status: t.status,
      outcome: classifyStatus(t.status),
      invoiceNumber: t.invoiceNumber || null,
      submittedAt: t.submittedAt ?? null,
      amountCents: t.amountCents ?? null,
      subscriptionId: t.subscriptionId ?? null,
    }));
  }
  /** Default: search the ledger. Throw here to simulate a failed lookup. */
  onLookup: Respond<string, FoundTransaction[]> = (invoiceNumber) =>
    this.ledger
      .filter((t) => t.invoiceNumber === invoiceNumber)
      .map(({ transId, status }) => ({ transId, status, outcome: classifyStatus(status) }));

  /** Back to the default behaviour (approve everything) with empty call logs. */
  reset(): void {
    this.charges.length = 0;
    this.profileCharges.length = 0;
    this.profileRecoveries.length = 0;
    this.lookups.length = 0;
    this.profileLookups.length = 0;
    this.cancelledSubscriptions.length = 0;
    this.ledger = [];
    this.#byProfile.clear();
    this.#subscriptionStatus.clear();
    this.onCharge = () => this.approve();
    this.onProfileCharge = () => this.approve({ profile: null });
    this.onProfileRecovery = () => null;
    this.onProfileSubscriptions = (id) => this.#byProfile.get(id) ?? [];
    this.onSubscriptionStatus = (id) => this.#subscriptionStatus.get(id) ?? 'active';
    this.onCancelSubscription = (id) => {
      this.#subscriptionStatus.set(id, 'canceled');
      return { ok: true, code: null };
    };
    this.onLookup = (invoiceNumber) =>
      this.ledger
        .filter((t) => t.invoiceNumber === invoiceNumber)
        .map(({ transId, status }) => ({ transId, status, outcome: classifyStatus(status) }));
    this.onListTransactions = () => this.listLedger();
    this.webhooks = [
      { url: ACTIVE_WEBHOOK_URL, status: 'active', eventTypes: [...WEBHOOK_EVENT_TYPES] },
    ];
  }

  approve(overrides: Partial<Extract<ChargeOutcome, { kind: 'approved' }>> = {}): ChargeOutcome {
    const n = ++this.#seq;
    return {
      kind: 'approved',
      transId: `6010${String(n).padStart(7, '0')}`,
      authCode: 'TEST01',
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
      profile: { customerProfileId: `CP${n}`, paymentProfileId: `PP${n}` },
      ...overrides,
    };
  }

  decline(): ChargeOutcome {
    return {
      kind: 'declined',
      transId: `6090${String(++this.#seq).padStart(7, '0')}`,
      reasonCode: '2',
      cardProblem: true,
    };
  }

  async chargeWithNewProfile(input: ChargeInput): Promise<ChargeOutcome> {
    this.charges.push(input);
    return this.onCharge(input);
  }

  async getPaymentProfile(profile: ProfileIds): Promise<StoredPaymentProfile | null> {
    this.paymentProfileReads.push(profile);
    return this.onGetPaymentProfile(profile);
  }

  async addPaymentProfile(
    customerProfileId: string,
    card: NewStoredCard,
  ): Promise<ProfileCreateOutcome> {
    this.addedPaymentProfiles.push({ customerProfileId, card });
    return this.onAddPaymentProfile({ customerProfileId, card });
  }

  async createCustomerProfile(
    input: NewStoredCard & { merchantCustomerId: string; email: string },
  ): Promise<ProfileCreateOutcome> {
    this.createdCustomerProfiles.push(input);
    return this.onCreateCustomerProfile(input);
  }

  async updatePaymentProfile(input: CardUpdateInput): Promise<CardUpdateOutcome> {
    this.cardUpdates.push(input);
    return this.onUpdatePaymentProfile(input);
  }

  async chargeProfile(input: ProfileChargeInput): Promise<ChargeOutcome> {
    this.profileCharges.push(input);
    return this.onProfileCharge(input);
  }

  getTransactionDetails(transId: string): Promise<TransactionDetails | null> {
    const t = this.ledger.find((x) => x.transId === transId);
    return Promise.resolve(
      t
        ? {
            transId,
            status: t.status,
            outcome: classifyStatus(t.status),
            invoiceNumber: t.invoiceNumber,
            profile: t.profile,
            accountNumber: 'XXXX1111',
            accountType: 'Visa',
            refTransId: t.refTransId ?? null,
            amountCents: t.amountCents ?? null,
          }
        : null,
    );
  }

  async createProfileFromTransaction(transId: string): Promise<ProfileIds | null> {
    this.profileRecoveries.push(transId);
    return this.onProfileRecovery(transId);
  }

  /** Puts a legacy ARB subscription on a profile (D46 handover tests). */
  addProfileSubscription(profile: ProfileIds, subscriptionId: string, status = 'active'): void {
    const ids = this.#byProfile.get(profile.customerProfileId) ?? [];
    this.#byProfile.set(profile.customerProfileId, [...ids, subscriptionId]);
    this.#subscriptionStatus.set(subscriptionId, status);
  }

  async findProfileSubscriptions(customerProfileId: string): Promise<string[]> {
    this.profileLookups.push(customerProfileId);
    return this.onProfileSubscriptions(customerProfileId);
  }

  async cancelSubscription(subscriptionId: string): Promise<{ ok: boolean; code: string | null }> {
    this.cancelledSubscriptions.push(subscriptionId);
    return this.onCancelSubscription(subscriptionId);
  }

  async getSubscriptionStatus(subscriptionId: string): Promise<string | null> {
    return this.onSubscriptionStatus(subscriptionId);
  }

  async listTransactions(settledFrom: Date, now: Date): Promise<ListedTransaction[]> {
    return this.onListTransactions({ settledFrom, now });
  }

  listWebhooks(): Promise<WebhookInfo[]> {
    return Promise.resolve(this.webhooks.map((w) => ({ ...w })));
  }

  async findTransactionsByInvoice(invoiceNumber: string): Promise<FoundTransaction[]> {
    this.lookups.push(invoiceNumber);
    return this.onLookup(invoiceNumber);
  }
}
