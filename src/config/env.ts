import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { z } from 'zod';
import { EMAIL_TOOL_PROVIDERS } from '../integrations/emailtool/index.js';
import { parseFieldKeys } from '../lib/crypto.js';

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

/** A page of the website, e.g. /reset-password (letters, digits, - _ /; never //host). */
const sitePath = z
  .string()
  .trim()
  .regex(/^\/(?!\/)[\w\-/]{0,99}$/, 'must be a page path like /reset-password');

const origin = z.string().refine((value) => {
  try {
    const url = new URL(value);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.origin === value && (url.protocol === 'https:' || local);
  } catch {
    return false;
  }
}, 'must be an exact https origin like https://voyageforgood.org');

/** The Authorize.Net webhook route (src/routes/webhooks.ts, mounted under /v1). */
export const ANET_WEBHOOK_PATH = '/v1/webhooks/authorize-net';

/**
 * The database server's root CA (Supabase: Database Settings → SSL Configuration → Download
 * certificate) as PEM text. Vercel keeps line breaks; a value pasted with literal "\n" also works.
 * A public certificate, not a secret, but it is still validated so a bad paste fails at start.
 */
export function parseCaCertificate(value: string): string {
  const pem = value.replace(/\r\n/g, '\n').replace(/\\n/g, '\n').trim();
  if (!pem.startsWith('-----BEGIN CERTIFICATE-----')) {
    throw new Error('must be a PEM certificate starting with -----BEGIN CERTIFICATE-----');
  }
  try {
    new X509Certificate(pem);
  } catch {
    throw new Error('is not a readable PEM certificate');
  }
  return `${pem}\n`;
}

const caCertificate = z.string().transform((value, ctx) => {
  try {
    return parseCaCertificate(value);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
});

/** Local alternative to DATABASE_CA_CERT: a path to the downloaded .crt file. */
const caCertificateFile = z.string().transform((path, ctx) => {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    ctx.addIssue({ code: 'custom', message: 'cannot be read (check the path)' });
    return z.NEVER;
  }
  try {
    return parseCaCertificate(text);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
});

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * The database host, or null if DATABASE_URL isn't a valid postgres URL. Never throws: Node's URL
 * error would carry the whole string, password included, into logs.
 */
export function databaseHost(databaseUrl: string): string | null {
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) return null;
  try {
    return new URL(databaseUrl).hostname;
  } catch {
    return null;
  }
}

