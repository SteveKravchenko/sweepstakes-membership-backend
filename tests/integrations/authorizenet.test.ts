import { describe, expect, it } from 'vitest';
import {
  AuthorizeNetClient,
  GatewayUnknownOutcomeError,
  parseEnvelope,
} from '../../src/integrations/authorizenet/client';
import {
  addPaymentProfileRequest,
  AuthorizeNetGateway,
  type ChargeInput,
  chargeRequest,
  classifyStatus,
  createCustomerProfileRequest,
  cut,
  mapChargeResponse,
} from '../../src/integrations/authorizenet/gateway';

// Synthetic data and fake credentials only. No request ever leaves the process.
const charge: ChargeInput = {
  refId: 'VFG0123456789ABCDEF',
  invoiceNumber: 'VFG0123456789ABCDEF',
  description: 'Voyage for Good Patron (monthly)',
  amountCents: 2500,
  opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value' },
  customerId: 'VFG0123456789ABCDEF',
  email: 'test.member@example.com',
  billTo: {
    firstName: 'Test',
    lastName: 'Member',
    address: '1 Test St',
    city: 'Austin',
    state: 'TX',
    zip: '78701',
    phoneNumber: '(512) 555-0100',
  },
  customerIp: '203.0.113.10',
};

function fakeFetch(
  respond: (body: Record<string, unknown>) => Response | Promise<Response>,
  sent: string[] = [],
): typeof fetch {
  return async (_url: string | URL | Request, init?: RequestInit) => {
    const text = typeof init?.body === 'string' ? init.body : '';
    sent.push(text);
    return respond(JSON.parse(text) as Record<string, unknown>);
  };
}

const BOM = String.fromCharCode(0xfeff);
const jsonResponse = (body: unknown, { bom = true, status = 200 } = {}) =>
  new Response(`${bom ? BOM : ''}${JSON.stringify(body)}`, { status });

const client = (f: typeof fetch) =>
  new AuthorizeNetClient({
    environment: 'sandbox',
    apiLoginId: 'fake-login',
    transactionKey: 'fake-transaction-key',
    fetch: f,
  });

const ok = { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] };
const failed = (code: string, text: string) => ({ resultCode: 'Error', message: [{ code, text }] });

describe('request bodies keep the XSD element order (08 §1, §2.1, §5)', () => {
  it('createTransaction: envelope and transactionRequest in order', async () => {
    const sent: string[] = [];
    const f = fakeFetch(() => jsonResponse({ messages: ok }), sent);
    await client(f).call('createTransaction', chargeRequest(charge));

    expect(sent[0]).toBe(
      JSON.stringify({
        createTransactionRequest: {
          merchantAuthentication: { name: 'fake-login', transactionKey: 'fake-transaction-key' },
          refId: 'VFG0123456789ABCDEF',
          transactionRequest: {
            transactionType: 'authCaptureTransaction',
            amount: '25.00',
            payment: {
              opaqueData: {
                dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
                dataValue: 'nonce-value',
              },
            },
            profile: { createProfile: true },
            order: {
              invoiceNumber: 'VFG0123456789ABCDEF',
              description: 'Voyage for Good Patron (monthly)',
            },
            customer: {
              type: 'individual',
              id: 'VFG0123456789ABCDEF',
              email: 'test.member@example.com',
            },
            billTo: {
              firstName: 'Test',
              lastName: 'Member',
              address: '1 Test St',
              city: 'Austin',
              state: 'TX',
              zip: '78701',
              country: 'US',
              phoneNumber: '(512) 555-0100',
            },
            customerIP: '203.0.113.10',
            transactionSettings: {
              setting: [{ settingName: 'duplicateWindow', settingValue: '28800' }],
            },
          },
        },
      }),
    );
  });

  it('omits a non-IPv4 customer IP (field is IPv4, max 15 chars)', () => {
    const body = chargeRequest({ ...charge, customerIp: '2001:db8::1' }) as {
      transactionRequest: Record<string, unknown>;
    };
    expect(body.transactionRequest).not.toHaveProperty('customerIP');
  });
});

