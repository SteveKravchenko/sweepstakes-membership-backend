import { Hono } from 'hono';
import { ANET_WEBHOOK_PATH } from '../config/env.js';
import type { AppDeps } from '../create-app.js';
import {
  anetNotification,
  processBillingEvent,
  storeNotification,
  storeUnreadable,
  verifyAnetSignature,
} from '../domain/billing/webhooks.js';
import { processEntryJobs } from '../domain/entries/ledger.js';
import { ApiError } from '../lib/errors.js';
import { log } from '../lib/log.js';
import { eventDepsFrom, ledgerDepsFrom } from './deps.js';

/**
 * Authorize.Net webhooks (M2.3, 08 §10): `POST /v1/webhooks/authorize-net`. Exists only with
 * ANET_SIGNATURE_KEY set. Wrong or missing signature → 401 and nothing stored. A verified
 * notification is stored before the 200 (a repeat delivery is answered 200 and ignored), then
 * processed at once; anything that can't apply yet is retried by `/v1/cron/billing-events`. A
 * signed notification we can't read is stored for review with an ALERT and still answered 200.
 */
export function webhookRoutes(deps: AppDeps): Hono {
  const routes = new Hono();

  // Mounted under /v1: the path is ANET_WEBHOOK_PATH, which the nightly check expects.
  routes.post(ANET_WEBHOOK_PATH.replace(/^\/v1/, ''), async (c) => {
    const key = deps.config.ANET_SIGNATURE_KEY;
    // Payments off (D68): nothing to notify about, and nothing could process it.
    if (!key || !deps.config.PAYMENTS_ENABLED) throw new ApiError(404, 'NOT_FOUND', 'Not found');
    const raw = new Uint8Array(await c.req.arrayBuffer());
    if (!verifyAnetSignature(raw, c.req.header('X-ANET-Signature'), key)) {
      log.warn('Webhook refused: bad or missing signature');
      throw new ApiError(401, 'UNAUTHORIZED', 'Invalid signature');
    }
    let parsed;
    try {
      parsed = anetNotification.parse(JSON.parse(Buffer.from(raw).toString('utf8')));
    } catch {
      await storeUnreadable(deps.db, raw, deps.clock.now());
      return c.json({ ok: true });
    }

    const stored = await storeNotification(deps.db, parsed, deps.clock.now());
    if (!stored.duplicate) {
      // Stored first, so a problem here only means "try again later", never a lost event.
      try {
        const { memberId } = await processBillingEvent(eventDepsFrom(deps), stored.id);
        if (memberId) await processEntryJobs(ledgerDepsFrom(deps), { memberId });
      } catch (error) {
        log.error('Webhook processing deferred to the hourly pass', { eventId: stored.id, error });
      }
    }
    return c.json({ ok: true });
  });

  return routes;
}
