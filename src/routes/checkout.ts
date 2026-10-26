import { Hono } from 'hono';
import type { AppDeps } from '../create-app.js';
import {
  CHECKOUT_SESSION_TTL_DAYS,
  createSession,
  findSessionMember,
  sendWelcomePasswordLink,
} from '../domain/auth/index.js';
import { checkoutBody, IDEMPOTENCY_KEY } from '../domain/checkout/input.js';
import { attemptExists, runCheckout } from '../domain/checkout/service.js';
import { processEntryJobs } from '../domain/entries/ledger.js';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import {
  clientIp,
  readJson,
  readSessionCookie,
  setSessionCookie,
  type AppEnv,
} from '../http/index.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { authDepsFrom } from './auth.js';
import { ledgerDepsFrom } from './deps.js';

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
    if (!config.PAYMENTS_ENABLED) {
      // The live server before the merchant account (D68): the waitlist runs, nobody can buy. The
      // hourly payments-off check ALERTs if enrollment opens like this (not per request).
      throw new ApiError(409, 'ENROLLMENT_CLOSED', 'Membership enrollment is not open right now.');
    }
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
    // A repeat of a purchase already under way ("press again to check") is never blocked by the
    // per-IP limit: it can't start a new purchase. Its own limit per key bounds the lookups.
    const repeat = await attemptExists(db, idempotencyKey);
    await enforce(
      db,
      repeat
        ? rateLimitKey(config.LOOKUP_HMAC_KEY, 'checkout-key', idempotencyKey)
        : rateLimitKey(config.LOOKUP_HMAC_KEY, 'checkout-ip', ip),
      repeat ? RATE_LIMITS.checkoutReplayPerKey : RATE_LIMITS.checkoutPerIp,
      clock.now(),
    );

    const userAgent = c.req.header('User-Agent');
    const session = await findSessionMember(db, readSessionCookie(c), clock.now());
    const { memberId, body } = await runCheckout({ db, clock, config, gateway }, input, {
      idempotencyKey,
      ip,
      userAgent,
      sessionMemberId: session?.memberId ?? null,
    });

    // A new account is logged in right away (REQ-AUTH-1), for a short time until the email is
    // proven: the emailed link sets the password and verifies it (D24, D40). A returning member
    // was already logged in to get here. A mail problem never fails a purchase.
    if (session?.memberId !== memberId) {
      const created = await createSession(db, memberId, userAgent, clock.now(), {
        ttlDays: CHECKOUT_SESSION_TTL_DAYS,
      });
      setSessionCookie(c, created.token, created.expiresAt);
    }
    // Provisional entries right away (M2.2): the checkout re-armed this member's entry job.
    // Never fails the purchase; the nightly pass catches up.
    await processEntryJobs(ledgerDepsFrom(deps), { memberId }).catch((error: unknown) =>
      log.error('Entry recompute after checkout failed', { memberId, error }),
    );
    if (body.status === 'active') {
      // Held payments get nothing until approved (D27).
      await sendWelcomePasswordLink(authDepsFrom(deps), memberId, clock.now()).catch(
        (error: unknown) => log.error('Set-password email failed', { memberId, error }),
      );
    }
    return c.json(body, body.status === 'active' ? 201 : 202);
  });

  return routes;
}
