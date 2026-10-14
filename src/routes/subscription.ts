import { eq } from 'drizzle-orm';
import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../create-app.js';
import { BILLING_PERIODS, members } from '../db/schema.js';
import {
  payMissedPayment,
  requireLiveMembership,
  subscriptionView,
  updateCard,
  type CardDeps,
  type SubscriptionView,
} from '../domain/billing/account.js';
import {
  cancelPlanChange,
  loadDowngradesAllowed,
  previewPlanChange,
  requestPlanChange,
  turnRenewalOff,
  turnRenewalOn,
} from '../domain/billing/lifecycle.js';
import { loadBillingPolicy } from '../domain/billing/renewals.js';
import { acceptNonce } from '../domain/checkout/input.js';
import {
  enforce,
  hit,
  overLimit,
  RATE_LIMITS,
  rateLimitKey,
  type RateLimitRule,
} from '../domain/security/rate-limit.js';
import { clientIp, readJson, type AppEnv } from '../http/index.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';

const planBody = z.object({
  tier: z.string().min(1).max(40),
  period: z.enum(BILLING_PERIODS),
});
const cardBody = z.object({ opaqueData: acceptNonce });

/**
 * The account page's subscription actions (M2.4, 04 §5; the ManageSubscription component, M3).
 * Mounted inside meRoutes, after its session check. Every change needs a confirmed email (D42)
 * and is rate limited per member. Each answer carries the updated subscription summary.
 *
 * - GET    /me/subscription                 summary (status, next billing date, pending change, card)
 * - POST   /me/subscription/cancel          renewal off: access until the paid time ends (REQ-SUB-2)
 * - POST   /me/subscription/resume          renewal back on before then
 * - POST   /me/subscription/change/preview  { tier, period } → what would change, nothing stored
 * - POST   /me/subscription/change          { tier, period } → from the next billing date (A11)
 * - DELETE /me/subscription/change          undo the waiting change
 * - PUT    /me/payment-method               { opaqueData } → new card; past due → fix charge
 * - POST   /me/subscription/fix             past due: pay the missed charge with the card on file
 */
export function subscriptionRoutes(deps: AppDeps): Hono<AppEnv> {
  const { db, clock, config } = deps;
  const routes = new Hono<AppEnv>();

  const verifiedEmail: MiddlewareHandler<AppEnv> = async (c, next) => {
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
  const limited =
    (scope: string, rule: RateLimitRule): MiddlewareHandler<AppEnv> =>
    async (c, next) => {
      await enforce(
        db,
        rateLimitKey(config.LOOKUP_HMAC_KEY, scope, c.get('memberId')),
        rule,
        clock.now(),
      );
      await next();
    };
  const action = limited('account-action', RATE_LIMITS.accountActionsPerMember);

  const view = async (memberId: string): Promise<SubscriptionView | null> =>
    subscriptionView({ db, policy: await loadBillingPolicy(db, clock.now()) }, memberId);
  const planDeps = async () => ({
    db,
    clock,
    downgradesAllowed: await loadDowngradesAllowed(db, clock.now()),
  });

  routes.get('/me/subscription', async (c) => {
    return c.json({ subscription: await view(c.get('memberId')) });
  });

  routes.post('/me/subscription/cancel', verifiedEmail, action, async (c) => {
    const memberId = c.get('memberId');
    const m = await requireLiveMembership(db, memberId);
    await turnRenewalOff({ db, clock }, m.id, 'member');
    return c.json({ subscription: await view(memberId) });
  });

  routes.post('/me/subscription/resume', verifiedEmail, action, async (c) => {
    const memberId = c.get('memberId');
    const m = await requireLiveMembership(db, memberId);
    await turnRenewalOn({ db, clock }, m.id, 'member');
    return c.json({ subscription: await view(memberId) });
  });

  routes.post('/me/subscription/change/preview', verifiedEmail, async (c) => {
    const { tier, period } = await readJson(c, planBody);
    const m = await requireLiveMembership(db, c.get('memberId'));
    const preview = await previewPlanChange(await planDeps(), m.id, {
      tierCode: tier,
      billingPeriod: period,
    });
    return c.json({ preview });
  });

  routes.post('/me/subscription/change', verifiedEmail, action, async (c) => {
    const memberId = c.get('memberId');
    const { tier, period } = await readJson(c, planBody);
    const m = await requireLiveMembership(db, memberId);
    await requestPlanChange(await planDeps(), m.id, { tierCode: tier, billingPeriod: period });
    return c.json({ subscription: await view(memberId) });
  });

  routes.delete('/me/subscription/change', verifiedEmail, action, async (c) => {
    const memberId = c.get('memberId');
    const m = await requireLiveMembership(db, memberId);
    await cancelPlanChange({ db, clock }, m.id);
    return c.json({ subscription: await view(memberId) });
  });

  const cardDeps = async (): Promise<CardDeps> => ({
    db,
    clock,
    gateway: deps.gateway,
    policy: await loadBillingPolicy(db, clock.now()),
    billingEnabled: config.BILLING_RUN_ENABLED,
  });

  // Each card update is a $0 check at the bank. Against card testing (review of D55): per
  // member 5 an hour and 10 a day, per IP 20 an hour, and after 3 declined cards in a day no
  // more tries that day (ALERT, so support can look at the account).
  routes.put(
    '/me/payment-method',
    verifiedEmail,
    limited('card-update', RATE_LIMITS.cardUpdatePerMember),
    limited('card-update-day', RATE_LIMITS.cardUpdatePerMemberDay),
    async (c) => {
      const memberId = c.get('memberId');
      const now = clock.now();
      const key = (scope: string, value: string) =>
        rateLimitKey(config.LOOKUP_HMAC_KEY, scope, value);
      await enforce(db, key('card-update-ip', clientIp(c)), RATE_LIMITS.cardUpdatePerIp, now);
      const declines = key('card-declines', memberId);
      if (await overLimit(db, declines, RATE_LIMITS.cardDeclinesPerMember, now)) {
        log.error('ALERT: card updates stopped after repeated declines', { memberId });
        throw new ApiError(
          429,
          'RATE_LIMITED',
          'Too many declined cards. Please try again tomorrow or contact support.',
        );
      }
      const { opaqueData } = await readJson(c, cardBody);
      let result;
      try {
        result = await updateCard(await cardDeps(), memberId, opaqueData);
      } catch (error) {
        if (error instanceof ApiError && error.code === 'CARD_DECLINED') {
          await hit(db, declines, RATE_LIMITS.cardDeclinesPerMember, now);
        }
        throw error;
      }
      return c.json({ ...result, subscription: await view(memberId) });
    },
  );

  // Pay the missed charge with the card on file (after `retry_later`, or once the bank's reason
  // for refusing is gone). Same one-try-per-billing-date rule as every other charge.
  routes.post('/me/subscription/fix', verifiedEmail, action, async (c) => {
    const memberId = c.get('memberId');
    const fix = await payMissedPayment(await cardDeps(), memberId);
    return c.json({ fix, subscription: await view(memberId) });
  });

  return routes;
}
