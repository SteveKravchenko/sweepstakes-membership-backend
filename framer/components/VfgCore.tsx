/**
 * Voyage for Good: the shared logic of the Framer code components (M3.3).
 *
 * Paste into Framer as a code file named `VfgCore`, in the `backend` folder next to the
 * components. There is no React and no page access in this file: every decision the components
 * make (which server, what to send, when to retry, which message to show) is here, and it is
 * tested in the backend repository.
 *
 * Card numbers never reach Voyage for Good's servers: the browser hands them to Authorize.Net
 * (Accept.js) and sends us only a one-time token (REQ-CHK-2).
 */

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

export const SERVERS = {
  live: 'https://api.voyageforgood.org',
  staging: 'https://api-staging.voyageforgood.org',
} as const;

export type ServerChoice = 'live' | 'staging' | 'custom';

/** The API address for a component's "Server" setting; null if a custom address can't be used. */
export function apiBase(server: ServerChoice, customUrl = ''): string | null {
  if (server === 'live' || server === 'staging') return SERVERS[server];
  try {
    const url = new URL(customUrl.trim());
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
    return url.protocol === 'https:' || local ? url.origin : null;
  } catch {
    return null;
  }
}

/** Accept.js is only ever loaded from Authorize.Net, whatever an API answer says. */
export const ACCEPT_JS_URLS = [
  'https://jstest.authorize.net/v1/Accept.js',
  'https://js.authorize.net/v1/Accept.js',
] as const;

export function isAcceptJsUrl(url: string): boolean {
  return (ACCEPT_JS_URLS as readonly string[]).includes(url);
}

// ---------------------------------------------------------------------------
// Calling the API
// ---------------------------------------------------------------------------

export interface ApiError {
  status: number;
  code: string;
  message: string;
  field?: string;
}

export type ApiResult<T> =
  { ok: true; status: number; data: T } | { ok: false; status: number; error: ApiError };

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface CallOptions {
  body?: unknown;
  idempotencyKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const GENERIC_ERROR = 'Something went wrong on our side. Please try again in a moment.';
export const NETWORK_ERROR =
  'We could not reach Voyage for Good. Please check your connection and try again.';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * One API call. Cookies go along (`credentials: include`: the member's session lives on the API
 * host, 04 §9). Every change sends `X-VFG-Client: framer`, which the API requires against
 * cross-site requests (CSRF). Never throws: no answer at all is `status: 0`, code `NETWORK`.
 */
export async function callApi<T>(
  base: string,
  method: HttpMethod,
  path: string,
  options: CallOptions = {},
): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (method !== 'GET') headers['X-VFG-Client'] = 'framer';
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey) headers['Idempotency-Key'] = options.idempotencyKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
  let response: Response;
  let payload: unknown = null;
  try {
    response = await (options.fetchImpl ?? fetch)(`${base}${path}`, {
      method,
      headers,
      credentials: 'include',
      cache: 'no-store',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: controller.signal,
    });
    if (response.status !== 204) payload = await response.json().catch(() => null);
  } catch {
    return { ok: false, status: 0, error: { status: 0, code: 'NETWORK', message: NETWORK_ERROR } };
  } finally {
    clearTimeout(timer);
  }
  if (response.ok) {
    // A success we couldn't read (cut off mid-answer) is an unknown outcome, not a success.
    if (response.status !== 204 && payload === null) {
      return {
        ok: false,
        status: 0,
        error: { status: 0, code: 'NETWORK', message: NETWORK_ERROR },
      };
    }
    return { ok: true, status: response.status, data: payload as T };
  }
  const e = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
  return {
    ok: false,
    status: response.status,
    error: {
      status: response.status,
      code:
        typeof e?.code === 'string'
          ? e.code
          : response.status === 401
            ? 'UNAUTHORIZED'
            : 'INTERNAL',
      message: typeof e?.message === 'string' ? e.message : GENERIC_ERROR,
      ...(typeof e?.field === 'string' ? { field: e.field } : {}),
    },
  };
}

/** A new Idempotency-Key (the checkout makes one when it loads, and after a final error). */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === 'function') return c.randomUUID();
  const bytes = c.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// API answers (the parts the components read)
// ---------------------------------------------------------------------------

export type BillingPeriod = 'monthly' | 'annual';

export interface PlanVariant {
  priceCents: number;
  price: string;
  priceLabel: string;
  billingLine: string;
  autoRenewLine: string;
}

export interface TierPlans {
  code: string;
  name: string;
  entriesPerMonth: number;
  earlyBirdEntriesPerMonth: number;
  annualBonus: number;
  maxEntriesViaMembership: number;
  plans: Record<BillingPeriod, PlanVariant>;
}

export interface PlansResponse {
  currency: string;
  sweepstakes: string;
  tiers: TierPlans[];
}

export interface PublicConfig {
  sweepstakes: { code: string; name: string; drawDate: string; perPersonCap: number };
  enrollmentOpen: boolean;
  /** Sold after a drawing has ended (Q12): no entries now; the checkout asks to confirm (D93). */
  betweenDrawings?: boolean;
  /** null while payments are off (the live server before the merchant account): no card form. */
  authorizeNet: {
    environment: 'sandbox' | 'production';
    apiLoginId: string;
    clientKey: string;
    acceptJsUrl: string;
  } | null;
  supportEmail: string;
}

export interface CheckoutResponse {
  status: 'active' | 'pending_review';
  membership: {
    tier: string;
    tierName: string;
    billingPeriod: BillingPeriod;
    priceCents: number;
    currentPeriodEndAt: string;
    nextBillingDate: string;
  };
  emailVerified: boolean;
}

export interface Subscription {
  status: string;
  tierCode: string;
  tierName: string;
  billingPeriod: BillingPeriod;
  priceCents: number;
  price: string;
  cancelAtPeriodEnd: boolean;
  accessUntil: string | null;
  nextBillingDate: string | null;
  pendingChange: {
    tierCode: string;
    tierName: string;
    billingPeriod: string;
    priceCents: number;
    effectiveOn: string | null;
  } | null;
  pastDue: { dueDate: string; fixBefore: string } | null;
  card: { brand: string | null; last4: string | null } | null;
  selfService: boolean;
}

export interface PlanChangePreview {
  effectiveOn: string;
  direction: 'upgrade' | 'downgrade' | 'switch';
  from: { tierCode: string; tierName: string; billingPeriod: string; priceCents: number };
  to: {
    tierCode: string;
    tierName: string;
    billingPeriod: string;
    priceCents: number;
    priceLabel: string;
    entriesPerMonth: number;
    annualBonus: number;
  };
}

