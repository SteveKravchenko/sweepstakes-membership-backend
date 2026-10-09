import { describe, expect, it } from 'vitest';
import { centsToDecimal, decimalToCents, formatUsd } from '../../src/lib/money';

describe('money (REQ-PLAN-3)', () => {
  it('formats cents for people and for Authorize.Net', () => {
    expect(formatUsd(50000)).toBe('$500.00');
    expect(formatUsd(1000)).toBe('$10.00');
    expect(centsToDecimal(50000)).toBe('500.00');
    expect(centsToDecimal(1005)).toBe('10.05');
    expect(centsToDecimal(5)).toBe('0.05');
  });

  it('parses decimal strings without float rounding', () => {
    expect(decimalToCents('500.00')).toBe(50000);
    expect(decimalToCents('10.5')).toBe(1050);
    expect(decimalToCents('25')).toBe(2500);
    expect(decimalToCents('0.29')).toBe(29);
  });

  it('rejects anything that is not a non-negative amount in cents', () => {
    expect(() => decimalToCents('10.001')).toThrow(RangeError);
    expect(() => decimalToCents('-5.00')).toThrow(RangeError);
    expect(() => decimalToCents('1e3')).toThrow(RangeError);
    expect(() => centsToDecimal(10.5)).toThrow(RangeError);
    expect(() => formatUsd(-1)).toThrow(RangeError);
  });
});
