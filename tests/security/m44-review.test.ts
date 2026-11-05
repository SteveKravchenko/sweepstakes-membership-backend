/**
 * M4.4 whole-system security review fixes: the forgot-password answer doesn't wait for the email
 * on Vercel, https-only origins in production, expired rate-limit windows purged, at most two
 * password hashes at a time, the admin page only on ADMIN_HOST, API headers on every 404.
 */
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@vercel/functions', () => ({ waitUntil: vi.fn() }));

import { waitUntil } from '@vercel/functions';
import { purgeRateLimits } from '../../src/domain/security/rate-limit';
import { afterAnswer } from '../../src/http';
import { hashPassword, TEST_PASSWORD_COST, verifyPassword } from '../../src/lib/password';
import { createTestApp, testConfig } from '../helpers/app';

afterEach(() => vi.clearAllMocks());

describe('afterAnswer (forgot password, M4.4 M1)', () => {
  it('on Vercel hands the work to waitUntil and answers at once; elsewhere waits for it', async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    await afterAnswer(true, slow); // returns although the work is still running
    expect(waitUntil).toHaveBeenCalledWith(slow);
    finish();
    let done = false;
    await afterAnswer(
      false,
      new Promise<void>((resolve) => setTimeout(() => ((done = true), resolve()), 20)),
    );
    expect(done).toBe(true);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});

describe('configuration (M4.4 L2, L5)', () => {
  const production = {
    APP_ENV: 'production',
    ANET_ENV: 'production',
    PAYMENTS_ENABLED: 'false',
    SITE_URL: 'https://voyageforgood.org',
    POSTMARK_SERVER_TOKEN: 'test-token',
    POSTMARK_FROM: 'Voyage for Good <support@voyageforgood.org>',
    DATABASE_CA_CERT: readFileSync(new URL('../fixtures/test-ca.pem', import.meta.url), 'utf8'),
    DATABASE_URL: 'postgres://localhost/unused',
  };
  it('production refuses a localhost or http website origin', () => {
    expect(() =>
      testConfig({
        ...production,
        ALLOWED_ORIGINS: 'https://voyageforgood.org,http://localhost:3000',
      }),
    ).toThrow(/ALLOWED_ORIGINS/);
    expect(() =>
      testConfig({ ...production, ALLOWED_ORIGINS: 'https://voyageforgood.org' }),
    ).not.toThrow();
  });
  it('ADMIN_HOST must be a host name', () => {
    expect(() => testConfig({ ADMIN_HOST: 'https://api.voyageforgood.org/admin' })).toThrow(
      /ADMIN_HOST/,
    );
    expect(testConfig({ ADMIN_HOST: 'API.voyageforgood.org' }).ADMIN_HOST).toBe(
      'api.voyageforgood.org',
    );
  });
});

describe('the app (M4.4 L3, L5, L8)', () => {
  it('serves /admin only on ADMIN_HOST when it is set', async () => {
    const t = await createTestApp({ env: { ADMIN_HOST: 'api.example.test' } });
    try {
      const other = await t.app.request('/admin/login', {
        headers: { host: 'old-deploy.vercel.app' },
      });
      expect(other.status).toBe(404);
      const own = await t.app.request('/admin/login', { headers: { host: 'api.example.test' } });
      expect(own.status).toBe(200);
      expect(
        (await t.app.request('/v1/plans', { headers: { host: 'old-deploy.vercel.app' } })).status,
      ).toBe(200);
    } finally {
      await t.pg.close();
    }
  });

  it('a 404 anywhere carries the JSON headers', async () => {
    const t = await createTestApp();
    try {
      for (const path of ['/', '/V1/plans', '/nothing']) {
        const res = await t.app.request(path);
        expect(res.status).toBe(404);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      }
    } finally {
      await t.pg.close();
    }
  });

  it('the nightly purge deletes rate-limit windows older than two days, nothing newer', async () => {
    const t = await createTestApp({ now: '2027-04-15T12:00:00Z' });
    try {
      await t.db.execute(sql`insert into app.rate_limits (key, window_start_at, count) values
        ('old', '2027-04-12T11:00:00Z', 3), ('recent', '2027-04-14T12:00:00Z', 1)`);
      expect(await purgeRateLimits(t.db, t.clock.now())).toBe(1);
      const rows = await t.db.execute(sql`select key from app.rate_limits order by key`);
      const keys = (Array.isArray(rows) ? rows : (rows as { rows: { key: string }[] }).rows).map(
        (r: { key: string }) => r.key,
      );
      expect(keys).toEqual(['recent']);
    } finally {
      await t.pg.close();
    }
  });
});

describe('password hashing under a burst (M4.4 L4)', () => {
  it('many at once all finish correctly (two run at a time, the rest wait)', async () => {
    const hashes = await Promise.all(
      Array.from({ length: 6 }, (_, i) => hashPassword(`password number ${i}`, TEST_PASSWORD_COST)),
    );
    const checks = await Promise.all(
      hashes.map((h, i) => verifyPassword(`password number ${i}`, h)),
    );
    expect(checks).toEqual([true, true, true, true, true, true]);
  });
});
