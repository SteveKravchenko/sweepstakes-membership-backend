/**
 * Eligibility rules checked on the server (Official Rules "ELIGIBILITY"; REQ-ELIG-1/2/5).
 * Pure functions: callers pass "now" from the injected Clock.
 */
import { ApiError } from '../../lib/errors.js';
import { ctDate, parseDate } from '../../lib/time.js';

export const MINIMUM_AGE = 21;

/**
 * Full years of age on a calendar date. A Feb 29 birthday turns a year older on Mar 1 in
 * non-leap years, which is the stricter reading.
 */
export function ageOn(dob: string, onDate: string): number {
  const birth = parseDate(dob);
  const on = parseDate(onDate);
  const hadBirthday = on.month > birth.month || (on.month === birth.month && on.day >= birth.day);
  return on.year - birth.year - (hadBirthday ? 0 : 1);
}

/** 21 or older "at the time of entry", judged on the CT calendar date (REQ-ELIG-1, T23). */
export function isOfAge(dob: string, at: Date): boolean {
  return ageOn(dob, ctDate(at)) >= MINIMUM_AGE;
}

/** The 50 states + DC, excluding New York and Florida (D22). */
export const ELIGIBLE_STATES: ReadonlySet<string> = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD',
  'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
]); // prettier-ignore

/** Explicitly rejected: NY, FL, territories, and military addresses (D22). */
export const EXCLUDED_REGIONS: ReadonlySet<string> = new Set([
  'NY', 'FL', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'AA', 'AE', 'AP',
]); // prettier-ignore

export function isEligibleState(state: string): boolean {
  return ELIGIBLE_STATES.has(state.trim().toUpperCase());
}

export interface EnrollmentWindow {
  enrollmentStartAt: Date;
  /** Exclusive. */
  enrollmentEndAt: Date;
  /** Sponsor's early end (REQ-ENT-11). */
  effectiveEndAt: Date | null;
}

/**
 * Paid enrollment is open in [enrollment start, enrollment end), cut at the Sponsor's early end
 * (REQ-ELIG-5, T25). `forceOpen` is the sandbox-only feature flag (refused in production by
 * the config).
 */
export function isEnrollmentOpen(window: EnrollmentWindow, now: Date, forceOpen = false): boolean {
  if (forceOpen) return true;
  const end =
    window.effectiveEndAt && window.effectiveEndAt < window.enrollmentEndAt
      ? window.effectiveEndAt
      : window.enrollmentEndAt;
  return now >= window.enrollmentStartAt && now < end;
}

export interface EligibilityInput {
  dob: string;
  state: string;
}

/**
 * The server-side checks that run before any card is charged. Throws the ApiError the
 * checkout returns (REQ-CHK-7). Messages are shown to the member; they contain no PII.
 */
export function assertEligible(input: EligibilityInput, now: Date): void {
  if (!isEligibleState(input.state)) {
    throw new ApiError(
      422,
      'STATE_NOT_ELIGIBLE',
      'Sorry, membership is only open to residents of the 50 US states and DC, excluding New York and Florida.',
      'state',
    );
  }
  if (!isOfAge(input.dob, now)) {
    throw new ApiError(422, 'UNDER_21', 'You must be 21 or older to become a member.', 'dob');
  }
}

export function assertEnrollmentOpen(
  window: EnrollmentWindow,
  now: Date,
  forceOpen: boolean,
): void {
  if (!isEnrollmentOpen(window, now, forceOpen)) {
    throw new ApiError(409, 'ENROLLMENT_CLOSED', 'Membership enrollment is not open right now.');
  }
}
