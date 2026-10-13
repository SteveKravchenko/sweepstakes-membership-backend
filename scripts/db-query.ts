/**
 * Local development only: runs ONE READ-ONLY query against the local PGlite database and
 * prints the rows. Stop `pnpm dev` first (only one process can open the database folder).
 *
 *   pnpm db:query "select state, invoice_number from app.checkout_attempts"
 *
 * Reads DATABASE_URL from .env.local; it must be pglite://<folder>. The query runs inside a
 * read-only transaction, so it can't change anything. Synthetic test data only.
 */
import { openPgliteDb } from '../src/dev/pglite-db';

const url = process.env.DATABASE_URL ?? '';
const query = process.argv.slice(2).join(' ').trim();

if (!url.startsWith('pglite://')) {
  console.error('DATABASE_URL must be pglite://<folder> (local development only).');
  process.exit(1);
}
if (!query) {
  console.error('Usage: pnpm db:query "select ..."');
  process.exit(1);
}

const { pg } = await openPgliteDb(url.slice('pglite://'.length));
try {
  const result = await pg.transaction(async (tx) => {
    await tx.exec('set transaction read only');
    return tx.query<Record<string, unknown>>(query);
  });
  if (result.rows.length === 0) console.log('(no rows)');
  else console.table(result.rows);
} catch (error) {
  console.error(`Query failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await pg.close();
}
