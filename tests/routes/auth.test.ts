import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LOGIN_CODE_MAX_ATTEMPTS } from '../../src/domain/auth';
import { createTestApp, postJson, TEST_ORIGIN, type TestApp } from '../helpers/app';
import { insertMember } from '../helpers/factories';

const BASE_TIME = '2026-10-08T17:00:00Z';
let t: TestApp;
let ipCounter = 0;

beforeAll(async () => {
  t = await createTestApp({ now: BASE_TIME });
});

afterAll(async () => {
  await t.pg.close();
});

beforeEach(() => {
  t.clock.set(BASE_TIME);
});

/** Each test uses its own synthetic IP so per-IP rate limits don't leak between tests. */
const freshIp = () => ({ 'x-real-ip': `198.51.100.${++ipCounter}` });

function sessionCookieFrom(res: Response): string {
  const header = res.headers.get('set-cookie') ?? '';
  const match = /__Host-vfg_session=([^;]+)/.exec(header);
  if (!match) throw new Error('No session cookie set');
  return match[1]!;
}

const me = (cookie?: string) =>
  t.app.request('/v1/me', cookie ? { headers: { Cookie: `__Host-vfg_session=${cookie}` } } : {});

async function loginCodeFor(email: string, ip = freshIp()): Promise<string> {
  const res = await postJson(t.app, '/v1/auth/login', { email }, ip);
  expect(res.status).toBe(202);
  const message = t.mailer.lastLoginCode();
  expect(message?.to).toBe(email);
  return message!.code;
}

const wrongCode = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

