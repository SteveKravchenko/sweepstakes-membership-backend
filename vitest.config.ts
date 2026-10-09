import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // Sweepstakes time logic must never depend on the machine's zone (D20). Tests run in UTC,
    // like Vercel, so the result is the same on every machine.
    env: { TZ: 'UTC' },
  },
});
