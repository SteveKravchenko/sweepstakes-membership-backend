import { Hono } from 'hono';
import { z } from 'zod';
import { sitePage } from '../config/env.js';
import type { AppDeps } from '../create-app.js';
import {
  createSession,
  loginWithPassword,
  passwordField,
  requestPasswordReset,
  resetPassword,
  revokeSession,
  type AuthDeps,
} from '../domain/auth/index.js';
import { contactFields, normalizeEmail } from '../domain/members/contact.js';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import {
  afterAnswer,
  clearSessionCookie,
  clientIp,
  readJson,
  readSessionCookie,
  setSessionCookie,
  type AppEnv,
} from '../http/index.js';
import { EmailSendError } from '../integrations/mail/index.js';
import { log } from '../lib/log.js';
import { DEFAULT_PASSWORD_COST, PASSWORD_MAX_LENGTH, TEST_PASSWORD_COST } from '../lib/password.js';

/** Login settings from the app config (D40). Tests hash with a fast cost. */
export function authDepsFrom({ db, mailer, config }: AppDeps): AuthDeps {
  return {
    db,
    mailer,
    sessionSecret: config.SESSION_SECRET,
    resetPageUrl: sitePage(config, 'resetPassword'),
    passwordCost: config.APP_ENV === 'test' ? TEST_PASSWORD_COST : DEFAULT_PASSWORD_COST,
  };
}

const loginBody = z.object({
  email: contactFields.email,
  password: z.string().min(1, 'is required').max(PASSWORD_MAX_LENGTH),
});
const forgotBody = z.object({ email: contactFields.email });
const resetBody = z.object({ token: z.string().trim().min(1).max(200), password: passwordField });

/**
 * Email + password login (D40):
 * POST /auth/login → cookie · POST /auth/password/forgot → reset link by email ·
 * POST /auth/password/reset (token from the link + new password) → cookie · POST /auth/logout.
 */
export function authRoutes(deps: AppDeps): Hono<AppEnv> {
  const { db, clock, config } = deps;
  const routes = new Hono<AppEnv>();
  const auth = authDepsFrom(deps);
  const key = (scope: string, value: string) => rateLimitKey(config.LOOKUP_HMAC_KEY, scope, value);

  routes.use('/auth/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  routes.post('/auth/login', async (c) => {
    const { email, password } = await readJson(c, loginBody);
    const now = clock.now();
    await enforce(db, key('login-ip', clientIp(c)), RATE_LIMITS.loginPerIp, now);
    await enforce(db, key('login-email', normalizeEmail(email)), RATE_LIMITS.loginPerEmail, now);
    const { memberId } = await loginWithPassword(auth, email, password);
    const session = await createSession(db, memberId, c.req.header('User-Agent'), now);
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json({ ok: true });
  });

  // Always 202 for a valid request: the response never says whether the email is a member.
  routes.post('/auth/password/forgot', async (c) => {
    const { email } = await readJson(c, forgotBody);
    const now = clock.now();
    await enforce(db, key('pw-email-ip', clientIp(c)), RATE_LIMITS.passwordEmailPerIp, now);
    await enforce(
      db,
      key('pw-email', normalizeEmail(email)),
      RATE_LIMITS.passwordEmailPerEmail,
      now,
    );
    // A failed email (Postmark down) must not change the answer: an error only for real members
    // would tell who is one. Its link was cancelled; the member can ask again (M3.2). Nor may the
    // time it takes: on Vercel the answer goes first (M4.4, D81).
    const work = requestPasswordReset(auth, email, now).catch((error: unknown) => {
      log.error('Password reset email not sent', {
        code: error instanceof EmailSendError ? error.code : 'error',
      });
    });
    await afterAnswer(Boolean(deps.config.VERCEL), work);
    return c.json({ ok: true }, 202);
  });

  routes.post('/auth/password/reset', async (c) => {
    const { token, password } = await readJson(c, resetBody);
    const now = clock.now();
    await enforce(db, key('pw-reset-ip', clientIp(c)), RATE_LIMITS.passwordResetPerIp, now);
    const { memberId } = await resetPassword(auth, token, password, now);
    const session = await createSession(db, memberId, c.req.header('User-Agent'), now);
    setSessionCookie(c, session.token, session.expiresAt);
    return c.json({ ok: true });
  });

  routes.post('/auth/logout', async (c) => {
    await revokeSession(db, readSessionCookie(c), clock.now());
    clearSessionCookie(c);
    return c.body(null, 204);
  });

  return routes;
}
