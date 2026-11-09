/**
 * Structured logger that masks PII (REQ-SEC-5). Use it instead of console.* everywhere.
 *
 * - Fields whose key looks sensitive (dob, phone, address, nonce, token, card…) are replaced.
 * - Emails in any string are masked to `j***@domain`; formatted phone numbers are replaced.
 * - Errors are logged as name + masked message + code. Never the stack or `detail`, which can
 *   hold whole rows.
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
type Fields = Record<string, unknown>;

export interface Logger {
  debug(message: string, fields?: Fields): void;
  info(message: string, fields?: Fields): void;
  warn(message: string, fields?: Fields): void;
  error(message: string, fields?: Fields): void;
  child(fields: Fields): Logger;
}

export type LogSink = (level: Level, line: string) => void;

const REDACTED = '[REDACTED]';

/** Matched against the key lower-cased with `_`/`-` removed, so `first_name` = `firstName`. */
const SENSITIVE_KEY_PARTS = [
  'dob',
  'birth',
  'phone',
  'address',
  'street',
  'city',
  'zip',
  'postal',
  'ssn',
  'firstname',
  'lastname',
  'fullname',
  'nonce',
  'opaque',
  'datavalue',
  'card',
  'cvv',
  'cvc',
  'token',
  'secret',
  'password',
  'authorization',
  'cookie',
  'signature',
  'transactionkey',
  'useragent',
];
/** Exact keys only: a substring "ip" would also hide e.g. "membership". */
const SENSITIVE_KEYS_EXACT = new Set(['ip', 'clientip', 'remoteip', 'iphash', 'ipenc', 'emailenc']);

function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[^a-z0-9]/g, '');
  return SENSITIVE_KEYS_EXACT.has(k) || SENSITIVE_KEY_PARTS.some((part) => k.includes(part));
}

const EMAIL = /([A-Za-z0-9._%+'-])[A-Za-z0-9._%+'-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const PHONE = /(\+1\d{10}\b|\(\d{3}\)\s?\d{3}-\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b)/g;

export function maskEmail(email: string): string {
  return email.replace(EMAIL, '$1***@$2');
}

export function maskText(text: string): string {
  return maskEmail(text).replace(PHONE, '[PHONE]');
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[DEPTH]';
  if (typeof value === 'string') return maskText(value);
  if (value instanceof Error) {
    // Query errors (e.g. Drizzle's DrizzleQueryError) put every SQL parameter in the message:
    // names, addresses, password hashes. Keep only the database's own error (D40 review).
    const isQueryError = 'query' in value || 'params' in value || /\bparams:/.test(value.message);
    const source = isQueryError && value.cause instanceof Error ? value.cause : value;
    const code = (source as { code?: unknown }).code ?? (value as { code?: unknown }).code;
    const message =
      isQueryError && source === value ? 'Database query failed' : maskText(source.message);
    return {
      name: value.name,
      message,
      ...(typeof code === 'string' || typeof code === 'number' ? { code } : {}),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Fields = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = isSensitiveKey(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

const consoleSink: LogSink = (level, line) => {
  // The one place allowed to write to the console.
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
};

export function createLogger(sink: LogSink = consoleSink, base: Fields = {}): Logger {
  const write = (level: Level, message: string, fields?: Fields) => {
    const entry = {
      level,
      time: new Date().toISOString(),
      msg: maskText(message),
      ...(redact({ ...base, ...fields }) as Fields),
    };
    sink(level, JSON.stringify(entry));
  };
  return {
    debug: (m, f) => write('debug', m, f),
    info: (m, f) => write('info', m, f),
    warn: (m, f) => write('warn', m, f),
    error: (m, f) => write('error', m, f),
    child: (fields) => createLogger(sink, { ...base, ...fields }),
  };
}

export const log = createLogger();
