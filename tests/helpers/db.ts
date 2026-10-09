import { openPgliteDb, type PgliteDb } from '../../src/dev/pglite-db';

export { migrationFiles } from '../../src/dev/pglite-db';

export type TestDb = PgliteDb;

/** A fresh in-memory Postgres with every migration applied (D31). */
export function createTestDb(): Promise<TestDb> {
  return openPgliteDb();
}
