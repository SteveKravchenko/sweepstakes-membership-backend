/**
 * M4.2 admin page end to end (REQ-ADMIN-1…8, REQ-SEC-7, MT4-04/05): setup link, password +
 * authenticator code, lock-out rules, token rotation, idle timeout, origin + form-token checks,
 * masked search (POST) and the audited reveal, every action with its audit row and its limits,
 * the NSC export and internal report (AES ZIPs), the July 1 list (re-uploaded to save), settings,
 * payment checks, and the headers (only on /admin). Synthetic data only.
 */
import { gunzipSync } from 'node:zlib';
import { and, eq } from 'drizzle-orm';
import { TextWriter, Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { findTier } from '../../src/db/queries/catalog';
import {
  adminAuditLog,
  adminUsers,
  contentConfig,
  exports,
  members,
  memberships,
  payments,
  reconciliationRuns,
  ruleSettings,
  subscriberListUploads,
  sweepstakes,
  tiers,
  waitlistEvents,
  waitlistSubscribers,
} from '../../src/db/schema';
import { inviteAdmin } from '../../src/domain/admin/auth';
import { stepAt, totpCode } from '../../src/domain/admin/totp';
import { recordRefund } from '../../src/domain/billing/lifecycle';
import { firstPeriod } from '../../src/domain/billing/periods';
import {
  emailLookupHmac,
  processEntryJobs,
  rearmAllEntries,
} from '../../src/domain/entries/ledger';
import { planVariant } from '../../src/domain/plans';
import { FieldCipher } from '../../src/lib/crypto';
import { log } from '../../src/lib/log';
import { ctDate } from '../../src/lib/time';
import { BROWSER_HEADERS, createTestApp, type TestApp } from '../helpers/app';
import { cloneTestDb, createTestDb, type TestDb } from '../helpers/db';
import { ct } from '../helpers/entries';
import { insertMember } from '../helpers/factories';

let template: TestDb;
let t: TestApp;
const PASSWORD = 'correct horse admin';
const ADMIN_EMAIL = 'admin.test@example.com';
const REFUSED = "We couldn't sign you in.";

beforeAll(async () => {
  template = await createTestDb();
});
afterAll(async () => {
  await template.pg.close();
});
beforeEach(async () => {
  t = await createTestApp({ now: '2027-04-15T17:00:00Z', testDb: await cloneTestDb(template) });
  for (const level of ['error', 'warn', 'info', 'log'] as const) {
    vi.spyOn(console, level).mockImplementation(() => undefined);
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await t.pg.close();
});

/** Keeps cookies like a browser, sends this site's Origin on POST, and comes from one IP. */
class Browser {
  readonly jar = new Map<string, string>();
  csrf = '';
  constructor(
    readonly origin: string | null = 'http://localhost',
    readonly ip = '203.0.113.10',
  ) {}

  private store(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(';')[0]!;
      const name = pair.slice(0, pair.indexOf('=')).trim();
      const value = pair.slice(pair.indexOf('=') + 1);
      if (/max-age=0/i.test(line) || !value) this.jar.delete(name);
      else this.jar.set(name, value);
    }
  }
  private headers(extra: Record<string, string> = {}) {
    const cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    return { ...(cookie ? { Cookie: cookie } : {}), 'x-real-ip': this.ip, ...extra };
  }
  async get(path: string): Promise<Response> {
    const res = await t.app.request(path, { headers: this.headers() });
    this.store(res);
    return res;
  }
  private keepToken(html: string) {
    const token = /name="_csrf" value="([^"]+)"/.exec(html);
    if (token) this.csrf = token[1]!;
  }
  async page(path: string): Promise<string> {
    const res = await this.get(path);
    expect(res.status).toBe(200);
    const html = await res.text();
    this.keepToken(html);
    return html;
  }
  async post(
    path: string,
    fields: Record<string, string> = {},
    opts: {
      csrf?: string | null;
      origin?: string | null;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Response> {
    const body = new URLSearchParams(fields);
    const token = opts.csrf === undefined ? this.csrf : opts.csrf;
    if (token) body.set('_csrf', token);
    const origin = opts.origin === undefined ? this.origin : opts.origin;
    const res = await t.app.request(path, {
      method: 'POST',
      headers: this.headers({
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(origin ? { Origin: origin } : {}),
        ...opts.headers,
      }),
      body,
    });
    this.store(res);
    return res;
  }
  async postPage(path: string, fields: Record<string, string> = {}): Promise<string> {
    const res = await this.post(path, fields);
    expect(res.status).toBe(200);
    const html = await res.text();
    this.keepToken(html);
    return html;
  }
  async upload(
    path: string,
    fields: Record<string, string>,
    name: string,
    text: string,
  ): Promise<Response> {
    const body = new FormData();
    body.set('_csrf', this.csrf);
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    body.set('file', new File([text], name, { type: 'text/csv' }));
    const res = await t.app.request(path, {
      method: 'POST',
      headers: this.headers({ Origin: this.origin! }),
      body,
    });
    this.store(res);
    return res;
  }
  /** The flash message the next page shows. */
  async flash(path: string): Promise<string> {
    const html = await this.page(path);
    return unescape(/class="flash (?:ok|error)"[^>]*>([^<]*)</.exec(html)?.[1] ?? '');
  }
}

/** The page escapes text; the assertions read it back as text. */
const unescape = (html: string) =>
  html
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

async function secret(): Promise<Buffer> {
  const [row] = await t.db
    .select()
    .from(adminUsers)
    .where(eq(adminUsers.emailNormalized, ADMIN_EMAIL));
  const cipher = new FieldCipher(t.config.FIELD_ENCRYPTION_KEYS);
  return Buffer.from(cipher.decrypt(row!.totpSecretEnc!, 'admin_users.totp'), 'base64');
}
const codeNow = async () => totpCode(await secret(), stepAt(t.clock.now()));
const wrongCode = async () => {
  const right = await codeNow();
  return right === '000000' ? '000001' : '000000';
};
const later = (seconds: number) => t.clock.set(new Date(t.clock.now().getTime() + seconds * 1000));
const location = (res: Response) => res.headers.get('location');

/** Invite + setup link + authenticator: a signed-in admin browser. */
async function signedInAdmin(): Promise<Browser> {
  const { token } = await inviteAdmin(
    { db: t.db, clock: t.clock },
    { email: ADMIN_EMAIL, name: 'Test Admin' },
  );
  const b = new Browser();
  let res = await b.post(
    '/admin/setup',
    { token, password: PASSWORD, confirm: PASSWORD },
    { csrf: null },
  );
  expect(res.status).toBe(303);
  expect(location(res)).toBe('/admin/setup/code');
  const page = await b.page('/admin/setup/code');
  expect(page).toContain('src="data:image/svg+xml;base64,');
  res = await b.post('/admin/setup/code', { code: await codeNow() }, { csrf: null });
  expect(location(res)).toBe('/admin');
  await b.page('/admin');
  return b;
}

/** Password then code, from `b` (a new step each time: codes are accepted once). */
async function signIn(b: Browser): Promise<Response> {
  const res = await b.post(
    '/admin/login',
    { email: ADMIN_EMAIL, password: PASSWORD },
    { csrf: null },
  );
  expect(location(res)).toBe('/admin/login/code');
  later(31);
  return b.post('/admin/login/code', { code: await codeNow() }, { csrf: null });
}

type Tier = 'explorer' | 'patron' | 'ambassador';
async function join(
  seed: Parameters<typeof insertMember>[2] = {},
  opts: { tier?: Tier; joined?: string } = {},
): Promise<{ memberId: string; membershipId: string; transId: string; paymentId: string }> {
  const tier = opts.tier ?? 'explorer';
  const joinedAt = ct(opts.joined ?? '2027-04-01', '10:00:00');
  const member = await insertMember(t.db, t.config, seed);
  const price = planVariant((await findTier(t.db, tier))!, 'monthly').priceCents;
  const first = firstPeriod(joinedAt, 'monthly');
  const [ms] = await t.db
    .insert(memberships)
    .values({
      memberId: member.id,
      tierCode: tier,
      billingPeriod: 'monthly',
      status: 'active',
      priceCents: price,
      currentPeriodStartAt: joinedAt,
      currentPeriodEndAt: first.end,
      startedAt: joinedAt,
      billingOwner: 'backend',
      billingAnchorDate: ctDate(joinedAt),
      billingCyclesPaid: 1,
      nextBillingDate: first.nextBillingDate,
    })
    .returning({ id: memberships.id });
  const transId = String(100000000 + Math.floor(Math.random() * 899999999));
  const [pay] = await t.db
    .insert(payments)
    .values({
      membershipId: ms!.id,
      anetTransactionId: transId,
      kind: 'initial',
      status: 'captured',
      amountCents: price,
      periodStartAt: joinedAt,
      periodEndAt: first.end,
      tierCode: tier,
      billingPeriod: 'monthly',
      approvedAt: joinedAt,
      submittedAt: joinedAt,
    })
    .returning({ id: payments.id });
  return { memberId: member.id, membershipId: ms!.id, transId, paymentId: pay!.id };
}

const auditActions = async () => (await t.db.select().from(adminAuditLog)).map((a) => a.action);

async function q2() {
  const [row] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q2-2027'));
  return row!;
}

describe('signing in (decision 1, REQ-SEC-7, MT4-04)', () => {
  it('setup link → password → authenticator → signed in; strict headers; the link works once', async () => {
    const b = await signedInAdmin();
    const res = await b.get('/admin');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('cache-control')).toBe('no-store');
    // Not no-referrer: browsers would then send Origin: null on the page's own forms.
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(b.jar.has('__Host-vfg_admin')).toBe(true);
    expect(await auditActions()).toEqual(['admin.invite', 'admin.setup']);
    const again = await new Browser().post(
      '/admin/setup',
      { token: 'whatever', password: PASSWORD, confirm: PASSWORD },
      { csrf: null },
    );
    expect(again.status).toBe(400);
  });

  it('the cookie is __Host-, HttpOnly, Secure, SameSite=Strict, and a new token comes with each sign-in step', async () => {
    await signedInAdmin();
    const b = new Browser();
    let res = await b.post(
      '/admin/login',
      { email: ADMIN_EMAIL, password: PASSWORD },
      { csrf: null },
    );
    const cookie = res.headers.getSetCookie().join('\n');
    expect(cookie).toMatch(/__Host-vfg_admin=/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Secure/);
    expect(cookie).toMatch(/SameSite=Strict/);
    const pending = b.jar.get('__Host-vfg_admin')!;
    later(31);
    res = await b.post('/admin/login/code', { code: await codeNow() }, { csrf: null });
    expect(location(res)).toBe('/admin');
    const full = b.jar.get('__Host-vfg_admin')!;
    expect(full).not.toBe(pending);
    // The password-only token doesn't open the signed-in session.
    const old = new Browser();
    old.jar.set('__Host-vfg_admin', pending);
    expect(location(await old.get('/admin'))).toBe('/admin/login');
  });

  it('login needs the password and then a fresh code; a code works once; sign-out ends the session', async () => {
    await signedInAdmin();
    const b = new Browser();
    expect(location(await b.get('/admin'))).toBe('/admin/login');
    let res = await b.post(
      '/admin/login',
      { email: ADMIN_EMAIL, password: PASSWORD },
      { csrf: null },
    );
    expect(location(res)).toBe('/admin/login/code');
    expect(location(await b.get('/admin/members'))).toBe('/admin/login');
    res = await b.post('/admin/login/code', { code: await codeNow() }, { csrf: null });
    expect(res.status).toBe(401); // the setup's code, already used
    later(31);
    res = await b.post('/admin/login/code', { code: await codeNow() }, { csrf: null });
    expect(location(res)).toBe('/admin');
    await b.page('/admin');
    res = await b.post('/admin/logout');
    expect(location(res)).toBe('/admin/login');
    expect(location(await b.get('/admin'))).toBe('/admin/login');
    expect(await auditActions()).toEqual([
      'admin.invite',
      'admin.setup',
      'admin.login',
      'admin.logout',
    ]);
  });

  it('one answer for every refusal; five wrong passwords block that email from that IP only', async () => {
    await signedInAdmin();
    const stranger = new Browser('http://localhost', '198.51.100.7');
    const unknown = await stranger.post(
      '/admin/login',
      { email: 'nobody@example.com', password: PASSWORD },
      { csrf: null },
    );
    expect(unescape(await unknown.text())).toContain(REFUSED);
    for (let i = 0; i < 5; i++) {
      const wrong = await stranger.post(
        '/admin/login',
        { email: ADMIN_EMAIL, password: 'wrong password!' },
        { csrf: null },
      );
      expect(wrong.status).toBe(401);
      expect(unescape(await wrong.text())).toContain(REFUSED);
    }
    // The stranger's IP is blocked for that email, even with the right password…
    const blocked = await stranger.post(
      '/admin/login',
      { email: ADMIN_EMAIL, password: PASSWORD },
      { csrf: null },
    );
    expect(unescape(await blocked.text())).toContain(REFUSED);
    // …but the admin, elsewhere, signs in as usual: no lockout from outside.
    expect(location(await signIn(new Browser()))).toBe('/admin');
    expect(await auditActions()).not.toContain('admin.locked');
  });

  it('wrong codes lock the account (the password step does not reset the count); signed-in sessions stay', async () => {
    const signedIn = await signedInAdmin();
    const b = new Browser();
    const password = () =>
      b.post('/admin/login', { email: ADMIN_EMAIL, password: PASSWORD }, { csrf: null });
    await password();
    for (let i = 0; i < 4; i++) {
      expect(
        (await b.post('/admin/login/code', { code: await wrongCode() }, { csrf: null })).status,
      ).toBe(401);
    }
    await password(); // used to reset the count
    await b.post('/admin/login/code', { code: await wrongCode() }, { csrf: null });
    expect(await auditActions()).toContain('admin.locked');
    expect(String(vi.mocked(console.error).mock.calls.flat())).toContain(
      'ALERT: admin account locked',
    );
    // Locked: even the right password is refused (the same answer as any refusal) for 15 minutes.
    const locked = await password();
    expect(location(locked)).toBeNull();
    expect(unescape(await locked.text())).toContain(REFUSED);
    // The admin's open session elsewhere is not ended by a stranger's tries.
    expect((await signedIn.get('/admin')).status).toBe(200);
    later(15 * 60);
    expect(location(await signIn(new Browser()))).toBe('/admin');
  });

  it('30 minutes idle: sign in again; a member session cookie is not an admin session', async () => {
    const b = await signedInAdmin();
    later(31 * 60);
    expect(location(await b.get('/admin'))).toBe('/admin/login');
    const stranger = new Browser();
    stranger.jar.set('__Host-vfg_session', 'some-member-token');
    expect(location(await stranger.get('/admin'))).toBe('/admin/login');
  });

  it('every POST needs this origin and the form token (CSRF)', async () => {
    const b = await signedInAdmin();
    const { memberId } = await join();
    const path = `/admin/members/${memberId}/reveal`;
    expect((await b.post(path, {}, { csrf: null })).status).toBe(403);
    expect((await b.post(path, {}, { csrf: 'x'.repeat(43) })).status).toBe(403);
    expect((await b.post(path, {}, { csrf: 'é'.repeat(43) })).status).toBe(403); // multibyte
    expect((await b.post(path, {}, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.post(path, {}, { origin: 'null' })).status).toBe(403);
    expect((await b.post(path, {}, { origin: null })).status).toBe(403);
    expect((await b.post(path)).status).toBe(200);
    expect(await auditActions()).toEqual(['admin.invite', 'admin.setup', 'member.reveal']);
  });

  it('the admin headers and checks apply to /admin only; the API is unchanged', async () => {
    const res = await t.app.request('/v1/plans');
    expect(res.status).toBe(200);
    // The API's own JSON policy (M4.4), not the admin page's.
    expect(res.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  });
});

describe('members (REQ-ADMIN-1…4, MT4-05)', () => {
  it('masked search (a POST, never in a request log); the full details only after an audited reveal', async () => {
    const b = await signedInAdmin();
    const { memberId } = await join({
      email: 'ana.zeta@example.com',
      firstName: 'Ana',
      lastName: 'Zeta',
      phone: '+12175550101',
      dob: '1990-01-02',
    });
    await b.page('/admin/members');
    const results = await b.postPage('/admin/members', { q: 'Zeta' });
    expect(results).toContain('Ana Z.');
    expect(results).toContain('a***@example.com');
    expect(results).not.toContain('ana.zeta@example.com');
    expect(await b.postPage('/admin/members', { q: 'ana.zeta@example.com' })).toContain('Ana Z.');
    // The start of an email without the @ part, as people type it (MT4-01 finding).
    expect(await b.postPage('/admin/members', { q: 'ana.ze' })).toContain('Ana Z.');
    expect(await b.postPage('/admin/members', { q: 'nobody.here' })).toContain('No member matches');
    const masked = await b.page(`/admin/members/${memberId}`);
    expect(masked).not.toMatch(/555-0101|1990-01-02|Zeta/);
    const revealed = await b.postPage(`/admin/members/${memberId}/reveal`);
    expect(revealed).toContain('(217) 555-0101');
    expect(revealed).toContain('1990-01-02');
    expect(revealed).toContain('Ana Zeta');
    const [audit] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'member.reveal'));
    expect(audit).toMatchObject({ targetType: 'member', targetId: memberId });
  });

  it('renewal off, billing-error mark, chargeback, disqualify: each done and audited without free text; entries never editable', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'a@example.com' });
    await processEntryJobs({ db: t.db, clock: t.clock, lookupKey: t.config.LOOKUP_HMAC_KEY }, {});
    const page = await b.page(`/admin/members/${a.memberId}`);
    expect(page).toContain('10 entries');
    expect(unescape(page)).toContain("they can't be edited here");
    expect(page).not.toMatch(/name="(amount|entries|total)"/);

    expect(
      location(
        await b.post(`/admin/memberships/${a.membershipId}/renewal-off`, { member_id: a.memberId }),
      ),
    ).toBe(`/admin/members/${a.memberId}`);
    expect(await b.flash(`/admin/members/${a.memberId}`)).toContain('Renewal is off');
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, a.membershipId));
    expect(ms!.cancelAtPeriodEnd).toBe(true);

    const refundId = await recordRefund(t, {
      chargeTransId: a.transId,
      refundTransId: '900000001',
      amountCents: 1000,
      at: t.clock.now(),
    });
    await b.post(`/admin/payments/${refundId}/billing-error`, {
      member_id: a.memberId,
      reason: 'charged twice by our mistake',
    });
    const [refund] = await t.db.select().from(payments).where(eq(payments.id, refundId));
    expect(refund!.billingErrorReason).toBe('charged twice by our mistake');

    const c = await join({ email: 'c@example.com' });
    await b.page(`/admin/members/${c.memberId}`);
    await b.post(`/admin/payments/${c.paymentId}/chargeback`, { member_id: c.memberId });
    const chargebacks = await t.db
      .select()
      .from(payments)
      .where(and(eq(payments.kind, 'chargeback'), eq(payments.refersToPaymentId, c.paymentId)));
    expect(chargebacks).toHaveLength(1);
    await b.post(`/admin/payments/${c.paymentId}/chargeback`, { member_id: c.memberId });
    expect(await b.flash(`/admin/members/${c.memberId}`)).toContain('already recorded');

    const d = await join({ email: 'd@example.com' });
    await b.post(`/admin/members/${d.memberId}/disqualify`, {
      code: 'duplicate_account',
      note: 'second account of Ana Zeta',
      renewal_off: '1',
    });
    const [dq] = await t.db.select().from(members).where(eq(members.id, d.memberId));
    expect(dq).toMatchObject({
      eligibilityStatus: 'disqualified',
      disqualifiedCode: 'duplicate_account',
    });
    const [dqms] = await t.db.select().from(memberships).where(eq(memberships.id, d.membershipId));
    expect(dqms!.cancelAtPeriodEnd).toBe(true);
    await b.post(`/admin/members/${d.memberId}/disqualify`, { code: 'other', note: '' });
    expect(await b.flash(`/admin/members/${d.memberId}`)).toContain('already disqualified');

    expect(await auditActions()).toEqual(
      expect.arrayContaining([
        'membership.renewal_off',
        'payment.billing_error',
        'payment.chargeback',
        'member.disqualify',
      ]),
    );
    const rows = JSON.stringify(await t.db.select().from(adminAuditLog));
    expect(rows).not.toMatch(/@example\.com|555-01|Ana Zeta|charged twice/);
  });

  it('a chargeback only on a captured charge; malformed ids are refusals, not errors', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'a@example.com' });
    await t.db.update(payments).set({ status: 'declined' }).where(eq(payments.id, a.paymentId));
    await b.page(`/admin/members/${a.memberId}`);
    await b.post(`/admin/payments/${a.paymentId}/chargeback`, { member_id: a.memberId });
    expect(await b.flash(`/admin/members/${a.memberId}`)).toContain('Only a captured charge');
    for (const path of [
      '/admin/payments/not-a-uuid/chargeback',
      '/admin/payments/not-a-uuid/billing-error',
      '/admin/memberships/not-a-uuid/renewal-off',
      '/admin/members/not-a-uuid/disqualify',
    ]) {
      const res = await b.post(path, { member_id: 'nope', reason: 'x', code: 'other' });
      expect(res.status).toBe(303);
      expect(location(res)).toBe('/admin/members');
    }
    expect(await b.flash('/admin/members')).toMatch(/not found/);
  });
});

