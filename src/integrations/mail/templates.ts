/**
 * The member emails (M3.2, REQ-MAIL-1…8) as plain HTML + text. Kirill's HTML designs (K3)
 * replace the layout later; the wording rules stay: every value escaped, no card data beyond
 * the brand and last 4 digits, no date of birth, links never logged. Dates are CT calendar
 * dates already formatted by the caller ("May 15, 2027").
 */
import { EMAIL_TEMPLATES } from '../../db/schema.js';

/** The names, kept in the schema: the staging mailbox table checks them (D66). */
export { EMAIL_TEMPLATES };
export type EmailTemplate = (typeof EMAIL_TEMPLATES)[number];

export interface RenderedEmail {
  template: EmailTemplate;
  subject: string;
  text: string;
  html: string;
}

const SUPPORT = 'support@voyageforgood.org';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** One block of the email: a paragraph, or a button with its link. */
type Block = string | { button: string; url: string };

function compose(
  template: EmailTemplate,
  subject: string,
  greeting: string | null,
  blocks: Block[],
  footer = `Questions? Write to ${SUPPORT}.`,
): RenderedEmail {
  const text = [
    ...(greeting ? [greeting, ''] : []),
    // A link stands on its own line: plain-text readers (and the staging mailbox) find it whole.
    ...blocks.flatMap((b) => (typeof b === 'string' ? [b, ''] : [`${b.button}:`, b.url, ''])),
    footer,
    '',
    'Voyage for Good',
  ].join('\n');
  const p = (inner: string) =>
    `<p style="margin:0 0 14px;font:15px/1.5 Arial,Helvetica,sans-serif;color:#1d2433">${inner}</p>`;
  const html = [
    '<!doctype html><html><body style="margin:0;padding:0;background:#f5f6f8">',
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f6f8;padding:24px 0"><tr><td align="center">',
    '<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:8px;padding:28px">',
    '<tr><td>',
    `<p style="margin:0 0 20px;font:bold 13px Arial,Helvetica,sans-serif;letter-spacing:2px;color:#13294b">VOYAGE FOR GOOD</p>`,
    ...(greeting ? [p(escapeHtml(greeting))] : []),
    ...blocks.map((b) =>
      typeof b === 'string'
        ? p(escapeHtml(b))
        : `<p style="margin:6px 0 18px"><a href="${escapeHtml(b.url)}" style="display:inline-block;background:#13294b;color:#ffffff;text-decoration:none;font:bold 15px Arial,Helvetica,sans-serif;padding:12px 20px;border-radius:6px">${escapeHtml(b.button)}</a></p>`,
    ),
    `<p style="margin:20px 0 0;font:13px/1.5 Arial,Helvetica,sans-serif;color:#5b6476">${escapeHtml(footer)}</p>`,
    '</td></tr></table></td></tr></table></body></html>',
  ].join('');
  return { template, subject, text, html };
}

const hi = (firstName: string) => `Hi ${firstName},`;

/** The card brand as members know it and as the account page shows it: Authorize.Net's own
 * spellings ("MasterCard", "AmericanExpress") would differ from the page. Unknown brands as given. */
const BRAND_NAMES: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  discover: 'Discover',
  americanexpress: 'American Express',
  amex: 'American Express',
};
export function brandName(brand: string | null): string | null {
  if (!brand) return null;
  return BRAND_NAMES[brand.toLowerCase().replace(/[^a-z]/g, '')] ?? brand;
}

/** REQ-MAIL-1 + MAIL-8: the welcome email carries the set-password link (D40). */
export function renderPasswordLink(m: {
  kind: 'set' | 'reset';
  firstName: string;
  url: string;
  expiresIn: string;
}): RenderedEmail {
  if (m.kind === 'set') {
    return compose(
      'password_set',
      'Welcome to Voyage for Good: set your password',
      hi(m.firstName),
      [
        'Welcome to Voyage for Good, and thank you for joining! Choose a password to open your member dashboard, where you can see your entries and manage your membership.',
        { button: 'Set my password', url: m.url },
        `This link works once and expires in ${m.expiresIn}. Setting your password also confirms your email address.`,
        `If you didn't buy a membership, please tell us at ${SUPPORT}.`,
      ],
    );
  }
  return compose('password_reset', 'Reset your Voyage for Good password', hi(m.firstName), [
    'Someone asked to reset the password for your account. To choose a new one, use the button below.',
    { button: 'Choose a new password', url: m.url },
    `This link works once and expires in ${m.expiresIn}.`,
    "If you didn't ask for this, you can ignore this email: your password stays the same.",
  ]);
}