describe('response parsing quirks (08 §1)', () => {
  it('strips the BOM and reads unwrapped and wrapped responses', async () => {
    const c1 = client(fakeFetch(() => jsonResponse({ messages: ok, subscriptionId: '42' })));
    expect((await c1.call('ARBCreateSubscription', {})).body.subscriptionId).toBe('42');

    const c2 = client(
      fakeFetch(() =>
        jsonResponse({ ARBCreateSubscriptionResponse: { messages: ok, subscriptionId: '43' } }),
      ),
    );
    expect((await c2.call('ARBCreateSubscription', {})).body.subscriptionId).toBe('43');
  });

  it('accepts a single message object instead of an array', () => {
    const res = parseEnvelope('x', {
      messages: { resultCode: 'Error', message: { code: 'E00007', text: 'Auth failed' } },
    });
    expect(res.messages).toEqual([{ code: 'E00007', text: 'Auth failed' }]);
  });
});

describe('unknown outcomes are never "not charged" (08 §13)', () => {
  const cases: Array<[string, typeof fetch]> = [
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
    [
      'timeout',
      () => Promise.reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })),
    ],
    ['HTTP 500', fakeFetch(() => new Response('oops', { status: 500 }))],
    ['unreadable body', fakeFetch(() => new Response('<html>', { status: 200 }))],
    ['no messages', fakeFetch(() => jsonResponse({ hello: 'world' }))],
  ];

  it.each(cases)('%s → GatewayUnknownOutcomeError', async (_name, f) => {
    const gateway = new AuthorizeNetGateway(client(f));
    await expect(gateway.chargeWithNewProfile(charge)).rejects.toBeInstanceOf(
      GatewayUnknownOutcomeError,
    );
  });

  it('never puts credentials or the nonce in the error', async () => {
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => new Response('', { status: 503 }))),
    );
    const error = (await gateway.chargeWithNewProfile(charge).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toMatch(/fake-transaction-key|fake-login|nonce-value/);
  });
});

