/**
 * Time helpers. All sweepstakes time logic is in Central Time (D20, REQ-NF-1); instants are
 * stored as UTC. Never use Date's local-time methods (getHours, getDate, …) in this codebase:
 * the server's zone is not CT.
 *
 * Calendar dates are 'YYYY-MM-DD' strings and months are 'YYYY-MM' strings. Both compare
 * correctly as strings. Intervals are half-open: [start, end).
 */

export const CT = 'America/Chicago';

/** Injected everywhere "now" matters, so tests can simulate 2027 dates (REQ-NF-2). */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

export class FakeClock implements Clock {
  #ms: number;

  constructor(start: Date | string) {
    this.#ms = toMs(start);
  }

  now(): Date {
    return new Date(this.#ms);
  }

  set(to: Date | string): void {
    this.#ms = toMs(to);
  }

  advance(ms: number): void {
    this.#ms += ms;
  }
}

function toMs(value: Date | string): number {
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) throw new RangeError(`Invalid date: ${String(value)}`);
  return ms;
}

export interface Interval {
  start: Date;
  /** Exclusive. */
  end: Date;
}

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const ctFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: CT,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

/** The CT wall-clock reading of an instant. */
export function toCtWallTime(instant: Date): WallTime {
  const parts: Record<string, number> = {};
  for (const p of ctFormatter.formatToParts(instant)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** The CT calendar date of an instant, e.g. 2027-04-01T04:59:59Z → '2027-03-31'. */
export function ctDate(instant: Date): string {
  const w = toCtWallTime(instant);
  return formatDate(w.year, w.month, w.day);
}

/** The CT month of an instant, e.g. '2027-04'. */
export function ctMonth(instant: Date): string {
  return ctDate(instant).slice(0, 7);
}

/** The month part of a calendar date: '2027-04-30' → '2027-04'. */
export function monthOf(date: string): string {
  parseDate(date);
  return date.slice(0, 7);
}

/** CT offset from UTC at an instant, in ms (negative: CST −6 h, CDT −5 h). */
function ctOffsetMs(instant: Date): number {
  const w = toCtWallTime(instant);
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return wallAsUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * An instant as CT wall time with its UTC offset, whole seconds, e.g.
 * 2027-02-01T09:15:00-06:00 (CST) or 2027-04-01T00:00:00-05:00 (CDT). For files people import
 * elsewhere (the waitlist export, X1): readable as CT, exact as an instant.
 */
export function ctIsoWithOffset(instant: Date): string {
  const w = toCtWallTime(instant);
  const minutes = Math.round(ctOffsetMs(instant) / 60_000);
  const abs = Math.abs(minutes);
  const two = (n: number) => String(n).padStart(2, '0');
  const offset = `${minutes < 0 ? '-' : '+'}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
  return `${formatDate(w.year, w.month, w.day)}T${two(w.hour)}:${two(w.minute)}:${two(w.second)}${offset}`;
}

/**
 * The instant at which CT wall-clock time `date` + `time` occurs. Handles CST/CDT. Midnight
 * always exists in CT (DST switches at 2 a.m.), so start-of-day conversions are exact.
 */
export function ctToInstant(date: string, time = '00:00:00'): Date {
  const { year, month, day } = parseDate(date);
  const match = /^(\d{2}):(\d{2}):(\d{2})$/.exec(time);
  if (!match) throw new RangeError(`Invalid time: ${time}`);
  const wallAsUtc = Date.UTC(
    year,
    month - 1,
    day,
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  );
  const firstGuess = wallAsUtc - ctOffsetMs(new Date(wallAsUtc));
  return new Date(wallAsUtc - ctOffsetMs(new Date(firstGuess)));
}

/** [00:00 CT on `date`, 00:00 CT on the next day). 23 or 25 hours on DST days. */
export function ctDayInterval(date: string): Interval {
  return { start: ctToInstant(date), end: ctToInstant(addDays(date, 1)) };
}

/** [00:00 CT on the 1st, 00:00 CT on the 1st of the next month). */
export function ctMonthInterval(month: string): Interval {
  const first = `${month}-01`;
  return { start: ctToInstant(first), end: ctToInstant(addMonthsClamped(first, 1)) };
}

/** Every CT calendar date an interval touches, in order. Empty if end <= start. */
export function ctDatesTouched({ start, end }: Interval): string[] {
  if (end.getTime() <= start.getTime()) return [];
  const last = ctDate(new Date(end.getTime() - 1));
  const dates: string[] = [];
  for (let d = ctDate(start); d <= last; d = addDays(d, 1)) dates.push(d);
  return dates;
}

export function parseDate(date: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)) {
      return { year, month, day };
    }
  }
  throw new RangeError(`Invalid calendar date: ${date}`);
}

export function isValidDate(date: string): boolean {
  try {
    parseDate(date);
    return true;
  } catch {
    return false;
  }
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addDays(date: string, days: number): string {
  const { year, month, day } = parseDate(date);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return formatDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/**
 * Calendar date `months` after `anchor`, keeping the anchor's day and clamping to the end of
 * shorter months, the way ARB bills (T31): anchor 2027-05-31 → 06-30, 07-31, 08-31, 09-30.
 * Always compute from the original anchor, never chain from a clamped date.
 */
export function addMonthsClamped(anchor: string, months: number): string {
  const { year, month, day } = parseDate(anchor);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  return formatDate(y, m, Math.min(day, daysInMonth(y, m)));
}

function formatDate(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