/** REQ-MAIL-2: each successful charge (first payment, renewal, or a missed payment fixed). */
export function renderReceipt(m: {
  firstName: string;
  kind: 'first' | 'renewal' | 'fix';
  planName: string;
  period: 'monthly' | 'annual';
  amount: string;
  paidOn: string;
  card: { brand: string | null; last4: string } | null;
  nextBillingDate: string | null;
  accountUrl: string;
}): RenderedEmail {
  const what = { first: 'your membership', renewal: 'your renewal', fix: 'your missed payment' }[
    m.kind
  ];
  return compose('receipt', `Your Voyage for Good receipt: ${m.amount}`, hi(m.firstName), [
    `Thank you! We received ${m.amount} for ${what}.`,
    `Plan: ${m.planName} (${m.period}). Paid on ${m.paidOn}${m.card ? ` with ${brandName(m.card.brand) ?? 'your card'} ending ${m.card.last4}` : ''}.`,
    ...(m.nextBillingDate ? [`Your next payment is due on ${m.nextBillingDate}.`] : []),
    'This membership is not a tax-deductible donation.',
    { button: 'View my account', url: m.accountUrl },
  ]);
}

/** REQ-MAIL-4: a renewal was declined; the 7-day fix window (REQ-SUB-7). */
export function renderPaymentFailed(m: {
  firstName: string;
  planName: string;
  amount: string;
  dueDate: string;
  fixBy: string;
  accountUrl: string;
}): RenderedEmail {
  return compose(
    'payment_failed',
    'Your Voyage for Good payment did not go through',
    hi(m.firstName),
    [
      `We couldn't charge ${m.amount} for your ${m.planName} membership on ${m.dueDate}.`,
      `Please update your card by ${m.fixBy}. We then charge the missed payment once, and your membership and entries continue. Months you already paid for keep their entries either way.`,
      { button: 'Update my card', url: m.accountUrl },
      `If the payment isn't made by ${m.fixBy}, your membership ends.`,
    ],
  );
}

/** REQ-MAIL-3: 5 days before every charge, monthly and annual (A14). */
export function renderRenewalReminder(m: {
  firstName: string;
  planName: string;
  period: 'monthly' | 'annual';
  amount: string;
  renewsOn: string;
  accountUrl: string;
}): RenderedEmail {
  return compose('renewal_reminder', `Your membership renews on ${m.renewsOn}`, hi(m.firstName), [
    `Your ${m.planName} (${m.period}) membership renews on ${m.renewsOn}, and we will charge ${m.amount} to the card on file.`,
    `To change your plan, update your card or turn off renewal, visit your account before ${m.renewsOn}.`,
    { button: 'Manage my membership', url: m.accountUrl },
  ]);
}

/** REQ-MAIL-6: renewal turned off; access until the paid time ends (REQ-SUB-2). */
export function renderCancellation(m: {
  firstName: string;
  planName: string;
  accessUntil: string;
  accountUrl: string;
}): RenderedEmail {
  return compose('cancellation', 'Your renewal is turned off', hi(m.firstName), [
    `We've turned off renewal for your ${m.planName} membership. You won't be charged again.`,
    `Your membership stays active through ${m.accessUntil}. Entries from months you paid for stay.`,
    `Changed your mind? Turn renewal back on in your account before ${m.accessUntil}.`,
    { button: 'Manage my membership', url: m.accountUrl },
  ]);
}

/** REQ-MAIL-7: the card on file changed. */
export function renderCardUpdated(m: {
  firstName: string;
  brand: string | null;
  last4: string;
  accountUrl: string;
}): RenderedEmail {
  return compose('card_updated', 'Your card was updated', hi(m.firstName), [
    `The card for your membership is now ${brandName(m.brand) ?? 'the card'} ending ${m.last4}.`,
    `If you didn't make this change, please contact us right away at ${SUPPORT}.`,
    { button: 'View my account', url: m.accountUrl },
  ]);
}

