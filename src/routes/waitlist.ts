import { Hono } from 'hono';
import { z } from 'zod';
import type { AppDeps } from '../create-app.js';
import { contactFields, normalizeEmail } from '../domain/members/contact.js';
import { enforce, RATE_LIMITS, rateLimitKey } from '../domain/security/rate-limit.js';
import { joinWaitlist, recordEmailToolEvents } from '../domain/waitlist/index.js';
import { clientIp, readJson } from '../http/index.js';
import { emailToolFor } from '../integrations/emailtool/index.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';

/**
 * `vfg_hp` is the honeypot: a hidden field with a name browsers don't autofill (a field called
 * "company" gets filled in by autofill and would drop real people, review of D53). The form sets
 * `autocomplete="off"` on it; only bots fill it in (REQ-WL-6). An odd `sourcePage` is stored as
 * unknown instead of losing the sign-up.
 */
const waitlistBody = z.object({
  email: contactFields.email,
  sourcePage: z.string().max(500).optional(),
  vfg_hp: z.string().max(500).optional(),
});
const PAGE_PATH = /^\/[\w\-/]{0,199}$/;

/**
 * The waitlist (M2.6): `POST /v1/waitlist` from the Framer WaitlistForm (footer,
 * /join-the-movement, /join; K2). Always 202 for a valid request: the answer never says whether
 * the email was already on the list. `POST /v1/webhooks/email-tool/:provider`: unsubscribes from
 * the email tool; refused until a tool is chosen (E1).
 */
export function waitlistRoutes(deps: AppDeps): Hono {
  const { db, clock, config } = deps;
  const routes = new Hono();
  const key = (scope: string, value: string) => rateLimitKey(config.LOOKUP_HMAC_KEY, scope, value);

  routes.post('/waitlist', async (c) => {
    const body = await readJson(c, waitlistBody);
    if (body.vfg_hp) {
      // Counted in the logs (no email), so false positives would show.
      log.warn('Waitlist honeypot filled; ignored');
      return c.json({ ok: true }, 202);
    }
    const ip = clientIp(c);
    const now = clock.now();
    await enforce(db, key('waitlist-ip', ip), RATE_LIMITS.waitlistPerIp, now);
    await enforce(
      db,
      key('waitlist-email', normalizeEmail(body.email)),
      RATE_LIMITS.waitlistPerEmail,
      now,
    );
    await joinWaitlist(deps, {
      email: body.email,
      sourcePage: body.sourcePage && PAGE_PATH.test(body.sourcePage) ? body.sourcePage : null,
      ip,
      userAgent: c.req.header('User-Agent') ?? null,
    });
    return c.json({ ok: true }, 202);
  });

  routes.post('/webhooks/email-tool/:provider', async (c) => {
    const tool = emailToolFor(config.EMAILTOOL_PROVIDER);
    if (tool.provider === 'noop' || c.req.param('provider') !== tool.provider) {
      throw new ApiError(404, 'NOT_FOUND', 'Not found');
    }
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (!tool.verifyWebhook(raw, c.req.raw.headers)) {
      throw new ApiError(401, 'UNAUTHORIZED', 'Invalid signature');
    }
    const result = await recordEmailToolEvents(deps, tool.parseWebhook(raw), 'emailtool_webhook');
    return c.json({ ok: true, ...result });
  });

  return routes;
}