describe('POST /v1/auth/login (REQ-AUTH-1, D32)', () => {
  it('answers 202 for an unknown email and sends nothing (no account enumeration)', async () => {
    const before = t.mailer.loginCodes.length;
    const res = await postJson(t.app, '/v1/auth/login', { email: 'nobody@example.com' }, freshIp());

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(t.mailer.loginCodes.length).toBe(before);
  });

  it('emails a 6-digit code to a member', async () => {
    const { email } = await insertMember(t.db, t.config, { firstName: 'Avery' });
    const code = await loginCodeFor(email);

    expect(code).toMatch(/^\d{6}$/);
    expect(t.mailer.lastLoginCode()).toMatchObject({ firstName: 'Avery', expiresInMinutes: 10 });
  });

  it('stores only a hash of the code', async () => {
    const { id, email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);

    const { rows } = await t.pg.query<{ token_hash: string }>(
      `select token_hash from app.auth_tokens where member_id = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash).not.toContain(code);
  });

  it('rate-limits repeated requests for the same email (REQ-SEC-8)', async () => {
    const { email } = await insertMember(t.db, t.config);
    const ip = freshIp();
    for (let i = 0; i < 5; i += 1) {
      expect((await postJson(t.app, '/v1/auth/login', { email }, ip)).status).toBe(202);
    }
    const res = await postJson(t.app, '/v1/auth/login', { email }, ip);

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });

    t.clock.advance(15 * 60 * 1000 + 1000);
    expect((await postJson(t.app, '/v1/auth/login', { email }, ip)).status).toBe(202);
  });

  it('rejects an invalid email with a field error', async () => {
    const res = await postJson(t.app, '/v1/auth/login', { email: 'not-an-email' }, freshIp());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION', field: 'email' } });
  });
});

describe('POST /v1/auth/verify + session cookie (REQ-AUTH-2)', () => {
  it('logs in with the right code, sets a hardened cookie, and verifies the email (D24)', async () => {
    const { email } = await insertMember(t.db, t.config, { firstName: 'Avery', lastName: 'Lane' });
    const code = await loginCodeFor(email);

    const res = await postJson(t.app, '/v1/auth/verify', { email, code }, freshIp());
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^__Host-vfg_session=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/Secure/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).not.toMatch(/Domain=/i);

    const profile = await me(sessionCookieFrom(res));
    expect(profile.status).toBe(200);
    expect(profile.headers.get('Cache-Control')).toBe('no-store');
    expect(await profile.json()).toMatchObject({
      member: { firstName: 'Avery', lastName: 'Lane', email, emailVerified: true },
      membership: null,
    });
  });

  it('matches the email case-insensitively (T17)', async () => {
    const { email } = await insertMember(t.db, t.config, { email: 'case.check@example.com' });
    const code = await loginCodeFor(email);
    const res = await postJson(
      t.app,
      '/v1/auth/verify',
      { email: '  Case.Check@Example.com ', code },
      freshIp(),
    );
    expect(res.status).toBe(200);
  });

  it('rejects a wrong code', async () => {
    const { email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);
    const res = await postJson(
      t.app,
      '/v1/auth/verify',
      { email, code: wrongCode(code) },
      freshIp(),
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'INVALID_CODE', field: 'code' } });
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it(`kills the code after ${LOGIN_CODE_MAX_ATTEMPTS} wrong tries`, async () => {
    const { email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);
    const ip = freshIp();
    for (let i = 0; i < LOGIN_CODE_MAX_ATTEMPTS; i += 1) {
      const res = await postJson(t.app, '/v1/auth/verify', { email, code: wrongCode(code) }, ip);
      expect(res.status).toBe(400);
    }
    const res = await postJson(t.app, '/v1/auth/verify', { email, code }, ip);
    expect(res.status).toBe(400);
  });

  it('rejects an expired code (10 minutes)', async () => {
    const { email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);
    t.clock.advance(10 * 60 * 1000 + 1000);

    const res = await postJson(t.app, '/v1/auth/verify', { email, code }, freshIp());
    expect(res.status).toBe(400);
  });

  it('accepts a code only once', async () => {
    const { email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);
    const ip = freshIp();

    expect((await postJson(t.app, '/v1/auth/verify', { email, code }, ip)).status).toBe(200);
    expect((await postJson(t.app, '/v1/auth/verify', { email, code }, ip)).status).toBe(400);
  });

  it('replaces an earlier code with a new one', async () => {
    const { email } = await insertMember(t.db, t.config);
    const first = await loginCodeFor(email);
    const second = await loginCodeFor(email);
    const ip = freshIp();

    if (first !== second) {
      expect((await postJson(t.app, '/v1/auth/verify', { email, code: first }, ip)).status).toBe(
        400,
      );
    }
    expect((await postJson(t.app, '/v1/auth/verify', { email, code: second }, ip)).status).toBe(
      200,
    );
  });

  it('gives an unknown email the same error as a wrong code', async () => {
    const res = await postJson(
      t.app,
      '/v1/auth/verify',
      { email: 'nobody@example.com', code: '123456' },
      freshIp(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'INVALID_CODE' } });
  });
});

describe('GET /v1/me and logout', () => {
  async function loggedIn(): Promise<{ cookie: string; memberId: string }> {
    const { id, email } = await insertMember(t.db, t.config);
    const code = await loginCodeFor(email);
    const res = await postJson(t.app, '/v1/auth/verify', { email, code }, freshIp());
    return { cookie: sessionCookieFrom(res), memberId: id };
  }

  it('needs a session', async () => {
    const res = await me();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect((await me('not-a-real-token')).status).toBe(401);
  });

  it('expires sessions after 30 days', async () => {
    const { cookie } = await loggedIn();
    t.clock.advance(30 * 24 * 60 * 60 * 1000 + 1000);
    expect((await me(cookie)).status).toBe(401);
  });

  it('revokes the session on logout', async () => {
    const { cookie } = await loggedIn();
    const res = await t.app.request('/v1/auth/logout', {
      method: 'POST',
      headers: {
        Origin: TEST_ORIGIN,
        'X-VFG-Client': 'framer',
        Cookie: `__Host-vfg_session=${cookie}`,
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/__Host-vfg_session=;/);
    expect((await me(cookie)).status).toBe(401);
  });

  it('shows the live membership, not an older ended one', async () => {
    const { cookie, memberId } = await loggedIn();
    await t.pg.query(
      `insert into app.memberships (member_id, tier_code, billing_period, status, price_cents, started_at)
       values ($1, 'explorer', 'monthly', 'canceled', 1000, '2026-01-01'),
              ($1, 'patron', 'annual', 'active', 25000, '2025-12-01')`,
      [memberId],
    );

    const body = (await (await me(cookie)).json()) as { membership: Record<string, unknown> };
    expect(body.membership).toMatchObject({
      tierCode: 'patron',
      tierName: 'Patron',
      billingPeriod: 'annual',
      status: 'active',
      cancelAtPeriodEnd: false,
    });
  });
});

describe('CSRF and request hygiene (REQ-AUTH-3)', () => {
  const email = { email: 'csrf.check@example.com' };

  it('blocks a state-changing request without the client header', async () => {
    const res = await t.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify(email),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('blocks a foreign or missing Origin', async () => {
    expect(
      (await postJson(t.app, '/v1/auth/login', email, { Origin: 'https://evil.example.com' }))
        .status,
    ).toBe(403);
    const noOrigin = await t.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'X-VFG-Client': 'framer', 'Content-Type': 'application/json' },
      body: JSON.stringify(email),
    });
    expect(noOrigin.status).toBe(403);
  });

  it('rejects a body that is not JSON', async () => {
    const res = await t.app.request('/v1/auth/login', {
      method: 'POST',
      headers: {
        Origin: TEST_ORIGIN,
        'X-VFG-Client': 'framer',
        'Content-Type': 'application/json',
      },
      body: 'not json',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION' } });
  });

  it('rejects an oversized body with the standard error shape', async () => {
    const res = await postJson(t.app, '/v1/auth/login', { email: 'x'.repeat(40_000) }, freshIp());
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION' } });
  });
});