describe('charge outcomes (08 §2.4)', () => {
  const envelope = (transactionResponse: unknown, extra: Record<string, unknown> = {}) =>
    parseEnvelope('createTransaction', {
      transactionResponse,
      messages: failed('E00027', 'The transaction was unsuccessful.'),
      ...extra,
    });

  it('approved, with the profile ids (array shape)', () => {
    const res = parseEnvelope('createTransaction', {
      transactionResponse: {
        responseCode: '1',
        authCode: 'ABC123',
        transId: '60100000001',
        accountNumber: 'XXXX1111',
        accountType: 'Visa',
        messages: [{ code: '1', description: 'This transaction has been approved.' }],
      },
      profileResponse: {
        messages: ok,
        customerProfileId: '500100',
        customerPaymentProfileIdList: ['500200'],
      },
      messages: ok,
    });
    expect(mapChargeResponse(res)).toEqual({
      kind: 'approved',
      transId: '60100000001',
      authCode: 'ABC123',
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
      profile: { customerProfileId: '500100', paymentProfileId: '500200' },
    });
  });

  it('approved, profile list in the { numericString } shape', () => {
    const res = parseEnvelope('createTransaction', {
      transactionResponse: { responseCode: '1', transId: '60100000002' },
      profileResponse: {
        messages: ok,
        customerProfileId: 500101,
        customerPaymentProfileIdList: { numericString: '500201' },
      },
      messages: ok,
    });
    expect(mapChargeResponse(res)).toMatchObject({
      kind: 'approved',
      profile: { customerProfileId: '500101', paymentProfileId: '500201' },
    });
  });

  it('approved, but the profile failed (E00039): charge stands, profile null (08 §2.6)', () => {
    const res = parseEnvelope('createTransaction', {
      transactionResponse: { responseCode: '1', transId: '60100000003' },
      profileResponse: {
        messages: failed('E00039', 'A duplicate record with ID 5 already exists.'),
      },
      messages: ok,
    });
    expect(mapChargeResponse(res)).toMatchObject({ kind: 'approved', profile: null });
  });

  it('declined (2): card problem, not charged', () => {
    expect(
      mapChargeResponse(
        envelope({
          responseCode: '2',
          transId: '60100000004',
          errors: [{ errorCode: '2', errorText: 'This transaction has been declined.' }],
        }),
      ),
    ).toEqual({ kind: 'declined', transId: '60100000004', reasonCode: '2', cardProblem: true });
  });

  it('error (3) for an expired card is a card problem; a processing error is not', () => {
    expect(
      mapChargeResponse(envelope({ responseCode: '3', errors: { error: { errorCode: '8' } } })),
    ).toMatchObject({ kind: 'declined', reasonCode: '8', cardProblem: true });
    expect(
      mapChargeResponse(envelope({ responseCode: '3', errors: [{ errorCode: '19' }] })),
    ).toMatchObject({ kind: 'declined', reasonCode: '19', cardProblem: false });
  });

  it('duplicate (reason 11) is unknown, never "not charged" (08 §3)', () => {
    expect(
      mapChargeResponse(
        envelope({ responseCode: '3', transId: '60100000005', errors: [{ errorCode: '11' }] }),
      ),
    ).toEqual({ kind: 'unknown', transId: '60100000005', reason: 'duplicate' });
  });

  it('held for review (4)', () => {
    expect(
      mapChargeResponse(
        envelope({ responseCode: '4', transId: '60100000006', accountType: 'Visa' }),
      ),
    ).toMatchObject({ kind: 'held_for_review', transId: '60100000006', profile: null });
  });

  it('a rejected request with no transactionResponse is an error (not charged)', () => {
    const res = parseEnvelope('createTransaction', {
      messages: failed('E00114', 'Invalid OTS Token.'),
    });
    expect(mapChargeResponse(res)).toEqual({ kind: 'error', code: 'E00114' });
  });

  it('a duplicate or processor timeout with transId 0 stays unknown, never "not charged" (D47)', () => {
    const errors = (code: string) => ({ errors: [{ errorCode: code }] });
    expect(
      mapChargeResponse(
        envelope(
          { responseCode: '3', transId: '0', ...errors('11') },
          { messages: failed('E00027', 'x') },
        ),
      ),
    ).toEqual({ kind: 'unknown', transId: null, reason: 'duplicate' });
    expect(
      mapChargeResponse(
        envelope(
          { responseCode: '3', transId: '0', ...errors('121') },
          { messages: failed('E00027', 'x') },
        ),
      ),
    ).toEqual({ kind: 'unknown', transId: null, reason: 'processor_timeout' });
    expect(
      mapChargeResponse(
        envelope(
          { responseCode: '2', transId: '0', ...errors('2') },
          { messages: failed('E00027', 'x') },
        ),
      ),
    ).toMatchObject({ kind: 'declined', transId: null });
  });

  it('test mode (transId 0) is not a charge', () => {
    expect(
      mapChargeResponse(envelope({ responseCode: '1', transId: '0' }, { messages: ok })),
    ).toEqual({ kind: 'error', code: 'TEST_MODE' });
  });

  it.each(['120', '121', '122'])(
    'R7: reason %s (processor timeout, void failed) is unknown, not declined',
    (reason) => {
      expect(
        mapChargeResponse(
          envelope({ responseCode: '3', transId: '60100000020', errors: [{ errorCode: reason }] }),
        ),
      ).toEqual({ kind: 'unknown', transId: '60100000020', reason: 'processor_timeout' });
    },
  );

  it('R7: "Ok" with no transactionResponse is unknown, not "not charged"', () => {
    expect(mapChargeResponse(parseEnvelope('createTransaction', { messages: ok }))).toEqual({
      kind: 'unknown',
      transId: null,
      reason: 'no_transaction_response',
    });
  });

  it('an approval without a transaction id is unknown', () => {
    expect(mapChargeResponse(envelope({ responseCode: '1' }, { messages: ok }))).toEqual({
      kind: 'unknown',
      transId: null,
      reason: 'missing_trans_id',
    });
  });
});

