/**
 * Contact-field normalization and validation for checkout and profile updates (REQ-CHK-1).
 * The winner is contacted by phone and/or email, so both must be right.
 */
import { z } from 'zod';
import { isValidDate } from '../../lib/time.js';

/**
 * Email match key: trim + lowercase (`eb_email_match = trim_lowercase`, Q6). Used for the
 * unique member email and for Early Bird matching (T17).
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * US phone → E.164 (`+1XXXXXXXXXX`), or null if it isn't a valid 10-digit NANP number.
 * Accepts the usual formats: (512) 555-0100, 512-555-0100, 512.555.0100, +1 512 555 0100.
 */
export function toE164(phone: string): string | null {
  const digits = phone.replace(/[\s().-]/g, '').replace(/^\+?1(?=\d{10}$)/, '');
  // NANP: area code and exchange both start with 2-9.
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? `+1${digits}` : null;
}

/** E.164 → (XXX) XXX-XXXX, the format NSC asked for (REQ-EXP-3). */
export function formatUsPhone(e164: string): string {
  const match = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  if (!match) throw new RangeError('Not a US E.164 number');
  return `(${match[1]}) ${match[2]}-${match[3]}`;
}

const text = (max: number) =>
  z
    .string()
    .trim()
    .min(1, 'is required')
    .max(max, `must be at most ${max} characters`)
    // No control characters (also keeps CSV/email output clean).
    .refine((v) => !/[\p{Cc}]/u.test(v), 'contains invalid characters');

/** Zod schemas for the member-details part of checkout. Field names match the API. */
export const contactFields = {
  email: z.string().trim().max(254).pipe(z.email('must be a valid email address')),
  firstName: text(100),
  lastName: text(100),
  /** ISO date 'YYYY-MM-DD'. The Framer component converts from mm/dd/yyyy. */
  dob: z.string().refine(isValidDate, 'must be a real date (YYYY-MM-DD)'),
  phone: z.string().transform((value, ctx) => {
    const e164 = toE164(value);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'must be a 10-digit US phone number' });
      return z.NEVER;
    }
    return e164;
  }),
  addressLine1: text(200),
  city: text(100),
  state: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}$/, 'must be a 2-letter state code'),
  zip: z
    .string()
    .trim()
    .regex(/^\d{5}(-\d{4})?$/, 'must be 5 digits or ZIP+4'),
};
