import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import type { Db } from '../../src/db/client';
import { MemoryMailer } from '../../src/integrations/mail';
import { FakeClock } from '../../src/lib/time';
import { testConfig } from '../helpers/app';
import { FakeGateway } from '../helpers/fake-gateway';

const appWith = (env: Record<string, string>) =>
  createApp({
    db: {} as Db,
    clock: new FakeClock('2026-10-08T17:00:00Z'),
    config: testConfig(env),
    mailer: new MemoryMailer(),
    gateway: new FakeGateway(),
  });

describe('sandbox checkout kit (M1.9)', () => {
  it('is served in development with the Authorize.Net sandbox', async () => {
    const res = await appWith({ APP_ENV: 'development' }).request('/dev/checkout-kit');
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).toContain('Accept.dispatchData');
    expect(html).toContain('BECOME A MEMBER');
    expect(html).toContain('/\\s/g');
    // The page never posts card data to our API: only the nonce.
    expect(html).toContain('payment: { opaqueData: response.opaqueData }');
    // The login section uses the real endpoints.
    expect(html).toContain("'/v1/auth/login'");
    expect(html).toContain("'/v1/auth/verify'");
  });

  it.each([
    ['test', 'sandbox'],
    ['staging', 'sandbox'],
    ['development', 'production'],
  ])('does not exist with APP_ENV=%s, ANET_ENV=%s', async (APP_ENV, ANET_ENV) => {
    const res = await appWith({ APP_ENV, ANET_ENV }).request('/dev/checkout-kit');
    expect(res.status).toBe(404);
  });
});