describe('other gateway calls', () => {
  const renewal = {
    refId: 'VFR0123456789ABCDEF',
    invoiceNumber: 'VFR0123456789ABCDEF',
    description: 'Voyage for Good Patron (monthly) renewal 2027-05-01',
    amountCents: 2500,
    profile: { customerProfileId: '500100', paymentProfileId: '500200' },
  };

  it('charges a stored profile: profile instead of payment, children in XSD order (D46)', async () => {
    const sent: string[] = [];
    const gateway = new AuthorizeNetGateway(
      client(
        fakeFetch(
          () =>
            jsonResponse({
              messages: ok,
              transactionResponse: {
                responseCode: '1',
                transId: '60200000001',
                authCode: 'AB12',
                accountNumber: 'XXXX1111',
                accountType: 'Visa',
              },
            }),
          sent,
        ),
      ),
    );
    expect(await gateway.chargeProfile(renewal)).toEqual({
      kind: 'approved',
      transId: '60200000001',
      authCode: 'AB12',
      profile: null,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    expect(sent[0]).toBe(
      JSON.stringify({
        createTransactionRequest: {
          merchantAuthentication: { name: 'fake-login', transactionKey: 'fake-transaction-key' },
          refId: 'VFR0123456789ABCDEF',
          transactionRequest: {
            transactionType: 'authCaptureTransaction',
            amount: '25.00',
            profile: {
              customerProfileId: '500100',
              paymentProfile: { paymentProfileId: '500200' },
            },
            order: {
              invoiceNumber: 'VFR0123456789ABCDEF',
              description: 'Voyage for Good Patron (monthly) renewal 2027-05-01',
            },
            transactionSettings: {
              setting: [{ settingName: 'duplicateWindow', settingValue: '28800' }],
            },
          },
        },
      }),
    );
  });

  it('maps a declined or duplicate profile charge like a checkout charge', async () => {
    const declined = new AuthorizeNetGateway(
      client(
        fakeFetch(() =>
          jsonResponse({
            messages: failed('E00027', 'The transaction was unsuccessful.'),
            transactionResponse: {
              responseCode: '2',
              transId: '60200000002',
              errors: [{ errorCode: '2' }],
            },
          }),
        ),
      ),
    );
    expect(await declined.chargeProfile(renewal)).toMatchObject({
      kind: 'declined',
      cardProblem: true,
    });

    const duplicate = new AuthorizeNetGateway(
      client(
        fakeFetch(() =>
          jsonResponse({
            messages: failed('E00027', 'A duplicate transaction has been submitted.'),
            transactionResponse: {
              responseCode: '3',
              transId: '60200000001',
              errors: [{ errorCode: '11' }],
            },
          }),
        ),
      ),
    );
    expect(await duplicate.chargeProfile(renewal)).toEqual({
      kind: 'unknown',
      transId: '60200000001',
      reason: 'duplicate',
    });
  });

  it('has no way to create an ARB subscription any more (D46)', () => {
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: ok }))),
    );
    expect('createSubscription' in gateway).toBe(false);
  });

  it.each([
    ['a list', ['5001', '5002'], ['5001', '5002']],
    ['a wrapped single id', { subscriptionId: '5003' }, ['5003']],
    ['none', undefined, []],
  ])('D36: lists the subscriptions on a customer profile (%s)', async (_, ids, expected) => {
    const sent: string[] = [];
    const gateway = new AuthorizeNetGateway(
      client(
        fakeFetch(
          () =>
            jsonResponse({ messages: ok, profile: {}, ...(ids ? { subscriptionIds: ids } : {}) }),
          sent,
        ),
      ),
    );
    expect(await gateway.findProfileSubscriptions('1234')).toEqual(expected);
    expect(JSON.parse(sent[0]!)).toMatchObject({
      getCustomerProfileRequest: { customerProfileId: '1234' },
    });
  });

  it('D36: a failed profile lookup (E00040) throws, never returns "no subscriptions"', async () => {
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: failed('E00040', 'Not found') }))),
    );
    await expect(gateway.findProfileSubscriptions('1234')).rejects.toBeInstanceOf(
      GatewayUnknownOutcomeError,
    );
  });

  it('finds transactions by invoice number in unsettled AND settled lists (08 §13)', async () => {
    const sent: string[] = [];
    const gateway = new AuthorizeNetGateway(
      client(
        fakeFetch((body) => {
          if ('getUnsettledTransactionListRequest' in body) {
            return jsonResponse({
              messages: ok,
              transactions: [
                {
                  transId: '1',
                  invoiceNumber: 'OTHER',
                  transactionStatus: 'capturedPendingSettlement',
                },
                { transId: '3', invoiceNumber: 'VFGTARGET', transactionStatus: 'declined' },
              ],
            });
          }
          if ('getSettledBatchListRequest' in body) {
            return jsonResponse({ messages: ok, batchList: [{ batchId: 'B1' }] });
          }
          // getTransactionList for batch B1: the charge settled at the daily cut-off.
          return jsonResponse({
            messages: ok,
            transactions: {
              transaction: {
                transId: '2',
                invoiceNumber: 'VFGTARGET',
                transactionStatus: 'settledSuccessfully',
              },
            },
          });
        }, sent),
      ),
    );

    const found = await gateway.findTransactionsByInvoice(
      'VFGTARGET',
      new Date('2027-04-10T15:00:00Z'),
      new Date('2027-04-10T15:05:00Z'),
    );
    expect(found).toEqual([
      { transId: '3', status: 'declined', outcome: 'not_charged' },
      { transId: '2', status: 'settledSuccessfully', outcome: 'charged' },
    ]);
    // Settled batches are searched from a day before the charge, in UTC.
    expect(sent[1]).toContain('"firstSettlementDate":"2027-04-09T15:00:00Z"');
  });

  it.each([
    ['getUnsettledTransactionListRequest', 'E00011'],
    ['getSettledBatchListRequest', 'E00001'],
    ['getTransactionListRequest', 'E00007'],
  ])(
    'R1: a lookup whose %s fails (%s) throws, never returns "nothing found"',
    async (failing, code) => {
      const gateway = new AuthorizeNetGateway(
        client(
          fakeFetch((body) => {
            if (failing in body) return jsonResponse({ messages: failed(code, 'Failed') });
            if ('getSettledBatchListRequest' in body) {
              return jsonResponse({ messages: ok, batchList: [{ batchId: 'B1' }] });
            }
            return jsonResponse({ messages: ok, transactions: [] });
          }),
        ),
      );
      await expect(
        gateway.findTransactionsByInvoice(
          'VFGTARGET',
          new Date('2027-04-10T15:00:00Z'),
          new Date('2027-04-10T15:20:00Z'),
        ),
      ).rejects.toBeInstanceOf(GatewayUnknownOutcomeError);
    },
  );

  it('R5: pages through the unsettled list', async () => {
    const pages: string[] = [];
    const page = (n: number, invoice: string) =>
      Array.from({ length: n }, (_, i) => ({
        transId: `${invoice}-${i}`,
        invoiceNumber: invoice,
        transactionStatus: 'capturedPendingSettlement',
      }));
    const gateway = new AuthorizeNetGateway(
      client(
        fakeFetch((body) => {
          const request = body.getUnsettledTransactionListRequest as
            { paging: { offset: string } } | undefined;
          if (request) {
            pages.push(request.paging.offset);
            return jsonResponse({
              messages: ok,
              transactions:
                request.paging.offset === '1' ? page(1000, 'OTHER') : page(1, 'VFGTARGET'),
            });
          }
          return jsonResponse({ messages: ok });
        }),
      ),
    );
    const found = await gateway.findTransactionsByInvoice(
      'VFGTARGET',
      new Date('2027-04-10T15:00:00Z'),
      new Date('2027-04-10T15:20:00Z'),
    );
    expect(pages).toEqual(['1', '2']);
    expect(found).toHaveLength(1);
  });

  it('R5: refuses to "find nothing" for a charge older than the searchable window', async () => {
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: ok }))),
    );
    await expect(
      gateway.findTransactionsByInvoice(
        'VFGTARGET',
        new Date('2027-01-01T00:00:00Z'),
        new Date('2027-04-10T00:00:00Z'),
      ),
    ).rejects.toBeInstanceOf(GatewayUnknownOutcomeError);
  });
});

