import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../app';
import {
  createSession,
  requestLoginCode,
  revokeSession,
  verifyLoginCode,
  type AuthDeps,
} from '../domain/auth';
import { contactFields, normalizeEmail } from '../domain/members/contact';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit';
import {
  clearSessionCookie,
  clientIp,
  readJson,
  readSessionCookie,
  setSessionCookie,
  type AppEnv,
} from '../http';

const loginBody = z.object({ email: contactFields.email });
const verifyBody = z.object({ email: contactFields.email, code: z.string().trim().max(10) });

/** Passwordless login (D32): POST /auth/login → email code → POST /auth/verify → cookie. */
export function authRoutes({ db, clock, config, mailer }: AppDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const auth: AuthDeps = { db, mailer, sessionSecret: config.SESSION_SECRET };
  const key = (scope: string, value: string) => rateLimitKey(config.LOOKUP_HMAC_KEY, scope, value);

  routes.use('/auth/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });

  // Always 202 for a valid request: the response never says whether the email is a member.
  routes.post('/auth/login', async (c) => {
    const { email } = await readJson(c, loginBody);
    const now = clock.now();
    await enforce(db, key('login-ip', clientIp(c)), RATE_LIMITS.loginPerIp, now);
    await enforce(db, key('login-email', normalizeEmail(email)), RATE_LIMITS.loginPerEmail, now);
    await requestLoginCode(auth, email, now);
    return c.json({ ok: true }, 202);
  });

  routes.post('/auth/verify', async (c) => {
    const { email, code } = await readJson(c, verifyBody);
    const now = clock.now();
    await enforce(db, key('verify-ip', clientIp(c)), RATE_LIMITS.verifyPerIp, now);
    await enforce(db, key('verify-email', normalizeEmail(email)), RATE_LIMITS.verifyPerEmail, now);
    const { memberId } = await verifyLoginCode(auth, email, code, now);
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
