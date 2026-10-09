import {
  classifyStatus,
  type ChargeInput,
  type ChargeOutcome,
  type FoundTransaction,
  type PaymentGateway,
  type ProfileIds,
  type SubscriptionInput,
  type SubscriptionOutcome,
  type TransactionDetails,
} from '../../src/integrations/authorizenet/gateway';

type Respond<I, O> = (input: I) => O | Promise<O>;

export interface LedgerEntry {
  invoiceNumber: string;
  transId: string;
  status: string;
  profile: ProfileIds | null;
}

/**
 * In-memory stand-in for Authorize.Net (company policy: tests never call the real API).
 * Records every call; each response can be scripted per test.
 */
export class FakeGateway implements PaymentGateway {
  readonly charges: ChargeInput[] = [];
  readonly subscriptions: SubscriptionInput[] = [];
  readonly profileRecoveries: string[] = [];
  readonly lookups: string[] = [];
  readonly profileLookups: string[] = [];
  #seq = 0;
  /** Subscriptions "on file" per customer profile (what getCustomerProfile would list). */
  #byProfile = new Map<string, string[]>();

  /** Transactions the lookup can find (e.g. a charge whose answer we "lost"). */
  ledger: LedgerEntry[] = [];

  onCharge: Respond<ChargeInput, ChargeOutcome> = () => this.approve();
  onSubscribe: Respond<SubscriptionInput, SubscriptionOutcome> = () => this.created();
  onProfileRecovery: Respond<string, ProfileIds | null> = () => null;
  /** Default: the subscriptions created for that profile. Throw to simulate a failed call. */
  onProfileSubscriptions: Respond<string, string[]> = (id) => this.#byProfile.get(id) ?? [];
  /** ARBGetSubscriptionStatus; null = the call failed. */
  onSubscriptionStatus: Respond<string, string | null> = () => 'active';
  /** Default: search the ledger. Throw here to simulate a failed lookup. */
  onLookup: Respond<string, FoundTransaction[]> = (invoiceNumber) =>
    this.ledger
      .filter((t) => t.invoiceNumber === invoiceNumber)
      .map(({ transId, status }) => ({ transId, status, outcome: classifyStatus(status) }));

  /** Back to the default behaviour (approve everything) with empty call logs. */
  reset(): void {
    this.charges.length = 0;
    this.subscriptions.length = 0;
    this.profileRecoveries.length = 0;
    this.lookups.length = 0;
    this.profileLookups.length = 0;
    this.ledger = [];
    this.#byProfile.clear();
    this.onCharge = () => this.approve();
    this.onSubscribe = () => this.created();
    this.onProfileRecovery = () => null;
    this.onProfileSubscriptions = (id) => this.#byProfile.get(id) ?? [];
    this.onSubscriptionStatus = () => 'active';
    this.onLookup = (invoiceNumber) =>
      this.ledger
        .filter((t) => t.invoiceNumber === invoiceNumber)
        .map(({ transId, status }) => ({ transId, status, outcome: classifyStatus(status) }));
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

  created(): SubscriptionOutcome {
    return { kind: 'created', subscriptionId: `SUB${++this.#seq}` };
  }

  async chargeWithNewProfile(input: ChargeInput): Promise<ChargeOutcome> {
    this.charges.push(input);
    return this.onCharge(input);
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
          }
        : null,
    );
  }

  async createProfileFromTransaction(transId: string): Promise<ProfileIds | null> {
    this.profileRecoveries.push(transId);
    return this.onProfileRecovery(transId);
  }

  async createSubscription(input: SubscriptionInput): Promise<SubscriptionOutcome> {
    this.subscriptions.push(input);
    const outcome = await this.onSubscribe(input);
    if (outcome.kind === 'created')
      this.addProfileSubscription(input.profile, outcome.subscriptionId);
    return outcome;
  }

  /** Puts a subscription on a profile (e.g. one whose create answer was "lost"). */
  addProfileSubscription(profile: ProfileIds, subscriptionId: string): void {
    const ids = this.#byProfile.get(profile.customerProfileId) ?? [];
    this.#byProfile.set(profile.customerProfileId, [...ids, subscriptionId]);
  }

  async findProfileSubscriptions(customerProfileId: string): Promise<string[]> {
    this.profileLookups.push(customerProfileId);
    return this.onProfileSubscriptions(customerProfileId);
  }

  cancelSubscription(): Promise<{ ok: boolean; code: string | null }> {
    return Promise.resolve({ ok: true, code: null });
  }

  async getSubscriptionStatus(subscriptionId: string): Promise<string | null> {
    return this.onSubscriptionStatus(subscriptionId);
  }

  async findTransactionsByInvoice(invoiceNumber: string): Promise<FoundTransaction[]> {
    this.lookups.push(invoiceNumber);
    return this.onLookup(invoiceNumber);
  }
}
