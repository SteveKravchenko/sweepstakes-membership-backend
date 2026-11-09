import { eq } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';
import type { AppDeps } from '../create-app.js';
import { members } from '../db/schema.js';
import { enforce, rateLimitKey, type RateLimitRule } from '../domain/security/rate-limit.js';
import type { AppEnv } from '../http/index.js';
import { ApiError } from '../lib/errors.js';

/**
 * Member changes need a confirmed email (D42): setting the password from the emailed link
 * confirms it. Used after requireMember (it reads `memberId`).
 */
export function requireVerifiedEmail({ db }: Pick<AppDeps, 'db'>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const [member] = await db
      .select({ verifiedAt: members.emailVerifiedAt })
      .from(members)
      .where(eq(members.id, c.get('memberId')));
    if (!member?.verifiedAt) {
      throw new ApiError(
        403,
        'EMAIL_NOT_VERIFIED',
        'Please confirm your email first: use the link we sent you.',
      );
    }
    await next();
  };
}

/** A per-member rate limit (the key is an HMAC of the member id). */
export function perMemberLimit(
  { db, clock, config }: Pick<AppDeps, 'db' | 'clock' | 'config'>,
  scope: string,
  rule: RateLimitRule,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await enforce(
      db,
      rateLimitKey(config.LOOKUP_HMAC_KEY, scope, c.get('memberId')),
      rule,
      clock.now(),
    );
    await next();
  };
}
