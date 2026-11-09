/** HTTP helpers shared by the routes: request parsing, CSRF, client IP, the session cookie. */
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { z } from 'zod';
import { waitUntil } from '@vercel/functions';
import { ApiError } from '../lib/errors.js';

/** Typed context variables set by middleware. */
export type AppEnv = { Variables: { memberId: string } };

/** Parses a JSON body with a zod schema. Errors name the field, never echo the value. */
export async function readJson<T extends z.ZodType>(c: Context, schema: T): Promise<z.output<T>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiError(400, 'VALIDATION', 'The request body must be JSON.');
  }
  const result = schema.safeParse(body);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue?.path.join('.') || undefined;
    const message = issue ? `${field ?? 'body'} ${issue.message}` : 'Invalid request.';
    throw new ApiError(400, 'VALIDATION', message, field);
  }
  return result.data;
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CLIENT_HEADER = 'X-VFG-Client';
export const CLIENT_HEADER_VALUE = 'framer';

/**
 * CSRF defense for state-changing requests (REQ-AUTH-3, 04 §9): the Origin must be on the
 * allow-list AND the custom header must be present. The custom header forces a CORS
 * preflight, which only allow-listed origins pass. Webhooks and cron (`exempt`) use
 * signatures/secrets instead.
 */
export function csrfGuard(
  allowedOrigins: readonly string[],
  exempt: RegExp = /^\/v1\/(webhooks|cron)\//,
): MiddlewareHandler {
  return async (c, next) => {
    if (!SAFE_METHODS.has(c.req.method) && !exempt.test(c.req.path)) {
      const origin = c.req.header('Origin');
      if (
        !origin ||
        !allowedOrigins.includes(origin) ||
        c.req.header(CLIENT_HEADER) !== CLIENT_HEADER_VALUE
      ) {
        throw new ApiError(403, 'FORBIDDEN', 'This request is not allowed.');
      }
    }
    await next();
  };
}

/**
 * The client's IP. Vercel overwrites x-real-ip / x-forwarded-for with the real client
 * address, so they can be trusted there; locally they are only used for rate limits.
 */
export function clientIp(c: Context): string {
  return (
    c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  );
}

/** `__Host-vfg_session`: HttpOnly, Secure, SameSite=Lax, host-only, Path=/ (REQ-AUTH-2). */
export const SESSION_COOKIE = 'vfg_session';

export function setSessionCookie(c: Context, token: string, expiresAt: Date): void {
  setCookie(c, SESSION_COOKIE, token, {
    prefix: 'host',
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    expires: expiresAt,
  });
}

export function readSessionCookie(c: Context): string | undefined {
  return getCookie(c, SESSION_COOKIE, 'host');
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { prefix: 'host', path: '/', secure: true });
}

/**
 * Work whose duration must not show in the answer (M4.4: "forgot password" took Postmark's round
 * trip only for real members). On Vercel the answer goes first and the function stays alive
 * until the work ends (waitUntil); elsewhere (tests, local) it is awaited.
 */
export async function afterAnswer(onVercel: boolean, work: Promise<unknown>): Promise<void> {
  if (onVercel) {
    waitUntil(work);
    return;
  }
  await work;
}
