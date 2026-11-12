/**
 * Admin login (M4.2, REQ-SEC-7, decision 1): an allow-list of admin accounts (Elena by default).
 *
 * - A human makes or resets an account with `pnpm admin:invite` (scripts/admin.ts): it prints a
 *   one-time setup link (24 hours). On that page the admin sets a password, scans a QR code with
 *   an authenticator app and confirms with a code. A reset (lost phone) clears both and ends every
 *   session.
 * - Login: email + password, then the 6-digit code. Five wrong passwords or codes in a row lock the
 *   account for 15 minutes; logins are also rate-limited per address and per IP.
 * - Sessions: "password only" for 5 minutes (nothing but the code page), then full for 12 hours at
 *   most and 30 minutes idle. Only the cookie token's HMAC is stored.
 * - Every login, setup, reset and logout is in the admin audit log (actor `admin:<id>`, no email).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { adminAuditLog, adminSessions, adminUsers } from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import { alertAtMostEvery, log } from '../../lib/log.js';
import {
  hashPassword,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  verifyPassword,
  type PasswordCost,
} from '../../lib/password.js';
import type { Clock } from '../../lib/time.js';
import { normalizeEmail } from '../members/contact.js';
import { hit, overLimit, rateLimitKey, type RateLimitRule } from '../security/rate-limit.js';
import { newTotpSecret, verifyTotp } from './totp.js';

export interface AdminAuthDeps {
  db: Db;
  clock: Clock;
  /** SESSION_SECRET: keys the stored token hashes and the form (CSRF) tokens. */
  sessionSecret: Buffer;
  /** LOOKUP_HMAC_KEY: rate-limit keys. */
  lookupKey: Buffer;
  fieldKeys: FieldKey[];
  passwordCost: PasswordCost;
}

export const SETUP_LINK_HOURS = 24;
export const PENDING_MINUTES = 5;
export const SETUP_PENDING_MINUTES = 15;
export const SESSION_HOURS = 12;
export const IDLE_MINUTES = 30;
export const MAX_FAILURES = 5;
export const LOCK_MINUTES = 15;

const LOGIN_PER_IP: RateLimitRule = { limit: 20, windowSeconds: 15 * 60 };
/** Wrong passwords per email and IP. */
const PASSWORD_FAILURES: RateLimitRule = { limit: 5, windowSeconds: 15 * 60 };
/** Wrong passwords for one account from anywhere: above this, an ALERT (no lock: no lock-out). */
const PASSWORD_FAILURES_PER_ACCOUNT: RateLimitRule = { limit: 20, windowSeconds: 60 * 60 };
const SETUP_PER_IP: RateLimitRule = { limit: 20, windowSeconds: 15 * 60 };

const MINUTE = 60_000;
const TOTP_CONTEXT = 'admin_users.totp';

export type AdminAuthErrorCode =
  | 'INVALID_LINK'
  | 'WEAK_PASSWORD'
  | 'INVALID_CREDENTIALS'
  | 'INVALID_CODE'
  | 'TOO_MANY'
  | 'NO_SESSION';

const MESSAGES: Record<AdminAuthErrorCode, string> = {
  INVALID_LINK: 'This setup link is not valid any more. Ask for a new one.',
  WEAK_PASSWORD: `The password must be ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters.`,
  INVALID_CREDENTIALS:
    "We couldn't sign you in. Check the email and password; after several tries, wait 15 minutes.",
  INVALID_CODE: "That code isn't right. Check the app and try again.",
  TOO_MANY: 'Too many attempts. Wait 15 minutes and try again.',
  NO_SESSION: 'Your sign-in has expired. Please sign in again.',
};

export class AdminAuthError extends Error {
  override name = 'AdminAuthError';
  constructor(readonly code: AdminAuthErrorCode) {
    super(MESSAGES[code]);
  }
}

