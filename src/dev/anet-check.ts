/**
 * Credential check for local setup (human-run via `pnpm anet:check`; it calls Authorize.Net).
 * Answers "are my keys right?" without the Merchant Interface. Prints results only: never the
 * API Login ID or the Transaction Key. It does print the account's Public Client Key, which
 * Authorize.Net documents as public ("you may safely store [it] in a website").
 */
import { anetKeys, type AppConfig } from '../config/env.js';
import { AuthorizeNetClient, listOf, str } from '../integrations/authorizenet/client.js';

export async function checkAnetCredentials(
  config: AppConfig,
  fetchImpl?: typeof fetch,
): Promise<string[]> {
  const client = new AuthorizeNetClient({
    environment: config.ANET_ENV,
    apiLoginId: anetKeys(config).apiLoginId,
    transactionKey: anetKeys(config).transactionKey,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
  const lines: string[] = [`Environment: ${config.ANET_ENV}`];

  const auth = await client.call('authenticateTest', {});
  if (auth.resultCode !== 'Ok') {
    const code = auth.messages[0]?.code ?? 'unknown';
    lines.push(`1. API Login ID + Transaction Key: FAILED (${code})`);
    lines.push(
      code === 'E00007'
        ? '   → Wrong API Login ID or Transaction Key, or keys from the other environment (sandbox vs production).'
        : '   → See docs/08 for this error code.',
    );
    return lines;
  }
  lines.push('1. API Login ID + Transaction Key: OK');

  const details = await client.call('getMerchantDetails', {});
  if (details.resultCode !== 'Ok') {
    lines.push(`2. Account details: FAILED (${details.messages[0]?.code ?? 'unknown'})`);
    return lines;
  }
  const body = details.body;
  // JSON may carry it as a boolean or as the string "true".
  const testMode = body.isTestMode === true || str(body.isTestMode) === 'true';
  lines.push(
    `2. Test Mode: ${testMode ? 'ON  → switch it OFF (Live), see docs/09 §2.6' : 'off (Live) - good'}`,
  );
  const brands = listOf(body.paymentMethods, 'paymentMethod').map(str).filter(Boolean);
  lines.push(`3. Accepted payment methods: ${brands.length ? brands.join(', ') : '(none listed)'}`);

  const accountKey = str(body.publicClientKey);
  if (!accountKey) {
    lines.push(
      '4. Public Client Key: none generated on this account yet → generate one (docs/09 §2.5)',
    );
  } else if (accountKey === config.ANET_PUBLIC_CLIENT_KEY) {
    lines.push('4. Public Client Key in .env.local: MATCHES the account');
  } else {
    lines.push('4. Public Client Key in .env.local: DOES NOT MATCH the account.');
    lines.push(`   The account's key (public, safe to copy) is: ${accountKey}`);
    lines.push('   → Put it after ANET_PUBLIC_CLIENT_KEY= in .env.local, save, restart pnpm dev.');
  }
  return lines;
}
