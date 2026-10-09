/**
 * Passwordless login (D32, REQ-AUTH-1/2): a 6-digit email code, then a session token.
 * Only HMACs / hashes of codes and tokens are stored; the plain values exist only in the email
 * and in the member's cookie.
 */
import { createHmac, randomInt } from 'node:crypto';
import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { authTokens, members, sessions } from '../../db/schema';
import type { Mailer } from '../../integrations/mail';
import { hexEqual, randomToken, sha256Hex } from '../../lib/crypto';
import { ApiError } from '../../lib/errors';
import { normalizeEmail } from '../members/contact';

export const LOGIN_CODE_TTL_MINUTES = 10;
export const LOGIN_CODE_MAX_ATTEMPTS = 5;
export const SESSION_TTL_DAYS = 30;
const LAST_SEEN_RESOLUTION_MS = 60 * 60 * 1000;

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export interface AuthDeps {
  db: Db;
  mailer: Mailer;
  sessionSecret: Buffer;
}

export function generateLoginCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

function loginCodeHash(secret: Buffer, memberId: string, code: string): string {
  return createHmac('sha256', secret)
    .update(`login_code\u0000${memberId}\u0000${code}`, 'utf8')
    .digest('hex');
}

const invalidCode = () =>
  new ApiError(
    400,
    'INVALID_CODE',
    'That code is not valid or has expired. Please request a new one.',
    'code',
  );

/**
 * Emails a login code if the address belongs to a member. The caller answers the same way
 * either way, so the endpoint doesn't reveal who is a member.
 */
export async function requestLoginCode(deps: AuthDeps, email: string, now: Date): Promise<void> {
  const [member] = await deps.db
    .select({ id: members.id, email: members.email, firstName: members.firstName })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)))
    .limit(1);
  if (!member) return;

  const code = generateLoginCode();
  await deps.db.transaction(async (tx) => {
    // A new code replaces any earlier one.
    await tx
      .update(authTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(authTokens.memberId, member.id),
          eq(authTokens.purpose, 'login_code'),
          isNull(authTokens.consumedAt),
        ),
      );
    await tx.insert(authTokens).values({
      memberId: member.id,
      purpose: 'login_code',
      tokenHash: loginCodeHash(deps.sessionSecret, member.id, code),
      expiresAt: new Date(now.getTime() + LOGIN_CODE_TTL_MINUTES * MINUTE),
    });
  });

  await deps.mailer.sendLoginCode({
    to: member.email,
    firstName: member.firstName,
    code,
    expiresInMinutes: LOGIN_CODE_TTL_MINUTES,
  });
}

/**
 * Checks a login code. Every wrong try counts; after LOGIN_CODE_MAX_ATTEMPTS the code is dead.
 * A correct code also proves the member owns the email (D24: Early Bird needs this).
 */
export async function verifyLoginCode(
  deps: AuthDeps,
  email: string,
  code: string,
  now: Date,
): Promise<{ memberId: string }> {
  if (!/^\d{6}$/.test(code)) throw invalidCode();
  const [member] = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)))
    .limit(1);
  if (!member) throw invalidCode();

  // The transaction commits the attempt count before we report a failure.
  const ok = await deps.db.transaction(async (tx) => {
    const [token] = await tx
      .select()
      .from(authTokens)
      .where(
        and(
          eq(authTokens.memberId, member.id),
          eq(authTokens.purpose, 'login_code'),
          isNull(authTokens.consumedAt),
          gt(authTokens.expiresAt, now),
        ),
      )
      .orderBy(desc(authTokens.createdAt))
      .limit(1)
      .for('update');
    if (!token) return false;

    const attempts = token.attempts + 1;
    const matches = hexEqual(token.tokenHash, loginCodeHash(deps.sessionSecret, member.id, code));
    const spent = matches || attempts >= LOGIN_CODE_MAX_ATTEMPTS;
    await tx
      .update(authTokens)
      .set({ attempts, consumedAt: spent ? now : null })
      .where(eq(authTokens.id, token.id));
    if (matches) {
      await tx
        .update(members)
        .set({
          emailVerifiedAt: sql`coalesce(${members.emailVerifiedAt}, ${now.toISOString()}::timestamptz)`,
        })
        .where(eq(members.id, member.id));
    }
    return matches;
  });

  if (!ok) throw invalidCode();
  return { memberId: member.id };
}

export interface NewSession {
  token: string;
  expiresAt: Date;
}

export async function createSession(
  db: Db,
  memberId: string,
  userAgent: string | undefined,
  now: Date,
): Promise<NewSession> {
  const token = randomToken(32);
  const expiresAt = new Date(now.getTime() + SESSION_TTL_DAYS * DAY);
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
