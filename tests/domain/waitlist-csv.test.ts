/** Email-tool exports (REQ-WL-5): the waitlist fallback import and the July 1 upload (D53). */
import { describe, expect, it } from 'vitest';
import {
  CsvError,
  parseCsv,
  parseSubscriberExport,
  readExportDate,
} from '../../src/domain/waitlist/csv';
import { ct } from '../helpers/entries';

describe('parseCsv (RFC 4180)', () => {
  it('reads quotes, doubled quotes, commas and line breaks inside quotes, CRLF and a BOM', () => {
    const text = '﻿a,b,c\r\n"x, y","say ""hi""","line\nbreak"\r\n\r\nlast,,\n';
    expect(parseCsv(text)).toEqual([
      ['a', 'b', 'c'],
      ['x, y', 'say "hi"', 'line\nbreak'],
      ['last', '', ''],
    ]);
  });

  it('finds a semicolon or tab delimiter from the header (Brevo exports use ";")', () => {
    expect(parseCsv('EMAIL;BLACKLISTED\nana@example.com;true\n')).toEqual([
      ['EMAIL', 'BLACKLISTED'],
      ['ana@example.com', 'true'],
    ]);
    expect(parseCsv('email\tstatus\nben@example.com\tsubscribed\n')[1]).toEqual([
      'ben@example.com',
      'subscribed',
    ]);
  });

  it('refuses an unterminated quote', () => {
    expect(() => parseCsv('a,"b\n')).toThrow(CsvError);
  });
});

describe('readExportDate: the sweepstakes clock is Central Time', () => {
  it('a date alone is the END of that CT day; a time without a zone is CT; a zone is kept', () => {
    // Someone who unsubscribed on July 1 must not look like June 30 (UTC midnight is Jun 30 CT).
    expect(readExportDate('07/01/2027')).toEqual(new Date(ct('2027-07-02').getTime() - 1));
    expect(readExportDate('2027-07-01')).toEqual(new Date(ct('2027-07-02').getTime() - 1));
    expect(readExportDate('07/01/2027 11:30 PM')).toEqual(ct('2027-07-01', '23:30:00'));
    expect(readExportDate('2027-06-12 08:30:00')).toEqual(ct('2027-06-12', '08:30:00'));
    expect(readExportDate('2027-07-01T05:00:00Z')).toEqual(new Date('2027-07-01T05:00:00Z'));
    expect(readExportDate('2027-07-01T00:00:00-05:00')).toEqual(new Date('2027-07-01T05:00:00Z'));
  });

  it('formats it cannot place are "unreadable", never guessed with the server time zone', () => {
    for (const v of ['01-07-2027', '13/02/2027', '2027-02-30', 'yesterday', '07/01/2027 25:00']) {
      expect(readExportDate(v)).toBe('unreadable');
    }
    expect(readExportDate('  ')).toBeNull();
  });
});

describe('parseSubscriberExport', () => {
  it('Mailchimp-style: "Email Address" and the unsubscribe time; trimmed and lowercased', () => {
    const csv = [
      'Email Address,First Name,UNSUB_TIME',
      ' Ana.Example@Example.COM ,Ana,',
      'ben@example.com,Ben,2027-06-12 08:30:00',
    ].join('\n');
    expect(parseSubscriberExport(csv)).toEqual({
      rows: [
        { email: 'ana.example@example.com', status: 'subscribed', unsubscribedAt: null },
        {
          email: 'ben@example.com',
          status: 'unsubscribed',
          unsubscribedAt: ct('2027-06-12', '08:30:00'),
        },
      ],
      skipped: 0,
      unreadableDates: 0,
    });
  });

  it('only a "subscribed" status is on the list; pending, archived and the like are "other"', () => {
    const csv = [
      'Email,Status',
      'a@example.com,subscribed',
      'b@example.com,pending',
      'c@example.com,archived',
      'd@example.com,complained',
    ].join('\n');
    expect(parseSubscriberExport(csv).rows.map((r) => [r.email, r.status])).toEqual([
      ['a@example.com', 'subscribed'],
      ['b@example.com', 'other'],
      ['c@example.com', 'other'],
      ['d@example.com', 'unsubscribed'],
    ]);
  });

  it('Klaviyo "Email Marketing Consent"; Brevo BLACKLISTED with ";"; Kit status with a US date', () => {
    const klaviyo = [
      'Email,Email Marketing Consent',
      'e@example.com,SUBSCRIBED',
      'f@example.com,NEVER_SUBSCRIBED',
      'g@example.com,UNSUBSCRIBED',
    ].join('\n');
    expect(parseSubscriberExport(klaviyo).rows.map((r) => r.status)).toEqual([
      'subscribed',
      'other',
      'unsubscribed',
    ]);
    const brevo = 'EMAIL;BLACKLISTED\ncara@example.com;true\ndan@example.com;false\n';
    expect(parseSubscriberExport(brevo).rows.map((r) => r.status)).toEqual([
      'unsubscribed',
      'subscribed',
    ]);
    const kit = 'email,status,unsubscribed_at\neve@example.com,cancelled,06/20/2027\n';
    expect(parseSubscriberExport(kit).rows).toEqual([
      {
        email: 'eve@example.com',
        status: 'unsubscribed',
        unsubscribedAt: new Date(ct('2027-06-21').getTime() - 1),
      },
    ]);
  });

  it('a date it cannot read means "unsubscribed, date unknown", never "still subscribed"', () => {
    const parsed = parseSubscriberExport('Email,UNSUB_TIME\nhal@example.com,13/02/2027\n');
    expect(parsed.rows).toEqual([
      { email: 'hal@example.com', status: 'unsubscribed', unsubscribedAt: null },
    ]);
    expect(parsed.unreadableDates).toBe(1);
  });

  it('skips rows without a readable email (fast even for a huge field); the least favourable duplicate wins', () => {
    const huge = `${'x'.repeat(200_000)}@example.com`;
    const started = Date.now();
    const parsed = parseSubscriberExport(
      ['Email', 'not-an-email', huge, 'fay@example.com'].join('\n'),
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(parsed).toMatchObject({
      rows: [{ email: 'fay@example.com', status: 'subscribed' }],
      skipped: 2,
    });
    const twice = [
      'Email,Status,UNSUB_TIME',
      'gus@example.com,subscribed,',
      'gus@example.com,unsubscribed,2027-06-20',
      'gus@example.com,unsubscribed,2027-05-01',
    ].join('\n');
    expect(parseSubscriberExport(twice).rows).toEqual([
      {
        email: 'gus@example.com',
        status: 'unsubscribed',
        unsubscribedAt: new Date(ct('2027-05-02').getTime() - 1),
      },
    ]);
  });

  it('refuses a file without an email column', () => {
    expect(() => parseSubscriberExport('Name,Phone\nA,1\n')).toThrow(/No email column/);
  });
});