export type FixStatus =
  | 'paid'
  | 'held'
  | 'declined'
  | 'not_charged'
  | 'processing'
  | 'retry_later'
  | 'window_over'
  | 'nothing_due'
  | 'not_attempted';

export interface Profile {
  firstName: string;
  lastName: string;
  email: string;
  emailVerified: boolean;
  phone: string | null;
  address: { addressLine1: string; city: string; state: string; zip: string };
}

export interface Dashboard {
  welcome: {
    firstName: string;
    memberSince: string;
    membership: {
      tierCode: string;
      tierName: string;
      billingPeriod: BillingPeriod;
      status: string;
    } | null;
    vip: boolean;
  };
  thisMonth: {
    month: string;
    entries: number;
    drawingTotal: number;
    drawingStatus: string;
    stillToCome: number;
    monthsAsMember: number;
    totalContributedCents: number;
    totalContributed: string;
  };
  cause: {
    partnerName: string | null;
    impactReportUrl: string | null;
    impactUnit: string | null;
    impactAmount: number | null;
  };
  drawing: {
    name: string;
    prize: string | null;
    prizeText: string | null;
    tripUrl: string | null;
    drawDate: string;
    daysUntilDraw: number;
  };
  /** `funded`: "what it funded" that month (Q11b); missing from an older server, null until Elena sets the impact formula. */
  contributions: { month: string; amountCents: number; amount: string; funded?: string | null }[];
}

export interface Entries {
  sweepstakes: { code: string; name: string; drawDate: string; lastDay: string };
  status: string;
  total: number;
  computedAt: string | null;
  months: {
    month: string;
    tierCode: string | null;
    tierName: string | null;
    entries: number;
    earlyBird: number;
    earlyBirdKept: boolean;
  }[];
  bonus: { tierCode: string | null; tierName: string | null; entries: number } | null;
  adjustments: number[];
  capAdjustment: { amount: number; limit: string } | null;
  upcoming: {
    month: string;
    tierCode: string;
    entries: number;
    earlyBird: number;
    source: string;
  }[];
  stillToCome: number;
  removed: {
    month: string | null;
    source: string;
    tierCode: string;
    entries: number;
    reason: string;
  }[];
  vip: {
    state: string;
    verified: boolean;
    atRisk: boolean;
    lostReason: string | null;
    message: string | null;
  };
}

export interface Payment {
  date: string;
  kind: string;
  status: string;
  amountCents: number;
  amount: string;
  tierCode: string | null;
  tierName: string | null;
  billingPeriod: BillingPeriod | null;
  periodStart: string | null;
  periodEnd: string | null;
}

// ---------------------------------------------------------------------------
// Form checks (the server checks everything again; these only spare the member a round trip)
// ---------------------------------------------------------------------------

export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