type Admin = typeof adminUsers.$inferSelect;
type Session = typeof adminSessions.$inferSelect;

const hmac = (deps: AdminAuthDeps, purpose: string, value: string) =>
  createHmac('sha256', deps.sessionSecret).update(`${purpose}:${value}`).digest('hex');
const sessionHash = (deps: AdminAuthDeps, token: string) => hmac(deps, 'admin-session', token);
/**
 * The setup link's token is 256 random bits, so a plain SHA-256 is enough; no server secret is
 * needed, and the human's `pnpm admin:*` command only needs the database connection.
 */
const setupHash = (token: string) =>
  createHash('sha256').update(`admin-setup:${token}`).digest('hex');
export const actorOf = (adminId: string) => `admin:${adminId}`;

/** The form token that must come back with every POST of this session (CSRF). */
export function csrfToken(deps: AdminAuthDeps, sessionToken: string): string {
  return createHmac('sha256', deps.sessionSecret)
    .update(`admin-csrf:${sessionToken}`)
    .digest('base64url');
}

async function audit(
  db: Db,
  actor: string,
  action: string,
  adminId: string,
  after: Record<string, unknown> | null = null,
): Promise<void> {
  await db
    .insert(adminAuditLog)
    .values({ actor, action, targetType: 'admin_user', targetId: adminId, after });
}

async function newSession(deps: AdminAuthDeps, adminId: string, minutes: number): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const now = deps.clock.now();
  await deps.db.insert(adminSessions).values({
    adminId,
    tokenHash: sessionHash(deps, token),
    expiresAt: new Date(now.getTime() + minutes * MINUTE),
    lastSeenAt: now,
  });
  return token;
}

async function endSessions(db: Db, adminId: string, now: Date): Promise<void> {
  await db
    .update(adminSessions)
    .set({ revokedAt: now })
    .where(and(eq(adminSessions.adminId, adminId), isNull(adminSessions.revokedAt)));
}

// ---------------------------------------------------------------------------
// Accounts (the CLI, run by a human)
// ---------------------------------------------------------------------------

/**
 * Makes an account or resets one: a new one-time setup link, password and authenticator cleared,
 * every session ended, the lock lifted. Returns the token for the link (shown once).
 */
/** What the account commands need: the database and a clock (scripts/admin.ts). */
export interface AccountDeps {
  db: Db;
  clock: Clock;
}

export async function inviteAdmin(
  deps: AccountDeps,
  input: { email: string; name: string },
): Promise<{ adminId: string; token: string; expiresAt: Date; reset: boolean }> {
  const email = normalizeEmail(input.email);
  const name = input.name.trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Not an email address');
  if (!name || name.length > 100) throw new Error('A name of 1 to 100 characters is needed');
  const now = deps.clock.now();
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(now.getTime() + SETUP_LINK_HOURS * 60 * MINUTE);
  const reset = {
    name,
    active: true,
    passwordHash: null,
    passwordUpdatedAt: null,
    totpSecretEnc: null,
    totpEnabledAt: null,
    totpLastStep: null,
    failedAttempts: 0,
    lockouts: 0,
    lockedUntil: null,
    setupTokenHash: setupHash(token),
    setupExpiresAt: expiresAt,
  };
  const [existing] = await deps.db
    .select({ id: adminUsers.id })
    .from(adminUsers)
    .where(eq(adminUsers.emailNormalized, email));
  let adminId: string;
  if (existing) {
    await deps.db.update(adminUsers).set(reset).where(eq(adminUsers.id, existing.id));
    await endSessions(deps.db, existing.id, now);
    adminId = existing.id;
  } else {
    const [row] = await deps.db
      .insert(adminUsers)
      .values({ emailNormalized: email, ...reset })
      .returning({ id: adminUsers.id });
    adminId = row!.id;
  }
  await audit(deps.db, 'cli', existing ? 'admin.reset' : 'admin.invite', adminId);
  return { adminId, token, expiresAt, reset: Boolean(existing) };
}

