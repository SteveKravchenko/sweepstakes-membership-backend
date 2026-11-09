/**
 * Fixed-window rate limits stored in Postgres (REQ-SEC-8). No new external service (04 §11).
 * Keys never contain raw PII: callers pass an HMAC of the email or IP (see `rateLimitKey`).
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { lookupHmac } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';

export interface RateLimitRule {
  /** Max requests per window. */
  limit: number;
  windowSeconds: number;
}

export const RATE_LIMITS = {
  /** Password login attempts (D40). */
  loginPerEmail: { limit: 10, windowSeconds: 15 * 60 },
  loginPerIp: { limit: 30, windowSeconds: 15 * 60 },
  /** "Forgot password" emails. */
  passwordEmailPerEmail: { limit: 5, windowSeconds: 15 * 60 },
  passwordEmailPerIp: { limit: 20, windowSeconds: 15 * 60 },
  /** Setting a password from a link. */
  passwordResetPerIp: { limit: 30, windowSeconds: 15 * 60 },
  /** Logged-in password change. */
  passwordChangePerMember: { limit: 10, windowSeconds: 15 * 60 },
  checkoutPerIp: { limit: 20, windowSeconds: 60 * 60 },
  /**
   * Repeats of a purchase already under way (same Idempotency-Key: the page's "press again to
   * check"). They can't start a second purchase, so the per-IP limit doesn't apply (M3.3 review).
   */
  checkoutReplayPerKey: { limit: 30, windowSeconds: 60 * 60 },
  /** Waitlist sign-ups (REQ-WL-6): a person signs up once; bots try many. */
  /** Generous: an office or event Wi-Fi shares one address near the Mar 31 deadline. */
  waitlistPerIp: { limit: 30, windowSeconds: 60 * 60 },
  waitlistPerEmail: { limit: 5, windowSeconds: 60 * 60 },
  /** Card updates: each one is a $0 check at the bank, so a stolen-card tester is slowed down. */
  cardUpdatePerMember: { limit: 5, windowSeconds: 60 * 60 },
  cardUpdatePerMemberDay: { limit: 10, windowSeconds: 24 * 60 * 60 },
  cardUpdatePerIp: { limit: 20, windowSeconds: 60 * 60 },
  /** Declined cards (counted only on a decline): after 3 in a day, no more tries that day. */
  cardDeclinesPerMember: { limit: 3, windowSeconds: 24 * 60 * 60 },
  /** Profile changes (phone, address; M3.1). */
  profileChangePerMember: { limit: 10, windowSeconds: 60 * 60 },
  /** Renewal off/on and plan changes (each cancel sends an email). */
  accountActionsPerMember: { limit: 20, windowSeconds: 60 * 60 },
  /** Wrong passwords for the staging test pages (counted only on failure). */
  stagingLoginFailuresPerIp: { limit: 10, windowSeconds: 15 * 60 },
} as const satisfies Record<string, RateLimitRule>;

/** `scope:<hmac>`; the same value always maps to the same key, without storing it. */
export function rateLimitKey(lookupKey: Buffer, scope: string, value: string): string {
  return `${scope}:${lookupHmac(lookupKey, 'rate-limit', value).slice(0, 32)}`;
}

/** Counts one hit atomically and returns true if it is within the limit. */
export async function hit(db: Db, key: string, rule: RateLimitRule, now: Date): Promise<boolean> {
  const at = now.toISOString();
  const result = await db.execute(sql`
    insert into app.rate_limits as r (key, window_start_at, count)
    values (${key}, ${at}::timestamptz, 1)
    on conflict (key) do update set
      window_start_at = case
        when r.window_start_at <= ${at}::timestamptz - make_interval(secs => ${rule.windowSeconds})
        then ${at}::timestamptz else r.window_start_at end,
      count = case
        when r.window_start_at <= ${at}::timestamptz - make_interval(secs => ${rule.windowSeconds})
        then 1 else r.count + 1 end
    returning count`);
  const count = Number(rowsOf<{ count: number | string }>(result)[0]?.count ?? Infinity);
  return count <= rule.limit;
}

/** True if `key` has used up its current window. Reads only; doesn't count a hit. */
export async function overLimit(
  db: Db,
  key: string,
  rule: RateLimitRule,
  now: Date,
): Promise<boolean> {
  const at = now.toISOString();
  const result = await db.execute(sql`
    select count from app.rate_limits
    where key = ${key}
      and window_start_at > ${at}::timestamptz - make_interval(secs => ${rule.windowSeconds})`);
  const count = Number(rowsOf<{ count: number | string }>(result)[0]?.count ?? 0);
  return count >= rule.limit;
}

export async function enforce(db: Db, key: string, rule: RateLimitRule, now: Date): Promise<void> {
  if (!(await hit(db, key, rule, now))) {
    throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please wait a few minutes.');
  }
}

/** Deletes windows that ended more than two days ago (the nightly job, M4.4). */
export async function purgeRateLimits(db: Db, now: Date): Promise<number> {
  const result = await db.execute(sql`
    delete from app.rate_limits
    where window_start_at < ${now.toISOString()}::timestamptz - interval '2 days'
    returning key`);
  return rowsOf<{ key: string }>(result).length;
}

/** postgres.js returns an array; PGlite returns `{ rows }`. */
export function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows?: T[] }).rows ?? [];
}