describe('status classification (R2)', () => {
  it.each([
    ['declined', 'not_charged'],
    ['voided', 'not_charged'],
    ['expired', 'not_charged'],
    ['failedReview', 'not_charged'],
    ['FDSPendingReview', 'held'],
    ['capturedPendingSettlement', 'charged'],
    ['pendingFinalSettlement', 'charged'],
    ['settledSuccessfully', 'charged'],
    ['couldNotVoid', 'unclear'],
    ['settlementError', 'unclear'],
    ['chargeback', 'unclear'],
    ['', 'unclear'],
  ])('%s → %s', (status, outcome) => {
    expect(classifyStatus(status)).toBe(outcome);
  });
});

describe('reconciliation reads (M2.5)', () => {
  it('lists unsettled and settled transactions with invoice, time, amount and ARB subscription', async () => {
    const gateway = new AuthorizeNetGateway(
      client(
        fakeFetch((body) => {
          if ('getUnsettledTransactionListRequest' in body) {
            return jsonResponse({
              messages: ok,
              transactions: [
                {
                  transId: '11',
                  invoiceNumber: 'VFG1',
                  transactionStatus: 'capturedPendingSettlement',
                  submitTimeUTC: '2027-04-10T15:00:00Z',
                  settleAmount: 25,
                },
              ],
            });
          }
          if ('getSettledBatchListRequest' in body) {
            return jsonResponse({ messages: ok, batchList: [{ batchId: 'B1' }] });
          }
          return jsonResponse({
            messages: ok,
            transactions: [
              {
                transId: '12',
                transactionStatus: 'settledSuccessfully',
                submitTimeUTC: '2027-04-09T15:00:00',
                settleAmount: '10.00',
                subscription: { id: 'SUB-1', payNum: 2 },
              },
            ],
          });
        }),
      ),
    );
    const listed = await gateway.listTransactions(
      new Date('2027-04-07T00:00:00Z'),
      new Date('2027-04-10T16:00:00Z'),
    );
    expect(listed).toEqual([
      {
        transId: '11',
        status: 'capturedPendingSettlement',
        outcome: 'charged',
        invoiceNumber: 'VFG1',
        submittedAt: new Date('2027-04-10T15:00:00Z'),
        amountCents: 2500,
        subscriptionId: null,
      },
      {
        transId: '12',
        status: 'settledSuccessfully',
        outcome: 'charged',
        invoiceNumber: null,
        submittedAt: new Date('2027-04-09T15:00:00Z'),
        amountCents: 1000,
        subscriptionId: 'SUB-1',
      },
    ]);
  });

  it('reads the webhooks with a GET and Basic auth; a failed read throws', async () => {
    const calls: { url: string; method?: string; auth?: string | null }[] = [];
    const rest = (status: number) =>
      new AuthorizeNetGateway(
        client((url, init) => {
          calls.push({
            url: url instanceof Request ? url.url : url.toString(),
            method: init?.method,
            auth: new Headers(init?.headers).get('Authorization'),
          });
          return Promise.resolve(
            jsonResponse(
              [
                {
                  webhookId: 'W1',
                  url: 'https://staging.example.test/v1/webhooks/authorize-net',
                  status: 'inactive',
                },
                {
                  webhookId: 'W2',
                  url: 'https://staging.example.test/v1/webhooks/authorize-net',
                  status: 'active',
                  eventTypes: ['net.authorize.payment.fraud.approved', ''],
                },
              ],
              { status },
            ),
          );
        }),
      );
    expect(await rest(200).listWebhooks()).toEqual([
      {
        url: 'https://staging.example.test/v1/webhooks/authorize-net',
        status: 'inactive',
        eventTypes: null,
      },
      {
        url: 'https://staging.example.test/v1/webhooks/authorize-net',
        status: 'active',
        eventTypes: ['net.authorize.payment.fraud.approved'],
      },
    ]);
    expect(calls[0]).toEqual({
      url: 'https://apitest.authorize.net/rest/v1/webhooks',
      method: 'GET',
      auth: `Basic ${Buffer.from('fake-login:fake-transaction-key').toString('base64')}`,
    });
    await expect(rest(500).listWebhooks()).rejects.toBeInstanceOf(GatewayUnknownOutcomeError);
  });
});

