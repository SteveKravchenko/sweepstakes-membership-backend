import { createHash, timingSafeEqual } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { sitePage, type AppConfig } from '../config/env.js';
import type { AppDeps } from '../create-app.js';
import { outbox } from '../db/schema.js';
import { checkoutKitHtml } from '../dev/checkout-kit.js';
import { createDemoMember } from '../dev/demo-member.js';
import { mailboxHtml } from '../dev/mailbox.js';
import { inspectMember, makeRenewalDue, previewEntries, rehearseNscExport } from '../dev/tools.js';
import { reconcile } from '../domain/billing/reconcile.js';
import { runBilling, loadBillingPolicy } from '../domain/billing/renewals.js';
import { queueRenewalReminders } from '../domain/email/worker.js';
import { processEntryJobs } from '../domain/entries/ledger.js';
import { hit, overLimit, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import { clientIp, csrfGuard, readJson } from '../http/index.js';
import { StagingMailbox } from '../integrations/mail/index.js';
import { ApiError } from '../lib/errors.js';
import { ctToInstant, isValidDate } from '../lib/time.js';
import { eventDepsFrom, ledgerDepsFrom } from './deps.js';

export type TestPagesMode = 'development' | 'staging';

/**
 * Where the sandbox test pages exist. Never with production Authorize.Net, never in production:
 * - development: local only, no login (the kit; emails go to .data/dev-mail);
 * - staging: only when STAGING_ACCESS_PASSWORD is set, behind that login, with the test mailbox.
 */
export function testPagesMode(config: AppConfig): TestPagesMode | null {
  if (config.ANET_ENV !== 'sandbox') return null;
  if (config.APP_ENV === 'development') return 'development';
  if (config.APP_ENV === 'staging' && config.STAGING_ACCESS_PASSWORD) return 'staging';
  return null;
}

/** User name for the staging login (the password is STAGING_ACCESS_PASSWORD). */
export const STAGING_USER = 'staging';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * HTTP Basic login for the staging test pages. Constant-time comparison; wrong passwords are
 * counted per IP and, past the limit, even the right one is refused until the window ends.
 */
function stagingLogin(deps: AppDeps, password: string): MiddlewareHandler {
  const expected = digest(`${STAGING_USER}:${password}`);
  const rule = RATE_LIMITS.stagingLoginFailuresPerIp;
  return async (c, next) => {
    const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(c.req.header('Authorization') ?? '');
    if (match) {
      const now = deps.clock.now();
      const key = rateLimitKey(deps.config.LOOKUP_HMAC_KEY, 'staging-login-ip', clientIp(c));
      if (await overLimit(deps.db, key, rule, now)) {
        throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please wait a few minutes.');
      }
      const given = Buffer.from(match[1]!, 'base64').toString('utf8');
      if (timingSafeEqual(digest(given), expected)) {
        await next();
        return;
      }
      await hit(deps.db, key, rule, now);
    }
    c.header('WWW-Authenticate', 'Basic realm="Voyage for Good staging", charset="UTF-8"');
    return c.text('Login required: Voyage for Good staging test pages.', 401);
  };
}

/** No caching, no indexing, no referrer (links carry tokens), no framing. */
const pageHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Robots-Tag', 'noindex');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  if (!c.res.headers.has('Content-Security-Policy')) {
    c.header('Content-Security-Policy', "frame-ancestors 'none'");
  }
};

/**
 * The sandbox test pages. Middleware is registered on exact paths only: this app is mounted at
 * "/", so a "*" pattern here would also run on the /v1 API.
 */
