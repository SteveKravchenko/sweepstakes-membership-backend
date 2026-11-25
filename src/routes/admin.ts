/**
 * The admin page (M4.2, REQ-ADMIN-1…8, REQ-SEC-7, decision 1): /admin on this API's own host
 * (api.voyageforgood.org/admin; staging: api-staging…/admin). Server-rendered pages and forms.
 *
 * Security: an allow-listed account with password + authenticator code (domain/admin/auth.ts);
 * the session cookie `__Host-vfg_admin` (HttpOnly, Secure, SameSite=Strict); every POST must come
 * from this origin AND carry the session's form token; strict headers on every page (CSP without
 * inline code, no framing, no caching, no referrer, noindex). Personal details are masked until a
 * revealed member page, which is audited first. Every action writes an audit row.
 */
import { timingSafeEqual } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { renderSVG } from 'uqr';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDeps } from '../create-app.js';
import { sweepstakes } from '../db/schema.js';
import {
  AdminActionError,
  adminConfirmNotSettled,
  adminDisqualify,
  adminMarkBillingError,
  adminRecordChargeback,
  adminRecalculateEntries,
  adminUpdateSalesAfterClose,
  adminRenewalOff,
  adminUpdateContent,
  adminUpdateDrawing,
  adminUpdatePrices,
  adminUpdateSetting,
  auditReveal,
  CONTENT_SCHEMAS,
} from '../domain/admin/actions.js';
import {
  AdminAuthError,
  adminCodeLogin,
  adminLogout,
  adminNames,
  adminPasswordLogin,
  beginSetup,
  csrfToken,
  currentAdmin,
  finishSetup,
  hasPendingSession,
  setupSecret,
  type AdminAuthDeps,
  type SignedInAdmin,
} from '../domain/admin/auth.js';
import { otpauthUri, base32Encode } from '../domain/admin/totp.js';
import {
  adminDrawing,
  type Drawing,
  auditEntries,
  chargeableForChargeback,
  markableRefunds,
  memberDetail,
  overview,
  paymentChecks,
  searchMembers,
  settingsView,
  waitlistStats,
} from '../domain/admin/views.js';
import { encryptedZip, forReading, phonePassword } from '../domain/export/encrypt.js';
import {
  adminUpdateRetention,
  eraseMember,
  eraseWaitlistPerson,
  exportMemberData,
  exportWaitlistData,
  findPerson,
  retentionDueCount,
  retentionYears,
} from '../domain/admin/privacy.js';
import {
  createNscExport,
  ExportRefusedError,
  exportNotBefore,
  listExports,
} from '../domain/export/nsc.js';
import { createSweepstakes, SweepstakesSetupError } from '../domain/sweepstakes/manage.js';
import {
  previewSubscriberList,
  storeSubscriberList,
  importUnsubscribes,
  previewUnsubscribes,
  SubscriberListError,
} from '../domain/waitlist/index.js';
import { CsvError } from '../domain/waitlist/csv.js';
import { waitlistExport } from '../domain/waitlist/export.js';
import { salesAfterClose } from '../domain/sweepstakes/sales.js';
import { DISQUALIFY_CODES, adminAuditLog } from '../db/schema.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { DEFAULT_PASSWORD_COST, TEST_PASSWORD_COST } from '../lib/password.js';
import { addDays, ctDate, ctToInstant, isValidDate } from '../lib/time.js';
import { clientIp } from '../http/index.js';
import { ADMIN_CSS, ADMIN_JS, ct, e, field, form, page, table, usd } from './admin-html.js';
import { ledgerDepsFrom } from './deps.js';

type AdminEnv = {
  Variables: { admin: SignedInAdmin; csrf: string };
};
type C = Context<AdminEnv>;

const COOKIE = 'vfg_admin';
const FLASH = 'vfg_admin_flash';
const UPLOAD_LIMIT = 5 * 1024 * 1024;
const FORM_LIMIT = 64 * 1024;

export function adminAuthDepsFrom({ db, clock, config }: AppDeps): AdminAuthDeps {
  return {
    db,
    clock,
    sessionSecret: config.SESSION_SECRET,
    lookupKey: config.LOOKUP_HMAC_KEY,
    fieldKeys: config.FIELD_ENCRYPTION_KEYS,
    passwordCost: config.APP_ENV === 'test' ? TEST_PASSWORD_COST : DEFAULT_PASSWORD_COST,
  };
}

/** Strict headers on every admin response. */
const headers: MiddlewareHandler = async (c, next) => {
  await next();
  c.header(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  );
  c.header('X-Frame-Options', 'DENY');
  c.header('X-Content-Type-Options', 'nosniff');
  // `same-origin`, not `no-referrer`: under no-referrer browsers send `Origin: null` on the
  // page's own form posts, which the origin check (rightly) refuses (security review of D77).
  c.header('Referrer-Policy', 'same-origin');
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex, nofollow');
};

/** This request's own origin, as the browser sees it (Vercel sets the forwarded headers). */
function ownOrigins(c: Context): string[] {
  const url = new URL(c.req.url);
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host') ?? url.host;
  const proto = c.req.header('x-forwarded-proto') ?? url.protocol.replace(':', '');
  return [url.origin, `${proto}://${host}`];
}

/** A POST must come from this site itself (a browser always sends Origin on POST). */
function sameOrigin(c: Context): boolean {
  const origin = c.req.header('Origin');
  return Boolean(origin && ownOrigins(c).includes(origin));
}

const tokenOf = (c: Context) => getCookie(c, COOKIE, 'host');

function setSession(c: Context, token: string): void {
  setCookie(c, COOKIE, token, {
    prefix: 'host',
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
  });
}

function setFlash(c: Context, kind: 'ok' | 'error', text: string): void {
  setCookie(c, FLASH, Buffer.from(JSON.stringify({ kind, text })).toString('base64url'), {
    prefix: 'host',
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/',
    maxAge: 60,
  });
}

function takeFlash(c: Context): { kind: 'ok' | 'error'; text: string } | null {
  const raw = getCookie(c, FLASH, 'host');
  if (!raw) return null;
  deleteCookie(c, FLASH, { prefix: 'host', path: '/', secure: true });
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      kind?: string;
      text?: unknown;
    };
    if (typeof value.text !== 'string' || value.text.length > 300) return null;
    return { kind: value.kind === 'ok' ? 'ok' : 'error', text: value.text };
  } catch {
    return null;
  }
}

async function formOf(c: Context): Promise<Record<string, string | File>> {
  // No prototype: a field named __proto__ is just a field.
  const out = Object.create(null) as Record<string, string | File>;
  for (const [key, value] of Object.entries(await c.req.parseBody())) {
    if (typeof value === 'string' || value instanceof File) out[key] = value;
  }
  return out;
}
const str = (body: Record<string, string | File>, name: string): string => {
  const v = body[name];
  return typeof v === 'string' ? v : '';
};

const asText = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';

const sameToken = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const isUuid = (v: string) => z.uuid().safeParse(v).success;
const UPLOAD_PATHS = new Set([
  '/admin/waitlist/preview',
  '/admin/waitlist/confirm',
  '/admin/waitlist/unsubscribes/preview',
  '/admin/waitlist/unsubscribes/confirm',
]);

/** A business refusal shown to the admin (never an internal error's text). */
function refusalText(error: unknown): string | null {
  if (
    error instanceof AdminAuthError ||
    error instanceof AdminActionError ||
    error instanceof ExportRefusedError ||
    error instanceof SubscriberListError ||
    error instanceof SweepstakesSetupError
  ) {
    return error.message;
  }
  // A file the importer can't read (no email column, unclosed quote, too large): its message is
  // ours and names no person (review of D92, L1).
  if (error instanceof CsvError) return `This file can't be read: ${error.message}`;
  if (error instanceof ApiError && error.status < 500) return error.message;
  return null;
}