interface UpdateBody {
  paymentProfile: { billTo: Record<string, string> };
  validationMode: string;
}

describe('card update calls (REQ-SUB-3, 08 §8)', () => {
  const ids = { customerProfileId: '500100', paymentProfileId: '500200' };
  const stored = {
    paymentProfile: {
      customerType: 'individual',
      billTo: {
        firstName: 'Test',
        lastName: 'Member',
        company: 'Synthetic Co',
        address: '1 Old Rd',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
        country: 'US',
        phoneNumber: '(512) 555-0100',
      },
      customerProfileId: '500100',
      customerPaymentProfileId: '500200',
      defaultPaymentProfile: true,
      payment: { creditCard: { cardNumber: 'XXXX1111', expirationDate: 'XXXX', cardType: 'Visa' } },
    },
  };

  it('reads the stored profile (masked card, billTo); E00040 = gone; any other failure throws', async () => {
    const sent: string[] = [];
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: ok, ...stored }), sent)),
    );
    expect(await gateway.getPaymentProfile(ids)).toEqual({
      customerType: 'individual',
      billTo: stored.paymentProfile.billTo,
      defaultPaymentProfile: true,
      accountNumber: 'XXXX1111',
      accountType: 'Visa',
    });
    const read = JSON.parse(sent[0]!) as { getCustomerPaymentProfileRequest: object };
    expect(Object.keys(read.getCustomerPaymentProfileRequest)).toEqual([
      'merchantAuthentication',
      'customerProfileId',
      'customerPaymentProfileId',
    ]);

    const gone = new AuthorizeNetGateway(
      client(
        fakeFetch(() =>
          jsonResponse({ messages: failed('E00040', 'The record cannot be found.') }),
        ),
      ),
    );
    expect(await gone.getPaymentProfile(ids)).toBeNull();
    const broken = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: failed('E00001', 'An error occurred.') }))),
    );
    await expect(broken.getPaymentProfile(ids)).rejects.toBeInstanceOf(GatewayUnknownOutcomeError);
  });

  it('update: everything resent in XSD order, liveMode; Ok / E00027 / other codes mapped', async () => {
    const sent: string[] = [];
    const answers = [
      { messages: ok },
      { messages: failed('E00027', 'The transaction was unsuccessful.') },
      { messages: failed('E00114', 'Invalid OTS Token.') },
    ];
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse(answers.shift()), sent)),
    );
    const previous = (await new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse({ messages: ok, ...stored }))),
    ).getPaymentProfile(ids))!;
    const input = {
      profile: ids,
      previous,
      billTo: {
        firstName: 'Test',
        lastName: 'Member',
        address: '1 Test St',
        city: 'Austin',
        state: 'TX',
        zip: '78701',
      },
      opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value' },
    };
    expect(await gateway.updatePaymentProfile(input)).toEqual({ kind: 'updated' });
    expect(await gateway.updatePaymentProfile(input)).toEqual({ kind: 'declined', code: 'E00027' });
    expect(await gateway.updatePaymentProfile(input)).toEqual({ kind: 'error', code: 'E00114' });

    const body = (JSON.parse(sent[0]!) as { updateCustomerPaymentProfileRequest: UpdateBody })
      .updateCustomerPaymentProfileRequest;
    expect(Object.keys(body)).toEqual([
      'merchantAuthentication',
      'customerProfileId',
      'paymentProfile',
      'validationMode',
    ]);
    expect(Object.keys(body.paymentProfile)).toEqual([
      'customerType',
      'billTo',
      'payment',
      'defaultPaymentProfile',
      'customerPaymentProfileId',
    ]);
    // Received fields we don't hold (company, phone) are resent; the address is ours.
    expect(body.paymentProfile.billTo).toEqual({
      firstName: 'Test',
      lastName: 'Member',
      company: 'Synthetic Co',
      address: '1 Test St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
      country: 'US',
      phoneNumber: '(512) 555-0100',
    });
    expect(Object.keys(body.paymentProfile.billTo)).toEqual([
      'firstName',
      'lastName',
      'company',
      'address',
      'city',
      'state',
      'zip',
      'country',
      'phoneNumber',
    ]);
    expect(body.validationMode).toBe('liveMode');
  });
});

