import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  contactFields,
  formatUsPhone,
  normalizeEmail,
  toE164,
} from '../../src/domain/members/contact';

// Synthetic data only (555-01XX numbers are reserved for fiction).
describe('email normalization (REQ-WL-7)', () => {
  it('T17: trims and lowercases', () => {
    expect(normalizeEmail('  Jane.Doe@Example.com ')).toBe('jane.doe@example.com');
    expect(normalizeEmail('Jane.Doe@Example.com')).toBe(normalizeEmail('jane.doe@example.com '));
  });

  it('T18: keeps Gmail dots and + aliases by default (Q6)', () => {
    expect(normalizeEmail('janedoe@gmail.com')).not.toBe(normalizeEmail('jane.doe+vfg@gmail.com'));
  });
});

describe('phone → E.164 (REQ-CHK-1)', () => {
  it.each([
    ['(512) 555-0100', '+15125550100'],
    ['512-555-0100', '+15125550100'],
    ['512.555.0100', '+15125550100'],
    ['5125550100', '+15125550100'],
    ['+1 512 555 0100', '+15125550100'],
    ['1-512-555-0100', '+15125550100'],
  ])('accepts %s', (input, expected) => {
    expect(toE164(input)).toBe(expected);
  });

  it.each(['555-0100', '012-555-0100', '512-055-0100', '+44 20 7946 0958', '512555010', 'abc'])(
    'rejects %s',
    (input) => {
      expect(toE164(input)).toBeNull();
    },
  );

  it('formats E.164 for the NSC export', () => {
    expect(formatUsPhone('+15125550100')).toBe('(512) 555-0100');
  });
});

describe('contact field schemas', () => {
  const schema = z.object(contactFields);
  const valid = {
    email: ' Jane.Doe@Example.com ',
    firstName: ' Jane ',
    lastName: 'Doe',
    dob: '1990-05-17',
    phone: '(512) 555-0100',
    addressLine1: '1 Test St',
    city: 'Austin',
    state: 'tx',
    zip: '78701-1234',
  };

  it('parses and normalizes a valid checkout form', () => {
    expect(schema.parse(valid)).toEqual({
      ...valid,
      email: 'Jane.Doe@Example.com',
      firstName: 'Jane',
      phone: '+15125550100',
      state: 'TX',
    });
  });

  it.each([
    ['email', 'not-an-email'],
    ['dob', '1990-02-30'],
    ['dob', '05/17/1990'],
    ['phone', '555-0100'],
    ['zip', '7870'],
    ['state', 'Texas'],
    ['firstName', '   '],
    ['lastName', 'Doe\u0000'],
    ['city', 'x'.repeat(101)],
  ])('rejects an invalid %s', (field, value) => {
    const result = schema.safeParse({ ...valid, [field]: value });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual([field]);
  });
});
