import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/create-app';
import { ctToInstant } from '../../src/lib/time';
import { createTestApp, TEST_ORIGIN, testConfig, type TestApp } from '../helpers/app';

let t: TestApp;

beforeAll(async () => {
  t = await createTestApp({ now: '2026-10-08T17:00:00Z' });
});

afterAll(async () => {
  await t.pg.close();
});

describe('GET /v1/plans (REQ-PLAN-1/2/4)', () => {
  it('returns the 6 plans from the database with the Plan Summary copy', async () => {
    const res = await t.app.request('/v1/plans');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      currency: string;
      sweepstakes: string;
      tiers: Array<Record<string, unknown>>;
    };

    expect(body.currency).toBe('USD');
    expect(body.sweepstakes).toBe('q2-2027');
    expect(body.tiers.map((tier) => tier.code)).toEqual(['explorer', 'patron', 'ambassador']);
    expect(body.tiers[2]).toEqual({
      code: 'ambassador',
      name: 'Ambassador',
      entriesPerMonth: 50,
      earlyBirdEntriesPerMonth: 100,
      annualBonus: 50,
      maxEntriesViaMembership: 350,
      plans: {
        monthly: {
          priceCents: 5000,
          price: '$50.00',
          priceLabel: '$50.00 / month',
          billingLine: 'Billed monthly at $50.00',
          autoRenewLine:
            'Your membership renews automatically each month at $50.00 until cancelled.',
        },
        annual: {
          priceCents: 50000,
          price: '$500.00',
          priceLabel: '$500.00 / year',
          billingLine: 'Billed annually at $500.00',
          autoRenewLine:
            'Your membership renews automatically each year at $500.00 until cancelled.',
        },
      },
    });
  });

  it("matches the Official Rules' maximum entries (70 / 175 / 350)", async () => {
    const body = (await (await t.app.request('/v1/plans')).json()) as {
      tiers: Array<{ maxEntriesViaMembership: number; earlyBirdEntriesPerMonth: number }>;
    };
    expect(body.tiers.map((tier) => tier.maxEntriesViaMembership)).toEqual([70, 175, 350]);
    expect(body.tiers.map((tier) => tier.earlyBirdEntriesPerMonth)).toEqual([20, 50, 100]);
  });

  it('reflects a price change in the database without a redeploy (REQ-PLAN-2)', async () => {
    await t.pg.query(`update app.tiers set monthly_price_cents = 1200 where code = 'explorer'`);
    try {
      const body = (await (await t.app.request('/v1/plans')).json()) as {
        tiers: Array<{ plans: { monthly: { price: string } } }>;
      };
      expect(body.tiers[0]!.plans.monthly.price).toBe('$12.00');
    } finally {
      await t.pg.query(`update app.tiers set monthly_price_cents = 1000 where code = 'explorer'`);
    }
  });
});

describe('GET /v1/config/public', () => {
  it('returns the CT dates and the public Accept.js values, and no secrets', async () => {
    const res = await t.app.request('/v1/config/public');
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, Record<string, unknown>>;

    expect(res.status).toBe(200);
    expect(body.sweepstakes).toMatchObject({
      code: 'q2-2027',
      timezone: 'America/Chicago',
      enrollmentStartAt: '2027-04-01T05:00:00.000Z',
      enrollmentEndAt: '2027-07-01T05:00:00.000Z',
      drawDate: '2027-07-14',
      perPersonCap: 350,
    });
    expect(body.authorizeNet).toEqual({
      environment: 'sandbox',
      apiLoginId: 'test-api-login-id',
      clientKey: 'test-public-client-key',
      acceptJsUrl: 'https://jstest.authorize.net/v1/Accept.js',
    });
    expect(text).not.toContain('test-transaction-key');
  });

  it('says enrollment is closed now and open on Apr 1, 2027 CT (REQ-ELIG-5)', async () => {
    const open = async () =>
      ((await (await t.app.request('/v1/config/public')).json()) as { enrollmentOpen: boolean })
        .enrollmentOpen;

    t.clock.set('2026-10-08T17:00:00Z');
    expect(await open()).toBe(false);
    t.clock.set(ctToInstant('2027-03-31', '23:59:59'));
    expect(await open()).toBe(false);
    t.clock.set(ctToInstant('2027-04-01'));
    expect(await open()).toBe(true);
    t.clock.set('2026-10-08T17:00:00Z');
  });

  it('after the drawing ends: still open, flagged as between drawings (Q12)', async () => {
    t.clock.set(ctToInstant('2027-07-02', '12:00:00'));
    const body = (await (await t.app.request('/v1/config/public')).json()) as {
      enrollmentOpen: boolean;
      betweenDrawings: boolean;
    };
    expect(body).toMatchObject({ enrollmentOpen: true, betweenDrawings: true });
    t.clock.set(ctToInstant('2027-04-10', '12:00:00'));
    expect(
      ((await (await t.app.request('/v1/config/public')).json()) as { betweenDrawings: boolean })
        .betweenDrawings,
    ).toBe(false);
    t.clock.set('2026-10-08T17:00:00Z');
  });

  it('is open in the sandbox with ENROLLMENT_FORCE_OPEN', async () => {
    const app = createApp({
      db: t.db,
      clock: t.clock,
      config: testConfig({ ENROLLMENT_FORCE_OPEN: 'true' }),
      mailer: t.mailer,
      gateway: t.gateway,
    });
    const body = (await (await app.request('/v1/config/public')).json()) as {
      enrollmentOpen: boolean;
    };
    expect(body.enrollmentOpen).toBe(true);
  });
});

describe('CORS (REQ-AUTH-3)', () => {
  it('allows the site origin with credentials', async () => {
    const res = await t.app.request('/v1/plans', { headers: { Origin: TEST_ORIGIN } });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
    expect(res.headers.get('Access-Control-Allow-Credentials')).toBe('true');
  });

  it('answers a preflight for the site origin', async () => {
    const res = await t.app.request('/v1/plans', {
      method: 'OPTIONS',
      headers: {
        Origin: TEST_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'Content-Type, Idempotency-Key',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe(TEST_ORIGIN);
  });

  it('gives an unknown origin no CORS headers', async () => {
    const res = await t.app.request('/v1/plans', {
      headers: { Origin: 'https://evil.example.com' },
    });
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});