describe('a new stored card when the old one is gone (D62, 08 §8)', () => {
  const card = {
    billTo: {
      firstName: 'Test',
      lastName: 'Member',
      address: '1 Test St',
      city: 'Austin',
      state: 'TX',
      zip: '78701',
    },
    opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce-value' },
  };
  interface Body {
    customerProfileId?: string;
    profile?: { merchantCustomerId: string; email: string; paymentProfiles: object };
    paymentProfile?: object;
    validationMode: string;
  }
  const bodyOf = (sent: string, method: string) =>
    (JSON.parse(sent) as Record<string, Body>)[`${method}Request`]!;

  it('adds a card to the customer profile: XSD order, liveMode; Ok / E00039 / E00040 / E00027', async () => {
    const sent: string[] = [];
    const answers = [
      { messages: ok, customerPaymentProfileId: '700' },
      {
        messages: failed('E00039', 'A duplicate customer payment profile already exists.'),
        customerPaymentProfileId: '701',
      },
      { messages: failed('E00040', 'The record cannot be found.') },
      { messages: failed('E00027', 'The transaction was unsuccessful.') },
    ];
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse(answers.shift()), sent)),
    );
    expect(await gateway.addPaymentProfile('500', card)).toEqual({
      kind: 'created',
      profile: { customerProfileId: '500', paymentProfileId: '700' },
    });
    expect(await gateway.addPaymentProfile('500', card)).toEqual({
      kind: 'created',
      profile: { customerProfileId: '500', paymentProfileId: '701' },
    });
    expect(await gateway.addPaymentProfile('500', card)).toEqual({ kind: 'gone' });
    expect(await gateway.addPaymentProfile('500', card)).toEqual({
      kind: 'declined',
      code: 'E00027',
    });

    const body = bodyOf(sent[0]!, 'createCustomerPaymentProfile');
    expect(Object.keys(body)).toEqual([
      'merchantAuthentication',
      'customerProfileId',
      'paymentProfile',
      'validationMode',
    ]);
    expect(Object.keys(body.paymentProfile!)).toEqual([
      'customerType',
      'billTo',
      'payment',
      'defaultPaymentProfile',
    ]);
    expect(body.validationMode).toBe('liveMode');
  });

  it('creates a whole customer profile with the card; ids from the answer', async () => {
    const sent: string[] = [];
    const answers = [
      {
        messages: ok,
        customerProfileId: '800',
        customerPaymentProfileIdList: { numericString: ['801'] },
      },
      { messages: failed('E00027', 'The transaction was unsuccessful.') },
    ];
    const gateway = new AuthorizeNetGateway(
      client(fakeFetch(() => jsonResponse(answers.shift()), sent)),
    );
    const input = {
      ...card,
      merchantCustomerId: 'VFC0123456789ABCDEF',
      email: 'test.member@example.com',
    };
    expect(await gateway.createCustomerProfile(input)).toEqual({
      kind: 'created',
      profile: { customerProfileId: '800', paymentProfileId: '801' },
    });
    expect(await gateway.createCustomerProfile(input)).toEqual({
      kind: 'declined',
      code: 'E00027',
    });

    const body = bodyOf(sent[0]!, 'createCustomerProfile');
    expect(Object.keys(body)).toEqual(['merchantAuthentication', 'profile', 'validationMode']);
    expect(Object.keys(body.profile!)).toEqual(['merchantCustomerId', 'email', 'paymentProfiles']);
    expect(body.validationMode).toBe('liveMode');
  });
});