const envSchema = z
  .object({
    APP_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    DATABASE_URL: z.string().min(1),
    /** Verified TLS to the database (required in staging and production): PEM text… */
    DATABASE_CA_CERT: caCertificate.optional(),
    /** …or, locally, the path to the certificate file. */
    DATABASE_CA_CERT_FILE: caCertificateFile.optional(),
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
    /** Required while PAYMENTS_ENABLED is on (checked below). */
    ANET_API_LOGIN_ID: z.string().min(1).optional(),
    ANET_TRANSACTION_KEY: z.string().min(1).optional(),
    ANET_PUBLIC_CLIENT_KEY: z.string().min(1).optional(),
    /** Webhook Signature Key (M2.3): 128 hex characters, as the Merchant Interface shows it. */
    ANET_SIGNATURE_KEY: z
      .string()
      .regex(/^[0-9A-Fa-f]{128}$/, 'must be the 128-character hex Signature Key')
      .optional(),
    /**
     * This environment's own Authorize.Net webhook address (D64): https://<api host> +
     * ANET_WEBHOOK_PATH, exactly (the router serves no other spelling, e.g. a trailing slash is a
     * 404). The nightly check expects exactly this endpoint, active, with every event we handle.
     * Not a secret.
     */
    ANET_WEBHOOK_URL: z
      .string()
      .refine((value) => {
        try {
          const url = new URL(value);
          return (
            url.protocol === 'https:' &&
            url.pathname === ANET_WEBHOOK_PATH &&
            !url.search &&
            !url.hash &&
            !url.username &&
            !url.password
          );
        } catch {
          return false;
        }
      }, `must be https://<this API host>${ANET_WEBHOOK_PATH}, exactly (no trailing slash)`)
      .optional(),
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
    /**
     * The website pages the emails link to (M3.3). Staging points them at Kirill's hidden test
     * copies (the live pages talk to the live API); production keeps the defaults.
     */
    RESET_PASSWORD_PATH: sitePath.default('/reset-password'),
    ACCOUNT_PATH: sitePath.default('/account'),
    DASHBOARD_PATH: sitePath.default('/dashboard'),
    ENROLLMENT_FORCE_OPEN: z.stringbool().default(false),
    CRON_SECRET: z.string().min(32).optional(),
    /**
     * Scheduled renewal charges (D46). Off unless set to true: the M1 staging demo must never
     * charge renewals, and with it off the cron route doesn't exist even when CRON_SECRET is set.
     */
    BILLING_RUN_ENABLED: z.stringbool().default(false),
    /**
     * Payments (D68). On by default. Off = the live server before the merchant account exists:
     * it starts without Authorize.Net keys, runs the waitlist, emails and pages, and refuses
     * checkout and card changes; the Authorize.Net jobs skip. Renewal charges can't be on.
     */
    PAYMENTS_ENABLED: z.stringbool().default(true),
    /**
     * Staging only: password for the protected test pages (/dev/checkout-kit, /dev/mailbox),
     * user name "staging". Without it staging has no test pages. Refused in production.
     */
    STAGING_ACCESS_PASSWORD: z.string().min(32).optional(),
    /** Set by Vercel on every deployment ("1"): there, APP_ENV must be staging or production. */
    VERCEL: z.string().optional(),
    /** The marketing email tool (E1). Only `noop` is built until the tool is chosen. */
    EMAILTOOL_PROVIDER: z.enum(EMAIL_TOOL_PROVIDERS).default('noop'),
    /** Postmark server token (M3.2, D66): a secret. Unset = emails are only logged or captured. */
    POSTMARK_SERVER_TOKEN: z.string().min(1).optional(),
    /** The sender, e.g. `Voyage for Good <support@voyageforgood.org>` (a verified domain). */
    POSTMARK_FROM: z
      .string()
      .regex(
        /^(?:[^<>@\r\n]+ <[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)$/,
        'must be an address, or a name and <address>',
      )
      .optional(),
    /** Postmark's transactional stream; `outbound` is the server's default one. */
    POSTMARK_MESSAGE_STREAM: z
      .string()
      .regex(/^[a-z0-9-]{1,30}$/)
      .default('outbound'),
    /**
     * The one host the admin page answers on (M4.4), e.g. `api.voyageforgood.org`: an old
     * deployment URL or a *.vercel.app alias then gives 404 for /admin. Unset = any host.
     */
    ADMIN_HOST: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9.-]+(:\d+)?$/, 'must be a host name like api.voyageforgood.org')
      .optional(),
    /**
     * Who gets the alert email (Q20): comma-separated addresses (Elena + the developer). Unset:
     * in production the alerts go to WAITLIST_NOTICE_TO; elsewhere they are only stored and
     * shown on the admin page.
     */
    ALERT_EMAIL_TO: z
      .string()
      .trim()
      .transform((v) =>
        v
          .split(',')
          .map((a) => a.trim())
          .filter(Boolean)
          .join(', '),
      )
      .pipe(
        z
          .string()
          .refine(
            (v) => v.split(', ').every((a) => z.email().safeParse(a).success),
            'must be email addresses separated by commas',
          ),
      )
      .optional(),
    /** Who gets the notice of each waitlist sign-up (M3 decision 8). Unset = no notices. */
    WAITLIST_NOTICE_TO: z.string().trim().pipe(z.email('must be an email address')).optional(),
    /**
     * How the sign-up notices go out (Elena, D87): `each` = one email per sign-up (as before),
     * `daily` = one summary email a day with the previous day's sign-ups (Central Time), `off`.
     */
    WAITLIST_NOTICE_MODE: z
      .string()
      .trim()
      .toLowerCase()
      .pipe(z.enum(['each', 'daily', 'off']))
      .default('each'),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.POSTMARK_SERVER_TOKEN) {
      // Without it every member email would be dropped while looking sent (M3.2 review).
      ctx.addIssue({
        code: 'custom',
        path: ['POSTMARK_SERVER_TOKEN'],
        message: 'is required in production (member emails)',
      });
    }
    if (env.POSTMARK_SERVER_TOKEN && !env.POSTMARK_FROM) {
      ctx.addIssue({
        code: 'custom',
        path: ['POSTMARK_FROM'],
        message: 'is required with POSTMARK_SERVER_TOKEN (the sender address)',
      });
    }
    if (env.PAYMENTS_ENABLED) {
      for (const key of [
        'ANET_API_LOGIN_ID',
        'ANET_TRANSACTION_KEY',
        'ANET_PUBLIC_CLIENT_KEY',
      ] as const) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message:
              'is required while PAYMENTS_ENABLED is on (PAYMENTS_ENABLED=false runs without payments)',
          });
        }
      }
    } else if (env.BILLING_RUN_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['BILLING_RUN_ENABLED'],
        message: 'must be off while PAYMENTS_ENABLED is false (there is nothing to charge with)',
      });
    }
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
    if (env.VERCEL && env.APP_ENV !== 'staging' && env.APP_ENV !== 'production') {
      // A forgotten APP_ENV would default to development: open test pages, no TLS requirement.
      ctx.addIssue({
        code: 'custom',
        path: ['APP_ENV'],
        message: 'must be staging or production on Vercel',
      });
    }
    const pglite = env.DATABASE_URL.startsWith('pglite://');
    const host = pglite ? null : databaseHost(env.DATABASE_URL);
    if (!pglite && !host) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message:
          'is not a valid postgresql:// URL (percent-encode special characters in the password)',
      });
    }
    if (
      host &&
      !LOCAL_HOSTS.has(host) &&
      env.APP_ENV !== 'test' &&
      !env.DATABASE_CA_CERT &&
      !env.DATABASE_CA_CERT_FILE
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_CA_CERT'],
        message: 'is required for a database that is not on this machine (verified TLS)',
      });
    }
    if (env.DATABASE_URL.startsWith('pglite://') && env.APP_ENV !== 'development') {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'pglite:// is for local development only',
      });
    }
    if (env.DATABASE_CA_CERT && env.DATABASE_CA_CERT_FILE) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_CA_CERT_FILE'],
        message: 'set DATABASE_CA_CERT or DATABASE_CA_CERT_FILE, not both',
      });
    }
    if (
      (env.APP_ENV === 'staging' || env.APP_ENV === 'production') &&
      !env.DATABASE_CA_CERT &&
      !env.DATABASE_CA_CERT_FILE
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_CA_CERT'],
        message:
          'is required in staging and production (the database root certificate, for verified TLS)',
      });
    }
    if (env.EMAILTOOL_PROVIDER !== 'noop') {
      // Only the no-op adapter exists until the tool is chosen (E1): fail at start, not per request.
      ctx.addIssue({
        code: 'custom',
        path: ['EMAILTOOL_PROVIDER'],
        message: 'only "noop" is available until the email tool is built (E1)',
      });
    }
    if (
      env.APP_ENV === 'production' &&
      env.ALLOWED_ORIGINS.some((o) => !o.startsWith('https://') || /localhost|127\.0\.0\.1/.test(o))
    ) {
      // A leftover http://localhost:3000 would pass CORS and the CSRF check on the live API.
      ctx.addIssue({
        code: 'custom',
        path: ['ALLOWED_ORIGINS'],
        message: 'must be https websites only in production (no localhost)',
      });
    }
    if (env.STAGING_ACCESS_PASSWORD && env.APP_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['STAGING_ACCESS_PASSWORD'],
        message: 'must not be set in production (no test pages there)',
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
    if (env.ANET_ENV === 'production' && env.APP_ENV !== 'production') {
      // Real cards only in production: never on staging or a developer machine.
      ctx.addIssue({
        code: 'custom',
        path: ['ANET_ENV'],
        message: 'can be production only when APP_ENV is production',
      });
    }
  });

