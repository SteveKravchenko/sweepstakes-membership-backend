import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The Framer code components import `framer`, which only the Framer editor provides.
  resolve: {
    alias: [
      {
        find: /^framer$/,
        replacement: fileURLToPath(new URL('./framer/tests/framer-stub.ts', import.meta.url)),
      },
    ],
  },
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts', 'framer/tests/**/*.test.{ts,tsx}'],
    environment: 'node',
    // Sweepstakes time logic must never depend on the machine's zone (D20). Tests run in UTC,
    // like Vercel, so the result is the same on every machine.
    env: { TZ: 'UTC' },
    // Each test file migrates its own in-memory Postgres (PGlite). With ~45 files in parallel on
    // a small machine that can take longer than the 5 s / 10 s defaults: time, not a failure.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
