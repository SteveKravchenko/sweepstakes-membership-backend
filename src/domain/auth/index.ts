/**
 * Member login with email and password (D40, REQ-AUTH-1/2), and sessions (D32).
 *
 * - Checkout creates the account and logs the member in; a "set your password" link is
 *   emailed (it moves into the welcome email in M3). Opening it proves the email is theirs
 *   (D24: Early Bird needs this).
 * - Login: email + password. "Forgot password" emails a reset link.
 * - Links are one-time, `<id>.<secret>`: only a keyed hash of the secret is stored, wrong
 *   tries are counted, and a new link replaces older ones.
 * - Setting or changing a password logs out the member's other sessions.
 * Passwords are hashed with scrypt (lib/password.ts); plain values are never stored or logged.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { authTokens, members, sessions } from '../../db/schema.js';
import type { Mailer } from '../../integrations/mail/index.js';
import { hexEqual, randomToken, sha256Hex } from '../../lib/crypto.js';
import { ApiError } from '../../lib/errors.js';
import { log } from '../../lib/log.js';
import {
  hashPassword,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  verifyPassword,
  type PasswordCost,
} from '../../lib/password.js';
import { normalizeEmail } from '../members/contact.js';

export const SESSION_TTL_DAYS = 30;
/**
 * The session a brand-new account gets at checkout is short: whoever paid hasn't proven they own
 * the email yet (D40 review). Setting the password from the emailed link starts a normal one.
 */
export const CHECKOUT_SESSION_TTL_DAYS = 1;
export const PASSWORD_LINK_MAX_ATTEMPTS = 5;
const LAST_SEEN_RESOLUTION_MS = 60 * 60 * 1000;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** How long each kind of link works, in ms and in plain words for the email. */
export const PASSWORD_LINK_TTL = {
  set: { ms: 7 * DAY, words: '7 days' },
  reset: { ms: 60 * MINUTE, words: '60 minutes' },
} as const;

const LINK_PURPOSE = { set: 'password_set', reset: 'password_reset' } as const;
const LINK_PURPOSES = [LINK_PURPOSE.set, LINK_PURPOSE.reset];
/** `<uuid v4>.<32 random bytes, base64url>`; anything else is refused before the database. */
const LINK_TOKEN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;

/** The new-password rule shown to members (NIST-style: length, no composition rules). */
export const passwordField = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `must be at most ${PASSWORD_MAX_LENGTH} characters`);

export interface AuthDeps {
  db: Db;
  mailer: Mailer;
  sessionSecret: Buffer;
  /** The website's password page that the emailed links open (sitePage, D40). */
  resetPageUrl: string;
  passwordCost: PasswordCost;
}

const invalidCredentials = () =>
  new ApiError(
    401,
    'INVALID_CREDENTIALS',
    'That email and password don\'t match. If you haven\'t set a password yet, use "Forgot password".',
  );

const invalidLink = () =>
  new ApiError(
    400,
    'INVALID_LINK',
    'This link has expired or was already used. Please ask for a new one.',
    'token',
  );

function linkHash(secret: Buffer, tokenId: string, verifier: string): string {
  return createHmac('sha256', secret)
    .update(`password_link\u0000${tokenId}\u0000${verifier}`, 'utf8')
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Password links
// ---------------------------------------------------------------------------

interface LinkMember {
  id: string;
  email: string;
  firstName: string;
}

/** Creates a one-time link (replacing earlier unused ones) and emails it. */
async function issuePasswordLink(
  deps: AuthDeps,
  member: LinkMember,
  kind: 'set' | 'reset',
  now: Date,
): Promise<void> {
  const id = randomUUID();
  const verifier = randomToken(32);
  await deps.db.transaction(async (tx) => {
    // One link at a time per member, even for two requests at once.
    await tx
      .select({ id: members.id })
      .from(members)
      .where(eq(members.id, member.id))
      .for('update');
    await tx
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.memberId, member.id),
          inArray(authTokens.purpose, LINK_PURPOSES),
          isNull(authTokens.consumedAt),
        ),
      );
    await tx.insert(authTokens).values({
      id,
      memberId: member.id,
      purpose: LINK_PURPOSE[kind],
      tokenHash: linkHash(deps.sessionSecret, id, verifier),
      expiresAt: new Date(now.getTime() + PASSWORD_LINK_TTL[kind].ms),
    });
  });

  // The token goes in the fragment (#), which browsers never send to servers, analytics or
  // other sites (D40 review). The page reads it and clears it from the address bar.
  const url = new URL(deps.resetPageUrl);
  url.hash = `token=${id}.${verifier}`;
  try {
    await deps.mailer.sendPasswordLink({
      to: member.email,
      firstName: member.firstName,
      kind,
      url: url.toString(),
      expiresIn: PASSWORD_LINK_TTL[kind].words,
    });
  } catch (error) {
    // Never delivered: cancel it, so it doesn't block a new link (the queued welcome email
    // retries with a fresh one, M3.2) and can't be used if it ever surfaced.
    await deps.db
      .update(authTokens)
      .set({ consumedAt: now })
      .where(and(eq(authTokens.id, id), isNull(authTokens.consumedAt)));
    throw error;
  }
}

