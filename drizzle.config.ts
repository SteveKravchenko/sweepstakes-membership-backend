import { defineConfig } from 'drizzle-kit';

// Generates SQL migrations only (`pnpm db:generate`). They are applied to a hosted project by a
// human with the Supabase CLI (company policy), never by the AI.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './supabase/migrations',
  migrations: { prefix: 'supabase' },
  schemaFilter: ['app'],
});
