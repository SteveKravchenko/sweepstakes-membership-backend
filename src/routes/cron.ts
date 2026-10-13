/**
 * Scheduled jobs (D28, D46). Vercel Cron calls them with `Authorization: Bearer <CRON_SECRET>`
 * (vercel.json). The billing route exists only with BILLING_RUN_ENABLED=true AND CRON_SECRET set:
 * off by default, so the M1 staging demo can never charge renewals. Locally a person can run one with
 * curl and the same header; it charges the Authorize.Net sandbox, so only with the user's OK.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { AppDeps } from '../create-app.js';
import { loadBillingPolicy, runBilling } from '../domain/billing/renewals.js';
import { ApiError } from '../lib/errors.js';

/** Constant-time comparison of the whole header (hashes make the lengths equal). */
function authorized(header: string | undefined, secret: string): boolean {
  const given = createHash('sha256')
    .update(header ?? '')
    .digest();
  const expected = createHash('sha256').update(`Bearer ${secret}`).digest();
  return timingSafeEqual(given, expected);
}

export function cronRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  app.get('/cron/billing', async (c) => {
    const secret = deps.config.CRON_SECRET;
    if (!deps.config.BILLING_RUN_ENABLED || !secret) {
      throw new ApiError(404, 'NOT_FOUND', 'Not found');
    }
    if (!authorized(c.req.header('authorization'), secret)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Not authorized');
    }
    const summary = await runBilling({
      db: deps.db,
      clock: deps.clock,
      gateway: deps.gateway,
      policy: await loadBillingPolicy(deps.db, deps.clock.now()),
    });
    return c.json({ ok: true, summary });
  });

  return app;
}