export function adminRoutes(deps: AppDeps): Hono<AdminEnv> {
  const app = new Hono<AdminEnv>();
  const auth = adminAuthDepsFrom(deps);
  const env = deps.config.APP_ENV;
  const view = (c: C, title: string, body: string, status = 200, flash = takeFlash(c)) =>
    c.html(
      page({
        title,
        body,
        environment: env,
        flash,
        admin: c.get('admin') ? { name: c.get('admin').name, csrf: c.get('csrf') } : undefined,
      }),
      status as 200,
    );

  const smallBody = bodyLimit({ maxSize: FORM_LIMIT });
  const largeBody = bodyLimit({ maxSize: UPLOAD_LIMIT });
  const limits: MiddlewareHandler = (c, next) =>
    (UPLOAD_PATHS.has(c.req.path) ? largeBody : smallBody)(c, next);
  // Every POST: this origin only.
  const originOnly: MiddlewareHandler = async (c, next) => {
    if (c.req.method === 'POST' && !sameOrigin(c)) {
      return c.text('This request is not allowed.', 403);
    }
    return next();
  };
  // Only the admin paths: this app is mounted at the root next to the API. Hono's
  // '/admin/*' also matches '/admin' itself.
  // Only on its own host when ADMIN_HOST is set: not on old deployment URLs or aliases.
  const adminHostOnly: MiddlewareHandler = async (c, next) => {
    const wanted = deps.config.ADMIN_HOST;
    if (wanted) {
      const host = (c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '').toLowerCase();
      if (host !== wanted) return c.text('Not found', 404);
    }
    return next();
  };
  app.use('/admin/*', adminHostOnly);
  app.use('/admin/*', headers);
  app.use('/admin/*', limits);
  app.use('/admin/*', originOnly);

  app.get('/admin/assets/admin.css', (c) =>
    c.body(ADMIN_CSS, 200, { 'Content-Type': 'text/css; charset=utf-8' }),
  );
  app.get('/admin/assets/admin.js', (c) =>
    c.body(ADMIN_JS, 200, { 'Content-Type': 'text/javascript; charset=utf-8' }),
  );

  // -------------------------------------------------------------------------
  // Sign in and setup (no session yet)
  // -------------------------------------------------------------------------

  const loginPage = (c: C, message?: string, status = 200) =>
    view(
      c,
      'Sign in',
      `<section>${
        message ? `<p class="flash error" role="alert">${e(message)}</p>` : ''
      }<form method="post" action="/admin/login">
      ${field('Email', 'email', { type: 'email', required: true, attrs: 'autocomplete="username"' })}
      ${field('Password', 'password', { type: 'password', required: true, attrs: 'autocomplete="current-password"' })}
      <button type="submit">Continue</button></form></section>`,
      status,
      null,
    );

  app.get('/admin/login', async (c) => {
    if (await currentAdmin(auth, tokenOf(c))) return c.redirect('/admin', 303);
    return loginPage(c);
  });

  app.post('/admin/login', async (c) => {
    const body = await formOf(c);
    try {
      const { sessionToken } = await adminPasswordLogin(auth, {
        email: str(body, 'email').slice(0, 320),
        password: str(body, 'password'),
        ip: clientIp(c),
      });
      setSession(c, sessionToken);
      return c.redirect('/admin/login/code', 303);
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      return loginPage(
        c,
        text,
        error instanceof AdminAuthError && error.code === 'TOO_MANY' ? 429 : 401,
      );
    }
  });

  const codePage = (c: C, action: string, message?: string, extra = '') =>
    view(
      c,
      'Authenticator code',
      `<section>${extra}${
        message ? `<p class="flash error" role="alert">${e(message)}</p>` : ''
      }<form method="post" action="${e(action)}">
      ${field('6-digit code from the authenticator app', 'code', {
        required: true,
        attrs:
          'inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7"',
      })}
      <button type="submit">Sign in</button></form></section>`,
      message ? 401 : 200,
      null,
    );

  app.get('/admin/login/code', async (c) => {
    if (!(await hasPendingSession(auth, tokenOf(c)))) return c.redirect('/admin/login', 303);
    return codePage(c, '/admin/login/code');
  });

  app.post('/admin/login/code', async (c) => {
    const body = await formOf(c);
    try {
      const { sessionToken } = await adminCodeLogin(auth, tokenOf(c) ?? '', str(body, 'code'));
      setSession(c, sessionToken); // a new token for the signed-in session
      return c.redirect('/admin', 303);
    } catch (error) {
      if (error instanceof AdminAuthError && error.code === 'INVALID_CODE') {
        return codePage(c, '/admin/login/code', error.message);
      }
      const text = refusalText(error);
      if (!text) throw error;
      return loginPage(c, text, 401);
    }
  });

  app.get('/admin/setup', (c) =>
    view(
      c,
      'Set up your admin access',
      `<section><p>Step 1 of 2: choose a password (at least 10 characters). Step 2: connect an
      authenticator app on your phone (Google Authenticator, Microsoft Authenticator or similar).</p>
      <form method="post" action="/admin/setup">
      <input type="hidden" name="token" data-from-hash value="">
      ${field('New password', 'password', { type: 'password', required: true, attrs: 'autocomplete="new-password" minlength="10"' })}
      ${field('The same password again', 'confirm', { type: 'password', required: true, attrs: 'autocomplete="new-password"' })}
      <button type="submit">Continue</button></form></section>`,
      200,
      null,
    ),
  );

  app.post('/admin/setup', async (c) => {
    const body = await formOf(c);
    const password = str(body, 'password');
    const again = () =>
      view(
        c,
        'Set up your admin access',
        `<section><p class="flash error" role="alert">The two passwords don't match.
      Open the link from your message again.</p></section>`,
        400,
        null,
      );
    if (password !== str(body, 'confirm')) return again();
    try {
      const { sessionToken } = await beginSetup(auth, {
        token: str(body, 'token'),
        password,
        ip: clientIp(c),
      });
      setSession(c, sessionToken);
      return c.redirect('/admin/setup/code', 303);
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      return view(
        c,
        'Set up your admin access',
        `<section><p class="flash error" role="alert">${e(text)}</p></section>`,
        400,
        null,
      );
    }
  });

  app.get('/admin/setup/code', async (c) => {
    const setup = await setupSecret(auth, tokenOf(c));
    if (!setup) return c.redirect('/admin/login', 303);
    const issuer = env === 'production' ? 'Voyage for Good' : `Voyage for Good (${env})`;
    const svg = renderSVG(otpauthUri(issuer, setup.email, setup.secret));
    const key = base32Encode(setup.secret)
      .match(/.{1,4}/g)!
      .join(' ');
    return codePage(
      c,
      '/admin/setup/code',
      undefined,
      `<p>Step 2 of 2: in your authenticator app, add an account and scan this code. Then type the
      6-digit code the app shows.</p>
      <img class="qr" alt="QR code for the authenticator app" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}">
      <p class="muted">Can't scan? Enter this key in the app instead: <code>${e(key)}</code></p>`,
    );
  });

  app.post('/admin/setup/code', async (c) => {
    const body = await formOf(c);
    try {
      const { sessionToken } = await finishSetup(auth, tokenOf(c) ?? '', str(body, 'code'));
      setSession(c, sessionToken);
      setFlash(c, 'ok', 'Your admin access is ready.');
      return c.redirect('/admin', 303);
    } catch (error) {
      if (error instanceof AdminAuthError && error.code === 'INVALID_CODE') {
        return c.redirect('/admin/setup/code', 303);
      }
      const text = refusalText(error);
      if (!text) throw error;
      return loginPage(c, text, 401);
    }
  });

  // -------------------------------------------------------------------------
  // Everything below needs a signed-in admin; a POST also needs the form token.
  // -------------------------------------------------------------------------

  const signedIn: MiddlewareHandler<AdminEnv> = async (c, next) => {
    const token = tokenOf(c);
    const admin = await currentAdmin(auth, token);
    if (!admin || !token) {
      if (c.req.method === 'POST') return c.text('Your sign-in has expired.', 401);
      return c.redirect('/admin/login', 303);
    }
    const csrf = csrfToken(auth, token);
    if (c.req.method === 'POST') {
      const sent = str(await formOf(c), '_csrf');
      if (!sameToken(sent, csrf)) return c.text('This request is not allowed.', 403);
    }
    c.set('admin', admin);
    c.set('csrf', csrf);
    return next();
  };
  app.use('/admin/*', signedIn);

  const actor = (c: C) => c.get('admin').actor;
  const actionDeps = { db: deps.db, clock: deps.clock };
  /** Runs an action; a refusal becomes the flash message, then back to `to`. */
  const act = async (
    c: C,
    to: string,
    done: string | (() => string),
    run: () => Promise<unknown>,
  ) => {
    try {
      await run();
      setFlash(c, 'ok', typeof done === 'function' ? done() : done);
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
    }
    return c.redirect(to, 303);
  };

  app.post('/admin/logout', async (c) => {
    await adminLogout(auth, tokenOf(c));
    deleteCookie(c, COOKIE, { prefix: 'host', path: '/', secure: true });
    return c.redirect('/admin/login', 303);
  });

  // Overview -----------------------------------------------------------------
  /** The drawing chosen with ?drawing=<code> (default: the latest that has started). */
  const drawingOf = (c: C) => adminDrawing(deps.db, deps.clock.now(), c.req.query('drawing'));
  const drawingPicker = (path: string, current: Drawing, all: Drawing[]) =>
    all.length > 1
      ? `<p class="muted">Drawing: ${all
          .map((d) =>
            d.id === current.id
              ? `<strong>${e(d.code)}</strong>`
              : `<a href="${path}?drawing=${encodeURIComponent(d.code)}">${e(d.code)}</a>`,
          )
          .join(' · ')}</p>`
      : '';

  app.get('/admin', async (c) => {
    const { drawing, all } = await drawingOf(c);
    const o = await overview(deps.db, drawing);
    const stat = (label: string, value: unknown) =>
      `<div class="stat"><span class="muted">${e(label)}</span><b>${e(value)}</b></div>`;
    const check = o.lastCheck;
    const problems = o.settingsProblems.length
      ? `<p class="flash error">Settings problems: ${e(
          o.settingsProblems.map((p) => `${p.sweepstakes}: ${p.keys.join(', ')}`).join('; '),
        )}</p>`
      : '';
    return view(
      c,
      'Overview',
      `${problems}${drawingPicker('/admin', drawing, all)}<section><h2>${e(o.sweepstakes.name)}</h2><p class="muted">Drawing ${e(o.sweepstakes.code)}, draw date ${e(o.sweepstakes.drawDate)}</p>
      <div class="grid">${stat('Members', o.counts.members)}${stat('Live memberships', o.counts.live)}${stat('Payment missed (7 days to fix)', o.counts.pastDue)}${stat('Held for review', o.counts.held)}${stat('Renewal turned off', o.counts.renewalOff)}${stat('Waitlist sign-ups', o.counts.waitlist)}${stat('Entries so far', o.entries.total)}${stat('Final results', `${o.entries.final} of ${o.entries.members}`)}</div></section>
      <section><h2>Live memberships by plan</h2>${table(
        ['Tier', 'Billing', 'Count'],
        o.byPlan.map((r) => [e(r.tier), e(r.period), e(r.count)]),
      )}</section>
      <section><h2>Latest payment check</h2>${
        check
          ? `<p>${e(ct(check.startedAt))}: ${e((check.summary as { alerts?: number }).alerts ?? 0)} alerts, ${e((check.summary as { fixed?: number }).fixed ?? 0)} fixed${check.error ? ' · <strong>could not read Authorize.Net</strong>' : ''}. <a href="/admin/payments">Details</a></p>`
          : '<p class="muted">No payment check has run yet.</p>'
      }<p class="muted">Entry recalculations waiting: ${e(o.pendingEntryJobs)}</p></section>`,
    );
  });

  // Members ------------------------------------------------------------------
  // The search is a POST: a searched email or name never lands in a request log (REQ-SEC-5).
  const membersPage = async (c: C, q: string) => {
    const rows = q ? await searchMembers(deps.db, q) : [];
    return view(
      c,
      'Members',
      `<section>${form(
        '/admin/members',
        c.get('csrf'),
        field('Search by email, name or member id', 'q', { value: q, attrs: 'autofocus' }),
        'Search',
      )}</section>
      ${
        q
          ? table(
              ['Name', 'Email', 'State', 'Plan', 'Status', ''],
              rows.map((r) => [
                e(r.name),
                e(r.email),
                e(r.state),
                e(r.plan),
                `${e(r.status)}${r.eligibility === 'disqualified' ? ' <span class="pill">disqualified</span>' : ''}`,
                `<a href="/admin/members/${e(r.id)}">Open</a>`,
              ]),
              'No member matches.',
            )
          : ''
      }`,
    );
  };
  app.get('/admin/members', (c) => membersPage(c, ''));
  app.post('/admin/members', async (c) => membersPage(c, str(await formOf(c), 'q').slice(0, 200)));

  const memberPage = async (c: C, id: string, reveal: boolean) => {
    const m = await memberDetail(deps.db, deps.config.FIELD_ENCRYPTION_KEYS, id, reveal);
    if (!m) return view(c, 'Member', '<p>No such member.</p>', 404);
    const csrf = c.get('csrf');
    const personal = m.personal
      ? `<section><h2>Personal details (revealed, recorded in the audit log)</h2>${table(
          ['Name', 'Email', 'Phone', 'Date of birth', 'Address'],
          [
            [
              e(m.personal.fullName),
              e(m.personal.email),
              e(m.personal.phone),
              e(m.personal.dateOfBirth),
              e(m.personal.address),
            ],
          ],
        )}</section>`
      : `<section>${form(`/admin/members/${m.id}/reveal`, csrf, '', 'Show personal details', {})}<p class="muted">Showing them is recorded in the audit log.</p></section>`;
    const memberships = table(
      ['Plan', 'Status', 'Price', 'Started', 'Paid until', 'Next charge', 'Renewal', ''],
      m.memberships.map((x) => [
        `${e(x.tierCode)} · ${e(x.billingPeriod)}`,
        `${e(x.status)}${x.pastDueDate ? ` (missed ${e(x.pastDueDate)})` : ''}`,
        usd(x.priceCents),
        e(ct(x.startedAt)),
        e(ct(x.currentPeriodEndAt)),
        e(x.nextBillingDate),
        x.cancelAtPeriodEnd ? 'off' : 'on',
        ['active', 'past_due'].includes(x.status) &&
        x.billingOwner === 'backend' &&
        !x.cancelAtPeriodEnd
          ? form(
              `/admin/memberships/${x.id}/renewal-off`,
              csrf,
              `<input type="hidden" name="member_id" value="${e(m.id)}">`,
              'Turn renewal off',
              {
                confirm:
                  'Turn renewal off? The member keeps access until the paid period ends and gets an email.',
              },
            )
          : '',
      ]),
    );
    const refundable = new Set(markableRefunds(m.payments).map((p) => p.id));
    const chargeable = new Set(chargeableForChargeback(m.payments).map((p) => p.id));
    const paymentsTable = table(
      ['Date', 'Kind', 'Amount', 'Status', 'Transaction', 'Notes', ''],
      m.payments.map((p) => [
        e(ct(p.approvedAt ?? p.submittedAt)),
        e(p.kind),
        usd(p.amountCents),
        e(p.status),
        e(p.anetTransactionId),
        [
          p.billingErrorAt ? `billing error: ${e(p.billingErrorReason)}` : '',
          p.voidedAt ? 'voided' : '',
          p.reversedAt ? 'reversed' : '',
        ]
          .filter(Boolean)
          .join(' · '),
        refundable.has(p.id)
          ? form(
              `/admin/payments/${p.id}/billing-error`,
              csrf,
              `<input type="hidden" name="member_id" value="${e(m.id)}">${field('Reason', 'reason', { required: true })}`,
              'Mark as our billing error',
              {
                confirm: "Mark this refund as our billing error? That payment's entries come back.",
              },
            )
          : chargeable.has(p.id)
            ? form(
                `/admin/payments/${p.id}/chargeback`,
                csrf,
                `<input type="hidden" name="member_id" value="${e(m.id)}">`,
                'Record a chargeback',
                {
                  confirm:
                    'Record a chargeback for this charge? Its entries go and the membership ends.',
                  danger: true,
                },
              )
            : '',
      ]),
    );
    const entries = m.entries.length
      ? m.entries
          .map(
            (
              x,
            ) => `<p>${e(x.sweepstakes)}: <strong>${e(x.total)} entries</strong> (${e(x.status)}), Early Bird: ${e(x.vip)}${x.vipLostReason ? ` (${e(x.vipLostReason)})` : ''}, worked out ${e(ct(x.computedAt))}.</p>
         ${table(
           ['Month', 'Source', 'Tier', 'Entries', 'Reason'],
           x.lines.map((l) => [e(l.month), e(l.source), e(l.tierCode), e(l.amount), e(l.reason)]),
         )}`,
          )
          .join('') +
        '<p class="muted">Entries are worked out from payments and the rules; they can\'t be edited here.</p>'
      : '<p class="muted">No entries worked out yet.</p>';
    // REQ-ADMIN-2: the same calculation, now (it also runs by itself within the hour).
    const recalculate = form(`/admin/members/${m.id}/recalculate`, csrf, '', 'Recalculate entries');
    const disqualify =
      m.eligibility === 'eligible'
        ? form(
            `/admin/members/${m.id}/disqualify`,
            csrf,
            `<label>Reason<select name="code" required><option value="">Choose…</option>${DISQUALIFY_CODES.map(
              (code) => `<option value="${code}">${e(code.replaceAll('_', ' '))}</option>`,
            ).join(
              '',
            )}</select></label>${field('Note', 'note')}<label><input type="checkbox" name="renewal_off" value="1" checked>Also turn renewal off</label>`,
            'Disqualify',
            {
              confirm: 'Disqualify this member? They lose all entries for the drawing.',
              danger: true,
            },
          )
        : `<p>Disqualified: ${e(m.disqualified?.code)} ${e(m.disqualified?.note)} (${e(ct(m.disqualified?.at))})</p>`;
    const privacy = m.erasedAt
      ? `<p>Personal details erased on ${e(ct(m.erasedAt))} (privacy request).</p>`
      : form(
          `/admin/members/${m.id}/privacy-export`,
          csrf,
          '',
          'Download a copy of their data (JSON)',
        ) +
        form(
          `/admin/members/${m.id}/privacy-delete`,
          csrf,
          field('Type DELETE to confirm', 'confirm_text', {
            required: true,
            attrs: 'autocomplete="off"',
          }),
          'Delete their personal data',
          {
            confirm:
              "Delete this member's personal data? The membership ends now (no more charges), they leave the drawing, and this can't be undone.",
            danger: true,
          },
        );
    return view(
      c,
      `Member ${m.name}`,
      `<section><p>${e(m.email)} · ${e(m.state)} · email ${m.emailConfirmed ? 'confirmed' : 'not confirmed'} · ${e(m.card ?? 'no card stored')} · joined ${e(ct(m.createdAt))}</p><p class="muted">Member id ${e(m.id)}</p></section>
      ${personal}
      <section><h2>Membership</h2>${memberships}</section>
      <section><h2>Payments</h2>${paymentsTable}<p class="muted">Refunds and voids are made in Authorize.Net; they show here by themselves.</p></section>
      <section><h2>Entries</h2>${entries}${recalculate}</section>
      <section><h2>Eligibility</h2>${disqualify}</section>
      <section><h2>Privacy request</h2><p class="muted">Requests come to support@voyageforgood.org. Act only on a request sent from the email address on file, and reply only to that address. A deletion keeps payments and entries without the name (decision 6).</p>${privacy}</section>`,
    );
  };

  app.get('/admin/members/:id', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return view(c, 'Member', '<p>No such member.</p>', 404);
    return memberPage(c, id, false);
  });

  app.post('/admin/members/:id/reveal', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return view(c, 'Member', '<p>No such member.</p>', 404);
    await auditReveal(deps.db, actor(c), id);
    return memberPage(c, id, true);
  });

  const privacyDeps = {
    db: deps.db,
    clock: deps.clock,
    fieldKeys: deps.config.FIELD_ENCRYPTION_KEYS,
    lookupKey: deps.config.LOOKUP_HMAC_KEY,
  };

  app.post('/admin/members/:id/privacy-export', async (c) => {
    const id = c.req.param('id');
    try {
      if (!isUuid(id)) throw new AdminActionError('Member not found');
      const { fileName, json } = await exportMemberData(privacyDeps, actor(c), id);
      return c.body(json, 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
      });
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect(backToMember(isUuid(id) ? id : null), 303);
    }
  });

  app.post('/admin/members/:id/privacy-delete', async (c) => {
    const id = c.req.param('id');
    const typed = str(await formOf(c), 'confirm_text').trim();
    try {
      if (!isUuid(id)) throw new AdminActionError('Member not found');
      if (typed !== 'DELETE') throw new AdminActionError('Type DELETE to confirm the deletion');
      const { customerProfileId } = await eraseMember(privacyDeps, actor(c), id);
      const { years } = await retentionYears(deps.db);
      return view(
        c,
        'Personal data deleted',
        `<section><p>The membership has ended, the member is out of the drawing, and their personal details are erased.
        Payments and entries stay without the name for ${e(years)} ${years === 1 ? 'year' : 'years'} (Settings → Privacy), then they are removed automatically.</p>${
          customerProfileId
            ? `<p><strong>One step left, in Authorize.Net:</strong> delete the stored card profile <code>${e(customerProfileId)}</code>
               (Customer Information Manager → search by Profile ID → Delete). This id is also in the audit log.</p>`
            : '<p>No stored card profile to delete at Authorize.Net.</p>'
        }<p>Also, by hand: delete the sign-up notice emails about this person in the info@ inbox, and their profile in Klaviyo (it got there with the waitlist download). Postmark removes its copies of sent emails by itself after its retention period.</p>
        <p>Then reply to the member that their data is deleted.</p><p><a href="/admin/members/${e(id)}">Back to the member</a></p></section>`,
      );
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect(backToMember(isUuid(id) ? id : null), 303);
    }
  });

  const memberIdOf = async (c: C) => {
    const id = str(await formOf(c), 'member_id');
    return z.uuid().safeParse(id).success ? id : null;
  };
  const backToMember = (id: string | null) => (id ? `/admin/members/${id}` : '/admin/members');

  app.post('/admin/members/:id/recalculate', async (c) => {
    const id = c.req.param('id');
    return act(
      c,
      backToMember(isUuid(id) ? id : null),
      'Entries worked out again. A drawing whose NSC file was made stays as it was sent.',
      () =>
        adminRecalculateEntries(
          { ...actionDeps, lookupKey: deps.config.LOOKUP_HMAC_KEY },
          actor(c),
          id,
        ),
    );
  });

  app.post('/admin/members/:id/disqualify', async (c) => {
    const id = c.req.param('id');
    const body = await formOf(c);
    return act(c, backToMember(isUuid(id) ? id : null), 'The member is disqualified.', () =>
      adminDisqualify(actionDeps, actor(c), {
        memberId: id,
        code: str(body, 'code'),
        note: str(body, 'note'),
        renewalOff: str(body, 'renewal_off') === '1',
      }),
    );
  });

  app.post('/admin/memberships/:id/renewal-off', async (c) => {
    const memberId = await memberIdOf(c);
    return act(c, backToMember(memberId), 'Renewal is off; the member gets an email.', () =>
      adminRenewalOff(actionDeps, actor(c), c.req.param('id')),
    );
  });

  app.post('/admin/payments/:id/billing-error', async (c) => {
    const memberId = await memberIdOf(c);
    const reason = str(await formOf(c), 'reason');
    return act(
      c,
      backToMember(memberId),
      'Marked as our billing error; the entries come back.',
      () => adminMarkBillingError(actionDeps, actor(c), c.req.param('id'), reason),
    );
  });

  app.post('/admin/payments/:id/chargeback', async (c) => {
    const memberId = await memberIdOf(c);
    return act(c, backToMember(memberId), 'Chargeback recorded.', () =>
      adminRecordChargeback(actionDeps, actor(c), c.req.param('id')),
    );
  });

  // Waitlist and the July 1 list ----------------------------------------------
  app.get('/admin/waitlist', async (c) => {
    const { drawing, all } = await drawingOf(c);
    const w = await waitlistStats(deps.db, drawing);
    return view(
      c,
      'Waitlist',
      `${drawingPicker('/admin/waitlist', drawing, all)}<section><div class="grid">
        <div class="stat"><span class="muted">Sign-ups</span><b>${e(w.total)}</b></div>
        <div class="stat"><span class="muted">Still subscribed</span><b>${e(w.subscribed)}</b></div>
        <div class="stat"><span class="muted">Signed up in the Early Bird window</span><b>${e(w.inEarlyBirdWindow)}</b></div>
        <div class="stat"><span class="muted">Subscribed, with a first name</span><b>${e(w.withFirstName)}</b></div>
        <div class="stat"><span class="muted">Subscribed, not eligible to enter (New York, Florida, US territories, outside the US)</span><b>${e(w.flaggedState)}</b></div></div>
        <p class="muted">Early Bird window of ${e(drawing.code)}: ${e(ct(drawing.emailPeriodStartAt))} to ${e(ct(drawing.emailPeriodEndAt))} (server time).</p></section>
      <section><h2>Download the list for Klaviyo (CSV)</h2>
      <p>Everyone still subscribed, oldest first, with the details they gave on the form (first name, state, 21 or older, email consent; blank = not given, for example the footer form), the sign-up time (Central Time), whether that sign-up was in the Early Bird window of ${e(drawing.code)}, and the ad source tags of their first visit (source, medium, campaign, content; blank = not from a tagged link). The Early Bird window column is not Early Bird itself, which also needs a membership and staying on the list.</p>
      <ol><li>First upload Klaviyo's latest unsubscribes below ("Unsubscribes from the email tool"), so people who left aren't in the file as subscribed.</li>
      <li>Download the file, then in Klaviyo: Lists &amp; segments → your list → Import contacts → upload it. Klaviyo matches people by email, so importing the whole file again is safe.</li>
      <li>Delete the downloaded file. Import regularly, and always before the July 1 list.</li></ol>
      <p class="muted">The file holds personal data: never send it by email. Each download is recorded in the audit log.</p>
      ${form(
        '/admin/waitlist/export',
        c.get('csrf'),
        `<input type="hidden" name="sweepstakes_id" value="${e(drawing.id)}">`,
        'Download (CSV)',
      )}</section>
      <section><h2>Sign-ups by week</h2>${table(
        ['Week of', 'Sign-ups'],
        w.byWeek.map((r) => [e(r.week), e(r.count)]),
      )}</section>
      <section><h2>Still subscribed, by ad source</h2>
      <p class="muted">The tags of each person's first visit (from the ad link). Our count, to set next to the ad platform's and Google Analytics' own counts. The 20 largest groups.</p>${table(
        ['Source', 'Medium', 'Campaign', 'Content', 'People'],
        w.byAdSource.map((r) => [
          r.source === null && r.medium === null && r.campaign === null && r.content === null
            ? '<span class="muted">no tag</span>'
            : e(r.source ?? ''),
          e(r.medium ?? ''),
          e(r.campaign ?? ''),
          e(r.content ?? ''),
          e(r.count),
        ]),
        'Nobody subscribed yet.',
      )}</section>
      <section><h2>Sources</h2>${table(
        ['Source', 'Events'],
        w.bySource.map((r) => [e(r.source), e(r.count)]),
      )}</section>
      <section><h2>Privacy request from a waitlist sign-up</h2>
      <p class="muted">For someone who signed up for the waitlist but is not a member. (A member: use the member's page.) Act only on a request sent from that address.</p>
      ${form('/admin/waitlist/privacy', c.get('csrf'), field('Their email address', 'email', { type: 'email', required: true }), 'Look up')}</section>
      <section><h2>The July 1 email-list file for ${e(drawing.code)} (Early Bird check)</h2>
      <p>Upload the subscriber export from the email tool made on July 1. You see what it changes before anything is saved.</p>
      ${form(
        '/admin/waitlist/preview',
        c.get('csrf'),
        `<input type="hidden" name="sweepstakes_id" value="${e(drawing.id)}"><label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>`,
        'Preview',
        { multipart: true },
      )}
      ${table(
        ['Uploaded', 'Rows', 'By'],
        w.uploads.map((u) => [e(ct(u.uploaded_at)), e(u.row_count), e(u.uploaded_by)]),
        'No list uploaded yet.',
      )}</section>
      <section><h2>Unsubscribes from the email tool (CSV)</h2>
      <p>Until the email tool is connected, you can upload its export of unsubscribed contacts at any time. Only unsubscribes <strong>with a date</strong> are recorded, and only for people on our waitlist; an unsubscribe without a date is skipped (the July 1 file catches anyone really gone). It never creates Early Bird. You see the counts before anything is saved.</p>
      ${form(
        '/admin/waitlist/unsubscribes/preview',
        c.get('csrf'),
        '<label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>',
        'Preview',
        { multipart: true },
      )}</section>`,
    );
  });

  const waitlistDeps = { db: deps.db, clock: deps.clock, config: deps.config };
  const personDeps = {
    db: deps.db,
    clock: deps.clock,
    fieldKeys: deps.config.FIELD_ENCRYPTION_KEYS,
    lookupKey: deps.config.LOOKUP_HMAC_KEY,
  };

  // The list for the email tool (X1.1): personal data leaves here, so each download is audited
  // (the row count, never an address) and, like every admin answer, never cached.
  app.post('/admin/waitlist/export', async (c) => {
    const sweepstakesId = str(await formOf(c), 'sweepstakes_id');
    const [drawing] = isUuid(sweepstakesId)
      ? await deps.db.select().from(sweepstakes).where(eq(sweepstakes.id, sweepstakesId))
      : [];
    if (!drawing) {
      setFlash(c, 'error', 'Unknown drawing');
      return c.redirect('/admin/waitlist', 303);
    }
    const file = await waitlistExport(personDeps, drawing, deps.clock.now());
    await deps.db.insert(adminAuditLog).values({
      actor: actor(c),
      action: 'waitlist.export',
      targetType: 'waitlist',
      targetId: null,
      after: { rows: file.rows, unreadable: file.unreadable, drawing: drawing.code },
    });
    const headers = {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${file.fileName}"`,
      Vary: 'Accept-Encoding',
    };
    // Compressed for the browser (every browser asks for gzip): a function's answer is capped
    // at 4.5 MB on Vercel, about 35,000 plain rows; gzip makes room for several times that.
    if (/\bgzip\b/.test(c.req.header('Accept-Encoding') ?? '')) {
      return c.body(gzipSync(file.csv), 200, { ...headers, 'Content-Encoding': 'gzip' });
    }
    return c.body(file.csv, 200, headers);
  });

  // A waitlist-only person's privacy request (the email is posted, never in an address or a log).
  app.post('/admin/waitlist/privacy', async (c) => {
    const email = str(await formOf(c), 'email')
      .trim()
      .slice(0, 320);
    const found = await findPerson(personDeps, email);
    const csrf = c.get('csrf');
    const hidden = `<input type="hidden" name="email" value="${e(email)}">`;
    const body =
      found.kind === 'member'
        ? `<p>This address belongs to a member: open <a href="/admin/members/${e(found.memberId)}">their member page</a> and use its Privacy request section.</p>`
        : found.kind === 'none'
          ? '<p>No waitlist sign-up or member has this address. Nothing is stored about it.</p>'
          : `<p>Waitlist sign-up since ${e(ct(found.firstSignedUpAt))}, now ${e(found.status)} (${e(found.events)} recorded events).</p>
             ${form('/admin/waitlist/privacy/export', csrf, hidden, 'Download a copy of their data (JSON)')}
             ${form(
               '/admin/waitlist/privacy/delete',
               csrf,
               hidden +
                 field('Type DELETE to confirm', 'confirm_text', {
                   required: true,
                   attrs: 'autocomplete="off"',
                 }),
               'Delete their sign-up',
               {
                 confirm: "Delete this person's waitlist sign-up? This can't be undone.",
                 danger: true,
               },
             )}
             <p class="muted">Also by hand: their sign-up notice email in the info@ inbox, and their profile in Klaviyo (it got there with the waitlist download).</p>`;
    return view(
      c,
      'Waitlist privacy request',
      `<section>${body}<p><a href="/admin/waitlist">Back</a></p></section>`,
    );
  });

  app.post('/admin/waitlist/privacy/export', async (c) => {
    const email = str(await formOf(c), 'email');
    try {
      const { fileName, json } = await exportWaitlistData(personDeps, actor(c), email);
      return c.body(json, 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${fileName}"`,
      });
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect('/admin/waitlist', 303);
    }
  });

  app.post('/admin/waitlist/privacy/delete', async (c) => {
    const body = await formOf(c);
    return act(c, '/admin/waitlist', 'The waitlist sign-up is deleted.', async () => {
      if (str(body, 'confirm_text').trim() !== 'DELETE') {
        throw new AdminActionError('Type DELETE to confirm the deletion');
      }
      await eraseWaitlistPerson(personDeps, actor(c), str(body, 'email'));
    });
  });

  /** The uploaded file and the drawing it is for (the form carries the drawing's id). */
  const uploadOf = async (c: C) => {
    const body = await formOf(c);
    const file = body.file;
    const sweepstakesId = str(body, 'sweepstakes_id');
    if (!(file instanceof File) || !file.size)
      throw new AdminActionError('Choose the CSV file first');
    if (!isUuid(sweepstakesId)) throw new AdminActionError('Unknown drawing');
    const [drawing] = await deps.db
      .select()
      .from(sweepstakes)
      .where(eq(sweepstakes.id, sweepstakesId));
    if (!drawing) throw new AdminActionError('Unknown drawing');
    return { body, drawing, csv: await file.text() };
  };

  app.post('/admin/waitlist/preview', async (c) => {
    try {
      const { drawing, csv } = await uploadOf(c);
      const p = await previewSubscriberList(waitlistDeps, drawing.id, csv);
      return view(
        c,
        'Check the email-list file',
        `<section><p>File for ${e(drawing.code)}.</p>${table(
          ['What', 'Count'],
          [
            ['Rows', e(p.rows)],
            ['On the list at the end of the drawing', e(p.onList)],
            ['Unsubscribed before the end', e(p.unsubscribedBeforeEnd)],
            ['Unsubscribed with no date', e(p.unsubscribedWithoutDate)],
            ['Other statuses', e(p.otherStatus)],
            ['Unreadable dates', e(p.unreadableDates)],
            ['Skipped rows', e(p.skipped)],
            ['Website sign-ups not yet in the email tool', e(p.pendingToolAdds)],
          ],
        )}
        <h2>Early Bird members missing from this file (${e(p.vipMissing.length)})</h2>
        ${table(
          ['Member', 'Email'],
          p.vipMissing.map((v) => [
            `<a href="/admin/members/${e(v.memberId)}">${e(v.memberId)}</a>`,
            e(v.email),
          ]),
          'None: every Early Bird member is on the list.',
        )}
        <p class="muted">Missing members keep the doubled entries they already earned (decision 4). Check their dates before you save.</p>
        <h2>Save it</h2><p>To save, choose the <strong>same file</strong> again. Only the file you just checked is accepted.</p>
        ${form(
          '/admin/waitlist/confirm',
          c.get('csrf'),
          `<input type="hidden" name="sweepstakes_id" value="${e(drawing.id)}"><input type="hidden" name="sha" value="${e(p.sha256)}"><label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>`,
          'Save this file',
          {
            multipart: true,
            confirm: 'Save this file? Early Bird results are worked out from it.',
          },
        )}</section>`,
      );
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect('/admin/waitlist', 303);
    }
  });

  app.post('/admin/waitlist/confirm', async (c) =>
    act(
      c,
      '/admin/waitlist',
      'The file is saved; Early Bird results are being worked out.',
      async () => {
        const { body, drawing, csv } = await uploadOf(c);
        const stored = await storeSubscriberList(waitlistDeps, {
          sweepstakesId: drawing.id,
          csvText: csv,
          uploadedBy: actor(c),
          previewSha256: str(body, 'sha'),
        });
        await deps.db.insert(adminAuditLog).values({
          actor: actor(c),
          action: 'waitlist.upload',
          targetType: 'subscriber_list_upload',
          targetId: stored.uploadId,
          after: { sweepstakes: drawing.code, rows: stored.stored, rearmed: stored.rearmed },
        });
      },
    ),
  );

  // Unsubscribes from the email tool (REQ-WL-5, REQ-ADMIN-5) --------------------
  const csvOf = async (c: C) => {
    const body = await formOf(c);
    const file = body.file;
    if (!(file instanceof File) || !file.size)
      throw new AdminActionError('Choose the CSV file first');
    return { body, csv: await file.text() };
  };

  app.post('/admin/waitlist/unsubscribes/preview', async (c) => {
    try {
      const { csv } = await csvOf(c);
      const p = await previewUnsubscribes(waitlistDeps, csv);
      return view(
        c,
        'Check the unsubscribe file',
        `<section>${table(
          ['What', 'Count'],
          [
            ['Rows', e(p.rows)],
            ['Unsubscribed, with a date', e(p.unsubscribedWithDate)],
            ['…of them on our waitlist (will be recorded)', e(p.onOurWaitlist)],
            ['Unsubscribed without a date (skipped)', e(p.undated)],
            ['Dated in the future (skipped)', e(p.future)],
            ['Skipped rows', e(p.skipped)],
          ],
        )}
        <h2>Save it</h2><p>To save, choose the <strong>same file</strong> again. Only the file you just checked is accepted.</p>
        ${form(
          '/admin/waitlist/unsubscribes/confirm',
          c.get('csrf'),
          `<input type="hidden" name="sha" value="${e(p.sha256)}"><label>CSV file<input type="file" name="file" accept=".csv,text/csv" required></label>`,
          'Record these unsubscribes',
          {
            multipart: true,
            confirm: 'Record these unsubscribes? Early Bird results are worked out again.',
          },
        )}</section>`,
      );
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect('/admin/waitlist', 303);
    }
  });

  app.post('/admin/waitlist/unsubscribes/confirm', async (c) => {
    let done = 'Unsubscribes recorded.';
    return act(
      c,
      '/admin/waitlist',
      () => done,
      async () => {
        const { body, csv } = await csvOf(c);
        // On record before anything is written: a run stopped half-way still shows (L3).
        const audit = (action: string, after: Record<string, unknown>) =>
          deps.db
            .insert(adminAuditLog)
            .values({ actor: actor(c), action, targetType: 'waitlist', targetId: null, after });
        const r = await importUnsubscribes(
          waitlistDeps,
          csv,
          actor(c),
          str(body, 'sha'),
          async (plan) => {
            await audit('waitlist.unsubscribes_import', plan);
          },
        );
        await audit('waitlist.unsubscribes_import.done', r);
        done = `${r.recorded} unsubscribe(s) recorded; ${r.unchanged} already known, ${r.unknown} not on our waitlist, ${r.undated} without a date and ${r.future} dated in the future (skipped).`;
      },
    );
  });

  // Payment checks -------------------------------------------------------------
  app.get('/admin/payments', async (c) => {
    const { runs, doubleCharges, memberOfTrans, recentAlerts } = await paymentChecks(deps.db);
    const csrf = c.get('csrf');
    type Finding = { kind: string; severity: string; transId?: string | null; detail?: string };
    const memberLink = (f: Finding) =>
      f.transId && memberOfTrans.has(f.transId)
        ? `<a href="/admin/members/${e(memberOfTrans.get(f.transId))}">member</a>`
        : '';
    // REQ-ADMIN-7: what the check corrected by itself, one line each, not only a count.
    const fixedRows = runs.flatMap((r) =>
      (r.findings as Finding[])
        .filter((f) => f.severity === 'fixed')
        .map((f) => [
          e(ct(r.startedAt)),
          e(f.kind.replaceAll('_', ' ')),
          e(f.transId),
          e(f.detail?.replaceAll('_', ' ')),
          memberLink(f),
        ]),
    );
    const rows = runs.flatMap((r) =>
      (r.findings as Finding[])
        .filter((f) => f.severity === 'alert')
        .map((f) => [
          e(ct(r.startedAt)),
          e(f.kind.replaceAll('_', ' ')),
          e(f.transId),
          e(f.detail),
          memberLink(f),
          f.kind === 'settlement_error' && f.transId
            ? form(
                '/admin/payments/not-settled',
                csrf,
                `<input type="hidden" name="trans_id" value="${e(f.transId)}">`,
                'Confirm not settled',
                {
                  confirm:
                    'Confirmed in Authorize.Net that this charge did not settle? It is treated like a void.',
                  danger: true,
                },
              )
            : '',
        ]),
    );
    return view(
      c,
      'Payment checks',
      `<section><h2>Daily checks (last ${e(runs.length)})</h2>${table(
        ['Ran', 'Alerts', 'Fixed', 'Compared', 'Problem'],
        runs.map((r) => {
          const s = r.summary as { alerts?: number; fixed?: number; compared?: number };
          return [
            e(ct(r.startedAt)),
            e(s.alerts ?? 0),
            e(s.fixed ?? 0),
            e(s.compared ?? 0),
            r.error ? 'could not read Authorize.Net' : '',
          ];
        }),
        'No payment check has run yet.',
      )}</section>
      <section><h2>Alerts</h2>${table(['When', 'What', 'Transaction', 'Detail', 'Member', ''], rows, 'No alerts.')}<p class="muted">What each alert means and what to do: the operations guide.</p></section>
      <section><h2>Fixed automatically</h2>${table(['When', 'What', 'Transaction', 'Detail', 'Member'], fixedRows, 'Nothing needed fixing.')}<p class="muted">The check corrected these by itself (for example a cancelled payment we were never told about). Nothing to do; listed for your records.</p></section>
      <section><h2>Recent system alerts</h2>${table(
        ['Last seen', 'Alert', 'Times', 'Latest details', 'Emailed'],
        recentAlerts.map((a) => [
          e(ct(a.last)),
          e(a.message),
          a.count === 1 ? '1' : `${e(a.count)} (since ${e(ct(a.first))})`,
          a.latest && typeof a.latest === 'object' && Object.keys(a.latest).length
            ? `<code>${e(JSON.stringify(a.latest).slice(0, 300))}</code>`
            : '',
          a.emailed ? 'yes' : '',
        ]),
        'No alerts in the last 7 days.',
      )}<p class="muted">Everything the system flagged for a person in the last 7 days, one line per kind, latest first. New ones are also emailed, at most once an hour.</p></section>
      <section><h2>Checkouts charged twice</h2>${table(
        ['Checkout', 'Member', 'When'],
        doubleCharges.map((d) => [
          e(d.id),
          d.memberId ? `<a href="/admin/members/${e(d.memberId)}">open</a>` : '',
          e(ct(d.updatedAt)),
        ]),
        'None.',
      )}<p class="muted">Refund one of the two charges in Authorize.Net.</p></section>`,
    );
  });

  app.post('/admin/payments/not-settled', async (c) => {
    const transId = str(await formOf(c), 'trans_id');
    return act(c, '/admin/payments', 'Recorded as not settled.', () =>
      adminConfirmNotSettled(actionDeps, actor(c), transId),
    );
  });

  // NSC export -------------------------------------------------------------------
  const exportDeps = () => ({
    ...ledgerDepsFrom(deps),
    fieldKeys: deps.config.FIELD_ENCRYPTION_KEYS,
  });

  app.get('/admin/export', async (c) => {
    const now = deps.clock.now();
    const drawings = await deps.db.select().from(sweepstakes).orderBy(sweepstakes.periodStartAt);
    const csrf = c.get('csrf');
    const parts: string[] = [];
    for (const s of drawings) {
      const notBefore = await exportNotBefore(deps.db, s.id);
      const history = await listExports(deps.db, s.id);
      const password = phonePassword();
      const ready = now >= notBefore;
      parts.push(`<section><h2>${e(s.name)}</h2>
        <p class="muted">The file can be made from ${e(ct(notBefore))} (after the last payment fixes).</p>
        ${
          ready
            ? `<p>Password for this file (write it down; read it to NSC by phone, never send it by email):</p>
               <p class="secret">${e(forReading(password))}</p>
               <p class="muted">Type it without the spaces. It is not stored anywhere: a new one is shown each time this page opens.</p>
               ${form(
                 `/admin/export/${s.id}`,
                 csrf,
                 `<input type="hidden" name="password" value="${e(password)}">`,
                 'Make and download the NSC file (encrypted ZIP)',
                 {
                   confirm:
                     'Make the NSC file? From now on, the entries of this drawing no longer change.',
                 },
               )}
               ${form(`/admin/export/${s.id}/report`, csrf, `<input type="hidden" name="password" value="${e(password)}">`, 'Download the internal report (everyone, with or without entries; same password)')}`
            : '<p>Not yet.</p>'
        }
        ${table(
          ['Made', 'By', 'Rows', 'File fingerprint (SHA-256)'],
          history.map((h) => [
            e(ct(h.createdAt)),
            e(h.createdBy),
            e(h.rowCount),
            `<code>${e(h.sha256.slice(0, 16))}…</code>`,
          ]),
          'No file made yet.',
        )}
      </section>`);
    }
    return view(c, 'NSC export', parts.join(''));
  });

  /** The page's password and the drawing id, or a refusal sent back to the export page. */
  const exportRequest = async (c: C) => {
    const password = str(await formOf(c), 'password');
    if (!/^[A-HJKMNP-Z2-9]{20}$/.test(password)) {
      throw new AdminActionError('Open the export page again to get a password.');
    }
    if (!isUuid(c.req.param('id') ?? '')) throw new AdminActionError('Unknown drawing');
    return password;
  };

  app.post('/admin/export/:id', async (c) => {
    try {
      const password = await exportRequest(c);
      const file = await createNscExport(exportDeps(), c.req.param('id'), actor(c));
      const day = ctDate(deps.clock.now());
      const name = `voyage-nsc-${file.sweepstakesCode}-${day}`;
      const zip = await encryptedZip(`${name}.csv`, file.csv, password);
      return c.body(Buffer.from(zip), 200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${name}.zip"`,
      });
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect('/admin/export', 303);
    }
  });

  app.post('/admin/export/:id/report', async (c) => {
    try {
      const password = await exportRequest(c);
      const file = await createNscExport(exportDeps(), c.req.param('id'), actor(c), {
        record: false,
      });
      await deps.db.insert(adminAuditLog).values({
        actor: actor(c),
        action: 'export.report',
        targetType: 'sweepstakes',
        targetId: c.req.param('id'),
        after: { rows: file.reportCsv.split('\r\n').length - 2 },
      });
      const name = `voyage-internal-report-${file.sweepstakesCode}`;
      const zip = await encryptedZip(`${name}.csv`, file.reportCsv, password);
      return c.body(Buffer.from(zip), 200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${name}.zip"`,
      });
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
      return c.redirect('/admin/export', 303);
    }
  });

  // Settings ---------------------------------------------------------------------
  app.get('/admin/settings', async (c) => {
    const { drawing, all } = await drawingOf(c);
    const v = await settingsView(deps.db, drawing);
    const retention = await retentionYears(deps.db);
    const salesOn = await salesAfterClose(deps.db);
    const dueTonight = retention.valid
      ? await retentionDueCount(deps.db, deps.clock.now(), retention.years)
      : 0;
    const picker = drawingPicker('/admin/settings', drawing, all);
    const csrf = c.get('csrf');
    const content = (
      key: keyof typeof CONTENT_SCHEMAS,
      title: string,
      fields: [string, string, string?][],
    ) => {
      const value = (v.content.find((x) => x.key === key)?.value ?? {}) as Record<string, unknown>;
      return `<div class="card"><h2>${e(title)}</h2>${form(
        `/admin/settings/content/${key}`,
        csrf,
        fields
          .map(([name, label, hint]) =>
            name === 'text'
              ? `<label>${e(label)}<textarea name="text" maxlength="600">${e(value.text)}</textarea></label>`
              : field(label, name, {
                  value: asText(value[name]),
                  hint,
                }),
          )
          .join(''),
        'Save',
      )}</div>`;
    };
    const drawings = v.drawings.map((s) => [
      `${e(s.code)}<br><span class="muted">${e(s.name)}</span>`,
      `${e(ct(s.periodStartAt))} – ${e(ct(s.periodEndAt))}`,
      `${e(ct(s.enrollmentStartAt))} – ${e(ct(s.enrollmentEndAt))}`,
      form(
        `/admin/settings/drawing/${s.id}`,
        csrf,
        field('Early end (first day it is over; empty = none)', 'early_end', {
          type: 'date',
          value: s.effectiveEndAt ? ctDate(s.effectiveEndAt) : '',
        }) + field('Draw date', 'draw_date', { type: 'date', value: s.drawDate, required: true }),
        'Save dates',
        { confirm: 'Change these dates? Everyone’s entries are worked out again.' },
      ),
    ]);
    return view(
      c,
      'Settings',
      `<h2>Dashboard cards</h2>
      ${content('prize', 'Prize card', [
        ['headline', 'Title'],
        ['text', 'Text'],
        ['trip_url', 'Link', 'https://… or /official-rules'],
      ])}
      ${content('partner', 'Partner card', [
        ['name', 'Partner name'],
        ['impact_report_url', 'Impact report link', 'https://…'],
      ])}
      ${content('impact_formula', 'Personal impact', [
        ['unit', 'Unit (e.g. trees planted)'],
        ['cents_per_unit', 'Cents of contributions per unit', 'whole number'],
      ])}
      <h2>Prices</h2><p class="muted">New prices apply to new memberships and plan changes. Existing members keep the price they joined at. The Official Rules' prices must match.</p>
      ${v.tiers
        .map(
          (t) =>
            `<div class="card">${form(
              `/admin/settings/prices/${t.code}`,
              csrf,
              `<strong>${e(t.name)}</strong>${field('Monthly price (USD)', 'monthly', { value: (t.monthlyPriceCents / 100).toFixed(2) })}${field('Annual price (USD)', 'annual', { value: (t.annualPriceCents / 100).toFixed(2) })}`,
              'Save prices',
              { confirm: 'Change these prices for new members?' },
            )}</div>`,
        )
        .join('')}
      <h2>Drawings</h2>${table(['Drawing', 'Period', 'Paid enrollment', 'Dates'], drawings)}
      <div class="card"><h2>Add the next drawing</h2>${form(
        '/admin/settings/drawing-new',
        csrf,
        [
          field('Code (e.g. q3-2027)', 'code', { required: true }),
          field('Name', 'name', { required: true }),
          field('Period starts (first day)', 'period_start', { type: 'date', required: true }),
          field('Period ends (last day)', 'period_last', { type: 'date', required: true }),
          field('Email (Early Bird) window starts', 'email_start', {
            type: 'date',
            required: true,
          }),
          field('Email window ends (last day)', 'email_last', { type: 'date', required: true }),
          field('Paid enrollment starts', 'enroll_start', { type: 'date', required: true }),
          field('Paid enrollment ends (last day)', 'enroll_last', { type: 'date', required: true }),
          field('Draw date', 'draw_date', { type: 'date', required: true }),
          field('Entries cap per person', 'cap', { value: '350', required: true }),
          field('Official Rules version', 'rules_version', { required: true }),
        ].join(''),
        'Add the drawing',
        { confirm: 'Add this drawing? Its rule settings are copied from the latest one.' },
      )}</div>
      <h2>Privacy</h2><div class="card">${form(
        '/admin/settings/retention',
        csrf,
        `<p>After a deletion request, a member's payments, entries and membership history stay without their name for this many years, then they are removed automatically (decision 6).${
          retention.valid
            ? ` With this value, tonight’s clean-up removes the kept records of ${e(dueTonight)} deleted ${dueTonight === 1 ? 'member' : 'members'}.`
            : ' <strong>The stored value is invalid: nothing is removed until it is saved again.</strong>'
        }</p>${field('Years kept after a deletion (1 to 10)', 'years', {
          type: 'number',
          value: String(retention.years),
          required: true,
        })}`,
        'Save',
        {
          confirm:
            'Change how long records are kept after a deletion? A lower value removes older records for good in tonight’s clean-up.',
        },
      )}</div>
      <h2>Sales between drawings</h2><div class="card">${form(
        '/admin/settings/sales',
        csrf,
        `<p>After a drawing ends, memberships can still be bought. They earn <strong>no entries</strong> in the drawing that has ended, and the checkout asks every buyer to tick a box confirming that. In the next drawing (once added under Settings → Add the next drawing), a monthly membership earns for each paid month that starts inside that drawing's paid enrollment period; an annual plan bought between drawings earns none in it, because its year started before. Turn this off to stop new memberships between drawings; renewals of existing members go on either way.</p><label>Keep selling after a drawing ends<select name="enabled"><option value="on"${salesOn ? ' selected' : ''}>On (default)</option><option value="off"${salesOn ? '' : ' selected'}>Off</option></select></label>`,
        'Save',
      )}</div>
      <h2>Rule settings of ${e(v.current.code)}</h2>${picker}<p class="muted">Each value is JSON: text in "quotes", true/false, or a number. A change is checked against the allowed values and everyone's entries are worked out again.</p>
      ${table(
        ['Setting', 'Value', 'Question'],
        v.settings.map((s) => [
          `<code>${e(s.key)}</code>`,
          form(
            '/admin/settings/setting',
            csrf,
            `<input type="hidden" name="sweepstakes_id" value="${e(v.current.id)}"><input type="hidden" name="key" value="${e(s.key)}"><input name="json" value="${e(JSON.stringify(s.value))}" aria-label="${e(s.key)}">`,
            'Save',
            { confirm: `Change ${s.key}? Everyone's entries are worked out again.` },
          ),
          e(s.question),
        ]),
      )}`,
    );
  });

  app.post('/admin/settings/content/:key', async (c) => {
    const body = await formOf(c);
    const values = Object.fromEntries(
      Object.entries(body).filter(([k, v]) => k !== '_csrf' && typeof v === 'string'),
    );
    return act(c, '/admin/settings', 'Saved. The dashboard shows it now.', () =>
      adminUpdateContent(actionDeps, actor(c), c.req.param('key'), values),
    );
  });

  app.post('/admin/settings/sales', async (c) => {
    const body = await formOf(c);
    let done = 'Saved.';
    return act(
      c,
      '/admin/settings',
      () => done,
      async () => {
        const { enabled } = await adminUpdateSalesAfterClose(
          { db: deps.db, clock: deps.clock },
          actor(c),
          { enabled: str(body, 'enabled') },
        );
        done = enabled
          ? 'Saved: memberships can be bought between drawings (no entries until the next drawing).'
          : 'Saved: no new memberships between drawings.';
      },
    );
  });

  app.post('/admin/settings/retention', async (c) => {
    const body = await formOf(c);
    try {
      const { years, dueTonight } = await adminUpdateRetention(
        { db: deps.db, clock: deps.clock },
        actor(c),
        { years: str(body, 'years') },
      );
      // Said right away, while a lower value can still be changed back before the night (M2).
      setFlash(
        c,
        'ok',
        `Saved: ${years} ${years === 1 ? 'year' : 'years'}. ` +
          (dueTonight === 0
            ? 'Tonight’s clean-up removes no one.'
            : `Tonight’s clean-up will remove the kept records of ${dueTonight} deleted ${
                dueTonight === 1 ? 'member' : 'members'
              } for good. Change it back before tonight if that is not intended.`),
      );
    } catch (error) {
      const text = refusalText(error);
      if (!text) throw error;
      setFlash(c, 'error', text);
    }
    return c.redirect('/admin/settings', 303);
  });

  const toCents = (text: string) => {
    const m = /^\s*\$?(\d{1,5})(?:\.(\d{1,2}))?\s*$/.exec(text);
    return m ? Number(m[1]) * 100 + Number((m[2] ?? '0').padEnd(2, '0')) : NaN;
  };

  app.post('/admin/settings/prices/:code', async (c) => {
    const body = await formOf(c);
    return act(c, '/admin/settings', 'Prices saved.', () =>
      adminUpdatePrices(actionDeps, actor(c), {
        code: c.req.param('code'),
        monthlyCents: toCents(str(body, 'monthly')),
        annualCents: toCents(str(body, 'annual')),
      }),
    );
  });

  app.post('/admin/settings/setting', async (c) => {
    const body = await formOf(c);
    return act(c, '/admin/settings', 'Setting saved; entries are being worked out again.', () =>
      adminUpdateSetting(actionDeps, actor(c), {
        sweepstakesId: str(body, 'sweepstakes_id'),
        key: str(body, 'key'),
        json: str(body, 'json'),
      }),
    );
  });

  app.post('/admin/settings/drawing/:id', async (c) => {
    const body = await formOf(c);
    return act(c, '/admin/settings', 'Dates saved; entries are being worked out again.', () =>
      adminUpdateDrawing(actionDeps, actor(c), {
        sweepstakesId: c.req.param('id'),
        earlyEndDate: str(body, 'early_end') || null,
        drawDate: str(body, 'draw_date'),
      }),
    );
  });

  app.post('/admin/settings/drawing-new', async (c) => {
    const b = await formOf(c);
    return act(
      c,
      '/admin/settings',
      'The drawing is added with a copy of the rule settings.',
      async () => {
        const day = (name: string) => {
          const v = str(b, name);
          if (!isValidDate(v))
            throw new AdminActionError(`${name.replaceAll('_', ' ')}: not a date`);
          return v;
        };
        const start = (name: string) => ctToInstant(day(name));
        const after = (name: string) => ctToInstant(addDays(day(name), 1));
        const cap = Number(str(b, 'cap'));
        await createSweepstakes(
          deps.db,
          {
            code: str(b, 'code').trim(),
            name: str(b, 'name'),
            periodStartAt: start('period_start'),
            periodEndAt: after('period_last'),
            emailPeriodStartAt: start('email_start'),
            emailPeriodEndAt: after('email_last'),
            enrollmentStartAt: start('enroll_start'),
            enrollmentEndAt: after('enroll_last'),
            perPersonCap: cap,
            drawDate: day('draw_date'),
            rulesVersion: str(b, 'rules_version').trim(),
          },
          actor(c),
          deps.clock.now(),
        );
      },
    );
  });

  // Audit log --------------------------------------------------------------------
  app.get('/admin/audit', async (c) => {
    const names = await adminNames(deps.db);
    const rows = await auditEntries(deps.db);
    const show = (v: unknown) =>
      v === null || v === undefined ? '' : `<code>${e(JSON.stringify(v))}</code>`;
    return view(
      c,
      'Audit log',
      table(
        ['When', 'Who', 'Action', 'About', 'Before', 'After'],
        rows.map((r) => [
          e(ct(r.at)),
          e(names.get(r.actor) ?? r.actor),
          e(r.action),
          `${e(r.targetType)} ${r.targetType === 'member' ? `<a href="/admin/members/${e(r.targetId)}">${e(r.targetId)}</a>` : e(r.targetId)}`,
          show(r.before),
          show(r.after),
        ]),
        'Nothing recorded yet.',
      ),
    );
  });

  app.onError((err, c) => {
    log.error('Admin page error', { error: err, method: c.req.method, path: c.req.path });
    return c.text('Something went wrong. Nothing was changed unless the page said so.', 500);
  });

  return app;
}