/**
 * After checkout: emails a "set your password" link if the member has no password yet and no
 * set link is still open (a repeated checkout request doesn't send a second one).
 */
export async function sendWelcomePasswordLink(
  deps: AuthDeps,
  memberId: string,
  now: Date,
): Promise<boolean> {
  const [member] = await deps.db
    .select({
      id: members.id,
      email: members.email,
      firstName: members.firstName,
      passwordHash: members.passwordHash,
      erasedAt: members.erasedAt,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!member || member.passwordHash || member.erasedAt) return false;

  const [open] = await deps.db
    .select({ id: authTokens.id })
    .from(authTokens)
    .where(
      and(
        eq(authTokens.memberId, memberId),
        eq(authTokens.purpose, LINK_PURPOSE.set),
        isNull(authTokens.consumedAt),
        gt(authTokens.expiresAt, now),
      ),
    )
    .limit(1);
  if (open) return false;

  await issuePasswordLink(deps, member, 'set', now);
  return true;
}

/**
 * "Forgot password": emails a reset link if the address belongs to a member. The caller
 * answers the same way either way, so the endpoint doesn't reveal who is a member.
 */
export async function requestPasswordReset(
  deps: AuthDeps,
  email: string,
  now: Date,
): Promise<void> {
  const [member] = await deps.db
    .select({ id: members.id, email: members.email, firstName: members.firstName })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)))
    .limit(1);
  if (!member) return;
  // A mail problem must not change the answer, or it would show who is a member.
  await issuePasswordLink(deps, member, 'reset', now).catch((error: unknown) =>
    log.error('Password reset email failed', { memberId: member.id, error }),
  );
}

/**
 * Checks a link without using it up. A wrong secret counts as a try; after
 * PASSWORD_LINK_MAX_ATTEMPTS the link is dead. Committed before any error is reported.
 */
async function checkLink(
  deps: AuthDeps,
  tokenId: string,
  verifier: string,
  now: Date,
): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const [token] = await tx
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.id, tokenId),
          inArray(authTokens.purpose, LINK_PURPOSES),
          isNull(authTokens.consumedAt),
          gt(authTokens.expiresAt, now),
        ),
      )
      .limit(1)
      .for('update');
    if (!token) return false;
    if (hexEqual(token.tokenHash, linkHash(deps.sessionSecret, token.id, verifier))) return true;

    const attempts = token.attempts + 1;
    await tx
      .update(authTokens)
      .set({ attempts, consumedAt: attempts >= PASSWORD_LINK_MAX_ATTEMPTS ? now : null })
      .where(eq(authTokens.id, token.id));
    return false;
  });
}

/**
 * Sets the password from a set/reset link. The link is used up, the email counts as verified,
 * and every existing session is logged out; the caller then starts a new one.
 */
export async function resetPassword(
  deps: AuthDeps,
  token: string,
  newPassword: string,
  now: Date,
): Promise<{ memberId: string }> {
  const match = LINK_TOKEN.exec(token.trim());
  if (!match) throw invalidLink();
  const [, tokenId, verifier] = match as unknown as [string, string, string];

  // Cheap check first, so an invalid link never costs a password hash.
  if (!(await checkLink(deps, tokenId, verifier, now))) throw invalidLink();
  const passwordHash = await hashPassword(newPassword, deps.passwordCost);

  const memberId = await deps.db.transaction(async (tx) => {
    const [link] = await tx
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.id, tokenId),
          inArray(authTokens.purpose, LINK_PURPOSES),
          isNull(authTokens.consumedAt),
          gt(authTokens.expiresAt, now),
        ),
      )
      .limit(1)
      .for('update');
    // Used meanwhile by a parallel request, or the secret no longer matches: stop.
    if (!link || !hexEqual(link.tokenHash, linkHash(deps.sessionSecret, link.id, verifier))) {
      return null;
    }
    // Uses up this link and any other open set/reset link of the member.
    await tx
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.memberId, link.memberId),
          inArray(authTokens.purpose, LINK_PURPOSES),
          isNull(authTokens.consumedAt),
        ),
      );
    await tx
      .update(members)
      .set({
        passwordHash,
        passwordUpdatedAt: now,
        emailVerifiedAt: sql`coalesce(${members.emailVerifiedAt}, ${now.toISOString()}::timestamptz)`,
      })
      .where(eq(members.id, link.memberId));
    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(and(eq(sessions.memberId, link.memberId), isNull(sessions.revokedAt)));
    return link.memberId;
  });

  if (!memberId) throw invalidLink();
  return { memberId };
}

