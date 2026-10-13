import { Hono } from 'hono';
import type { AppDeps } from '../create-app.js';
import { getCurrentSweepstakes, listActiveTiers } from '../db/queries/catalog.js';
import { isEnrollmentOpen } from '../domain/eligibility/index.js';
import { buildTierPlans, monthsInWindow } from '../domain/plans/index.js';

const ACCEPT_JS_URL = {
  sandbox: 'https://jstest.authorize.net/v1/Accept.js',
  production: 'https://js.authorize.net/v1/Accept.js',
} as const;

export const SUPPORT_EMAIL = 'support@voyageforgood.org';

/** Public, read-only endpoints for the Framer pages (04-architecture.md §5). */
export function publicRoutes({ db, clock, config }: AppDeps): Hono {
  const routes = new Hono();

  // REQ-PLAN-4: prices, entries, and the Plan Summary copy, all from the database.
  routes.get('/plans', async (c) => {
    const now = clock.now();
    const [tiers, current] = await Promise.all([
      listActiveTiers(db),
      getCurrentSweepstakes(db, now),
    ]);
    const months = monthsInWindow(current.enrollmentStartAt, current.enrollmentEndAt);
    c.header('Cache-Control', 'public, max-age=60');
    return c.json({
      currency: 'USD',
      sweepstakes: current.code,
      tiers: tiers.map((tier) => buildTierPlans(tier, months, current.perPersonCap)),
    });
  });

  // Dates, the enrollment flag, and the public Accept.js values. No secrets.
  routes.get('/config/public', async (c) => {
    const now = clock.now();
    const s = await getCurrentSweepstakes(db, now);
    c.header('Cache-Control', 'public, max-age=60');
    return c.json({
      sweepstakes: {
        code: s.code,
        name: s.name,
        timezone: s.timezone,
        periodStartAt: s.periodStartAt.toISOString(),
        periodEndAt: s.periodEndAt.toISOString(),
        emailPeriodStartAt: s.emailPeriodStartAt.toISOString(),
        emailPeriodEndAt: s.emailPeriodEndAt.toISOString(),
        enrollmentStartAt: s.enrollmentStartAt.toISOString(),
        enrollmentEndAt: s.enrollmentEndAt.toISOString(),
        effectiveEndAt: s.effectiveEndAt?.toISOString() ?? null,
        drawDate: s.drawDate,
        perPersonCap: s.perPersonCap,
      },
      enrollmentOpen: isEnrollmentOpen(s, now, config.ENROLLMENT_FORCE_OPEN),
      authorizeNet: {
        environment: config.ANET_ENV,
        apiLoginId: config.ANET_API_LOGIN_ID,
        clientKey: config.ANET_PUBLIC_CLIENT_KEY,
        acceptJsUrl: ACCEPT_JS_URL[config.ANET_ENV],
      },
      supportEmail: SUPPORT_EMAIL,
    });
  });

  return routes;
}
