/**
 * Subscriber exports from the email tool (REQ-WL-5): the waitlist fallback import and the July 1
 * subscriber-list upload (D39). Exports are accepted as the tools produce them: the delimiter
 * (comma, semicolon or tab), the email column and the subscription information are found by
 * their usual names (Mailchimp, Kit, Klaviyo, Brevo), case-insensitively. Nothing here touches
 * the database.
 *
 * Safe by default (review of D53): only a status the tools use for "subscribed" counts as on
 * the list; any other status is `other` (off the list, shown to the admin). Dates without a time
 * zone are Central Time (the sweepstakes clock), and a date without a time is the END of that CT
 * day. A date we can't read means "unsubscribed, date unknown", never "still subscribed".
 */
import { addDays, ctToInstant, isValidDate } from '../../lib/time.js';

/** Exports larger than this are refused (an upload is a few thousand rows). */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024;
export const MAX_EXPORT_ROWS = 200_000;

export class CsvError extends Error {
  override name = 'CsvError';
}

/** The delimiter used outside quotes in the header line: comma unless `;` or tab win. */
function sniffDelimiter(text: string): string {
  const end = text.search(/\r|\n/);
  const header = end < 0 ? text : text.slice(0, end);
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let quoted = false;
  for (const ch of header) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch in counts) counts[ch as keyof typeof counts]++;
  }
  return counts[';'] > counts[','] && counts[';'] >= counts['\t']
    ? ';'
    : counts['\t'] > counts[',']
      ? '\t'
      : ',';
}

/** RFC 4180: quoted fields, "" inside quotes, CRLF or LF, a leading byte order mark. */
export function parseCsv(text: string, delimiter?: string): string[][] {
  if (Buffer.byteLength(text, 'utf8') > MAX_EXPORT_BYTES) throw new CsvError('File too large');
  const input = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const sep = delimiter ?? sniffDelimiter(input);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (quoted) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((f) => f !== '')) rows.push(row);
      row = [];
      if (rows.length > MAX_EXPORT_ROWS + 1) throw new CsvError('Too many rows');
    } else field += ch;
  }
  if (quoted) throw new CsvError('Unterminated quoted field');
  row.push(field);
  if (row.some((f) => f !== '')) rows.push(row);
  return rows;
}

const EMAIL_COLUMNS = [
  'email',
  'email address',
  'e-mail',
  'e-mail address',
  'email_address',
  'emailaddress',
];
const STATUS_COLUMNS = [
  'status',
  'subscription status',
  'member status',
  'email status',
  'subscriber status',
  'email marketing consent',
];
const UNSUBSCRIBED_AT_COLUMNS = [
  'unsub_time',
  'unsubscribed_at',
  'unsubscribed at',
  'unsubscribe date',
  'unsubscribed date',
  'date unsubscribed',
  'unsubscribed_on',
];
/** Brevo marks unsubscribed contacts with a true/false column. */
const BLOCKED_COLUMNS = ['blacklisted', 'blocklisted', 'email_blacklisted'];
/** The only statuses that mean "on the list". */
const SUBSCRIBED_STATUSES = new Set([
  'subscribed',
  'active',
  'confirmed',
  'opted in',
  'opted-in',
  'opt-in',
  'opt in',
]);
/** Statuses that mean the person left (an unsubscribe the waitlist import may record). */
const UNSUBSCRIBED_STATUSES = new Set([
  'unsubscribed',
  'cleaned',
  'bounced',
  'blacklisted',
  'blocklisted',
  'suppressed',
  'cancelled',
  'canceled',
  'complained',
]);

export interface SubscriberRow {
  /** Trimmed and lowercased (eb_email_match = trim_lowercase). */
  email: string;
  /** `other`: a status that is neither (pending, archived, never subscribed…): off the list. */
  status: 'subscribed' | 'unsubscribed' | 'other';
  /** When the file says the person unsubscribed; null if it doesn't say or can't be read. */
  unsubscribedAt: Date | null;
}

export interface SubscriberExport {
  rows: SubscriberRow[];
  /** Rows without a readable email address. */
  skipped: number;
  /** Rows whose unsubscribe date couldn't be read (counted as unsubscribed, date unknown). */
  unreadableDates: number;
}

