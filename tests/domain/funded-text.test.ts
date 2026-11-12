/** "What it funded" per month on the dashboard (REQ-DASH-1, Q11b): the formula only. */
import { describe, expect, it } from 'vitest';
import { fundedText } from '../../src/domain/members/dashboard';

describe('fundedText: "what it funded" per month (Q11b)', () => {
  it('applies the formula, one decimal below 10 units, whole units above', () => {
    expect(fundedText(2500, 'acres protected', 500)).toBe('5 acres protected');
    expect(fundedText(1000, 'acres protected', 4000)).toBe('0.2 acres protected');
    expect(fundedText(50000, 'trees planted', 1000)).toBe('50 trees planted');
    expect(fundedText(1234567, 'meals', 100)).toBe('12,345 meals');
  });

  it('nothing until Elena sets the formula, and nothing for a month that nets to zero or less', () => {
    expect(fundedText(2500, null, 500)).toBeNull();
    expect(fundedText(2500, 'acres protected', null)).toBeNull();
    expect(fundedText(0, 'acres protected', 500)).toBeNull();
    expect(fundedText(-2500, 'acres protected', 500)).toBeNull();
    expect(fundedText(1, 'acres protected', 100000)).toBeNull();
  });
});
