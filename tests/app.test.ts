import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/create-app';
import type { Db } from '../src/db/client';
import { MemoryMailer } from '../src/integrations/mail';
import { ApiError } from '../src/lib/errors';
import { FakeClock } from '../src/lib/time';
import { testConfig } from './helpers/app';
import { FakeGateway } from './helpers/fake-gateway';

/** These routes never touch the database. */
const bareApp = () =>
  createApp({
    db: {} as Db,
    clock: new FakeClock('2026-10-08T17:00:00Z'),
    config: testConfig(),
    mailer: new MemoryMailer(),
    gateway: new FakeGateway(),
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('app skeleton (M1.1)', () => {
  it('GET /health returns ok', async () => {
    const res = await bareApp().request('/health');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('unknown routes return the standard error shape (04 §5)', async () => {
    const res = await bareApp().request('/v1/does-not-exist');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  it('an ApiError keeps its status, code and field (REQ-CHK-7)', async () => {
    const app = bareApp();
    app.get('/boom', () => {
      throw new ApiError(422, 'UNDER_21', 'You must be 21 or older to join.', 'dob');
    });

    const res = await app.request('/boom');

    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      error: { code: 'UNDER_21', message: 'You must be 21 or older to join.', field: 'dob' },
    });
  });

  it('an unexpected error returns INTERNAL and never leaks or logs PII (REQ-SEC-5)', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = bareApp();
    // Synthetic PII, shaped like a Postgres unique-violation message.
    const leaky = 'Key (email_normalized)=(jane.doe@example.com) already exists';
    app.get('/boom', () => {
      throw new Error(leaky);
    });

    const res = await app.request('/boom');
    const body = await res.text();

    expect(res.status).toBe(500);
    expect(JSON.parse(body)).toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong' },
    });
    expect(body).not.toContain('jane.doe');
    expect(consoleError).toHaveBeenCalledOnce();
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('jane.doe');
  });
});

describe('API security headers (M4.4)', () => {
  it('JSON answers say nosniff, no referrer, never framed; the admin page keeps its own policy', async () => {
    const { createTestApp } = await import('./helpers/app');
    const t = await createTestApp();
    try {
      for (const path of ['/health', '/v1/plans', '/v1/nothing-here']) {
        const res = await t.app.request(path);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(res.headers.get('referrer-policy')).toBe('no-referrer');
        expect(res.headers.get('content-security-policy')).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
      }
      const admin = await t.app.request('/admin/login');
      expect(admin.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(admin.headers.get('referrer-policy')).toBe('same-origin');
    } finally {
      await t.pg.close();
    }
  });
});
