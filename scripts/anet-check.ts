/**
 * `pnpm anet:check` — checks the Authorize.Net values in .env.local (human-run; it makes two
 * read-only calls to Authorize.Net: authenticateTest and getMerchantDetails). Never prints the
 * API Login ID or the Transaction Key.
 */
import { loadConfig } from '../src/config/env';
import { checkAnetCredentials } from '../src/dev/anet-check';

try {
  for (const line of await checkAnetCredentials(loadConfig())) console.log(line);
} catch (error) {
  console.error(`Check failed: ${(error as Error).message}`);
  process.exitCode = 1;
}
