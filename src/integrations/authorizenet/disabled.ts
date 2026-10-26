/**
 * The payment gateway while payments are off (PAYMENTS_ENABLED=false, D68): the live server
 * runs the waitlist before the merchant account exists. Every call fails loudly. The routes and
 * jobs that need Authorize.Net check the setting first, so nothing should ever reach this.
 */
import type { PaymentGateway } from './gateway.js';

export class PaymentsOffError extends Error {
  constructor(method: string) {
    super(`Payments are off (PAYMENTS_ENABLED=false): ${method} refused`);
    this.name = 'PaymentsOffError';
  }
}

const refuse = (method: string) => () => Promise.reject(new PaymentsOffError(method));

export const paymentsOffGateway: PaymentGateway = {
  chargeWithNewProfile: refuse('chargeWithNewProfile'),
  addPaymentProfile: refuse('addPaymentProfile'),
  createCustomerProfile: refuse('createCustomerProfile'),
  getPaymentProfile: refuse('getPaymentProfile'),
  updatePaymentProfile: refuse('updatePaymentProfile'),
  getTransactionDetails: refuse('getTransactionDetails'),
  createProfileFromTransaction: refuse('createProfileFromTransaction'),
  chargeProfile: refuse('chargeProfile'),
  findProfileSubscriptions: refuse('findProfileSubscriptions'),
  cancelSubscription: refuse('cancelSubscription'),
  getSubscriptionStatus: refuse('getSubscriptionStatus'),
  findTransactionsByInvoice: refuse('findTransactionsByInvoice'),
  listTransactions: refuse('listTransactions'),
  listWebhooks: refuse('listWebhooks'),
};
