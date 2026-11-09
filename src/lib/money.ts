/** Money is always integer cents, USD (REQ-PLAN-3). Never use floats for amounts. */

export function assertCents(cents: number): void {
  if (!Number.isSafeInteger(cents) || cents < 0) {
    throw new RangeError(`Amount must be a non-negative integer number of cents: ${cents}`);
  }
}

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** 50000 → '$500.00' */
export function formatUsd(cents: number): string {
  assertCents(cents);
  return usd.format(cents / 100);
}

/** 50000 → '500.00', the decimal format the Authorize.Net API expects. */
export function centsToDecimal(cents: number): string {
  assertCents(cents);
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** '500.00' / '500.5' / '500' → cents. Parsed as text, so no float rounding. */
export function decimalToCents(amount: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(amount.trim());
  if (!match) throw new RangeError(`Invalid amount: ${amount}`);
  const cents = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  assertCents(cents);
  return cents;
}
