import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSession, PASSWORD_LINK_MAX_ATTEMPTS } from '../../src/domain/auth';
import { createTestApp, postJson, TEST_ORIGIN, type TestApp } from '../helpers/app';
import { insertMember } from '../helpers/factories';

// D40: email + password login. Synthetic members and passwords only.
const BASE_TIME = '2026-10-08T17:00:00Z';
const PASSWORD = 'correct horse battery';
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

const withCookie = (cookie: string) => ({ Cookie: `__Host-vfg_session=${cookie}` });

/** Asks for a reset link and returns the token from the emailed URL. */
async function resetTokenFor(email: string, ip = freshIp()): Promise<string> {
  const res = await postJson(t.app, '/v1/auth/password/forgot', { email }, ip);
  expect(res.status).toBe(202);
  const message = t.mailer.lastPasswordLink();
  expect(message?.to).toBe(email);
  return new URLSearchParams(new URL(message!.url).hash.slice(1)).get('token')!;
}

const reset = (token: string, password = PASSWORD, ip = freshIp()) =>
  postJson(t.app, '/v1/auth/password/reset', { token, password }, ip);

const login = (email: string, password = PASSWORD, ip = freshIp()) =>
  postJson(t.app, '/v1/auth/login', { email, password }, ip);

/** A member who has set a password, plus the session that setting it created. */
async function memberWithPassword(seed: { email?: string; firstName?: string } = {}) {
  const member = await insertMember(t.db, t.config, seed);
  const res = await reset(await resetTokenFor(member.email));
  expect(res.status).toBe(200);
  return { ...member, cookie: sessionCookieFrom(res) };
}