export function isEmail(value: string): boolean {
  const v = value.trim();
  return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

/** A US phone number → +1XXXXXXXXXX, or null (same rule as the server). */
export function toE164(phone: string): string | null {
  const digits = phone.replace(/[\s().-]/g, '').replace(/^\+?1(?=\d{10}$)/, '');
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? `+1${digits}` : null;
}

export function isZip(value: string): boolean {
  return /^\d{5}(-\d{4})?$/.test(value.trim());
}

function isRealDate(y: number, m: number, d: number): boolean {
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** "mm/dd/yyyy" (Kirill's placeholder), "m/d/yyyy" or "yyyy-mm-dd" → "yyyy-mm-dd", or null. */
export function parseBirthDate(value: string): string | null {
  const v = value.trim();
  let y: number, m: number, d: number;
  const us = /^(\d{1,2})\s*[/.-]\s*(\d{1,2})\s*[/.-]\s*(\d{4})$/.exec(v);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (us) [m, d, y] = [Number(us[1]), Number(us[2]), Number(us[3])];
  else if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else return null;
  if (y < 1900 || !isRealDate(y, m, d)) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Whole years between two "yyyy-mm-dd" dates. */
export function ageOn(dob: string, onDate: string): number {
  const [by, bm, bd] = dob.split('-').map(Number) as [number, number, number];
  const [oy, om, od] = onDate.split('-').map(Number) as [number, number, number];
  const hadBirthday = om > bm || (om === bm && od >= bd);
  return oy - by - (hadBirthday ? 0 : 1);
}

/** Today's date in Central Time ("yyyy-mm-dd"): the sweepstakes calendar (D20). */
export function ctToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** The 50 states and DC. New York and Florida are listed but refused (Official Rules). */
export const US_STATES: readonly (readonly [string, string])[] = [
  ['AL', 'Alabama'], ['AK', 'Alaska'], ['AZ', 'Arizona'], ['AR', 'Arkansas'],
  ['CA', 'California'], ['CO', 'Colorado'], ['CT', 'Connecticut'], ['DE', 'Delaware'],
  ['DC', 'District of Columbia'], ['FL', 'Florida'], ['GA', 'Georgia'], ['HI', 'Hawaii'],
  ['ID', 'Idaho'], ['IL', 'Illinois'], ['IN', 'Indiana'], ['IA', 'Iowa'], ['KS', 'Kansas'],
  ['KY', 'Kentucky'], ['LA', 'Louisiana'], ['ME', 'Maine'], ['MD', 'Maryland'],
  ['MA', 'Massachusetts'], ['MI', 'Michigan'], ['MN', 'Minnesota'], ['MS', 'Mississippi'],
  ['MO', 'Missouri'], ['MT', 'Montana'], ['NE', 'Nebraska'], ['NV', 'Nevada'],
  ['NH', 'New Hampshire'], ['NJ', 'New Jersey'], ['NM', 'New Mexico'], ['NY', 'New York'],
  ['NC', 'North Carolina'], ['ND', 'North Dakota'], ['OH', 'Ohio'], ['OK', 'Oklahoma'],
  ['OR', 'Oregon'], ['PA', 'Pennsylvania'], ['RI', 'Rhode Island'], ['SC', 'South Carolina'],
  ['SD', 'South Dakota'], ['TN', 'Tennessee'], ['TX', 'Texas'], ['UT', 'Utah'],
  ['VT', 'Vermont'], ['VA', 'Virginia'], ['WA', 'Washington'], ['WV', 'West Virginia'],
  ['WI', 'Wisconsin'], ['WY', 'Wyoming'],
]; // prettier-ignore

export const INELIGIBLE_STATES: readonly string[] = ['NY', 'FL'];

export const MESSAGES = {
  required: 'This field is required.',
  email: 'Please enter a valid email address.',
  phone: 'Please enter a 10-digit US phone number.',
  zip: 'Please enter a 5-digit ZIP code.',
  dob: 'Please enter your date of birth as mm/dd/yyyy.',
  under21: 'You must be 21 or older to become a member.',
  state: 'Please choose your state.',
  stateNotEligible: 'Sorry, residents of New York and Florida are not eligible.',
  consent: 'Please check this box to continue.',
  nameOnCard: 'Please enter the name shown on the card.',
  cardNumber: 'Please enter a valid card number.',
  cardBrand: 'We accept Visa, Mastercard and Discover.',
  expiry: 'Please enter the expiration date as MM / YY.',
  expired: 'This card has expired.',
  cvc: 'Please enter the 3-digit security code.',
  passwordShort: `Please use at least ${PASSWORD_MIN_LENGTH} characters.`,
  passwordLong: `Please use at most ${PASSWORD_MAX_LENGTH} characters.`,
  passwordMismatch: 'The two passwords do not match.',
  firstName: 'Please enter your first name.',
  firstNameLong: 'Please use at most 100 characters.',
  ageConfirm: 'Please confirm you are 21 or older.',
} as const;

// ---------------------------------------------------------------------------
// Waitlist form, Full mode (X1)
// ---------------------------------------------------------------------------

/**
 * The full waitlist form's boxes, version wl-1. Word for word the server's copy
 * (src/domain/waitlist/consent.ts): new wording = a new version on both sides. On the form,
 * "Privacy Policy" is a link.
 */
export const WAITLIST_CONSENT_VERSION = 'wl-1';
export const WAITLIST_CONSENT_TEXTS = {
  email:
    'Yes, send me emails from Voyage for Good about the waitlist, memberships and the sweepstakes. I can unsubscribe at any time. See the Privacy Policy.',
  age: 'I am 21 or older',
} as const;

/** The state list of the waitlist: the 50 states, DC, and "Other" (`OT`). */
export const WAITLIST_STATES: readonly (readonly [string, string])[] = [
  ...US_STATES,
  ['OT', 'Other (US territory or outside the US)'],
];

/** Can't enter the sweepstakes, still welcome on the list (the note shows under the list). */
export const WAITLIST_FLAGGED_STATES: readonly string[] = ['NY', 'FL', 'OT'];

export type WaitlistFields = 'email' | 'full';

export interface WaitlistFormValues {
  firstName: string;
  email: string;
  state: string;
  ageConfirmed: boolean;
  emailConsent: boolean;
}
export type WaitlistField = keyof WaitlistFormValues;

export const EMPTY_WAITLIST_FORM: WaitlistFormValues = {
  firstName: '',
  email: '',
  state: '',
  ageConfirmed: false,
  emailConsent: false,
};

/** What stops the form from being sent. Email only: just the email. */
export function waitlistProblems(
  form: WaitlistFormValues,
  fields: WaitlistFields,
): Partial<Record<WaitlistField, string>> {
  const problems: Partial<Record<WaitlistField, string>> = {};
  const full = fields === 'full';
  const name = form.firstName.trim();
  if (full && !name) problems.firstName = MESSAGES.firstName;
  else if (full && name.length > 100) problems.firstName = MESSAGES.firstNameLong;
  if (!isEmail(form.email)) problems.email = MESSAGES.email;
  if (full && !WAITLIST_STATES.some(([code]) => code === form.state)) {
    problems.state = MESSAGES.state;
  }
  if (full && !form.ageConfirmed) problems.ageConfirmed = MESSAGES.ageConfirm;
  if (full && !form.emailConsent) problems.emailConsent = MESSAGES.consent;
  return problems;
}

// ---------------------------------------------------------------------------
// Ad source tags (X1.6): the link tags (UTM) of the visitor's first page in this tab
// ---------------------------------------------------------------------------

/**
 * Cleaned exactly like the server (src/domain/waitlist/first-touch.ts, parity-tested): trimmed,
 * lowercased, spaces become `_`, then letters, digits, `.`, `_`, `-` only, starting with a letter
 * or digit, at most 100 characters; anything else is dropped. The server cleans them again.
 */
export const FIRST_TOUCH_KEYS = ['source', 'medium', 'campaign', 'content'] as const;
export type FirstTouch = Partial<Record<(typeof FIRST_TOUCH_KEYS)[number], string>>;
/** sessionStorage: the first tagged page of this tab, so a visitor who clicks around keeps it. */
export const FIRST_TOUCH_STORAGE_KEY = 'vfg.firstTouch';

const AD_TAG = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export function adTag(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase().replace(/\s+/g, '_');
  return AD_TAG.test(value) ? value : undefined;
}

/** The usable tags of `{ source, medium, campaign, content }`; null when none is usable. */
export function firstTouchFrom(raw: unknown): FirstTouch | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const touch: FirstTouch = {};
  for (const key of FIRST_TOUCH_KEYS) {
    const value = adTag((raw as Record<string, unknown>)[key]);
    if (value) touch[key] = value;
  }
  return Object.keys(touch).length ? touch : null;
}

/** The `utm_source`, `utm_medium`, `utm_campaign`, `utm_content` of a page address's query. */
export function firstTouchFromSearch(search: string): FirstTouch | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const raw: Record<string, string> = {};
  for (const key of FIRST_TOUCH_KEYS) {
    const value = params.get(`utm_${key}`);
    if (value !== null) raw[key] = value;
  }
  return firstTouchFrom(raw);
}

/** A stored first touch, if it is well-formed; anything else is ignored. */
export function firstTouchFromStore(raw: string | null): FirstTouch | null {
  if (!raw) return null;
  try {
    return firstTouchFrom(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * What the form keeps for this tab: the stored first touch wins; else this page's tags (to
 * store); else nothing. `store` is null when nothing new needs saving.
 */
export function firstTouchFor(
  stored: string | null,
  search: string,
): { touch: FirstTouch | null; store: string | null } {
  const kept = firstTouchFromStore(stored);
  if (kept) return { touch: kept, store: null };
  const here = firstTouchFromSearch(search);
  return { touch: here, store: here ? JSON.stringify(here) : null };
}

/**
 * The `POST /v1/waitlist` body. Email only sends what the form sent before X1, plus the ad
 * source tags when the visitor came from a tagged link (an older server ignores them).
 */
export function waitlistRequest(
  form: WaitlistFormValues,
  fields: WaitlistFields,
  sourcePage: string,
  honeypot: string,
  firstTouch: FirstTouch | null = null,
): Record<string, string | boolean | FirstTouch> {
  const body: Record<string, string | boolean | FirstTouch> = {
    email: form.email.trim(),
    sourcePage,
    vfg_hp: honeypot,
  };
  if (firstTouch) body.firstTouch = firstTouch;
  if (fields !== 'full') return body;
  return {
    ...body,
    firstName: form.firstName.trim(),
    state: form.state,
    ageConfirmed: true,
    emailConsent: true,
    consentVersion: WAITLIST_CONSENT_VERSION,
  };
}

/** The field a refusal from the server is about, with the form's own words for it. */
export function waitlistServerProblem(error: ApiError): {
  field: WaitlistField | null;
  message: string;
} {
  switch (error.field) {
    case 'email':
      return { field: 'email', message: MESSAGES.email };
    case 'firstName':
      // The form already checked it is there and not too long: the server refused a character.
      return { field: 'firstName', message: 'Please check your first name.' };
    case 'state':
      return { field: 'state', message: MESSAGES.state };
    default:
      // A wording version the server doesn't know: the page is out of date.
      return { field: null, message: 'Please reload the page and try again.' };
  }
}

export function passwordProblem(password: string): string | null {
  if (password.length < PASSWORD_MIN_LENGTH) return MESSAGES.passwordShort;
  if (password.length > PASSWORD_MAX_LENGTH) return MESSAGES.passwordLong;
  return null;
}

// ---------------------------------------------------------------------------
// Cards (checked here for the member's sake; Authorize.Net checks them for real)
// ---------------------------------------------------------------------------

export type CardBrand = 'visa' | 'mastercard' | 'discover' | 'amex' | 'other';

/** The card logos on the checkout (Q21/A4 default: no American Express). */
export const ACCEPTED_BRANDS: readonly CardBrand[] = ['visa', 'mastercard', 'discover'];

export const digitsOnly = (value: string): string => value.replace(/\D/g, '');

function startsInRange(digits: string, length: number, low: number, high: number): boolean {
  if (digits.length < length) return false;
  const n = Number(digits.slice(0, length));
  return n >= low && n <= high;
}

/** The card brand from its first digits; null while too few digits are typed to tell. */
export function cardBrand(digits: string): CardBrand | null {
  if (!digits) return null;
  if (digits.startsWith('4')) return 'visa';
  if (startsInRange(digits, 2, 51, 55) || startsInRange(digits, 4, 2221, 2720)) return 'mastercard';
  if (
    digits.startsWith('6011') ||
    digits.startsWith('65') ||
    startsInRange(digits, 3, 644, 649) ||
    startsInRange(digits, 6, 622126, 622925)
  ) {
    return 'discover';
  }
  if (digits.startsWith('34') || digits.startsWith('37')) return 'amex';
  return digits.length >= 6 ? 'other' : null;
}

export function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

/** "1234567812345678" → "1234 5678 1234 5678" (shown while typing). */
export function formatCardNumber(value: string): string {
  return digitsOnly(value)
    .slice(0, 16)
    .replace(/(\d{4})(?=\d)/g, '$1 ');
}

/** "MM / YY", "MM/YY", "MMYY" or "MM/YYYY" → { month: "MM", year: "YYYY" }, or null. */
export function parseExpiry(value: string): { month: string; year: string } | null {
  const v = value.replace(/\s/g, '');
  const match = /^(\d{1,2})\/?(\d{2}|\d{4})$/.exec(
    v.length === 4 && !v.includes('/') ? `${v.slice(0, 2)}/${v.slice(2)}` : v,
  );
  if (!match) return null;
  const month = Number(match[1]);
  if (month < 1 || month > 12) return null;
  const year = match[2]!.length === 2 ? `20${match[2]}` : match[2]!;
  return { month: String(month).padStart(2, '0'), year };
}

/** Typing help: "1" → "1", "12" → "12 / ", "1228" → "12 / 28". */
export function formatExpiry(value: string): string {
  const d = digitsOnly(value).slice(0, 4);
  return d.length <= 2 ? d : `${d.slice(0, 2)} / ${d.slice(2)}`;
}

export interface CardFields {
  nameOnCard: string;
  cardNumber: string;
  expiry: string;
  cvc: string;
}

export type CardField = keyof CardFields;

/** Problems with the card fields, keyed by field. `today` = "yyyy-mm-dd". */
export function cardProblems(card: CardFields, today: string): Partial<Record<CardField, string>> {
  const problems: Partial<Record<CardField, string>> = {};
  const name = card.nameOnCard.trim();
  // Same rule as the server: 1–64 characters, no control characters (a pasted tab).
  if (!name || name.length > 64 || /[\p{Cc}]/u.test(name))
    problems.nameOnCard = MESSAGES.nameOnCard;
  const digits = digitsOnly(card.cardNumber);
  const brand = cardBrand(digits);
  if (digits.length < 13 || digits.length > 16 || !luhnValid(digits)) {
    problems.cardNumber = MESSAGES.cardNumber;
  } else if (!brand || !ACCEPTED_BRANDS.includes(brand)) {
    problems.cardNumber = MESSAGES.cardBrand;
  }
  const expiry = parseExpiry(card.expiry);
  if (!expiry) problems.expiry = MESSAGES.expiry;
  else if (`${expiry.year}-${expiry.month}` < today.slice(0, 7)) problems.expiry = MESSAGES.expired;
  if (!/^\d{3}$/.test(card.cvc.trim())) problems.cvc = MESSAGES.cvc;
  return problems;
}

/** What Accept.js receives (the K10 default: the name on the card travels with the card). */
export function acceptCardData(card: CardFields): {
  cardNumber: string;
  month: string;
  year: string;
  cardCode: string;
  fullName: string;
} {
  const expiry = parseExpiry(card.expiry) ?? { month: '', year: '' };
  return {
    cardNumber: digitsOnly(card.cardNumber),
    month: expiry.month,
    year: expiry.year,
    cardCode: card.cvc.trim(),
    fullName: card.nameOnCard.trim().slice(0, 64),
  };
}

export interface OpaqueData {
  dataDescriptor: string;
  dataValue: string;
}

export type TokenizeResult =
  { ok: true; opaqueData: OpaqueData } | { ok: false; field: CardField | null; message: string };

/** Accept.js error codes (08 §12) → the card field to mark and the message to show. */
export function acceptJsProblem(code: string): { field: CardField | null; message: string } {
  switch (code) {
    case 'E_WC_05':
      return { field: 'cardNumber', message: MESSAGES.cardNumber };
    case 'E_WC_06':
    case 'E_WC_07':
      return { field: 'expiry', message: MESSAGES.expiry };
    case 'E_WC_08':
      return { field: 'expiry', message: MESSAGES.expired };
    case 'E_WC_15':
      return { field: 'cvc', message: MESSAGES.cvc };
    case 'E_WC_17':
      return { field: 'nameOnCard', message: MESSAGES.nameOnCard };
    default:
      // E_WC_02 (no HTTPS), E_WC_10/18/21 (our keys), E_WC_14/19 (their side): not the member's fault.
      return {
        field: null,
        message: 'The secure card form is not available right now. Please try again in a moment.',
      };
  }
}

// ---------------------------------------------------------------------------
// Addresses on the page
// ---------------------------------------------------------------------------

/** `?tier=patron&period=annual` (K4) → the plan to show; Explorer · Monthly by default. */
export function parsePlanParams(
  search: string,
  tierCodes: readonly string[],
): { tier: string; period: BillingPeriod } {
  const params = new URLSearchParams(search);
  const tier = (params.get('tier') ?? '').trim().toLowerCase();
  const period = (params.get('period') ?? '').trim().toLowerCase();
  const fallback = tierCodes.includes('explorer') ? 'explorer' : (tierCodes[0] ?? 'explorer');
  return {
    tier: tierCodes.includes(tier) ? tier : fallback,
    period: period === 'annual' || period === 'yearly' ? 'annual' : 'monthly',
  };
}

/**
 * Where to go after logging in (`?next=`). Only a path on this website: anything else (another
 * site, `//host`, a backslash trick) falls back, so the login page can't send people away.
 */
export function safeNextPath(value: string | null, fallback: string): string {
  if (!value || value.length > 300) return fallback;
  if (!/^\/(?![/\\])/.test(value)) return fallback;
  if (/[\\\s\p{Cc}]/u.test(value)) return fallback;
  return value;
}

/** A link from the content settings: a page of this site, or an https address; else null. */
export function safeLink(url: string | null | undefined): string | null {
  if (!url) return null;
  if (url.startsWith('/')) return safeNextPath(url, '') || null;
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** The login page with `?next=` set to the page the member wanted. */
export function loginRedirect(loginPath: string, currentPath: string): string {
  const next = safeNextPath(currentPath, '');
  return next ? `${loginPath}?next=${encodeURIComponent(next)}` : loginPath;
}

/** The password link's token, from the `#token=…` part of the address (D40, K8). */
export function readHashToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  return token && /^[\w.-]{10,200}$/.test(token) ? token : null;
}

// ---------------------------------------------------------------------------
// Checkout
// ---------------------------------------------------------------------------

/**
 * The checkbox wording, version v2 (Kirill's handoff; "Terms of Service" as the page is named, 2026-11-08). It must match the server's copy
 * (src/domain/checkout/consents.ts) word for word: the server stores its own text for the
 * version the page says it showed. New wording = a new version on both sides.
 */
export const CONSENT_VERSION = 'v2';
export const CONSENT_TEXTS = {
  termsRulesRefund:
    'I agree to the Terms of Service, Official Rules, and Cancellation & Refund Policy',
  ageResidency: 'I confirm I am 21 or older and not a resident of New York or Florida',
  recurringAuth:
    'I authorize Voyage for Good LLC to charge my card on a recurring basis until I cancel',
} as const;

/** The extra box between drawings only (D93); word for word the server's NO_ENTRIES_NOW_TEXT. */
export const NO_ENTRIES_NOW_TEXT =
  "I understand this membership earns no entries in the drawing that has ended. Entries in a future drawing follow that drawing's Official Rules.";

export interface CheckoutForm extends CardFields {
  email: string;
  firstName: string;
  lastName: string;
  dob: string;
  phone: string;
  addressLine1: string;
  city: string;
  state: string;
  zip: string;
  termsRulesRefund: boolean;
  ageResidency: boolean;
  recurringAuth: boolean;
  /** Shown and required only between drawings (D93). */
  noEntriesNow: boolean;
}

export type CheckoutField = keyof CheckoutForm;

export const EMPTY_CHECKOUT_FORM: CheckoutForm = {
  email: '',
  firstName: '',
  lastName: '',
  dob: '',
  phone: '',
  addressLine1: '',
  city: '',
  state: '',
  zip: '',
  nameOnCard: '',
  cardNumber: '',
  expiry: '',
  cvc: '',
  termsRulesRefund: false,
  ageResidency: false,
  recurringAuth: false,
  noEntriesNow: false,
};

/** Every problem on the form, keyed by field (shown under each field). */
export function checkoutProblems(
  form: CheckoutForm,
  today: string,
  betweenDrawings = false,
): Partial<Record<CheckoutField, string>> {
  const problems: Partial<Record<CheckoutField, string>> = {};
  if (!isEmail(form.email)) problems.email = MESSAGES.email;
  for (const field of ['firstName', 'lastName', 'addressLine1', 'city'] as const) {
    if (!form[field].trim()) problems[field] = MESSAGES.required;
  }
  const dob = parseBirthDate(form.dob);
  if (!dob) problems.dob = MESSAGES.dob;
  else if (ageOn(dob, today) < 21) problems.dob = MESSAGES.under21;
  if (!toE164(form.phone)) problems.phone = MESSAGES.phone;
  if (!form.state) problems.state = MESSAGES.state;
  else if (INELIGIBLE_STATES.includes(form.state)) problems.state = MESSAGES.stateNotEligible;
  if (!isZip(form.zip)) problems.zip = MESSAGES.zip;
  Object.assign(problems, cardProblems(form, today));
  for (const box of ['termsRulesRefund', 'ageResidency', 'recurringAuth'] as const) {
    if (!form[box]) problems[box] = MESSAGES.consent;
  }
  if (betweenDrawings && !form.noEntriesNow) problems.noEntriesNow = MESSAGES.consent;
  return problems;
}

/** The `POST /v1/checkout` body without the card token (the card goes to Authorize.Net only). */
export function checkoutRequest(
  form: CheckoutForm,
  plan: { tier: string; period: BillingPeriod },
): {
  tier: string;
  period: BillingPeriod;
  member: Record<string, string>;
  consents: Record<string, string | boolean>;
} {
  return {
    tier: plan.tier,
    period: plan.period,
    member: {
      email: form.email.trim(),
      firstName: form.firstName.trim(),
      lastName: form.lastName.trim(),
      dob: parseBirthDate(form.dob) ?? form.dob,
      phone: toE164(form.phone) ?? form.phone,
      addressLine1: form.addressLine1.trim(),
      city: form.city.trim(),
      state: form.state,
      zip: form.zip.trim(),
    },
    consents: {
      version: CONSENT_VERSION,
      termsRulesRefund: form.termsRulesRefund,
      ageResidency: form.ageResidency,
      recurringAuth: form.recurringAuth,
      // Only when ticked (between drawings): every other purchase sends the same body as before.
      ...(form.noEntriesNow ? { noEntriesNow: true } : {}),
    },
  };
}

/** The form field a server error points at (`member.dob` → `dob`), if it is on the form. */
export function errorField(error: ApiError): CheckoutField | null {
  const last = error.field?.split('.').pop();
  return last && last in EMPTY_CHECKOUT_FORM ? (last as CheckoutField) : null;
}

/** Waits before each automatic retry with the same key (about half a minute in all). */
export const CHECKOUT_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000] as const;

/**
 * True when the purchase may still be under way: retried automatically with the SAME key, so it
 * can never charge twice (T26). No answer, "still processing", "not confirmed yet", or a server
 * crash without one of our error codes.
 */
export function mustReuseKey(result: { status: number; error: ApiError }): boolean {
  if (result.status === 0) return true;
  if (result.error.code === 'CHECKOUT_IN_PROGRESS' || result.error.code === 'PAYMENT_UNCONFIRMED') {
    return true;
  }
  return result.status >= 500 && result.error.code === 'INTERNAL';
}

/**
 * The only answers that prove a key's purchase was NOT charged (its attempt was declined, or
 * failed before any money moved). Once a charge may have happened, only these free the key.
 */
export const NOT_CHARGED_CODES: readonly string[] = ['CARD_DECLINED', 'PAYMENT_PROVIDER_ERROR'];

export type CheckoutOutcome =
  | { kind: 'active'; response: CheckoutResponse }
  | { kind: 'held'; response: CheckoutResponse }
  /** Accept.js refused the card details: this try sent nothing. */
  | { kind: 'card'; field: CardField | null; message: string; afterUnknown: boolean }
  /** An answer that ends this press (declined, not eligible, too many tries…). */
  | { kind: 'failed'; error: ApiError; afterUnknown: boolean }
  /** Still unknown after the retries. */
  | { kind: 'unconfirmed'; error: ApiError };

export interface SubmitDeps<T> {
  /** Accept.js, called again before every send: each token works once (08 §12). */
  tokenize(): Promise<TokenizeResult>;
  send(opaqueData: OpaqueData): Promise<ApiResult<T>>;
  sleep(ms: number): Promise<void>;
  /** Before each automatic retry: the page says "still confirming your payment…". */
  onRetry?(attempt: number): void;
}

/**
 * One press of "BECOME A MEMBER": token → POST, and while the purchase may still be under way,
 * the same request again with the same key (the caller's `send` holds the key and request).
 * `afterUnknown`: an earlier send of this press got no clear answer, so money may have moved.
 */
export async function submitCheckout(
  deps: SubmitDeps<CheckoutResponse>,
  delays: readonly number[] = CHECKOUT_RETRY_DELAYS_MS,
): Promise<CheckoutOutcome> {
  let unknown = false;
  for (let attempt = 0; ; attempt += 1) {
    const token = await deps.tokenize();
    if (!token.ok) {
      return { kind: 'card', field: token.field, message: token.message, afterUnknown: unknown };
    }
    const result = await deps.send(token.opaqueData);
    if (result.ok) {
      return result.data.status === 'active'
        ? { kind: 'active', response: result.data }
        : { kind: 'held', response: result.data };
    }
    if (!mustReuseKey(result))
      return { kind: 'failed', error: result.error, afterUnknown: unknown };
    unknown = true;
    const delay = delays[attempt];
    if (delay === undefined) return { kind: 'unconfirmed', error: result.error };
    deps.onRetry?.(attempt + 1);
    await deps.sleep(delay);
  }
}

export type CheckoutRequestBody = ReturnType<typeof checkoutRequest>;

/**
 * The key for the next press, and the request it must repeat. `pinned` is set while a charge
 * may have happened: the next press sends exactly that request again (the details can't change,
 * the server refuses a reused key with a different request) until the server answers for it.
 */
export interface CheckoutKeyState {
  key: string;
  pinned: CheckoutRequestBody | null;
}

/** Later presses for a pinned purchase send one request each (no burst against the limits). */
export function retryDelaysFor(state: CheckoutKeyState): readonly number[] {
  return state.pinned ? [] : CHECKOUT_RETRY_DELAYS_MS;
}

/**
 * After a press: 'done', or the state for the next press (never charge twice, T26).
 * - Unknown answer (now or earlier) → the same key, the same request, details locked.
 * - Proof of no charge for this key (declined, provider error) → a new key, details free.
 * - Any other final answer before anything was unknown → a new key, details free.
 */
export function afterCheckout(
  before: CheckoutKeyState,
  sent: CheckoutRequestBody,
  outcome: CheckoutOutcome,
  newKey: () => string,
): CheckoutKeyState | 'done' {
  switch (outcome.kind) {
    case 'active':
    case 'held':
      return 'done';
    case 'unconfirmed':
      return { key: before.key, pinned: sent };
    case 'card':
      return before.pinned || outcome.afterUnknown
        ? { key: before.key, pinned: sent }
        : { key: before.key, pinned: null };
    case 'failed':
      if (NOT_CHARGED_CODES.includes(outcome.error.code)) return { key: newKey(), pinned: null };
      if (before.pinned || outcome.afterUnknown) return { key: before.key, pinned: sent };
      return { key: newKey(), pinned: null };
  }
}

/** sessionStorage: a pinned purchase survives a reload of the tab (cleared once answered). */
export const PENDING_STORAGE_KEY = 'vfg.checkout.pending';
export const PENDING_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function pendingToStore(state: CheckoutKeyState, now: number): string | null {
  return state.pinned
    ? JSON.stringify({ key: state.key, pinned: state.pinned, savedAt: now })
    : null;
}

const KEY_FORMAT = /^[A-Za-z0-9_-]{16,64}$/;

/** A stored pinned purchase, if it is well-formed and recent; anything else is ignored. */
export function pendingFromStore(raw: string | null, now: number): CheckoutKeyState | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.key !== 'string' || !KEY_FORMAT.test(value.key)) return null;
  if (
    typeof value.savedAt !== 'number' ||
    now - value.savedAt > PENDING_MAX_AGE_MS ||
    value.savedAt > now
  ) {
    return null;
  }
  const p = value.pinned;
  if (
    !isRecord(p) ||
    typeof p.tier !== 'string' ||
    (p.period !== 'monthly' && p.period !== 'annual')
  ) {
    return null;
  }
  if (!isRecord(p.member) || !isRecord(p.consents)) return null;
  const member: Record<string, string> = {};
  for (const field of [
    'email',
    'firstName',
    'lastName',
    'dob',
    'phone',
    'addressLine1',
    'city',
    'state',
    'zip',
  ]) {
    const v = p.member[field];
    if (typeof v !== 'string') return null;
    member[field] = v;
  }
  const c = p.consents;
  if (typeof c.version !== 'string') return null;
  const consents: Record<string, string | boolean> = { version: c.version };
  for (const box of ['termsRulesRefund', 'ageResidency', 'recurringAuth']) {
    if (typeof c[box] !== 'boolean') return null;
    consents[box] = c[box];
  }
  if (c.noEntriesNow === true) consents.noEntriesNow = true;
  return { key: value.key, pinned: { tier: p.tier, period: p.period, member, consents } };
}

/** The form showing a pinned purchase again (the card must be typed again). */
export function formFromRequest(r: CheckoutRequestBody): CheckoutForm {
  const m = r.member;
  const dob = /^(\d{4})-(\d{2})-(\d{2})$/.exec(m.dob ?? '');
  const phone = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(m.phone ?? '');
  return {
    ...EMPTY_CHECKOUT_FORM,
    email: m.email ?? '',
    firstName: m.firstName ?? '',
    lastName: m.lastName ?? '',
    dob: dob ? `${dob[2]}/${dob[3]}/${dob[1]}` : (m.dob ?? ''),
    phone: phone ? `(${phone[1]}) ${phone[2]}-${phone[3]}` : (m.phone ?? ''),
    addressLine1: m.addressLine1 ?? '',
    city: m.city ?? '',
    state: m.state ?? '',
    zip: m.zip ?? '',
    termsRulesRefund: r.consents.termsRulesRefund === true,
    ageResidency: r.consents.ageResidency === true,
    recurringAuth: r.consents.recurringAuth === true,
    noEntriesNow: r.consents.noEntriesNow === true,
  };
}

export const UNCONFIRMED_MESSAGE =
  'We could not confirm your payment yet. Please do not start a new checkout: press the button again in a few minutes to check, or contact support@voyageforgood.org.';

export const LOCKED_NOTE =
  'Your details are locked while we check your earlier payment, so you are never charged twice.';

/** The message for a checkout that ended without a membership. */
export function checkoutMessage(
  outcome: Exclude<CheckoutOutcome, { kind: 'active' | 'held' }>,
): string {
  if (outcome.kind === 'card') return outcome.message;
  if (outcome.kind === 'unconfirmed') {
    return outcome.error.code === 'PAYMENT_UNCONFIRMED'
      ? outcome.error.message
      : UNCONFIRMED_MESSAGE;
  }
  const e = outcome.error;
  if (e.code === 'VALIDATION' && e.field === 'Idempotency-Key') {
    return 'We could not match this to your earlier payment. Please contact support@voyageforgood.org before trying again.';
  }
  if (e.code === 'VALIDATION') return 'Please check the highlighted fields.';
  if (e.code === 'NETWORK') return NETWORK_ERROR;
  if (e.code === 'RATE_LIMITED') return 'Too many tries. Please wait a few minutes and try again.';
  return e.message || GENERIC_ERROR;
}

// ---------------------------------------------------------------------------
// Account page
// ---------------------------------------------------------------------------

export type CardUpdateOutcome =
  | {
      kind: 'updated';
      card: { brand: string | null; last4: string | null };
      fix: FixStatus | null;
      subscription: Subscription | null;
    }
  | { kind: 'card'; field: CardField | null; message: string }
  | { kind: 'failed'; error: ApiError };

/** New card on the account page: token → PUT /v1/me/payment-method (no automatic retry). */
export async function submitCardUpdate(deps: {
  tokenize(): Promise<TokenizeResult>;
  send(opaqueData: OpaqueData): Promise<
    ApiResult<{
      card: { brand: string | null; last4: string | null };
      fix: FixStatus | null;
      subscription: Subscription | null;
    }>
  >;
}): Promise<CardUpdateOutcome> {
  const token = await deps.tokenize();
  if (!token.ok) return { kind: 'card', field: token.field, message: token.message };
  const result = await deps.send(token.opaqueData);
  if (!result.ok) return { kind: 'failed', error: result.error };
  return { kind: 'updated', ...result.data };
}

/** After a card update or "Pay now" while a payment is missed (D55). */
export function fixMessage(
  fix: FixStatus | null,
): { tone: 'success' | 'info' | 'error'; text: string } | null {
  switch (fix) {
    case 'paid':
      return {
        tone: 'success',
        text: 'The missed payment went through. Your membership is active.',
      };
    case 'held':
      return {
        tone: 'info',
        text: 'We are reviewing the payment and will email you once it is approved.',
      };
    case 'processing':
      return {
        tone: 'info',
        text: 'The payment is being processed. Please check this page again in a few minutes.',
      };
    case 'retry_later':
      return {
        tone: 'info',
        text: 'Your card is saved. Please press "Pay now" in a minute to pay the missed payment.',
      };
    case 'declined':
      return {
        tone: 'error',
        text: 'The bank declined the missed payment. Please try another card.',
      };
    case 'not_charged':
      return {
        tone: 'error',
        text: 'The missed payment was not charged. Please try "Pay now" again.',
      };
    case 'window_over':
      return {
        tone: 'error',
        text: 'The 7 days to fix the payment have passed, so the membership has ended.',
      };
    case 'not_attempted':
      return {
        tone: 'info',
        text: 'Your card is saved. We will charge the missed payment shortly.',
      };
    case 'nothing_due':
    case null:
      return null;
  }
}

/** The message for a failed account action (the server's own message is member-safe). */
export function accountMessage(error: ApiError): string {
  switch (error.code) {
    case 'EMAIL_NOT_VERIFIED':
      return 'Please confirm your email first: use the link we emailed you to set your password.';
    case 'RATE_LIMITED':
      return error.message || 'Too many tries. Please wait a little and try again.';
    case 'NETWORK':
      return NETWORK_ERROR;
    case 'VALIDATION':
      return 'Please check the highlighted fields.';
    default:
      return error.message || GENERIC_ERROR;
  }
}

// ---------------------------------------------------------------------------
// Words and numbers on the page
// ---------------------------------------------------------------------------

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]; // prettier-ignore

