import { Hono } from 'hono';
import type { AppDeps } from '../app';
import { createSession } from '../domain/auth';
import { checkoutBody, IDEMPOTENCY_KEY } from '../domain/checkout/input';
import { runCheckout } from '../domain/checkout/service';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit';
import { clientIp, readJson, setSessionCookie, type AppEnv } from '../http';
import { ApiError } from '../lib/errors';

/**
 * POST /v1/checkout (04 §6). The form sends an `Idempotency-Key` created when it loads.
 * Same key = same purchase: repeats never charge twice (T26). After a final error
 * (declined, validation…) the form makes a new key; after PAYMENT_UNCONFIRMED or
 * CHECKOUT_IN_PROGRESS it retries with the SAME key.
 */
export function checkoutRoutes(deps: AppDeps): Hono<AppEnv> {
  const { db, clock, config, gateway } = deps;
  const routes = new Hono<AppEnv>();

  routes.post('/checkout', async (c) => {
    c.header('Cache-Control', 'no-store');
    const idempotencyKey = c.req.header('Idempotency-Key') ?? '';
    if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw new ApiError(
        400,
        'VALIDATION',
        'Idempotency-Key header is required (a UUID created when the form loads).',
        'Idempotency-Key',
      );
    }
    const input = await readJson(c, checkoutBody);
    const ip = clientIp(c);
    await enforce(
      db,
      rateLimitKey(config.LOOKUP_HMAC_KEY, 'checkout-ip', ip),
      RATE_LIMITS.checkoutPerIp,
      clock.now(),
    );

    const userAgent = c.req.header('User-Agent');
    const { memberId, body } = await runCheckout({ db, clock, config, gateway }, input, {
      idempotencyKey,
      ip,
      userAgent,
    });

    // The member is logged in right away (REQ-AUTH-1); the email is verified separately (D24).
    const session = await createSession(db, memberId, userAgent, clock.now());
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json(body, body.status === 'active' ? 201 : 202);
  });

  return routes;
}
