import { describe, expect, it } from 'vitest';
import { createLogger, maskEmail, maskText, redact } from '../../src/lib/log';

// Synthetic data only.
const capture = () => {
  const lines: string[] = [];
  const logger = createLogger((_level, line) => lines.push(line));
  return { logger, lines };
};

describe('PII-masking logger (REQ-SEC-5)', () => {
  it('masks emails and formatted phone numbers in text', () => {
    expect(maskEmail('jane.doe@example.com')).toBe('j***@example.com');
    // An apostrophe is valid before the @ (M2.6 review): the whole local part is hidden.
    expect(maskEmail("o'brien.kay@example.com")).toBe('o***@example.com');
    expect(maskText('call +15125550100 or (512) 555-0100 or 512-555-0100')).toBe(
      'call [PHONE] or [PHONE] or [PHONE]',
    );
  });

  it('keeps Authorize.Net transaction ids readable', () => {
    expect(maskText('transId 60123456789')).toBe('transId 60123456789');
  });

  it('redacts sensitive fields by key, at any depth', () => {
    expect(
      redact({
        memberId: 'm_1',
        membershipStatus: 'active',
        state: 'TX',
        dob: '1990-05-17',
        member: { first_name: 'Jane', phoneEnc: 'x', address_line1: '1 Test St', zip: '78701' },
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce' },
        nameOnCard: 'Kay Cardholder',
        ip: '203.0.113.7',
        userAgent: 'Mozilla',
        headers: { cookie: 'vfg_session=abc', authorization: 'Bearer abc' },
      }),
    ).toEqual({
      memberId: 'm_1',
      membershipStatus: 'active',
      state: 'TX',
      dob: '[REDACTED]',
      member: {
        first_name: '[REDACTED]',
        phoneEnc: '[REDACTED]',
        address_line1: '[REDACTED]',
        zip: '[REDACTED]',
      },
      opaqueData: '[REDACTED]',
      nameOnCard: '[REDACTED]',
      ip: '[REDACTED]',
      userAgent: '[REDACTED]',
      headers: { cookie: '[REDACTED]', authorization: '[REDACTED]' },
    });
  });

  it('logs errors as name, masked message and code only', () => {
    const error = Object.assign(
      new Error('Key (email_normalized)=(jane.doe@example.com) already exists'),
      { code: '23505', detail: 'Failing row contains (Jane, Doe, 1 Test St)' },
    );
    expect(redact(error)).toEqual({
      name: 'Error',
      message: 'Key (email_normalized)=(j***@example.com) already exists',
      code: '23505',
    });
  });

  it('D40 review: a query error keeps only the database error, never the SQL parameters', () => {
    const cause = Object.assign(new Error('violates check constraint "members_zip_format"'), {
      code: '23514',
    });
    const queryError = Object.assign(
      new Error(
        'Failed query: update "app"."members" set "password_hash" = $1 where "id" = $2\nparams: scrypt$131072$8$1$c2FsdA$aGFzaA,Jane Doe,1 Test St',
      ),
      { query: 'update …', params: ['scrypt$131072$8$1$c2FsdA$aGFzaA'], cause },
    );
    queryError.name = 'DrizzleQueryError';

    expect(redact(queryError)).toEqual({
      name: 'DrizzleQueryError',
      message: 'violates check constraint "members_zip_format"',
      code: '23514',
    });
    const noCause = Object.assign(new Error('Failed query: select 1\nparams: Jane Doe'), {
      query: 'select 1',
    });
    expect(JSON.stringify(redact(noCause))).not.toMatch(/Jane|params/);
  });

  it('writes JSON lines with no PII left in them', () => {
    const { logger, lines } = capture();
    logger.child({ requestId: 'r_1' }).info('Checkout for jane.doe@example.com', {
      email: 'jane.doe@example.com',
      phone: '+15125550100',
      tier: 'patron',
    });

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      level: 'info',
      msg: 'Checkout for j***@example.com',
      requestId: 'r_1',
      email: 'j***@example.com',
      phone: '[REDACTED]',
      tier: 'patron',
    });
    expect(lines[0]).not.toMatch(/jane\.doe|5550100/);
  });
});
