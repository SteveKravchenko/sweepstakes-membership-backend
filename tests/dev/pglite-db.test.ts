import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openPgliteDb } from '../../src/dev/pglite-db';

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

describe('local PGlite database (DATABASE_URL=pglite://…)', () => {
  it('works on a fresh checkout where the parent folders do not exist yet', async () => {
    root = await mkdtemp(join(tmpdir(), 'vfg-pglite-'));
    const dataDir = join(root, '.data', 'dev-db');

    const first = await openPgliteDb(dataDir);
    const { rows } = await first.pg.query<{ n: number }>(
      'select count(*)::int as n from app.tiers',
    );
    expect(rows[0]!.n).toBe(3);
    await first.pg.close();

    // A restart reuses the data and applies no migration twice.
    const second = await openPgliteDb(dataDir);
    const again = await second.pg.query<{ n: number }>('select count(*)::int as n from app.tiers');
    expect(again.rows[0]!.n).toBe(3);
    await second.pg.close();
  }, 60_000); // opens a file-based database twice (with migrations): slower than the default 5 s
});
