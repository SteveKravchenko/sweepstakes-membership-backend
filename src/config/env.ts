import { z } from 'zod';
import { parseFieldKeys } from '../lib/crypto';

/**
 * Environment configuration (04-architecture.md §11). Values come from Vercel / .env.local and
 * are never logged. Validation errors name the variable, never its value.
 */

const MIN_KEY_BYTES = 32;

const base64Key = (name: string) =>
  z.string().transform((value, ctx) => {
    const key = Buffer.from(value, 'base64');
    if (key.length < MIN_KEY_BYTES) {
      ctx.addIssue({
        code: 'custom',
        message: `${name} must be at least 32 bytes, base64-encoded`,
      });
      return z.NEVER;
    }
    return key;
  });

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.origin === value && (url.protocol === 'https:' || local);
  } catch {
    return false;
  }
}, 'must be an exact https origin like https://voyageforgood.org');

const envSchema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1),
    FIELD_ENCRYPTION_KEYS: z.string().transform((value, ctx) => {
      try {
        return parseFieldKeys(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
        return z.NEVER;
      }
    }),
    LOOKUP_HMAC_KEY: base64Key('LOOKUP_HMAC_KEY'),
    SESSION_SECRET: base64Key('SESSION_SECRET'),
    ANET_ENV: z.enum(['sandbox', 'production']),
    ANET_API_LOGIN_ID: z.string().min(1),
    ANET_TRANSACTION_KEY: z.string().min(1),
    ANET_PUBLIC_CLIENT_KEY: z.string().min(1),
    ANET_SIGNATURE_KEY: z.string().min(1).optional(),
    ALLOWED_ORIGINS: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      )
      .pipe(z.array(origin).min(1)),
    /** Website origin for links in emails (the /reset-password page). Default: first ALLOWED_ORIGINS. */
    SITE_URL: origin.optional(),
    ENROLLMENT_FORCE_OPEN: z.stringbool().default(false),
    CRON_SECRET: z.string().min(32).optional(),
    POSTMARK_SERVER_TOKEN: z.string().min(1).optional(),
    POSTMARK_FROM: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (
      env.ENROLLMENT_FORCE_OPEN &&
      (env.APP_ENV === 'production' || env.ANET_ENV === 'production')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ENROLLMENT_FORCE_OPEN'],
        message: 'is for sandbox testing only and must be false in production',
      });
    }
    if (env.DATABASE_URL.startsWith('pglite://') && env.APP_ENV !== 'development') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'pglite:// is for local development only',
      });
    }
    if (env.APP_ENV === 'staging' || env.APP_ENV === 'production') {
      // Emailed password links must point at the real website, never localhost (D40 review).
      const site = env.SITE_URL ? new URL(env.SITE_URL) : null;
      if (
        !site ||
        site.protocol !== 'https:' ||
        ['localhost', '127.0.0.1'].includes(site.hostname)
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['SITE_URL'],
          message:
            'is required in staging and production (the https website, e.g. https://voyageforgood.org)',
        });
      }
    }
    if (env.APP_ENV === 'production' && env.ANET_ENV !== 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['ANET_ENV'],
        message: 'must be production when APP_ENV is production',
      });
    }
  });

export type AppConfig = z.output<typeof envSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Validates the environment. Empty values count as missing. */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ''),
  );
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || 'environment';
      if (issue.code === 'invalid_type') return `${name} is required`;
      return issue.message.startsWith(name) ? issue.message : `${name} ${issue.message}`;
    });
    throw new ConfigError(`Invalid configuration: ${problems.join('; ')}`);
  }
  return result.data;
}
