import { desc, eq, sql } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../create-app.js';
import { members, memberships, tiers } from '../db/schema.js';
import { LIVE_MEMBERSHIP_STATUSES } from '../db/schema.js';
import { changePassword, findSessionMember, passwordField } from '../domain/auth/index.js';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import { readJson, readSessionCookie, type AppEnv } from '../http/index.js';
import { ApiError } from '../lib/errors.js';
import { PASSWORD_MAX_LENGTH } from '../lib/password.js';
import { memberDashboard, memberEntries, memberPayments } from '../domain/members/dashboard.js';
import { profileUpdateBody, readProfile, updateProfile } from '../domain/members/profile.js';
import { authDepsFrom } from './auth.js';
import { perMemberLimit, requireVerifiedEmail } from './guards.js';
import { subscriptionRoutes } from './subscription.js';

const passwordChangeBody = z.object({
  currentPassword: z.string().min(1, 'is required').max(PASSWORD_MAX_LENGTH),
  newPassword: passwordField,
});

/** Requires a valid session cookie and sets `memberId` (REQ-AUTH-2). */
export function requireMember({ db, clock }: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const session = await findSessionMember(db, readSessionCookie(c), clock.now());
    if (!session) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');
    c.set('memberId', session.memberId);
    await next();
    c.header('Cache-Control', 'no-store');
  };
}

const isLive = sql<boolean>`${memberships.status} in (${sql.raw(
  LIVE_MEMBERSHIP_STATUSES.map((s) => `'${s}'`).join(', '),
)})`;

/** Member endpoints. Only the minimum profile data is returned (no DOB, phone, address). */
export function meRoutes(deps: AppDeps): Hono<AppEnv> {
  const { db } = deps;
  const routes = new Hono<AppEnv>();
  routes.use('/me', requireMember(deps));
  routes.use('/me/*', requireMember(deps));

  routes.get('/me', async (c) => {
    const memberId = c.get('memberId');
    const [member] = await db
      .select({
        firstName: members.firstName,
        lastName: members.lastName,
        email: members.email,
        emailVerifiedAt: members.emailVerifiedAt,
        createdAt: members.createdAt,
      })
      .from(members)
      .where(eq(members.id, memberId))
      .limit(1);
    if (!member) throw new ApiError(401, 'UNAUTHORIZED', 'Please log in.');

    // The live membership if there is one, otherwise the most recent.
    const [membership] = await db
      .select({
        tierCode: memberships.tierCode,
        tierName: tiers.name,
        billingPeriod: memberships.billingPeriod,
        status: memberships.status,
        cancelAtPeriodEnd: memberships.cancelAtPeriodEnd,
        currentPeriodEndAt: memberships.currentPeriodEndAt,
        startedAt: memberships.startedAt,
      })
      .from(memberships)
      .innerJoin(tiers, eq(tiers.code, memberships.tierCode))
      .where(eq(memberships.memberId, memberId))
      .orderBy(desc(isLive), desc(memberships.startedAt))
      .limit(1);

    return c.json({
      member: {
        firstName: member.firstName,
        lastName: member.lastName,
        email: member.email,
        emailVerified: member.emailVerifiedAt !== null,
        memberSince: member.createdAt.toISOString(),
      },
      membership: membership
        ? {
            ...membership,
            currentPeriodEndAt: membership.currentPeriodEndAt?.toISOString() ?? null,
            startedAt: membership.startedAt.toISOString(),
          }
        : null,
    });
  });

  // Account page: change password (D40). Other devices are logged out; this one stays in.
  routes.post('/me/password', async (c) => {
    const memberId = c.get('memberId');
    const { currentPassword, newPassword } = await readJson(c, passwordChangeBody);
    const now = deps.clock.now();
    await enforce(
      db,
      rateLimitKey(deps.config.LOOKUP_HMAC_KEY, 'pw-change', memberId),
      RATE_LIMITS.passwordChangePerMember,
      now,
    );
    await changePassword(
      authDepsFrom(deps),
      memberId,
      currentPassword,
      newPassword,
      readSessionCookie(c),
      now,
    );
    return c.body(null, 204);
  });

  // The member pages (M3.1, REQ-DASH-1…4): only the member's own records.
  routes.get('/me/dashboard', async (c) =>
    c.json(await memberDashboard(db, c.get('memberId'), deps.clock.now())),
  );
  routes.get('/me/entries', async (c) =>
    c.json({ entries: await memberEntries(db, c.get('memberId'), deps.clock.now()) }),
  );
  routes.get('/me/payments', async (c) =>
    c.json({ payments: await memberPayments(db, c.get('memberId'), deps.clock.now()) }),
  );

  // Profile tab (K13): phone and address; the state is checked again (C7). Needs a confirmed
  // email like every other account change (D42).
  const profileDeps = { db, fieldKeys: deps.config.FIELD_ENCRYPTION_KEYS };
  routes.get('/me/profile', async (c) =>
    c.json({ profile: await readProfile(profileDeps, c.get('memberId')) }),
  );
  routes.patch(
    '/me/profile',
    requireVerifiedEmail(deps),
    perMemberLimit(deps, 'profile-change', RATE_LIMITS.profileChangePerMember),
    async (c) => {
      const input = await readJson(c, profileUpdateBody);
      return c.json({ profile: await updateProfile(profileDeps, c.get('memberId'), input) });
    },
  );

  // Subscription and card actions (M2.4), behind the same session check.
  routes.route('/', subscriptionRoutes(deps));

  return routes;
}