/** Turns an account off and ends its sessions (the CLI). */
export async function disableAdmin(deps: AccountDeps, emailInput: string): Promise<boolean> {
  const now = deps.clock.now();
  const [row] = await deps.db
    .update(adminUsers)
    .set({ active: false, setupTokenHash: null, setupExpiresAt: null })
    .where(eq(adminUsers.emailNormalized, normalizeEmail(emailInput)))
    .returning({ id: adminUsers.id });
  if (!row) return false;
  await endSessions(deps.db, row.id, now);
  await audit(deps.db, 'cli', 'admin.disable', row.id);
  return true;
}

// ---------------------------------------------------------------------------
// Setup link: password, then the authenticator
// ---------------------------------------------------------------------------

async function adminBySetupToken(deps: AdminAuthDeps, token: string): Promise<Admin | null> {
  if (!token || token.length > 200) return null;
  const [row] = await deps.db
    .select()
    .from(adminUsers)
    .where(
      and(
        eq(adminUsers.setupTokenHash, setupHash(token)),
        gt(adminUsers.setupExpiresAt, deps.clock.now()),
        eq(adminUsers.active, true),
      ),
    );
  return row ?? null;
}

/**
 * Step 1 of the setup link: sets the password and a new authenticator secret (not on yet), and
 * starts a "password only" session for step 2. Opening the link again starts over.
 */
export async function beginSetup(
  deps: AdminAuthDeps,
  input: { token: string; password: string; ip: string },
): Promise<{ sessionToken: string }> {
  const now = deps.clock.now();
  if (
    !(await hit(
      deps.db,
      rateLimitKey(deps.lookupKey, 'admin-setup-ip', input.ip),
      SETUP_PER_IP,
      now,
    ))
  ) {
    throw new AdminAuthError('TOO_MANY');
  }
  const admin = await adminBySetupToken(deps, input.token);
  if (!admin) throw new AdminAuthError('INVALID_LINK');
  if (input.password.length < PASSWORD_MIN_LENGTH || input.password.length > PASSWORD_MAX_LENGTH) {
    throw new AdminAuthError('WEAK_PASSWORD');
  }
  const secret = newTotpSecret();
  await deps.db
    .update(adminUsers)
    .set({
      passwordHash: await hashPassword(input.password, deps.passwordCost),
      passwordUpdatedAt: now,
      totpSecretEnc: new FieldCipher(deps.fieldKeys).encrypt(
        secret.toString('base64'),
        TOTP_CONTEXT,
      ),
      totpEnabledAt: null,
      totpLastStep: null,
    })
    .where(eq(adminUsers.id, admin.id));
  await endSessions(deps.db, admin.id, now);
  return { sessionToken: await newSession(deps, admin.id, SETUP_PENDING_MINUTES) };
}

/** The secret to show as a QR code during setup (only while the authenticator isn't on yet). */
export async function setupSecret(
  deps: AdminAuthDeps,
  sessionToken: string | undefined,
): Promise<{ secret: Buffer; email: string } | null> {
  const found = await pendingSession(deps, sessionToken);
  if (!found || found.admin.totpEnabledAt || !found.admin.totpSecretEnc) return null;
  if (!found.admin.setupExpiresAt || found.admin.setupExpiresAt <= deps.clock.now()) return null;
  return { secret: secretOf(deps, found.admin), email: found.admin.emailNormalized };
}

const secretOf = (deps: AdminAuthDeps, admin: Admin) =>
  Buffer.from(
    new FieldCipher(deps.fieldKeys).decrypt(admin.totpSecretEnc!, TOTP_CONTEXT),
    'base64',
  );

