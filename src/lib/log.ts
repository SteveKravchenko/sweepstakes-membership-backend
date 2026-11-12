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

/** A raised ALERT, already masked: the text after "ALERT:" and its fields (Q20). */
export interface AlertRecord {
  message: string;
  context: Fields;
  at: Date;
}
type AlertListener = (alert: AlertRecord) => void;
const alertListeners = new Set<AlertListener>();

/**
 * Called for every error message that starts with "ALERT:" (Q20: the alert email). The record is
 * masked like the log line. A listener must not throw; if it does, the alert is still logged.
 * Returns a function that removes the listener.
 */
export function onAlert(listener: AlertListener): () => void {
  alertListeners.add(listener);
  return () => alertListeners.delete(listener);
}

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
    if (level === 'error' && message.startsWith('ALERT:') && alertListeners.size > 0) {
      const alert = {
        message: maskText(message.slice('ALERT:'.length).trim()),
        context: redact({ ...base, ...fields }) as Fields,
        at: new Date(),
      };
      for (const listener of alertListeners) {
        try {
          listener(alert);
        } catch {
          // The alert is in the log line already.
        }
      }
    }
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

const lastAlerts = new Map<string, { at: number; repeats: number }>();

/**
 * An ALERT that people outside could repeat at will (wrong admin passwords, a request that reads
 * a broken setting): raised at most once per `everyMs` for the same key in this server instance.
 * The repeats in between are counted and reported with the next one (review of D92, M2/L7).
 */
export function alertAtMostEvery(
  key: string,
  everyMs: number,
  message: string,
  fields: Fields = {},
): void {
  const now = Date.now();
  const last = lastAlerts.get(key);
  if (last && now - last.at < everyMs) {
    last.repeats += 1;
    return;
  }
  if (lastAlerts.size >= 1000) lastAlerts.clear();
  lastAlerts.set(key, { at: now, repeats: 0 });
  log.error(
    `ALERT: ${message}`,
    last?.repeats ? { ...fields, repeatsBefore: last.repeats } : fields,
  );
}
