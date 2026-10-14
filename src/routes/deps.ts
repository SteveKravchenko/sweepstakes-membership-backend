/** Builds the domain modules' deps from the app's (shared by routes and crons). */
import type { AppDeps } from '../create-app.js';
import { sendWelcomePasswordLink } from '../domain/auth/index.js';
import type { EventDeps } from '../domain/billing/webhooks.js';
import type { LedgerDeps } from '../domain/entries/ledger.js';
import { log } from '../lib/log.js';
import { authDepsFrom } from './auth.js';

export function ledgerDepsFrom({ db, clock, config }: AppDeps): LedgerDeps {
  return { db, clock, lookupKey: config.LOOKUP_HMAC_KEY };
}

/** Webhook processing: a membership started by a webhook gets its set-password link (D40). */
export function eventDepsFrom(deps: AppDeps): EventDeps {
  const { db, clock, gateway, config } = deps;
  return {
    db,
    clock,
    gateway,
    config,
    onActivated: async (memberId) => {
      await sendWelcomePasswordLink(authDepsFrom(deps), memberId, clock.now()).catch(
        (error: unknown) => log.error('Set-password email failed', { memberId, error }),
      );
    },
  };
}