/** A calendar date "2027-05-15" → "May 15, 2027" (no time zone shift: it is already CT). */
export function formatDate(date: string | null | undefined): string {
  const m = date ? /^(\d{4})-(\d{2})-(\d{2})/.exec(date) : null;
  if (!m) return '';
  return `${MONTHS[Number(m[2]) - 1] ?? ''} ${Number(m[3])}, ${m[1]}`;
}

/** A moment (ISO time) → its Central Time date, "May 15, 2027". */
export function formatInstant(iso: string | null | undefined): string {
  if (!iso) return '';
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? '' : formatDate(ctToday(time));
}

/**
 * The last day of paid time or of a deadline that ends at `iso` (an exclusive end, e.g.
 * midnight CT): "through May 9, 2027". Same wording as the emails.
 */
export function formatLastDay(iso: string | null | undefined): string {
  if (!iso) return '';
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? '' : formatDate(ctToday(new Date(time.getTime() - 1)));
}

/** "2027-04" → "April 2027". */
export function formatMonth(month: string | null | undefined): string {
  const m = month ? /^(\d{4})-(\d{2})/.exec(month) : null;
  return m ? `${MONTHS[Number(m[2]) - 1] ?? ''} ${m[1]}` : '';
}

export function formatUsd(cents: number): string {
  const abs = Math.abs(cents);
  const text = `$${Math.floor(abs / 100).toLocaleString('en-US')}.${String(abs % 100).padStart(2, '0')}`;
  return cents < 0 ? `-${text}` : text;
}

