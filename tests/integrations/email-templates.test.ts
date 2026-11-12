/**
 * The member emails (M3.2, REQ-MAIL-1…8): each renders with synthetic data, carries the
 * required wording, escapes every value in the HTML, puts each link on its own text line, and
 * never shows card data beyond the last 4 digits.
 */
import { describe, expect, it } from 'vitest';
import {
  brandName,
  EMAIL_TEMPLATES,
  escapeHtml,
  renderAlertDigest,
  renderCancellation,
  renderCardUpdated,
  renderPasswordLink,
  renderPaymentFailed,
  renderPlanChanged,
  renderReceipt,
  renderRenewalReminder,
  renderVipConfirmed,
  renderWaitlistNotice,
  type RenderedEmail,
} from '../../src/integrations/mail/templates';

const ACCOUNT = 'https://voyageforgood.org/account';
const EVIL = '<script>alert("x")</script>';

function all(firstName = 'Avery'): RenderedEmail[] {
  return [
    renderPasswordLink({
      kind: 'set',
      firstName,
      url: 'https://voyageforgood.org/reset-password#token=a.b',
      expiresIn: '7 days',
    }),
    renderPasswordLink({
      kind: 'reset',
      firstName,
      url: 'https://voyageforgood.org/reset-password#token=c.d',
      expiresIn: '60 minutes',
    }),
    renderReceipt({
      firstName,
      kind: 'renewal',
      planName: 'Patron',
      period: 'monthly',
      amount: '$25.00',
      paidOn: 'May 10, 2027',
      card: { brand: 'Visa', last4: '1111' },
      nextBillingDate: 'June 10, 2027',
      accountUrl: ACCOUNT,
    }),
    renderPaymentFailed({
      firstName,
      planName: 'Patron',
      amount: '$25.00',
      dueDate: 'June 1, 2027',
      fixBy: 'June 8, 2027',
      accountUrl: ACCOUNT,
    }),
    renderRenewalReminder({
      firstName,
      planName: 'Explorer',
      period: 'annual',
      amount: '$100.00',
      renewsOn: 'April 10, 2028',
      accountUrl: ACCOUNT,
    }),
    renderCancellation({
      firstName,
      planName: 'Patron',
      accessUntil: 'May 31, 2027',
      accountUrl: ACCOUNT,
    }),
    renderCardUpdated({ firstName, brand: 'MasterCard', last4: '0015', accountUrl: ACCOUNT }),
    renderPlanChanged({
      firstName,
      planName: 'Ambassador',
      period: 'monthly',
      amount: '$50.00',
      effectiveOn: 'June 10, 2027',
      accountUrl: ACCOUNT,
    }),
    renderVipConfirmed({ firstName, keepThrough: 'June 30, 2027', accountUrl: ACCOUNT }),
    renderWaitlistNotice({
      email: 'new.signup@example.com',
      signedUpAt: 'February 15, 2027 at 12:00 PM',
      sourcePage: '/join',
    }),
    renderAlertDigest({
      environment: 'staging',
      total: 3,
      lines: [
        `renewal charge rejected for ${firstName} (2 times)`,
        'webhook given up (Apr 10, 7:00 AM)',
      ],
      moreKinds: 0,
      adminUrl: 'https://api-staging.voyageforgood.org/admin/payments',
    }),
  ];
}

describe('email templates', () => {
  it('one renderer per template name; every email has a subject, text and HTML', () => {
    const rendered = all();
    expect(rendered.map((e) => e.template).sort()).toEqual([...EMAIL_TEMPLATES].sort());
    for (const e of rendered) {
      expect(e.subject.length, e.template).toBeGreaterThan(5);
      expect(e.text, e.template).toContain('Voyage for Good');
      expect(e.html, e.template).toMatch(/^<!doctype html>/);
    }
  });

  it('carries the required wording (REQ-MAIL, A14–A16, D64)', () => {
    const [set, reset, receipt, failed, reminder, cancel, card, plan, vip] = all();
    expect(set!.text).toContain('expires in 7 days');
    expect(set!.text).toContain('confirms your email address');
    expect(reset!.text).toContain('expires in 60 minutes');
    expect(receipt!.text).toContain('This membership is not a tax-deductible donation.');
    expect(receipt!.text).toContain('Visa ending 1111');
    expect(receipt!.text).toContain('next payment is due on June 10, 2027');
    expect(failed!.text).toContain('update your card by June 8, 2027');
    expect(failed!.text).toContain(ACCOUNT);
    expect(failed!.text).toContain('Months you already paid for keep their entries');
    expect(reminder!.text).toContain('renews on April 10, 2028');
    expect(reminder!.text).toContain('$100.00');
    expect(cancel!.text).toContain('active through May 31, 2027');
    expect(cancel!.text).toContain('Entries from months you paid for stay');
    // Authorize.Net's 'MasterCard' is shown as on the account page.
    expect(card!.text).toContain('Mastercard ending 0015');
    expect(plan!.text).toContain('From June 10, 2027, your plan is Ambassador (monthly) at $50.00');
    expect(vip!.text).toContain('a member through June 30, 2027');
    expect(vip!.text).toContain('doubled entries you have already earned stay');
    expect(vip!.text).toContain('The annual bonus is not doubled');
  });

  it('escapes every value in the HTML; links stand on their own text line', () => {
    for (const e of all(EVIL)) {
      expect(e.html, e.template).not.toContain('<script>');
    }
    const set = renderPasswordLink({
      kind: 'set',
      firstName: 'Avery',
      url: 'https://voyageforgood.org/reset-password#token="><b>',
      expiresIn: '7 days',
    });
    expect(set.html).toContain(
      'href="https://voyageforgood.org/reset-password#token=&quot;&gt;&lt;b&gt;"',
    );
    expect(set.text.split('\n')).toContain('https://voyageforgood.org/reset-password#token="><b>');
    expect(escapeHtml(`'&`)).toBe('&#39;&amp;');
  });

  it('never more card data than the brand and last 4; no tracking pixels', () => {
    for (const e of all()) {
      expect(`${e.text}${e.html}`, e.template).not.toMatch(/\d{13,19}/);
      expect(e.html, e.template).not.toMatch(/<img/i);
    }
  });

  it('names card brands as the account page does (Authorize.Net spellings normalized)', () => {
    expect(brandName('MasterCard')).toBe('Mastercard');
    expect(brandName('AmericanExpress')).toBe('American Express');
    expect(brandName('Visa')).toBe('Visa');
    expect(brandName('DinersClub')).toBe('DinersClub');
    expect(brandName(null)).toBeNull();
  });
});
