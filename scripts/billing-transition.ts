/**
 * Hands legacy ARB memberships over to our renewal scheduler (D46). Run by a human.
 *
 *   pnpm billing:transition list                          # database only, no Authorize.Net call
 *   pnpm billing:transition plan <membershipId>           # Authorize.Net READ calls (needs the user's OK)
 *   pnpm billing:transition handover <membershipId> --cancel-arb
 *                                                         # CANCELS ARB subscriptions (needs the user's OK)
 *
 * Every Authorize.Net call needs the user's approval for that step (A5, company policy), and
 * the production account is never used from here. Reads DATABASE_URL and the Authorize.Net
 * settings from .env.local. Prints ids and statuses only, no personal data.
 */
import { anetKeys, databaseCa, loadConfig } from '../src/config/env';
import { createDb, type Db } from '../src/db/client';
import { handOverToBackend, listArbMemberships } from '../src/domain/billing/transition';
import { AuthorizeNetGateway } from '../src/integrations/authorizenet/gateway';
import { systemClock } from '../src/lib/time';

const [command, membershipId, ...flags] = process.argv.slice(2);
const config = loadConfig();

if (config.ANET_ENV !== 'sandbox' && command !== 'list') {
  console.error('Refused: this script only talks to the Authorize.Net sandbox.');
  process.exit(1);
}

async function openDb(): Promise<{ db: Db; close: () => Promise<void> }> {
  if (!config.DATABASE_URL.startsWith('pglite://')) {
    return {
      db: createDb(config.DATABASE_URL, { caCertificate: databaseCa(config) }),
      close: () => Promise.resolve(),
    };
  }
  const { openPgliteDb } = await import('../src/dev/pglite-db');
  const { pg, db } = await openPgliteDb(config.DATABASE_URL.slice('pglite://'.length));
  return { db, close: () => pg.close() };
}

const { db, close } = await openDb();
try {
  if (command === 'list') {
    const rows = await listArbMemberships(db);
    if (rows.length === 0)
      console.log('No memberships left on ARB: every membership is billed by the backend.');
    else console.table(rows);
  } else if ((command === 'plan' || command === 'handover') && membershipId) {
    const gateway = new AuthorizeNetGateway({
      environment: config.ANET_ENV,
      apiLoginId: anetKeys(config).apiLoginId,
      transactionKey: anetKeys(config).transactionKey,
    });
    // `plan` only reads (Authorize.Net and the database); `handover` may cancel and switch.
    const readOnly = command === 'plan';
    const cancelArb = command === 'handover' && flags.includes('--cancel-arb');
    const result = await handOverToBackend({ db, clock: systemClock, gateway }, membershipId, {
      cancelArb,
      readOnly,
      actor: 'script:billing-transition',
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.kind === 'refused') process.exitCode = 2;
  } else {
    console.error(
      'Usage: pnpm billing:transition list | plan <membershipId> | handover <membershipId> --cancel-arb',
    );
    process.exitCode = 1;
  }
} finally {
  await close();
}