describe('POST /v1/auth/password/forgot (D40)', () => {
  it('answers 202 for an unknown email and sends nothing (no account enumeration)', async () => {
    const before = t.mailer.passwordLinks.length;
    const res = await postJson(
      t.app,
      '/v1/auth/password/forgot',
      { email: 'nobody@example.com' },
      freshIp(),
    );

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(t.mailer.passwordLinks.length).toBe(before);
  });

  it('emails a one-hour reset link to the website page', async () => {
    const { email } = await insertMember(t.db, t.config, { firstName: 'Avery' });
    await resetTokenFor(email);

    const message = t.mailer.lastPasswordLink()!;
    expect(message).toMatchObject({ firstName: 'Avery', kind: 'reset', expiresIn: '60 minutes' });
    // The token is in the #fragment, which browsers never send to servers or analytics.
    expect(message.url).toMatch(
      new RegExp(`^${TEST_ORIGIN}/reset-password#token=[0-9a-f-]{36}\\.[A-Za-z0-9_-]{43}$`),
    );
  });

  it('still answers 202 when the email fails (a 500 would show who is a member)', async () => {
    const { email } = await insertMember(t.db, t.config);
    const send = t.mailer.sendPasswordLink.bind(t.mailer);
    t.mailer.sendPasswordLink = () => Promise.reject(new Error('mail provider down'));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const res = await postJson(t.app, '/v1/auth/password/forgot', { email }, freshIp());
      expect(res.status).toBe(202);
      expect(errors).toHaveBeenCalled();
    } finally {
      t.mailer.sendPasswordLink = send;
      errors.mockRestore();
    }
  });

  it('stores only a keyed hash of the link secret', async () => {
    const { id, email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    const secret = token.split('.')[1]!;

    const { rows } = await t.pg.query<{ token_hash: string; purpose: string }>(
      `select token_hash, purpose from app.auth_tokens where member_id = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.purpose).toBe('password_reset');
    expect(rows[0]!.token_hash).not.toContain(secret);
  });

  it('rate-limits repeated requests for the same email (REQ-SEC-8)', async () => {
    const { email } = await insertMember(t.db, t.config);
    const ip = freshIp();
    for (let i = 0; i < 5; i += 1) {
      expect((await postJson(t.app, '/v1/auth/password/forgot', { email }, ip)).status).toBe(202);
    }
    const res = await postJson(t.app, '/v1/auth/password/forgot', { email }, ip);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });

    t.clock.advance(15 * 60 * 1000 + 1000);
    expect((await postJson(t.app, '/v1/auth/password/forgot', { email }, ip)).status).toBe(202);
  });

  it('rejects an invalid email with a field error', async () => {
    const res = await postJson(
      t.app,
      '/v1/auth/password/forgot',
      { email: 'not-an-email' },
      freshIp(),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION', field: 'email' } });
  });
});

describe('POST /v1/auth/password/reset (D40)', () => {
  it('sets the password, logs in with a hardened cookie, and verifies the email (D24)', async () => {
    const { email } = await insertMember(t.db, t.config, { firstName: 'Avery', lastName: 'Lane' });
    const res = await reset(await resetTokenFor(email));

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
    });
    expect((await login(email)).status).toBe(200);
  });

  it('stores a scrypt hash, never the password', async () => {
    const { id } = await memberWithPassword();
    const { rows } = await t.pg.query<{ password_hash: string }>(
      `select password_hash from app.members where id = $1`,
      [id],
    );
    expect(rows[0]!.password_hash).toMatch(/^scrypt\$\d+\$8\$1\$/);
    expect(rows[0]!.password_hash).not.toContain(PASSWORD);
  });

  it('works only once', async () => {
    const { email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    expect((await reset(token)).status).toBe(200);
    const again = await reset(token, 'another long password');
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: { code: 'INVALID_LINK', field: 'token' } });
  });

  it('rejects a password under 10 characters without using up the link', async () => {
    const { email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    const short = await reset(token, 'short');
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ error: { code: 'VALIDATION', field: 'password' } });
    expect((await reset(token)).status).toBe(200);
  });

  it('rejects an expired reset link (60 minutes)', async () => {
    const { email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    t.clock.advance(60 * 60 * 1000 + 1000);
    expect((await reset(token)).status).toBe(400);
  });

  it(`kills the link after ${PASSWORD_LINK_MAX_ATTEMPTS} wrong secrets`, async () => {
    const { email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    const [id] = token.split('.');
    const forged = `${id}.${'A'.repeat(43)}`;
    const ip = freshIp();
    for (let i = 0; i < PASSWORD_LINK_MAX_ATTEMPTS; i += 1) {
      expect((await reset(forged, PASSWORD, ip)).status).toBe(400);
    }
    expect((await reset(token, PASSWORD, ip)).status).toBe(400);
  });

  it('a new link replaces the earlier one', async () => {
    const { email } = await insertMember(t.db, t.config);
    const first = await resetTokenFor(email);
    const second = await resetTokenFor(email);
    expect((await reset(first)).status).toBe(400);
    expect((await reset(second)).status).toBe(200);
  });

  it('logs out every other session', async () => {
    const { email, cookie } = await memberWithPassword();
    const res = await reset(await resetTokenFor(email), 'a brand new password');
    expect(res.status).toBe(200);
    expect((await me(cookie)).status).toBe(401);
    expect((await me(sessionCookieFrom(res))).status).toBe(200);
  });

  it.each([
    '',
    'not-a-token',
    `${'0'.repeat(36)}.short`,
    `${'-'.repeat(36)}.${'A'.repeat(43)}`,
    `${'0'.repeat(36)}.${'A'.repeat(43)}`,
  ])('rejects a malformed token with 400, never 500 %#', async (token) => {
    const res = await reset(token);
    expect(res.status).toBe(400);
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('two requests with the same link at once: only one sets the password', async () => {
    const { email } = await insertMember(t.db, t.config);
    const token = await resetTokenFor(email);
    const results = await Promise.all([
      reset(token, 'first long password'),
      reset(token, 'second long password'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const winner = results[0].status === 200 ? 'first long password' : 'second long password';
    expect((await login(email, winner)).status).toBe(200);
  });
});

describe('POST /v1/auth/login (D40, REQ-AUTH-1)', () => {
  it('logs in with the right password', async () => {
    const { email } = await memberWithPassword();
    const res = await login(email);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect((await me(sessionCookieFrom(res))).status).toBe(200);
  });

  it('matches the email case-insensitively (T17)', async () => {
    await memberWithPassword({ email: 'case.check@example.com' });
    expect((await login('  Case.Check@Example.com ')).status).toBe(200);
  });

  it('gives the same answer for a wrong password, an unknown email and no password yet', async () => {
    const { email } = await memberWithPassword();
    const noPassword = await insertMember(t.db, t.config);
    const answers = [
      await login(email, 'wrong password here'),
      await login('nobody@example.com'),
      await login(noPassword.email),
    ];
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.headers.get('set-cookie')).toBeNull();
    }
    const bodies = await Promise.all(answers.map((res) => res.json()));
    expect(bodies[0]).toMatchObject({ error: { code: 'INVALID_CREDENTIALS' } });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(bodies[2]).toEqual(bodies[0]);
  });

  it('rate-limits login attempts for the same email (REQ-SEC-8)', async () => {
    const { email } = await memberWithPassword();
    const ip = freshIp();
    for (let i = 0; i < 10; i += 1) {
      expect((await login(email, 'wrong password here', ip)).status).toBe(401);
    }
    const res = await login(email, PASSWORD, ip);
    expect(res.status).toBe(429);
  });

  it('needs a password in the request', async () => {
    const res = await postJson(t.app, '/v1/auth/login', { email: 'x@example.com' }, freshIp());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'VALIDATION', field: 'password' } });
  });
});

describe('POST /v1/me/password (account page, D40)', () => {
  const change = (cookie: string, currentPassword: string, newPassword: string) =>
    postJson(t.app, '/v1/me/password', { currentPassword, newPassword }, withCookie(cookie));

  it('changes the password, keeps this session and logs out the others', async () => {
    const { email, cookie } = await memberWithPassword();
    const other = sessionCookieFrom(await login(email));

    const res = await change(cookie, PASSWORD, 'my new long password');
    expect(res.status).toBe(204);
    expect((await me(cookie)).status).toBe(200);
    expect((await me(other)).status).toBe(401);
    expect((await login(email)).status).toBe(401);
    expect((await login(email, 'my new long password')).status).toBe(200);
  });

  it('makes any open set/reset link useless', async () => {
    const { email, cookie } = await memberWithPassword();
    const leaked = await resetTokenFor(email);
    expect((await change(cookie, PASSWORD, 'my new long password')).status).toBe(204);
    expect((await reset(leaked, 'attacker password!!')).status).toBe(400);
  });

  it('rejects a wrong current password', async () => {
    const { cookie } = await memberWithPassword();
    const res = await change(cookie, 'not my password', 'my new long password');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'INVALID_CREDENTIALS', field: 'currentPassword' },
    });
  });

  it('asks a member without a password to use their link first', async () => {
    const { id } = await insertMember(t.db, t.config);
    const session = await createSession(t.db, id, undefined, t.clock.now());
    const res = await change(session.token, 'anything at all', 'my new long password');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'PASSWORD_NOT_SET' } });
  });

  it('needs a session', async () => {
    const res = await postJson(t.app, '/v1/me/password', {
      currentPassword: 'x',
      newPassword: 'my new long password',
    });
    expect(res.status).toBe(401);
  });
});

describe('GET /v1/me and logout', () => {
  it('needs a session', async () => {
    const res = await me();
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect((await me('not-a-real-token')).status).toBe(401);
  });

  it('expires sessions after 30 days', async () => {
    const { cookie } = await memberWithPassword();
    t.clock.advance(30 * 24 * 60 * 60 * 1000 + 1000);
    expect((await me(cookie)).status).toBe(401);
  });

  it('revokes the session on logout', async () => {
    const { cookie } = await memberWithPassword();
    const res = await t.app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { Origin: TEST_ORIGIN, 'X-VFG-Client': 'framer', ...withCookie(cookie) },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toMatch(/__Host-vfg_session=;/);
    expect((await me(cookie)).status).toBe(401);
  });

  it('shows the live membership, not an older ended one', async () => {
    const { cookie, id: memberId } = await memberWithPassword();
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
  const body = { email: 'csrf.check@example.com', password: PASSWORD };

  it('blocks a state-changing request without the client header', async () => {
    const res = await t.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { Origin: TEST_ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
  });

  it('blocks a foreign or missing Origin', async () => {
    expect(
      (await postJson(t.app, '/v1/auth/login', body, { Origin: 'https://evil.example.com' }))
        .status,
    ).toBe(403);
    const noOrigin = await t.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'X-VFG-Client': 'framer', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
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

describe("password links open the configured page (staging: Kirill's test copy, M3.3)", () => {
  it('the emailed link is SITE_URL + RESET_PASSWORD_PATH, with the token after #', async () => {
    const other = await createTestApp({
      now: BASE_TIME,
      env: { SITE_URL: TEST_ORIGIN, RESET_PASSWORD_PATH: '/reset-password-test' },
    });
    try {
      const member = await insertMember(other.db, other.config, {});
      const res = await postJson(
        other.app,
        '/v1/auth/password/forgot',
        { email: member.email },
        freshIp(),
      );
      expect(res.status).toBe(202);
      const url = new URL(other.mailer.lastPasswordLink()!.url);
      expect(`${url.origin}${url.pathname}`).toBe(`${TEST_ORIGIN}/reset-password-test`);
      expect(url.search).toBe('');
      expect(url.hash).toMatch(/^#token=/);
    } finally {
      await other.pg.close();
    }
  });
});
