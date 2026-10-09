import { describe, expect, it } from 'vitest';
import {
  ageOn,
  assertEligible,
  assertEnrollmentOpen,
  ELIGIBLE_STATES,
  EXCLUDED_REGIONS,
  isEligibleState,
  isEnrollmentOpen,
  isOfAge,
} from '../../src/domain/eligibility';
import { ApiError } from '../../src/lib/errors';
import { ctToInstant } from '../../src/lib/time';

const q2Window = {
  enrollmentStartAt: ctToInstant('2027-04-01'),
  enrollmentEndAt: ctToInstant('2027-07-01'),
  effectiveEndAt: null,
};

function errorCode(fn: () => void): string | undefined {
  try {
    fn();
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
  return undefined;
}

describe('age 21+ at the time of entry (REQ-ELIG-1)', () => {
  it('counts full years', () => {
    expect(ageOn('2006-04-02', '2027-04-01')).toBe(20);
    expect(ageOn('2006-04-02', '2027-04-02')).toBe(21);
    expect(ageOn('2006-03-15', '2027-04-01')).toBe(21);
  });

  it('treats a Feb 29 birthday as Mar 1 in non-leap years (stricter)', () => {
    expect(ageOn('2004-02-29', '2025-02-28')).toBe(20);
    expect(ageOn('2004-02-29', '2025-03-01')).toBe(21);
  });

  it('T23: turns 21 on Apr 2, 2027, checks out Apr 1 → rejected', () => {
    const at = ctToInstant('2027-04-01', '12:00:00');
    expect(isOfAge('2006-04-02', at)).toBe(false);
    expect(errorCode(() => assertEligible({ dob: '2006-04-02', state: 'TX' }, at))).toBe(
      'UNDER_21',
    );
  });

  it('T23: judges the date in CT, not UTC (Apr 1 22:00 CDT = Apr 2 03:00 UTC)', () => {
    const lateApril1Ct = new Date('2027-04-02T03:00:00Z');
    expect(isOfAge('2006-04-02', lateApril1Ct)).toBe(false);
    expect(isOfAge('2006-04-02', ctToInstant('2027-04-02'))).toBe(true);
  });
});

describe('state allow-list (REQ-ELIG-2, D22)', () => {
  it('has exactly 50 states + DC minus NY and FL', () => {
    expect(ELIGIBLE_STATES.size).toBe(49);
    expect(ELIGIBLE_STATES.has('DC')).toBe(true);
    for (const region of EXCLUDED_REGIONS) expect(ELIGIBLE_STATES.has(region)).toBe(false);
  });

  it.each(['NY', 'FL', 'PR', 'AE', 'GU', 'VI', 'AS', 'MP', 'AA', 'AP'])(
    'T24: rejects %s',
    (state) => {
      expect(isEligibleState(state)).toBe(false);
      expect(
        errorCode(() =>
          assertEligible({ dob: '1980-01-01', state }, ctToInstant('2027-04-10', '12:00:00')),
        ),
      ).toBe('STATE_NOT_ELIGIBLE');
    },
  );

  it.each(['DC', 'TX', 'CA', 'tx', ' ca '])('T24: allows %s', (state) => {
    expect(isEligibleState(state)).toBe(true);
  });

  it('checks the state before the age, and passes an eligible person', () => {
    const at = ctToInstant('2027-04-10', '12:00:00');
    expect(errorCode(() => assertEligible({ dob: '2010-01-01', state: 'NY' }, at))).toBe(
      'STATE_NOT_ELIGIBLE',
    );
    expect(errorCode(() => assertEligible({ dob: '1980-01-01', state: 'TX' }, at))).toBe(undefined);
  });
});

describe('enrollment window (REQ-ELIG-5)', () => {
  it('T25: rejects Mar 31 23:59 CT when the flag is off', () => {
    const at = ctToInstant('2027-03-31', '23:59:00');
    expect(isEnrollmentOpen(q2Window, at)).toBe(false);
    expect(errorCode(() => assertEnrollmentOpen(q2Window, at, false))).toBe('ENROLLMENT_CLOSED');
  });

  it('opens at Apr 1 00:00 CT and closes after Jun 30 23:59:59 CT', () => {
    expect(isEnrollmentOpen(q2Window, ctToInstant('2027-04-01'))).toBe(true);
    expect(isEnrollmentOpen(q2Window, ctToInstant('2027-06-30', '23:59:59'))).toBe(true);
    expect(isEnrollmentOpen(q2Window, ctToInstant('2027-07-01'))).toBe(false);
  });

  it("closes at the Sponsor's early end (REQ-ENT-11, T29)", () => {
    const early = { ...q2Window, effectiveEndAt: ctToInstant('2027-05-16') };
    expect(isEnrollmentOpen(early, ctToInstant('2027-05-15', '23:59:59'))).toBe(true);
    expect(isEnrollmentOpen(early, ctToInstant('2027-05-16'))).toBe(false);
  });

  it('opens for sandbox testing with the feature flag', () => {
    expect(isEnrollmentOpen(q2Window, new Date('2026-10-08T12:00:00Z'), true)).toBe(true);
  });
});
