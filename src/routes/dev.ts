import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import type { AppConfig } from '../config/env.js';
import type { AppDeps } from '../create-app.js';
import { checkoutKitHtml } from '../dev/checkout-kit.js';
import { mailboxHtml } from '../dev/mailbox.js';
import { hit, overLimit, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import { clientIp } from '../http/index.js';
import { StagingMailbox } from '../integrations/mail/index.js';
import { ApiError } from '../lib/errors.js';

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

  if (mode === 'staging') {
    const mailbox = new StagingMailbox(deps.db, deps.clock);
    const siteUrl = deps.config.SITE_URL ?? deps.config.ALLOWED_ORIGINS[0]!;
    routes.get('/dev/mailbox', async (c) => {
      // No scripts on this page at all.
      c.header(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      return c.html(mailboxHtml(await mailbox.recent(), siteUrl));
    });
  }

  // Stand-in for the website's /reset-password page (D40). The token is in the link's #fragment,
  // which the server never sees; the browser keeps it across this redirect and the kit reads
  // it. The real page is Kirill's Framer design (M3).
  routes.get('/reset-password', (c) => c.redirect('/dev/checkout-kit', 302));
  return routes;
}