/** Step 2 of the setup link: the first code turns the authenticator on and signs the admin in. */
export async function finishSetup(
  deps: AdminAuthDeps,
  sessionToken: string,
  code: string,
): Promise<{ sessionToken: string }> {
  const found = await pendingSession(deps, sessionToken);
  const now = deps.clock.now();
  if (
    !found ||
    found.admin.totpEnabledAt ||
    !found.admin.totpSecretEnc ||
    !found.admin.setupExpiresAt ||
    found.admin.setupExpiresAt <= now
  ) {
    throw new AdminAuthError('NO_SESSION');
  }
  const step = verifyTotp(secretOf(deps, found.admin), code, now, null);
  if (step === null) return wrongCode(deps, found.session, found.admin);
  await deps.db
    .update(adminUsers)
    .set({
      totpEnabledAt: now,
      totpLastStep: step,
      setupTokenHash: null,
      setupExpiresAt: null,
      failedAttempts: 0,
      lockouts: 0,
      lockedUntil: null,
      lastLoginAt: now,
    })
    .where(eq(adminUsers.id, found.admin.id));
  const upgraded = await upgradeSession(deps, found.session.id);
  await audit(deps.db, actorOf(found.admin.id), 'admin.setup', found.admin.id);
  return { sessionToken: upgraded };
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

/**
 * Step 1: email + password. One answer for every refusal (no such admin, not set up, wrong
 * password, too many tries, locked), so the page never tells whether an email is an admin.
 * Wrong passwords are limited per email AND IP (5 per 15 minutes): a stranger can't lock the
 * admin out from elsewhere. The account itself is only locked by wrong authenticator codes.
 */
export async function adminPasswordLogin(
  deps: AdminAuthDeps,
  input: { email: string; password: string; ip: string },
): Promise<{ sessionToken: string }> {
  const now = deps.clock.now();
  const email = normalizeEmail(input.email);
  // The IP first: an IP over its limit adds no more rows.
  const ipKey = rateLimitKey(deps.lookupKey, 'admin-login-ip', input.ip);
  if (!(await hit(deps.db, ipKey, LOGIN_PER_IP, now))) {
    throw new AdminAuthError('INVALID_CREDENTIALS');
  }
  const failKey = rateLimitKey(deps.lookupKey, 'admin-login-fail', `${email}|${input.ip}`);
  if (await overLimit(deps.db, failKey, PASSWORD_FAILURES, now)) {
    throw new AdminAuthError('INVALID_CREDENTIALS');
  }
  const [admin] = await deps.db
    .select()
    .from(adminUsers)
    .where(and(eq(adminUsers.emailNormalized, email), eq(adminUsers.active, true)));
  const ready = admin?.passwordHash && admin.totpEnabledAt;
  const valid = await verifyPassword(
    input.password.slice(0, PASSWORD_MAX_LENGTH),
    ready ? admin.passwordHash! : dummyHash(deps.passwordCost),
  );
  if (!admin || !ready || !valid) {
    await hit(deps.db, failKey, PASSWORD_FAILURES, now);
    if (admin) {
      const accountKey = rateLimitKey(deps.lookupKey, 'admin-login-fail-account', email);
      if (!(await hit(deps.db, accountKey, PASSWORD_FAILURES_PER_ACCOUNT, now))) {
        // Once per 15 minutes per account: guessing can't flood the alerts (review of D92).
        alertAtMostEvery(
          `admin-login:${admin.id}`,
          15 * 60_000,
          'many wrong admin passwords for one account from several places',
          { adminId: admin.id },
        );
      }
    }
    throw new AdminAuthError('INVALID_CREDENTIALS');
  }
  if (admin.lockedUntil && admin.lockedUntil > now) {
    throw new AdminAuthError('INVALID_CREDENTIALS');
  }
  return { sessionToken: await newSession(deps, admin.id, PENDING_MINUTES) };
}

/**
 * Fixed scrypt hashes of a random string at both costs (the same as the member login's): an
 * unknown email takes as long as a wrong password.
 */
const DUMMY_HASHES = new Map<number, string>([
  [2 ** 10, 'scrypt$1024$8$1$Xuwov05AYQmxp1TEkzkVJQ$_OmibQ4skueYiXQkQgrv2czhIMULg1guDptExi2qj9k'],
  [2 ** 17, 'scrypt$131072$8$1$bVtCawfJD6TpuPlAwRSGWA$vqkESaDtcfRNvo-xW8nD1SJLJjp-7I3Y2OhRwskEQdE'],
]);
const dummyHash = (cost: PasswordCost) => DUMMY_HASHES.get(cost.N) ?? DUMMY_HASHES.get(2 ** 17)!;

/**
 * A wrong authenticator code (only reachable with the right password). Five in a row lock the
 * account: 15 minutes, doubling with each lockout until a successful sign-in (at most 16 hours),
 * with an ALERT. Signed-in sessions stay; only "password only" ones end.
 */
async function countCodeFailure(deps: AdminAuthDeps, admin: Admin): Promise<void> {
  const now = deps.clock.now();
  const [row] = await deps.db
    .update(adminUsers)
    .set({ failedAttempts: sql`${adminUsers.failedAttempts} + 1` })
    .where(eq(adminUsers.id, admin.id))
    .returning({ failed: adminUsers.failedAttempts, lockouts: adminUsers.lockouts });
  if (!row || row.failed < MAX_FAILURES) return;
  const minutes = LOCK_MINUTES * 2 ** Math.min(row.lockouts, 6);
  await deps.db
    .update(adminUsers)
    .set({
      failedAttempts: 0,
      lockouts: sql`${adminUsers.lockouts} + 1`,
      lockedUntil: new Date(now.getTime() + minutes * MINUTE),
    })
    .where(eq(adminUsers.id, admin.id));
  await deps.db
    .update(adminSessions)
    .set({ revokedAt: now })
    .where(
      and(
        eq(adminSessions.adminId, admin.id),
        isNull(adminSessions.revokedAt),
        isNull(adminSessions.mfaPassedAt),
      ),
    );
  log.error('ALERT: admin account locked after wrong authenticator codes (password known?)', {
    adminId: admin.id,
    minutes,
  });
  await audit(deps.db, 'system', 'admin.locked', admin.id, { minutes });
}

async function wrongCode(deps: AdminAuthDeps, session: Session, admin: Admin): Promise<never> {
  await deps.db
    .update(adminSessions)
    .set({ mfaAttempts: sql`${adminSessions.mfaAttempts} + 1` })
    .where(eq(adminSessions.id, session.id));
  await countCodeFailure(deps, admin);
  throw new AdminAuthError('INVALID_CODE');
}

/** Step 2: the authenticator code. A code is accepted once (its step is remembered). */
export async function adminCodeLogin(
  deps: AdminAuthDeps,
  sessionToken: string,
  code: string,
): Promise<{ sessionToken: string }> {
  const found = await pendingSession(deps, sessionToken);
  const now = deps.clock.now();
  if (!found || !found.admin.totpEnabledAt || !found.admin.totpSecretEnc) {
    throw new AdminAuthError('NO_SESSION');
  }
  if (found.admin.lockedUntil && found.admin.lockedUntil > now) {
    throw new AdminAuthError('TOO_MANY');
  }
  const step = verifyTotp(secretOf(deps, found.admin), code, now, found.admin.totpLastStep);
  if (step === null) return wrongCode(deps, found.session, found.admin);
  // Atomic: of two requests with the same code, only one moves the step forward.
  const [used] = await deps.db
    .update(adminUsers)
    .set({ totpLastStep: step, failedAttempts: 0, lockouts: 0, lastLoginAt: now })
    .where(
      and(
        eq(adminUsers.id, found.admin.id),
        or(isNull(adminUsers.totpLastStep), sql`${adminUsers.totpLastStep} < ${step}`),
      ),
    )
    .returning({ id: adminUsers.id });
  if (!used) return wrongCode(deps, found.session, found.admin);
  const upgraded = await upgradeSession(deps, found.session.id);
  await audit(deps.db, actorOf(found.admin.id), 'admin.login', found.admin.id);
  return { sessionToken: upgraded };
}

/** Signed in: a NEW token for the full session (the password-only one stops working). */
async function upgradeSession(deps: AdminAuthDeps, sessionId: string): Promise<string> {
  const now = deps.clock.now();
  const token = randomBytes(32).toString('base64url');
  await deps.db
    .update(adminSessions)
    .set({
      tokenHash: sessionHash(deps, token),
      mfaPassedAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + SESSION_HOURS * 60 * MINUTE),
    })
    .where(eq(adminSessions.id, sessionId));
  return token;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function sessionByToken(
  deps: AdminAuthDeps,
  token: string | undefined,
): Promise<{ session: Session; admin: Admin } | null> {
  if (!token || token.length > 100) return null;
  const now = deps.clock.now();
  const [row] = await deps.db
    .select({ session: adminSessions, admin: adminUsers })
    .from(adminSessions)
    .innerJoin(adminUsers, eq(adminUsers.id, adminSessions.adminId))
    .where(
      and(
        eq(adminSessions.tokenHash, sessionHash(deps, token)),
        isNull(adminSessions.revokedAt),
        gt(adminSessions.expiresAt, now),
        eq(adminUsers.active, true),
      ),
    );
  return row ?? null;
}

/** A "password only" session (the code page), with fewer than five wrong codes. */
async function pendingSession(deps: AdminAuthDeps, token: string | undefined) {
  const found = await sessionByToken(deps, token);
  if (!found || found.session.mfaPassedAt || found.session.mfaAttempts >= MAX_FAILURES) return null;
  return found;
}

export async function hasPendingSession(deps: AdminAuthDeps, token: string | undefined) {
  return Boolean(await pendingSession(deps, token));
}

export interface SignedInAdmin {
  adminId: string;
  name: string;
  sessionId: string;
  actor: string;
}

/** The signed-in admin of a full session that isn't idle for 30 minutes, or null. */
export async function currentAdmin(
  deps: AdminAuthDeps,
  token: string | undefined,
): Promise<SignedInAdmin | null> {
  const found = await sessionByToken(deps, token);
  const now = deps.clock.now();
  if (!found?.session.mfaPassedAt) return null;
  if (found.session.lastSeenAt.getTime() < now.getTime() - IDLE_MINUTES * MINUTE) {
    await deps.db
      .update(adminSessions)
      .set({ revokedAt: now })
      .where(eq(adminSessions.id, found.session.id));
    return null;
  }
  if (now.getTime() - found.session.lastSeenAt.getTime() > MINUTE) {
    await deps.db
      .update(adminSessions)
      .set({ lastSeenAt: now })
      .where(eq(adminSessions.id, found.session.id));
  }
  return {
    adminId: found.admin.id,
    name: found.admin.name,
    sessionId: found.session.id,
    actor: actorOf(found.admin.id),
  };
}

export async function adminLogout(deps: AdminAuthDeps, token: string | undefined): Promise<void> {
  const found = await sessionByToken(deps, token);
  if (!found) return;
  await deps.db
    .update(adminSessions)
    .set({ revokedAt: deps.clock.now() })
    .where(eq(adminSessions.id, found.session.id));
  if (found.session.mfaPassedAt) {
    await audit(deps.db, actorOf(found.admin.id), 'admin.logout', found.admin.id);
  }
}

/** Names for the audit page (admin ids → names), without emails. */
export async function adminNames(db: Db): Promise<Map<string, string>> {
  const rows = await db.select({ id: adminUsers.id, name: adminUsers.name }).from(adminUsers);
  return new Map(rows.map((r) => [actorOf(r.id), r.name]));
}