// ---------------------------------------------------------------------------
// Login and password change
// ---------------------------------------------------------------------------

/**
 * Real hashes (of a random throwaway value) to compare against when there is no member or no
 * password, so every login answer takes as long. Fixed, so the first one isn't slower.
 */
const DUMMY_HASHES = new Map<number, string>([
  [2 ** 10, 'scrypt$1024$8$1$Xuwov05AYQmxp1TEkzkVJQ$_OmibQ4skueYiXQkQgrv2czhIMULg1guDptExi2qj9k'],
  [2 ** 17, 'scrypt$131072$8$1$bVtCawfJD6TpuPlAwRSGWA$vqkESaDtcfRNvo-xW8nD1SJLJjp-7I3Y2OhRwskEQdE'],
]);
const dummyHash = (cost: PasswordCost): string =>
  DUMMY_HASHES.get(cost.N) ?? DUMMY_HASHES.get(2 ** 17)!;

/** Email + password. One answer for "no such member", "no password yet" and "wrong password". */
export async function loginWithPassword(
  deps: AuthDeps,
  email: string,
  password: string,
): Promise<{ memberId: string }> {
  const [member] = await deps.db
    .select({ id: members.id, passwordHash: members.passwordHash })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)))
    .limit(1);
  if (!member?.passwordHash) {
    await verifyPassword(password, dummyHash(deps.passwordCost));
    throw invalidCredentials();
  }
  if (!(await verifyPassword(password, member.passwordHash))) throw invalidCredentials();
  return { memberId: member.id };
}

/** Logged-in password change (account page). Other sessions are logged out; this one stays. */
export async function changePassword(
  deps: AuthDeps,
  memberId: string,
  currentPassword: string,
  newPassword: string,
  currentSessionToken: string | undefined,
  now: Date,
): Promise<void> {
  const [member] = await deps.db
    .select({ passwordHash: members.passwordHash })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!member?.passwordHash) {
    throw new ApiError(
      400,
      'PASSWORD_NOT_SET',
      'You haven\'t set a password yet. Use the link in your welcome email, or "Forgot password".',
    );
  }
  if (!(await verifyPassword(currentPassword, member.passwordHash))) {
    throw new ApiError(
      400,
      'INVALID_CREDENTIALS',
      'Your current password is not correct.',
      'currentPassword',
    );
  }
  const passwordHash = await hashPassword(newPassword, deps.passwordCost);
  await deps.db.transaction(async (tx) => {
    await tx
      .update(members)
      .set({ passwordHash, passwordUpdatedAt: now })
      .where(eq(members.id, memberId));
    // An old set/reset link must not work after a change (D40 review).
    await tx
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.memberId, memberId),
          inArray(authTokens.purpose, LINK_PURPOSES),
          isNull(authTokens.consumedAt),
        ),
      );
    await tx
      .update(sessions)
      .set({ revokedAt: now })
      .where(
        and(
          eq(sessions.memberId, memberId),
          isNull(sessions.revokedAt),
          currentSessionToken ? ne(sessions.tokenHash, sha256Hex(currentSessionToken)) : undefined,
        ),
      );
  });
}

// ---------------------------------------------------------------------------
// Sessions (D32)
// ---------------------------------------------------------------------------

export interface NewSession {
  token: string;
  expiresAt: Date;
}

export async function createSession(
  db: Db,
  memberId: string,
  userAgent: string | undefined,
  now: Date,
  options: { ttlDays?: number } = {},
): Promise<NewSession> {
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + (options.ttlDays ?? SESSION_TTL_DAYS) * DAY);
  await db.insert(sessions).values({
    memberId,
    tokenHash: sha256Hex(token),
    expiresAt,
    lastSeenAt: now,
    userAgent: userAgent?.slice(0, 300) ?? null,
  });
  return { token, expiresAt };
}

/** The member behind a session token, or null if it is unknown, revoked, or expired. */
export async function findSessionMember(
  db: Db,
  token: string | undefined,
  now: Date,
): Promise<{ memberId: string } | null> {
  if (!token || token.length > 128) return null;
  const tokenHash = sha256Hex(token);
  const [session] = await db
    .select({ id: sessions.id, memberId: sessions.memberId })
    .from(sessions)
    .where(
      and(
        eq(sessions.tokenHash, tokenHash),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, now),
      ),
    )
    .limit(1);
  if (!session) return null;

  await db
    .update(sessions)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(sessions.id, session.id),
        or(
          isNull(sessions.lastSeenAt),
          lt(sessions.lastSeenAt, new Date(now.getTime() - LAST_SEEN_RESOLUTION_MS)),
        ),
      ),
    );
  return { memberId: session.memberId };
}

export async function revokeSession(db: Db, token: string | undefined, now: Date): Promise<void> {
  if (!token || token.length > 128) return;
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.tokenHash, sha256Hex(token)), isNull(sessions.revokedAt)));
}
