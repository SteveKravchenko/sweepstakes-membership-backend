import { describe, expect, it } from 'vitest';
import { checkAnetCredentials } from '../../src/dev/anet-check';
import { testConfig } from '../helpers/app';

// Fake Authorize.Net answers; no request leaves the process. Fake key values only.
const ok = { resultCode: 'Ok', message: [{ code: 'I00001', text: 'Successful.' }] };
const config = testConfig({ ANET_PUBLIC_CLIENT_KEY: 'public-key-in-env' });

function fakeFetch(answers: Record<string, unknown>): typeof fetch {
  return (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as object;
    const method = Object.keys(body)[0]!.replace(/Request$/, '');
    return Promise.resolve(new Response(JSON.stringify(answers[method]), { status: 200 }));
  };
}

describe('pnpm anet:check', () => {
  it('reports wrong keys without printing them', async () => {
    const lines = await checkAnetCredentials(
      config,
      fakeFetch({
        authenticateTest: {
          messages: { resultCode: 'Error', message: [{ code: 'E00007', text: 'x' }] },
        },
      }),
    );
    expect(lines.join('\n')).toContain('FAILED (E00007)');
    expect(lines.join('\n')).not.toMatch(/test-api-login-id|test-transaction-key/);
  });

  it('confirms a matching setup and lists the accepted brands', async () => {
    const lines = await checkAnetCredentials(
      config,
      fakeFetch({
        authenticateTest: { messages: ok },
        getMerchantDetails: {
          messages: ok,
          isTestMode: false,
          paymentMethods: ['Visa', 'MasterCard', 'Discover'],
          publicClientKey: 'public-key-in-env',
        },
      }),
    );
    expect(lines).toEqual([
      'Environment: sandbox',
      '1. API Login ID + Transaction Key: OK',
      '2. Test Mode: off (Live) - good',
      '3. Accepted payment methods: Visa, MasterCard, Discover',
      '4. Public Client Key in .env.local: MATCHES the account',
    ]);
  });

  it("shows the account's public key when .env.local has a different one", async () => {
    const lines = await checkAnetCredentials(
      config,
      fakeFetch({
        authenticateTest: { messages: ok },
        getMerchantDetails: {
          messages: ok,
          isTestMode: true,
          publicClientKey: 'the-real-public-key',
        },
      }),
    );
    const text = lines.join('\n');
    expect(text).toContain('Test Mode: ON');
    expect(text).toContain('DOES NOT MATCH');
    expect(text).toContain('the-real-public-key');
    expect(text).not.toMatch(/test-api-login-id|test-transaction-key/);
  });
});