export const PERIOD_LABELS: Record<string, string> = { monthly: 'Monthly', annual: 'Annual' };

/** "a Patron", "an Explorer", "an Ambassador": the article for a plan name in a sentence. */
export function withArticle(name: string): string {
  return `${/^[aeiou]/i.test(name.trim()) ? 'an' : 'a'} ${name}`;
}

export function planLabel(tierName: string, period: string): string {
  return `${tierName} · ${PERIOD_LABELS[period] ?? period}`;
}

/** The membership's status as the account page says it. */
export function membershipStatusLabel(
  s: Pick<Subscription, 'status' | 'cancelAtPeriodEnd' | 'accessUntil'>,
): string {
  if (s.status === 'active' && s.cancelAtPeriodEnd) {
    return s.accessUntil ? `Active through ${formatLastDay(s.accessUntil)}` : 'Active, renewal off';
  }
  return (
    {
      active: 'Active',
      past_due: 'Payment due',
      pending_review: 'Payment under review',
      canceled: 'Cancelled',
      expired: 'Ended',
      terminated: 'Ended',
    }[s.status] ?? s.status
  );
}

export const PAYMENT_KIND_LABELS: Record<string, string> = {
  initial: 'First payment',
  recurring: 'Renewal',
  recovery: 'Missed payment',
  refund: 'Refund',
  chargeback: 'Chargeback',
};