describe('NSC export, July 1 list, settings, payment checks', () => {
  async function finalize() {
    t.clock.set(ct('2027-07-08', '01:30:00'));
    const s = await q2();
    await t.db.insert(subscriberListUploads).values({
      sweepstakesId: s.id,
      fileSha256: 'b'.repeat(64),
      rowCount: 0,
      uploadedAt: ct('2027-07-01', '12:00:00'),
      uploadedBy: 'admin:test',
    });
    await rearmAllEntries(t.db);
    await processEntryJobs({ db: t.db, clock: t.clock, lookupKey: t.config.LOOKUP_HMAC_KEY }, {});
    return s;
  }
  const openZip = async (res: Response, password: string) => {
    const reader = new ZipReader(new Uint8ArrayReader(new Uint8Array(await res.arrayBuffer())));
    const entry = (await reader.getEntries())[0] as FileEntry;
    expect(entry.extraFieldAES?.strength).toBe(3);
    const text = await entry.getData(new TextWriter(), { password });
    await reader.close();
    return text;
  };

  it('export: the page shows a fresh password; the file and the internal report download as AES ZIPs; one export recorded', async () => {
    await join({ email: 'ana.zeta@example.com', firstName: 'Ana', lastName: 'Zeta' });
    const s = await finalize(); // the clock moves to Jul 8: sign in after that
    const b = await signedInAdmin();
    const html = await b.page('/admin/export');
    const password = /name="password" value="([A-Z2-9]{20})"/.exec(html)![1]!;
    expect(html).toContain(password.match(/.{4}/g)!.join(' '));
    const res = await b.post(`/admin/export/${s.id}`, { password });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toMatch(/voyage-nsc-q2-2027-2027-07-08\.zip/);
    const csv = await openZip(res, password);
    expect(csv).toMatch(/^first_name,last_name,address/);
    expect(csv).toContain('Ana,Zeta,');
    expect(await t.db.select().from(exports)).toHaveLength(1);

    const report = await b.post(`/admin/export/${s.id}/report`, { password });
    expect(report.headers.get('content-type')).toBe('application/zip');
    expect(await openZip(report, password)).toMatch(/^member_id,first_name/);
    expect(await t.db.select().from(exports)).toHaveLength(1);
    expect(await auditActions()).toEqual(
      expect.arrayContaining(['export.create', 'export.report']),
    );
    await b.post(`/admin/export/${s.id}`, { password: 'short' });
    expect(await b.flash('/admin/export')).toContain('get a password');
    await b.post('/admin/export/not-a-uuid', { password });
    expect(await b.flash('/admin/export')).toContain('Unknown drawing');
  });

  it('export before the close: refused with the reason shown', async () => {
    const b = await signedInAdmin();
    const s = await q2();
    expect(await b.page('/admin/export')).toContain('Not yet.');
    await b.post(`/admin/export/${s.id}`, { password: 'ABCDEFGHJKMNPQRSTUVW' });
    expect(await b.flash('/admin/export')).toContain('can be made from');
  });

  it('July 1 list: preview, then the same file chosen again is saved (line endings as uploaded); another file is refused', async () => {
    t.clock.set(ct('2027-07-01', '12:00:00'));
    const b = await signedInAdmin();
    const s = await q2();
    const page = await b.page('/admin/waitlist');
    expect(page).toContain(`name="sweepstakes_id" value="${s.id}"`);
    const csv = 'Email Address,UNSUB_TIME\r\nsomeone@example.com,\r\n';
    const preview = await b.upload(
      '/admin/waitlist/preview',
      { sweepstakes_id: s.id },
      'list.csv',
      csv,
    );
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain('On the list at the end of the drawing');
    expect(html).not.toContain('<textarea');
    const sha = /name="sha" value="([0-9a-f]{64})"/.exec(html)![1]!;
    await b.upload(
      '/admin/waitlist/confirm',
      { sweepstakes_id: s.id, sha },
      'list.csv',
      `${csv}added@example.com,\r\n`,
    );
    expect(await b.flash('/admin/waitlist')).toContain('not the file that was previewed');
    await b.upload('/admin/waitlist/confirm', { sweepstakes_id: s.id, sha }, 'list.csv', csv);
    expect(await b.flash('/admin/waitlist')).toContain('The file is saved');
    expect(await t.db.select().from(subscriberListUploads)).toHaveLength(1);
    expect(await auditActions()).toContain('waitlist.upload');
  });

  it('unsubscribes CSV: preview, then the same file records the dated ones on our waitlist; another file is refused (REQ-ADMIN-5)', async () => {
    const b = await signedInAdmin();
    for (const email of ['w1@example.com', 'w2@example.com']) {
      const res = await t.app.request('/v1/waitlist', {
        method: 'POST',
        headers: BROWSER_HEADERS,
        body: JSON.stringify({ email }),
      });
      expect(res.status).toBe(202);
    }
    expect(await b.page('/admin/waitlist')).toContain('Unsubscribes from the email tool (CSV)');
    const csv = [
      'email,status,unsubscribed_at',
      'w1@example.com,unsubscribed,2027-02-20T16:00:00Z',
      'w2@example.com,unsubscribed,',
      'notours@example.com,unsubscribed,2027-02-21T16:00:00Z',
      '',
    ].join('\n');
    const preview = await b.upload('/admin/waitlist/unsubscribes/preview', {}, 'unsubs.csv', csv);
    expect(preview.status).toBe(200);
    const html = await preview.text();
    expect(html).toContain('Unsubscribed, with a date');
    expect(
      await t.db.select().from(waitlistEvents).where(eq(waitlistEvents.type, 'unsubscribe')),
    ).toHaveLength(0);
    const sha = /name="sha" value="([0-9a-f]{64})"/.exec(html)![1]!;
    await b.upload(
      '/admin/waitlist/unsubscribes/confirm',
      { sha },
      'unsubs.csv',
      `${csv}late@example.com,unsubscribed,2027-02-22T16:00:00Z\n`,
    );
    expect(await b.flash('/admin/waitlist')).toContain('not the file you just checked');
    await b.upload('/admin/waitlist/unsubscribes/confirm', { sha }, 'unsubs.csv', csv);
    expect(await b.flash('/admin/waitlist')).toContain('1 unsubscribe(s) recorded');
    const events = await t.db
      .select()
      .from(waitlistEvents)
      .where(eq(waitlistEvents.type, 'unsubscribe'));
    expect(events).toHaveLength(1);
    expect(events[0]!.source).toBe('csv_import');
    // On record before the work starts, and again with the outcome (review of D92, L3).
    expect(await auditActions()).toEqual(
      expect.arrayContaining(['waitlist.unsubscribes_import', 'waitlist.unsubscribes_import.done']),
    );
  });

  it('unsubscribes CSV: a real-size export (over 64 KB) is accepted; an unreadable file gets a message (M5, L1)', async () => {
    const b = await signedInAdmin();
    const rows = Array.from(
      { length: 900 },
      (_, i) => `person.${i}@example.com,unsubscribed,2027-02-20T16:00:00Z,${'x'.repeat(80)}`,
    );
    const big = ['email,status,unsubscribed_at,notes', ...rows, ''].join('\n');
    expect(big.length).toBeGreaterThan(64 * 1024);
    const preview = await b.upload('/admin/waitlist/unsubscribes/preview', {}, 'big.csv', big);
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain('Unsubscribed, with a date');

    const res = await b.upload(
      '/admin/waitlist/unsubscribes/preview',
      {},
      'wrong.csv',
      'name,city\nAvery,Austin\n',
    );
    expect(res.status).toBe(303);
    expect(await b.flash('/admin/waitlist')).toContain("This file can't be read");
  });

  it('the list for Klaviyo (X1.1, X1.6): subscribed only, oldest first, CT times, Early Bird edges, ad source tags, formulas escaped, audited', async () => {
    const signUp = async (at: Date, body: Record<string, unknown>) => {
      t.clock.set(at);
      const res = await t.app.request('/v1/waitlist', {
        method: 'POST',
        headers: BROWSER_HEADERS,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(202);
    };
    const full = { ageConfirmed: true, emailConsent: true, consentVersion: 'wl-1' };
    // The q2-2027 Early Bird window: Feb 1 00:00 CT up to (not including) Apr 1 00:00 CT.
    await signUp(ct('2027-01-31', '23:59:59'), {
      email: 'x1.jan@example.com',
      firstName: '=Avery',
      state: 'tx',
      ...full,
    });
    await signUp(ct('2027-02-01', '00:00:00'), {
      email: 'x1.feb@example.com',
      firstName: 'Robin, Jr.',
      state: 'NY',
      ageConfirmed: true,
      firstTouch: {
        source: 'facebook',
        medium: 'paid_social',
        campaign: 'prelaunch_2027',
        content: 'beach_video_v1',
      },
    });
    // Unsubscribed later: out of the file and of the page's counts.
    await signUp(ct('2027-02-02', '09:00:00'), {
      email: 'x1.gone@example.com',
      firstName: 'Gone',
      state: 'FL',
      firstTouch: { source: 'gone_source' },
    });
    await signUp(ct('2027-03-31', '23:59:59'), {
      email: 'x1.mar@example.com',
      firstTouch: { source: 'Instagram' },
    });
    await signUp(ct('2027-04-01', '00:00:00'), {
      email: 'x1.apr@example.com',
      firstName: 'Sam',
      state: 'OT',
      emailConsent: true,
      consentVersion: 'wl-1',
      firstTouch: { source: 'creator_ann', medium: 'creator' },
    });
    await t.db
      .update(waitlistSubscribers)
      .set({ status: 'unsubscribed' })
      .where(
        eq(
          waitlistSubscribers.emailHmac,
          emailLookupHmac(t.config.LOOKUP_HMAC_KEY, 'x1.gone@example.com'),
        ),
      );

    t.clock.set(ct('2027-04-15', '12:00:00'));
    const b = await signedInAdmin();
    const s = await q2();
    const page = await b.page('/admin/waitlist');
    expect(page).toContain('Download the list for Klaviyo (CSV)');
    expect(page).toMatch(/Subscribed, with a first name<\/span><b>3</);
    expect(page).toMatch(/Subscribed, not eligible to enter[^<]*<\/span><b>2</);
    // Ad sources of the people still subscribed (X1.6): one row per group, no tag included.
    expect(page).toContain('Still subscribed, by ad source');
    expect(page).toContain(
      '<td>facebook</td><td>paid_social</td><td>prelaunch_2027</td><td>beach_video_v1</td><td>1</td>',
    );
    expect(page).toContain('<td>instagram</td><td></td><td></td><td></td><td>1</td>');
    expect(page).toContain(
      '<td><span class="muted">no tag</span></td><td></td><td></td><td></td><td>1</td>',
    );
    expect(page).not.toContain('gone_source');

    const expected = [
      'Email,First Name,state,eligible_state,age_21_confirmed,email_consent,waitlist_joined_at,early_bird_window,first_touch_source,first_touch_medium,first_touch_campaign,first_touch_content',
      "x1.jan@example.com,'=Avery,TX,true,true,true,2027-01-31T23:59:59-06:00,false,,,,",
      'x1.feb@example.com,"Robin, Jr.",NY,false,true,,2027-02-01T00:00:00-06:00,true,facebook,paid_social,prelaunch_2027,beach_video_v1',
      'x1.mar@example.com,,,,,,2027-03-31T23:59:59-05:00,true,instagram,,,',
      'x1.apr@example.com,Sam,OT,false,,true,2027-04-01T00:00:00-05:00,false,creator_ann,creator,,',
      '',
    ].join('\r\n');
    const res = await b.post('/admin/waitlist/export', { sweepstakes_id: s.id });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="voyage-waitlist-2027-04-15.csv"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe(expected);
    const [audit] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'waitlist.export'));
    expect(audit).toMatchObject({
      targetType: 'waitlist',
      after: { rows: 4, unreadable: 0, drawing: 'q2-2027' },
    });
    expect(JSON.stringify(audit)).not.toContain('@example.com');

    // A browser asks for gzip: the same file, compressed (room under Vercel's 4.5 MB cap).
    const zipped = await b.post(
      '/admin/waitlist/export',
      { sweepstakes_id: s.id },
      { headers: { 'Accept-Encoding': 'gzip, deflate, br' } },
    );
    expect(zipped.headers.get('content-encoding')).toBe('gzip');
    expect(gunzipSync(Buffer.from(await zipped.arrayBuffer())).toString('utf8')).toBe(expected);

    // With the pre-window setting on, January's sign-up counts for the window too.
    await t.db
      .update(ruleSettings)
      .set({ value: true })
      .where(
        and(
          eq(ruleSettings.sweepstakesId, s.id),
          eq(ruleSettings.key, 'eb_pre_window_signups_qualify'),
        ),
      );
    // One row that can't be read (damaged value) is left out and counted, not a failure.
    await t.db
      .update(waitlistSubscribers)
      .set({ emailEnc: 'v1.broken' })
      .where(
        eq(
          waitlistSubscribers.emailHmac,
          emailLookupHmac(t.config.LOOKUP_HMAC_KEY, 'x1.mar@example.com'),
        ),
      );
    const again = await (await b.post('/admin/waitlist/export', { sweepstakes_id: s.id })).text();
    expect(again).toContain(
      "x1.jan@example.com,'=Avery,TX,true,true,true,2027-01-31T23:59:59-06:00,true,,,,",
    );
    expect(again).not.toContain('x1.mar@example.com');
    const audits = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'waitlist.export'));
    expect(audits.at(-1)).toMatchObject({ after: { rows: 3, unreadable: 1 } });

    // An unknown drawing, a missing form token, a stranger: no file.
    expect((await b.post('/admin/waitlist/export', { sweepstakes_id: 'nope' })).status).toBe(303);
    expect(await b.flash('/admin/waitlist')).toContain('Unknown drawing');
    expect(
      (await b.post('/admin/waitlist/export', { sweepstakes_id: s.id }, { csrf: null })).status,
    ).toBe(403);
    const stranger = await new Browser().post(
      '/admin/waitlist/export',
      { sweepstakes_id: s.id },
      { csrf: null },
    );
    expect(stranger.status).not.toBe(200);
    expect(await stranger.text()).not.toContain('x1.jan@example.com');

    // Only a content tag: its own group, not "no tag" (review of X1.6, L1).
    await signUp(ct('2027-04-15', '12:01:00'), {
      email: 'x1.clip@example.com',
      firstTouch: { content: 'clip_1' },
    });
    const after = await b.page('/admin/waitlist');
    expect(after).toContain('<td></td><td></td><td></td><td>clip_1</td><td>1</td>');
    expect(after).toContain(
      '<td><span class="muted">no tag</span></td><td></td><td></td><td></td><td>1</td>',
    );
  });

  it('payment checks list the recent system alerts, one line per kind, escaped (Q20)', async () => {
    const b = await signedInAdmin();
    log.error('ALERT: test kind <script>x</script>', { membershipId: 'ms-1' });
    log.error('ALERT: test kind <script>x</script>', { membershipId: 'ms-2' });
    await b.page('/admin'); // any request stores what was raised before it
    const html = await b.page('/admin/payments');
    expect(html).toContain('Recent system alerts');
    expect(html).toContain('test kind &lt;script&gt;x&lt;/script&gt;');
    expect(html).not.toContain('<script>x');
    expect(html).toMatch(/>2 \(since /);
  });

  it('after Q2 ends and Q3 exists, the pages still default to Q2 (the latest started drawing)', async () => {
    const b0 = await signedInAdmin();
    await b0.post('/admin/settings/drawing-new', {
      code: 'q3-2027',
      name: 'Q3 2027',
      period_start: '2027-08-01',
      period_last: '2027-09-30',
      email_start: '2027-08-01',
      email_last: '2027-08-31',
      enroll_start: '2027-09-01',
      enroll_last: '2027-09-30',
      draw_date: '2027-10-14',
      cap: '350',
      rules_version: 'test-q3',
    });
    t.clock.set(ct('2027-07-02', '09:00:00'));
    const b = await signedInAdmin();
    const s = await q2();
    expect(await b.page('/admin/waitlist')).toContain(`name="sweepstakes_id" value="${s.id}"`);
    const overview = await b.page('/admin');
    expect(overview).toContain('<strong>q2-2027</strong>');
    expect(overview).toContain('href="/admin?drawing=q3-2027"');
    expect(await b.page('/admin?drawing=q3-2027')).toContain('<strong>q3-2027</strong>');
  });

  it('settings: cards, prices, a rule setting (checked), dates and the next drawing, each audited', async () => {
    const b = await signedInAdmin();
    await b.page('/admin/settings');
    await b.post('/admin/settings/content/prize', {
      headline: 'This Could Be You',
      text: 'A trip.',
      trip_url: 'javascript:alert(1)',
    });
    expect(await b.flash('/admin/settings')).toContain('must start with https:// or /');
    await b.post('/admin/settings/content/prize', {
      headline: 'This Could Be You',
      text: 'A trip.',
      trip_url: '/official-rules',
    });
    const [prize] = await t.db.select().from(contentConfig).where(eq(contentConfig.key, 'prize'));
    expect(prize!.value).toEqual({
      headline: 'This Could Be You',
      text: 'A trip.',
      trip_url: '/official-rules',
    });
    await b.post('/admin/settings/prices/explorer', { monthly: '12.00', annual: '120' });
    const [explorer] = await t.db.select().from(tiers).where(eq(tiers.code, 'explorer'));
    expect(explorer).toMatchObject({ monthlyPriceCents: 1200, annualPriceCents: 12000 });

    const s = await q2();
    await b.post('/admin/settings/setting', {
      sweepstakes_id: s.id,
      key: 'failed_payment_cure_days',
      json: '99',
    });
    expect(await b.flash('/admin/settings')).toContain("that value isn't allowed");
    await b.post('/admin/settings/setting', {
      sweepstakes_id: s.id,
      key: 'failed_payment_cure_days',
      json: '6',
    });
    const [cure] = await t.db
      .select()
      .from(ruleSettings)
      .where(
        and(eq(ruleSettings.sweepstakesId, s.id), eq(ruleSettings.key, 'failed_payment_cure_days')),
      );
    expect(cure!.value).toBe(6);
    await b.post('/admin/settings/setting', {
      sweepstakes_id: 'nope',
      key: 'failed_payment_cure_days',
      json: '6',
    });
    expect(await b.flash('/admin/settings')).toContain('not found');

    await b.post(`/admin/settings/drawing/${s.id}`, {
      early_end: '2027-06-15',
      draw_date: '2027-07-01',
    });
    const [changed] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.id, s.id));
    expect(changed).toMatchObject({ effectiveEndAt: ct('2027-06-15'), drawDate: '2027-07-01' });

    await b.post('/admin/settings/drawing-new', {
      code: 'q3-2027',
      name: 'Q3 2027',
      period_start: '2027-08-01',
      period_last: '2027-09-30',
      email_start: '2027-08-01',
      email_last: '2027-08-31',
      enroll_start: '2027-09-01',
      enroll_last: '2027-09-30',
      draw_date: '2027-10-14',
      cap: '350',
      rules_version: 'test-q3',
    });
    expect(await b.flash('/admin/settings')).toContain('The drawing is added');
    const [q3] = await t.db.select().from(sweepstakes).where(eq(sweepstakes.code, 'q3-2027'));
    expect(q3).toMatchObject({ periodEndAt: ct('2027-10-01'), enrollmentEndAt: ct('2027-10-01') });
    expect(await auditActions()).toEqual(
      expect.arrayContaining([
        'content.update',
        'tier.prices',
        'setting.update',
        'sweepstakes.update',
        'sweepstakes.create',
      ]),
    );
  });

  it('sales between drawings (Q12): on by default, turned off and back on, audited, on/off only', async () => {
    const b = await signedInAdmin();
    const page = await b.page('/admin/settings');
    expect(page).toContain('Sales between drawings');
    expect(page).toContain('<option value="on" selected>');
    await b.post('/admin/settings/sales', { enabled: 'maybe' });
    expect(await b.flash('/admin/settings')).toContain('Choose on or off');
    await b.post('/admin/settings/sales', { enabled: 'off' });
    expect(await b.flash('/admin/settings')).toContain('no new memberships between drawings');
    expect(await b.page('/admin/settings')).toContain('<option value="off" selected>');
    const [row] = await t.db
      .select()
      .from(contentConfig)
      .where(eq(contentConfig.key, 'sales_after_close'));
    expect(row!.value).toEqual({ enabled: false });
    await b.post('/admin/settings/sales', { enabled: 'on' });
    expect(await b.flash('/admin/settings')).toContain('can be bought between drawings');
    const audits = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'sales.after_close'));
    expect(audits.map((a) => a.after)).toEqual([{ enabled: false }, { enabled: true }]);
    expect(audits[0]!.before).toEqual({ enabled: true, default: true });
  });

  it('privacy retention (decision 6, D85): 4 years by default, changed and audited, 1 to 10 only', async () => {
    const b = await signedInAdmin();
    const page = await b.page('/admin/settings');
    expect(page).toContain('Years kept after a deletion (1 to 10)');
    expect(page).toMatch(/name="years"[^>]*value="4"|value="4"[^>]*name="years"/);
    for (const years of ['0', '11', '2.5', 'four', '', '1e1', '0x5']) {
      await b.post('/admin/settings/retention', { years });
      expect(await b.flash('/admin/settings'), years).toContain('whole number from 1 to 10');
    }
    expect(
      await t.db.select().from(contentConfig).where(eq(contentConfig.key, 'privacy_retention')),
    ).toEqual([]);
    // A member erased two years ago: lowering the value to 1 says what tonight’s clean-up removes.
    const old = await insertMember(t.db, t.config, { email: 'erased.long.ago@example.com' });
    await t.db
      .update(members)
      .set({ erasedAt: new Date(t.clock.now().getTime() - 2 * 365 * 24 * 3600 * 1000) })
      .where(eq(members.id, old.id));
    await b.post('/admin/settings/retention', { years: '1' });
    expect(await b.flash('/admin/settings')).toContain(
      'Saved: 1 year. Tonight’s clean-up will remove the kept records of 1 deleted member for good.',
    );
    await b.post('/admin/settings/retention', { years: '6' });
    expect(await b.flash('/admin/settings')).toContain(
      'Saved: 6 years. Tonight’s clean-up removes no one.',
    );
    expect(await b.page('/admin/settings')).toContain(
      'removes the kept records of 0 deleted members',
    );
    const [row] = await t.db
      .select()
      .from(contentConfig)
      .where(eq(contentConfig.key, 'privacy_retention'));
    expect(row!.value).toEqual({ years: 6 });
    expect(await b.page('/admin/settings')).toMatch(
      /name="years"[^>]*value="6"|value="6"[^>]*name="years"/,
    );
    const [audit] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'privacy.retention'));
    expect(audit).toMatchObject({
      targetId: 'privacy_retention',
      before: { years: 4, default: true },
      after: { years: 1 },
    });
  });

  it('a passed early end can only keep its date; after the NSC file, dates and rules no longer change', async () => {
    const b = await signedInAdmin();
    const s = await q2();
    await b.post(`/admin/settings/drawing/${s.id}`, {
      early_end: '2027-06-15',
      draw_date: '2027-07-01',
    });
    t.clock.set(ct('2027-06-20', '09:00:00'));
    const b2 = await signedInAdmin();
    // Keeping the date and changing the draw date is fine…
    await b2.post(`/admin/settings/drawing/${s.id}`, {
      early_end: '2027-06-15',
      draw_date: '2027-07-02',
    });
    expect(await b2.flash('/admin/settings')).toContain('Dates saved');
    // …clearing it would reopen the ended drawing.
    await b2.post(`/admin/settings/drawing/${s.id}`, { early_end: '', draw_date: '2027-07-14' });
    expect(await b2.flash('/admin/settings')).toContain('ended early');
    await t.db.insert(exports).values({
      sweepstakesId: s.id,
      createdBy: 'admin:test',
      rowCount: 0,
      sha256: 'a'.repeat(64),
    });
    await b2.post(`/admin/settings/drawing/${s.id}`, {
      early_end: '2027-06-15',
      draw_date: '2027-07-03',
    });
    expect(await b2.flash('/admin/settings')).toContain('NSC file of this drawing is made');
    await b2.post('/admin/settings/setting', {
      sweepstakes_id: s.id,
      key: 'failed_payment_cure_days',
      json: '6',
    });
    expect(await b2.flash('/admin/settings')).toContain('NSC file of this drawing is made');
  });

  it('payment checks: "confirm not settled" only for a charge the check reported (T38)', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'a@example.com' });
    const other = await join({ email: 'o@example.com' });
    await t.db.insert(reconciliationRuns).values({
      startedAt: t.clock.now(),
      finishedAt: t.clock.now(),
      settledFrom: t.clock.now(),
      summary: { alerts: 1, fixed: 0, compared: 1 },
      findings: [{ kind: 'settlement_error', severity: 'alert', transId: a.transId }],
    });
    const html = await b.page('/admin/payments');
    expect(html).toContain('settlement error');
    expect(html).toContain('Confirm not settled');
    expect(html).toContain(`href="/admin/members/${a.memberId}"`); // the alert's member
    await b.post('/admin/payments/not-settled', { trans_id: other.transId });
    expect(await b.flash('/admin/payments')).toContain(
      'Only a paid charge the payment check reported',
    );
    await b.post('/admin/payments/not-settled', { trans_id: a.transId });
    expect(await b.flash('/admin/payments')).toContain('Recorded as not settled');
    const [p] = await t.db.select().from(payments).where(eq(payments.id, a.paymentId));
    expect(p!.status).toBe('error');
    const [o] = await t.db.select().from(payments).where(eq(payments.id, other.paymentId));
    expect(o!.status).toBe('captured');
    expect(await auditActions()).toContain('payment.not_settled');
  });

  it('"Recalculate entries" works a member out again, audited; a frozen drawing stays as sent (REQ-ADMIN-2)', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'recalc@example.com' });
    const page = await b.page(`/admin/members/${a.memberId}`);
    expect(page).toContain('Recalculate entries');
    await b.post(`/admin/members/${a.memberId}/recalculate`, {});
    expect(await b.flash(`/admin/members/${a.memberId}`)).toContain('Entries worked out again');
    const [first] = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'entries.recalculate'));
    expect(first!.after).toMatchObject({ written: 1, frozen: 0 });
    // After the NSC file the drawing is frozen: the button changes nothing.
    await t.db.insert(exports).values({
      sweepstakesId: (await q2()).id,
      createdBy: 'admin:test',
      rowCount: 1,
      sha256: 'z'.repeat(64),
    });
    await b.post(`/admin/members/${a.memberId}/recalculate`, {});
    const rows = await t.db
      .select()
      .from(adminAuditLog)
      .where(eq(adminAuditLog.action, 'entries.recalculate'));
    expect(rows.at(-1)!.after).toMatchObject({ written: 0, frozen: 1 });
  });

  it('payment checks list each automatic fix with its member, not only a count (REQ-ADMIN-7)', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'fixed@example.com' });
    await t.db.insert(reconciliationRuns).values({
      startedAt: t.clock.now(),
      finishedAt: t.clock.now(),
      settledFrom: t.clock.now(),
      summary: { alerts: 0, fixed: 1, compared: 1 },
      findings: [
        { kind: 'void_missed', severity: 'fixed', transId: a.transId, detail: 'membership_ended' },
      ],
    });
    const html = await b.page('/admin/payments');
    expect(html).toContain('Fixed automatically');
    expect(html).toContain('void missed');
    expect(html).toContain('membership ended');
    expect(html).toContain(`href="/admin/members/${a.memberId}"`);
    expect(html).toContain('No alerts.');
  });

  it('overview and audit pages render for the admin', async () => {
    const b = await signedInAdmin();
    await join();
    expect(await b.page('/admin')).toContain('Live memberships by plan');
    const audit = await b.page('/admin/audit');
    expect(audit).toContain('Test Admin');
    expect(audit).toContain('admin.setup');
  });
});

