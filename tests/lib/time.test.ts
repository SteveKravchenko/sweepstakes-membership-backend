import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonthsClamped,
  ctDate,
  ctDatesTouched,
  ctIsoWithOffset,
  ctDayInterval,
  ctMonth,
  ctMonthInterval,
  ctToInstant,
  FakeClock,
  isValidDate,
  toCtWallTime,
} from '../../src/lib/time';

describe('CT conversions (D20)', () => {
  it('reads CT wall time in CST and CDT', () => {
    // CST (UTC−6)
    expect(toCtWallTime(new Date('2027-02-01T06:00:00Z'))).toEqual({
      year: 2027,
      month: 2,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
    });
    // CDT (UTC−5)
    expect(ctDate(new Date('2027-04-01T05:00:00Z'))).toBe('2027-04-01');
  });

  it('T28: Mar 31 23:59:59 CDT = Apr 1 04:59:59 UTC is still March in CT', () => {
    expect(ctDate(new Date('2027-04-01T04:59:59Z'))).toBe('2027-03-31');
    expect(ctToInstant('2027-03-31', '23:59:59').toISOString()).toBe('2027-04-01T04:59:59.000Z');
  });

  it('T28: Apr 30 23:30 CDT = May 1 04:30 UTC counts in April', () => {
    expect(ctMonth(new Date('2027-05-01T04:30:00Z'))).toBe('2027-04');
  });

  it('converts CT midnight to the right instant on both sides of DST (Mar 14, 2027)', () => {
    expect(ctToInstant('2027-02-01').toISOString()).toBe('2027-02-01T06:00:00.000Z');
    expect(ctToInstant('2027-03-14').toISOString()).toBe('2027-03-14T06:00:00.000Z');
    expect(ctToInstant('2027-03-15').toISOString()).toBe('2027-03-15T05:00:00.000Z');
    expect(ctToInstant('2027-07-01').toISOString()).toBe('2027-07-01T05:00:00.000Z');
    expect(ctToInstant('2027-11-08').toISOString()).toBe('2027-11-08T06:00:00.000Z');
  });

  it('gives 23-hour and 25-hour days at the DST switches', () => {
    const hours = (d: string) => {
      const { start, end } = ctDayInterval(d);
      return (end.getTime() - start.getTime()) / 3_600_000;
    };
    expect(hours('2027-03-14')).toBe(23);
    expect(hours('2027-11-07')).toBe(25);
    expect(hours('2027-04-15')).toBe(24);
  });

  it('builds half-open CT month intervals', () => {
    const april = ctMonthInterval('2027-04');
    expect(april.start.toISOString()).toBe('2027-04-01T05:00:00.000Z');
    expect(april.end.toISOString()).toBe('2027-05-01T05:00:00.000Z');
  });
});

describe('calendar math', () => {
  it('adds days across months and leap years', () => {
    expect(addDays('2027-02-28', 1)).toBe('2027-03-01');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31');
  });

  it('clamps to the end of shorter months, always counting from the anchor (T31, ARB month-end)', () => {
    const anchor = '2027-05-31';
    expect([1, 2, 3, 4].map((n) => addMonthsClamped(anchor, n))).toEqual([
      '2027-06-30',
      '2027-07-31',
      '2027-08-31',
      '2027-09-30',
    ]);
    expect(addMonthsClamped('2027-01-30', 1)).toBe('2027-02-28');
    expect(addMonthsClamped('2028-01-31', 1)).toBe('2028-02-29');
    expect(addMonthsClamped('2027-06-15', 12)).toBe('2028-06-15');
  });

  it('validates calendar dates strictly', () => {
    expect(isValidDate('2027-02-28')).toBe(true);
    expect(isValidDate('2027-02-29')).toBe(false);
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2027-13-01')).toBe(false);
    expect(isValidDate('2027-4-1')).toBe(false);
  });
});

describe('ctDatesTouched (month splitting for entries)', () => {
  it('lists every CT date an interval touches, end exclusive', () => {
    const dates = ctDatesTouched({
      start: ctToInstant('2027-06-25', '15:00:00'),
      end: ctToInstant('2027-07-01'),
    });
    expect(dates).toEqual([
      '2027-06-25',
      '2027-06-26',
      '2027-06-27',
      '2027-06-28',
      '2027-06-29',
      '2027-06-30',
    ]);
  });

  it('T7: a period from Apr 30 touches April', () => {
    const dates = ctDatesTouched({
      start: ctToInstant('2027-04-30', '23:30:00'),
      end: ctToInstant('2027-05-30'),
    });
    expect(dates[0]).toBe('2027-04-30');
    expect(dates.at(-1)).toBe('2027-05-29');
  });

  it('returns nothing for an empty interval', () => {
    const at = ctToInstant('2027-05-01');
    expect(ctDatesTouched({ start: at, end: at })).toEqual([]);
  });
});

describe('FakeClock (REQ-NF-2)', () => {
  it('can be set and advanced', () => {
    const clock = new FakeClock('2027-03-31T23:59:30-05:00');
    expect(ctDate(clock.now())).toBe('2027-03-31');
    clock.advance(40_000);
    expect(ctDate(clock.now())).toBe('2027-04-01');
    clock.set('2027-06-30T12:00:00Z');
    expect(clock.now().toISOString()).toBe('2027-06-30T12:00:00.000Z');
  });

  it('rejects an invalid date', () => {
    expect(() => new FakeClock('not a date')).toThrow(RangeError);
  });
});

describe('ctIsoWithOffset (the waitlist export, X1)', () => {
  it('writes CT wall time with the offset of that moment (CST, CDT, the switch days)', () => {
    expect(ctIsoWithOffset(new Date('2027-02-01T15:15:00Z'))).toBe('2027-02-01T09:15:00-06:00');
    expect(ctIsoWithOffset(new Date('2027-04-01T05:00:00Z'))).toBe('2027-04-01T00:00:00-05:00');
    // Mar 14, 2027: 2 a.m. CST becomes 3 a.m. CDT.
    expect(ctIsoWithOffset(new Date('2027-03-14T07:59:59Z'))).toBe('2027-03-14T01:59:59-06:00');
    expect(ctIsoWithOffset(new Date('2027-03-14T08:00:00Z'))).toBe('2027-03-14T03:00:00-05:00');
    // Nov 7, 2027: the 1 a.m. hour happens twice; the offset tells them apart.
    expect(ctIsoWithOffset(new Date('2027-11-07T06:30:00Z'))).toBe('2027-11-07T01:30:00-05:00');
    expect(ctIsoWithOffset(new Date('2027-11-07T07:30:00Z'))).toBe('2027-11-07T01:30:00-06:00');
    // Whole seconds; the instant read back is the same second.
    const at = new Date('2027-06-30T23:59:59.999Z');
    expect(new Date(ctIsoWithOffset(at)).getTime()).toBe(Math.floor(at.getTime() / 1000) * 1000);
  });
});