export type AppConfig = z.output<typeof envSchema>;

/** The absolute address of a website page the emails link to (SITE_URL + its path setting). */
export function sitePage(
  config: AppConfig,
  page: 'resetPassword' | 'account' | 'dashboard',
): string {
  const path = {
    resetPassword: config.RESET_PASSWORD_PATH,
    account: config.ACCOUNT_PATH,
    dashboard: config.DASHBOARD_PATH,
  }[page];
  return new URL(path, config.SITE_URL ?? config.ALLOWED_ORIGINS[0]!).toString();
}

/**
 * The Authorize.Net keys. Only for code that runs while payments are on (the config then requires
 * them); with payments off it throws, so a missed check fails loudly instead of calling out.
 */
export function anetKeys(config: AppConfig): {
  apiLoginId: string;
  transactionKey: string;
  publicClientKey: string;
} {
  const apiLoginId = config.ANET_API_LOGIN_ID;
  const transactionKey = config.ANET_TRANSACTION_KEY;
  const publicClientKey = config.ANET_PUBLIC_CLIENT_KEY;
  if (!config.PAYMENTS_ENABLED || !apiLoginId || !transactionKey || !publicClientKey) {
    throw new Error('Payments are off (PAYMENTS_ENABLED=false): no Authorize.Net keys');
  }
  return { apiLoginId, transactionKey, publicClientKey };
}

/** The CA certificate the database connection must verify against, if any. */
export function databaseCa(config: AppConfig): string | undefined {
  return config.DATABASE_CA_CERT ?? config.DATABASE_CA_CERT_FILE;
}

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