describe('the account command (scripts/admin.ts)', () => {
  it('a reset clears the password and authenticator and ends every session', async () => {
    const b = await signedInAdmin();
    const { reset, token } = await inviteAdmin(
      { db: t.db, clock: t.clock },
      { email: ADMIN_EMAIL, name: 'Test Admin' },
    );
    expect(reset).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location(await b.get('/admin'))).toBe('/admin/login');
    const [row] = await t.db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.emailNormalized, ADMIN_EMAIL));
    expect(row).toMatchObject({ passwordHash: null, totpSecretEnc: null, totpEnabledAt: null });
  });
});

describe('privacy requests on the member page (M4.3, MT4-06)', () => {
  it('a copy downloads as JSON; the deletion needs DELETE typed, shows the card profile to delete, and the page then says erased', async () => {
    const b = await signedInAdmin();
    const a = await join({ email: 'ana.zeta@example.com', firstName: 'Ana', lastName: 'Zeta' });
    await t.db
      .update(members)
      .set({ anetCustomerProfileId: '900333' })
      .where(eq(members.id, a.memberId));
    const page = await b.page(`/admin/members/${a.memberId}`);
    expect(page).toContain('Download a copy of their data');
    const copy = await b.post(`/admin/members/${a.memberId}/privacy-export`);
    expect(copy.headers.get('content-type')).toContain('application/json');
    expect(copy.headers.get('content-disposition')).toMatch(/voyage-member-data-2027-04-15\.json/);
    expect(JSON.parse(await copy.text())).toMatchObject({
      profile: { email: 'ana.zeta@example.com' },
    });

    await b.post(`/admin/members/${a.memberId}/privacy-delete`, { confirm_text: 'delete' });
    expect(await b.flash(`/admin/members/${a.memberId}`)).toContain('Type DELETE');
    const done = await b.postPage(`/admin/members/${a.memberId}/privacy-delete`, {
      confirm_text: 'DELETE',
    });
    expect(done).toContain('<code>900333</code>');
    const after = await b.page(`/admin/members/${a.memberId}`);
    expect(after).toContain('Personal details erased on');
    expect(after).not.toContain('Download a copy');
    const [ms] = await t.db.select().from(memberships).where(eq(memberships.id, a.membershipId));
    expect(ms).toMatchObject({ status: 'terminated', endReason: 'deleted' });
    expect(await auditActions()).toEqual(
      expect.arrayContaining(['member.privacy_export', 'member.privacy_delete']),
    );
  });
});