const EMAIL_SHAPE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** End of a CT day: the last millisecond before the next day's 00:00 CT. */
const endOfCtDay = (date: string) => new Date(ctToInstant(addDays(date, 1)).getTime() - 1);

/**
 * An export's date. With a zone (`Z` or `+hh:mm`): as given. Without: Central Time. A date
 * alone (`2027-07-01`, `07/01/2027`) is the end of that CT day. Unknown formats: `unreadable`.
 */
export function readExportDate(value: string): Date | 'unreadable' | null {
  const v = value.trim();
  if (!v) return null;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? 'unreadable' : d;
  }
  let date: string;
  let time: string | null = null;
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(v);
  const us =
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?)?$/.exec(v);
  if (iso) {
    date = iso[1]!;
    if (iso[2]) time = `${iso[2].padStart(2, '0')}:${iso[3]}:${iso[4] ?? '00'}`;
  } else if (us) {
    date = `${us[3]}-${us[1]!.padStart(2, '0')}-${us[2]!.padStart(2, '0')}`;
    if (us[4]) {
      let hour = Number(us[4]);
      const half = us[7]?.toLowerCase();
      if (half === 'pm' && hour < 12) hour += 12;
      if (half === 'am' && hour === 12) hour = 0;
      time = `${String(hour).padStart(2, '0')}:${us[5]}:${us[6] ?? '00'}`;
    }
  } else return 'unreadable';
  if (!isValidDate(date)) return 'unreadable';
  if (time && !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time)) return 'unreadable';
  return time ? ctToInstant(date, time) : endOfCtDay(date);
}

/** Reads an email tool's subscriber export. Throws CsvError if there's no email column. */
export function parseSubscriberExport(text: string): SubscriberExport {
  const [header, ...lines] = parseCsv(text);
  if (!header) throw new CsvError('Empty file');
  const names = header.map((h) => h.trim().toLowerCase());
  const column = (candidates: string[]) => names.findIndex((n) => candidates.includes(n));
  const emailAt = column(EMAIL_COLUMNS);
  if (emailAt < 0) throw new CsvError('No email column (expected e.g. "Email Address")');
  const statusAt = column(STATUS_COLUMNS);
  const unsubAt = column(UNSUBSCRIBED_AT_COLUMNS);
  const blockedAt = column(BLOCKED_COLUMNS);

  const byEmail = new Map<string, SubscriberRow>();
  let skipped = 0;
  let unreadableDates = 0;
  for (const line of lines) {
    const raw = line[emailAt] ?? '';
    const email = raw.length <= 254 ? raw.trim().toLowerCase() : '';
    if (!email || !EMAIL_SHAPE.test(email)) {
      skipped++;
      continue;
    }
    const statusText = statusAt >= 0 ? (line[statusAt] ?? '').trim().toLowerCase() : '';
    const blocked = blockedAt >= 0 && /^(true|1|yes)$/i.test((line[blockedAt] ?? '').trim());
    const date = unsubAt >= 0 ? readExportDate(line[unsubAt] ?? '') : null;
    if (date === 'unreadable') unreadableDates++;

    let row: SubscriberRow;
    if (date instanceof Date) row = { email, status: 'unsubscribed', unsubscribedAt: date };
    else if (date === 'unreadable' || blocked || UNSUBSCRIBED_STATUSES.has(statusText)) {
      row = { email, status: 'unsubscribed', unsubscribedAt: null };
    } else if (statusAt < 0 || SUBSCRIBED_STATUSES.has(statusText)) {
      row = { email, status: 'subscribed', unsubscribedAt: null };
    } else row = { email, status: 'other', unsubscribedAt: null };

    // The same address twice: the least favourable row wins (the earliest unsubscribe).
    const seen = byEmail.get(email);
    if (!seen || rank(row) < rank(seen)) byEmail.set(email, row);
  }
  return { rows: [...byEmail.values()], skipped, unreadableDates };
}

/** Lower = less favourable for "on the list": undated unsubscribe, then the earliest date. */
function rank(row: SubscriberRow): number {
  if (row.status === 'unsubscribed') return row.unsubscribedAt ? row.unsubscribedAt.getTime() : -2;
  return row.status === 'other' ? -1 : Number.MAX_SAFE_INTEGER;
}