export const PAYMENT_STATUS_LABELS: Record<string, string> = {
  completed: 'Paid',
  pending: 'Pending',
  declined: 'Declined',
  voided: 'Cancelled',
  failed: 'Failed',
  reversed: 'Reversed',
};

export const REMOVED_REASON_LABELS: Record<string, string> = {
  refund: 'Payment refunded',
  chargeback: 'Payment disputed',
  not_settled: 'Payment not completed',
  not_kept: 'Membership not kept',
};

export const BRAND_LABELS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  discover: 'Discover',
  amex: 'American Express',
};

/** "Visa ending 1111", from what the API knows about the stored card. */
export function cardLabel(card: { brand: string | null; last4: string | null } | null): string {
  if (!card?.last4) return 'No card on file';
  const brand = card.brand ? (BRAND_LABELS[card.brand.toLowerCase()] ?? card.brand) : 'Card';
  return `${brand} ending ${card.last4}`;
}

/** The entry run's status in words (`ineligible`: disqualified, no entries for this drawing). */
export function drawingStatusLabel(status: string): string {
  return status === 'final' ? 'Final' : status === 'ineligible' ? 'Not eligible' : 'Provisional';
}

/** The texts the dashboard's text layers show (MemberData overrides), from the API answers. */
export function dashboardTexts(d: Dashboard): Record<DashboardText, string> {
  const ms = d.welcome.membership;
  const impact =
    d.cause.impactAmount === null
      ? ''
      : `${d.cause.impactAmount.toLocaleString('en-US')}${d.cause.impactUnit ? ` ${d.cause.impactUnit}` : ''}`;
  return {
    firstName: d.welcome.firstName,
    welcome: `Welcome back, ${d.welcome.firstName}`,
    memberSince: `Member since ${formatMonth(ctToday(new Date(d.welcome.memberSince)))}`,
    tierName: ms?.tierName ?? '',
    plan: ms ? planLabel(ms.tierName, ms.billingPeriod) : '',
    entriesThisMonth: String(d.thisMonth.entries),
    drawingTotal: d.thisMonth.drawingTotal.toLocaleString('en-US'),
    drawingStatus: drawingStatusLabel(d.thisMonth.drawingStatus),
    stillToCome: d.thisMonth.stillToCome.toLocaleString('en-US'),
    monthsAsMember: String(d.thisMonth.monthsAsMember),
    totalContributed: d.thisMonth.totalContributed,
    partnerName: d.cause.partnerName ?? '',
    impact,
    drawingName: d.drawing.name,
    prize: d.drawing.prize ?? '',
    prizeText: d.drawing.prizeText ?? '',
    drawDate: formatDate(d.drawing.drawDate),
    daysUntilDraw: String(d.drawing.daysUntilDraw),
  };
}

export const DASHBOARD_TEXTS = [
  'firstName', 'welcome', 'memberSince', 'tierName', 'plan', 'entriesThisMonth', 'drawingTotal',
  'drawingStatus', 'stillToCome', 'monthsAsMember', 'totalContributed', 'partnerName', 'impact',
  'drawingName', 'prize', 'prizeText', 'drawDate', 'daysUntilDraw',
] as const; // prettier-ignore

export type DashboardText = (typeof DASHBOARD_TEXTS)[number];