export function devRoutes(deps: AppDeps, mode: TestPagesMode): Hono {
  const routes = new Hono();
  routes.use('/dev/*', pageHeaders);
  routes.use('/reset-password', pageHeaders);
  if (mode === 'staging') {
    routes.use('/dev/*', stagingLogin(deps, deps.config.STAGING_ACCESS_PASSWORD!));
  }

  routes.get('/dev/checkout-kit', (c) => c.html(checkoutKitHtml(mode)));

  // Test tools (M2.7). The browser sends the staging login with every request, so the actions
  // also need the site's Origin and the client header (no cross-site form can trigger them).
  routes.use('/dev/tools/*', csrfGuard(deps.config.ALLOWED_ORIGINS, /(?!)/));
  const emailQuery = (value: string | undefined): string => {
    if (!value || value.length > 254)
      throw new ApiError(400, 'VALIDATION', 'email is required', 'email');
    return value;
  };

  routes.get('/dev/tools/inspect', async (c) =>
    c.json(await inspectMember(deps, emailQuery(c.req.query('email')))),
  );

  routes.get('/dev/tools/entries-preview', async (c) => {
    const asOf = c.req.query('asOf') ?? '';
    if (!isValidDate(asOf))
      throw new ApiError(400, 'VALIDATION', 'asOf must be YYYY-MM-DD', 'asOf');
    // Noon Central Time on that day.
    const at = ctToInstant(asOf, '12:00:00');
    return c.json(await previewEntries(ledgerDepsFrom(deps), emailQuery(c.req.query('email')), at));
  });

  // M4.5 rehearsal: the NSC file (or ?report=1 the internal report) as of a date, in memory.
  // Staging test data only; nothing is recorded or frozen.
  routes.get('/dev/tools/export-rehearsal', async (c) => {
    const asOf = c.req.query('asOf') ?? '';
    if (!isValidDate(asOf))
      throw new ApiError(400, 'VALIDATION', 'asOf must be YYYY-MM-DD', 'asOf');
    const out = await rehearseNscExport(
      { ...ledgerDepsFrom(deps), fieldKeys: deps.config.FIELD_ENCRYPTION_KEYS },
      ctToInstant(asOf, '12:00:00'),
    );
    const report = c.req.query('report') === '1';
    c.header('Cache-Control', 'no-store');
    return c.body(report ? out.reportCsv : out.csv, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="rehearsal-${report ? 'report' : 'nsc'}-${out.sweepstakes}-${asOf}.csv"`,
    });
  });

  // inDays 5 = the renewal reminder is due now (M3 staging demo). The reminder promises a
  // charge, so like the real one it is only queued while renewal charges are on.
  const makeDueBody = z.object({
    email: z.string().min(3).max(254),
    inDays: z.number().int().min(0).max(31).default(0),
  });
  routes.post('/dev/tools/make-due', async (c) => {
    const { email, inDays } = await readJson(c, makeDueBody);
    const moved = await makeRenewalDue(deps, email, inDays);
    if (inDays === 0) return c.json(moved);
    if (!deps.config.BILLING_RUN_ENABLED) return c.json({ ...moved, reminder: 'off' });
    // Reminders go out 5 days before monthly charges and 30 days before annual ones (D69).
    const key = `email.renewal_reminder:${moved.membershipId}:${moved.nextBillingDate}`;
    const queued = async () =>
      (
        await deps.db
          .select({ id: outbox.id })
          .from(outbox)
          .where(eq(outbox.dedupeKey, key))
          .limit(1)
      ).length > 0;
    if (await queued()) return c.json({ ...moved, reminder: 'already_queued' });
    await queueRenewalReminders(deps.db, deps.clock.now());
    return c.json({ ...moved, reminder: (await queued()) ? 'queued' : 'not_in_window' });
  });

  // M3: a member with paid April–June 2027 months, so the member pages show real numbers.
  const demoBody = z.object({
    email: z.string().trim().max(254).pipe(z.email('must be a valid email address')),
    tier: z.string().min(1).max(40),
    period: z.enum(['monthly', 'annual']),
    vip: z.boolean().default(false),
    asOf: z.string().refine(isValidDate, 'must be YYYY-MM-DD'),
  });
  routes.post('/dev/tools/demo-member', async (c) => {
    const input = await readJson(c, demoBody);
    return c.json(await createDemoMember(deps, input), 201);
  });

  // The same runs as the cron routes, without handing out CRON_SECRET. The billing run charges
  // the sandbox, so it exists only with BILLING_RUN_ENABLED (as the cron).
  routes.post('/dev/tools/run-billing', async (c) => {
    if (!deps.config.BILLING_RUN_ENABLED) {
      throw new ApiError(
        409,
        'MEMBERSHIP_STATE',
        'Renewal charges are switched off here (BILLING_RUN_ENABLED).',
      );
    }
    const summary = await runBilling({
      db: deps.db,
      clock: deps.clock,
      gateway: deps.gateway,
      policy: await loadBillingPolicy(deps.db, deps.clock.now()),
    });
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 20_000 });
    return c.json({ summary, entries });
  });

  routes.post('/dev/tools/run-reconcile', async (c) => {
    if (!deps.config.PAYMENTS_ENABLED) {
      throw new ApiError(409, 'MEMBERSHIP_STATE', 'Payments are off: nothing to reconcile.');
    }
    const report = await reconcile(eventDepsFrom(deps));
    const entries = await processEntryJobs(ledgerDepsFrom(deps), { budgetMs: 15_000 });
    return c.json({ report, entries });
  });

  if (mode === 'staging') {
    const mailbox = new StagingMailbox(deps.db, deps.clock);
    const pageUrl = sitePage(deps.config, 'resetPassword');
    routes.get('/dev/mailbox', async (c) => {
      // No scripts on this page at all.
      c.header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      return c.html(mailboxHtml(await mailbox.recent(), pageUrl));
    });
  }

  // Stand-in for the website's /reset-password page (D40). The token is in the link's #fragment,
  // which the server never sees; the browser keeps it across this redirect and the kit reads
  // it. The real page is Kirill's Framer design (M3).
  routes.get('/reset-password', (c) => c.redirect('/dev/checkout-kit', 302));
  return routes;
}
