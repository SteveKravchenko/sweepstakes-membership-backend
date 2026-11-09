import type { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import * as schema from '../../src/db/schema';
import { openPgliteDb, type PgliteDb } from '../../src/dev/pglite-db';

export { migrationFiles } from '../../src/dev/pglite-db';

export type TestDb = PgliteDb;

/** A fresh in-memory Postgres with every migration applied (D31). */
export function createTestDb(): Promise<TestDb> {
  return openPgliteDb();
}

/**
 * An independent copy of a migrated database: much faster than migrating a fresh one, for
 * tests that each need an empty database of their own.
 */
export async function cloneTestDb(template: TestDb): Promise<TestDb> {
  const pg = (await template.pg.clone()) as PGlite;
  return { pg, db: drizzle(pg, { schema }) };
}