/** REQ-MAIL-7: a plan change waiting for the next billing date (A11). */
export function renderPlanChanged(m: {
  firstName: string;
  planName: string;
  period: 'monthly' | 'annual';
  amount: string;
  effectiveOn: string;
  accountUrl: string;
}): RenderedEmail {
  return compose('plan_changed', 'Your plan change is scheduled', hi(m.firstName), [
    `From ${m.effectiveOn}, your plan is ${m.planName} (${m.period}) at ${m.amount}. Until then, nothing changes and nothing extra is charged.`,
    `Changed your mind? You can undo it in your account before ${m.effectiveOn}.`,
    { button: 'Manage my membership', url: m.accountUrl },
  ]);
}

/** REQ-MAIL-5: VIP applies (matched Early Bird sign-up and a confirmed email). */
export function renderVipConfirmed(m: {
  firstName: string;
  keepThrough: string;
  accountUrl: string;
}): RenderedEmail {
  return compose('vip_confirmed', "You're an Early Bird VIP", hi(m.firstName), [
    'Thank you for joining our list early: you are an Early Bird VIP, and your monthly entries are doubled.',
    `VIP doubling stays as long as you stay subscribed to our emails and a member through ${m.keepThrough}. If you leave earlier, doubled entries you have already earned stay.`,
    'The annual bonus is not doubled.',
    { button: 'See my entries', url: m.accountUrl },
  ]);
}

/**
 * To the client, once a day instead of one email per sign-up (WAITLIST_NOTICE_MODE=daily, D87).
 * The same email type as the single notice (it is the same notice, batched).
 */
export function renderWaitlistSummary(m: {
  day: string;
  lines: string[];
  more: number;
  total: number;
}): RenderedEmail {
  const count = m.lines.length + m.more;
  return compose(
    'waitlist_notice',
    `Waitlist sign-ups on ${m.day}: ${count}`,
    null,
    [
      `${count} new waitlist ${count === 1 ? 'sign-up' : 'sign-ups'} on ${m.day} (Central Time):`,
      ...m.lines,
      ...(m.more > 0 ? [`…and ${m.more} more, not listed here.`] : []),
      `On the list now: ${m.total}.`,
    ],
    'Sent by the Voyage for Good website, once a day.',
  );
}

/**
 * To Elena + the developer, at most once an hour (Q20): the system's new ALERTs, grouped by kind.
 * Ids and counts only; what each one means and what to do is in the operations guide.
 */
export function renderAlertDigest(m: {
  environment: string;
  total: number;
  lines: string[];
  moreKinds: number;
  adminUrl: string | null;
}): RenderedEmail {
  const where = m.environment === 'production' ? '' : ` (${m.environment})`;
  return compose(
    'alert_digest',
    `Voyage for Good${where}: ${m.total} new ${m.total === 1 ? 'alert' : 'alerts'}`,
    null,
    [
      `The system raised ${m.total} new ${m.total === 1 ? 'alert' : 'alerts'}${where}. Times are Central Time.`,
      ...m.lines,
      ...(m.moreKinds > 0 ? [`…and ${m.moreKinds} more kinds, listed on the admin page.`] : []),
      'What each alert means and what to do: the operations guide, section 11 ("When something needs a person").',
      ...(m.adminUrl ? [{ button: 'Open the payment checks', url: m.adminUrl }] : []),
    ],
    'Sent by the Voyage for Good system, at most once an hour, only when there are new alerts.',
  );
}

/** To the client, one per website sign-up (agreed with Kirill; M3 decision 8). */
export function renderWaitlistNotice(m: {
  email: string;
  signedUpAt: string;
  sourcePage: string | null;
}): RenderedEmail {
  return compose(
    'waitlist_notice',
    'New waitlist sign-up',
    null,
    [
      `New waitlist sign-up: ${m.email}`,
      `Signed up on ${m.signedUpAt} (Central Time)${m.sourcePage ? ` from ${m.sourcePage}` : ''}.`,
    ],
    'Sent by the Voyage for Good website.',
  );
}