describe('bill-to names (K10 review)', () => {
  it('a one-word name sends no empty first name; names are cut by whole characters', () => {
    const one = chargeRequest({
      ...charge,
      billTo: { ...charge.billTo, firstName: '', lastName: 'Cher' },
    }) as {
      transactionRequest: { billTo: Record<string, string> };
    };
    expect(one.transactionRequest.billTo).not.toHaveProperty('firstName');
    expect(one.transactionRequest.billTo.lastName).toBe('Cher');
    const card = {
      billTo: { ...charge.billTo, firstName: '', lastName: 'Cher' },
      opaqueData: charge.opaqueData,
    };
    const added = addPaymentProfileRequest('CP1', card) as {
      paymentProfile: { billTo: Record<string, string> };
    };
    expect(added.paymentProfile.billTo).not.toHaveProperty('firstName');
    const created = createCustomerProfileRequest({
      ...card,
      merchantCustomerId: 'VFC1',
      email: 'a@example.com',
    }) as {
      profile: { paymentProfiles: { billTo: Record<string, string> } };
    };
    expect(created.profile.paymentProfiles.billTo).not.toHaveProperty('firstName');
    // 49 letters + an emoji (2 UTF-16 units) + more: the emoji stays whole.
    const long = `${'a'.repeat(49)}😀bcd`;
    expect(cut(long, 50)).toBe(`${'a'.repeat(49)}😀`);
    expect(cut('short', 50)).toBe('short');
  });
});
