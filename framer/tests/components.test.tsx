/**
 * The Framer code components render (M3.3): every canvas state Kirill styles, the first render
 * on a live page (no page access during render: Framer pre-renders pages), the exact checkbox
 * wording, the honeypot, and the property names (renaming one wipes Kirill's settings on every
 * copy, so a rename must fail here first). Synthetic data only.
 */
import type { ComponentType, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import BillingHistory, { monthlyRows, paymentRows } from '../components/BillingHistory.tsx';
import CardUpdate from '../components/CardUpdate.tsx';
import ChangePassword from '../components/ChangePassword.tsx';
import Checkout, { ENTRIES_NOTE } from '../components/Checkout.tsx';
import { withPlanSummary } from '../components/CheckoutOverrides.tsx';
import EntryHistory, { entryRows } from '../components/EntryHistory.tsx';
import ForgotPassword from '../components/ForgotPassword.tsx';
import LoginForm from '../components/LoginForm.tsx';
import ManageSubscription from '../components/ManageSubscription.tsx';
import { withFirstName, withVipOnly } from '../components/MemberOverrides.tsx';
import MemberSettings from '../components/MemberSettings.tsx';
import ProfileForm from '../components/ProfileForm.tsx';
import ResetPassword from '../components/ResetPassword.tsx';
import { CONSENT_TEXTS, WAITLIST_CONSENT_TEXTS, type Entries } from '../components/VfgCore.tsx';
import WaitlistForm from '../components/WaitlistForm.tsx';
import { propertyControlsOf, setRenderTarget } from './framer-stub.ts';

afterEach(() => setRenderTarget('CANVAS'));

const html = (node: ReactNode) => renderToStaticMarkup(node);
const text = (markup: string) =>
  markup
    // Inline links are part of a sentence; other tags separate words.
    .replace(/<\/?a\b[^>]*>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();

describe('canvas states (placeholder data, no network)', () => {
  it('WaitlistForm: form, success, error; the honeypot is hidden and never autofilled', () => {
    const form = html(<WaitlistForm />);
    expect(text(form)).toContain('Join the waitlist');
    expect(form).toMatch(/<input[^>]*name="vfg_hp"[^>]*>/);
    const honeypot = /<input[^>]*name="vfg_hp"[^>]*>/.exec(form)![0];
    expect(honeypot).toContain('tabindex="-1"');
    // React writes autoComplete; HTML attribute names are case-insensitive.
    expect(honeypot.toLowerCase()).toContain('autocomplete="off"');
    expect(form).toContain('aria-hidden="true"');
    expect(text(html(<WaitlistForm preview="success" />))).toContain(
      "Thank you! You're on the list.",
    );
    expect(text(html(<WaitlistForm preview="error" />))).toContain(
      'Please enter a valid email address.',
    );
  });

  it('WaitlistForm Full (X1): the fields, the exact box wording with its links, every message', () => {
    // Email only is the default: a form already placed stays as it was.
    expect(html(<WaitlistForm />)).not.toContain('data-field="firstName"');
    const form = html(<WaitlistForm fields="full" />);
    for (const field of ['firstName', 'email', 'state', 'ageConfirmed', 'emailConsent']) {
      expect(form).toContain(`data-field="${field}"`);
    }
    const t = text(form);
    expect(t).toContain(WAITLIST_CONSENT_TEXTS.email);
    expect(t).toContain(WAITLIST_CONSENT_TEXTS.age);
    expect(form).toContain('href="/privacy-policy"');
    expect(form).toContain('Other (US territory or outside the US)');
    expect(form).not.toContain('data-vfg-note');
    expect(html(<WaitlistForm fields="full" privacyPath="/privacy" />)).toContain(
      'href="/privacy"',
    );
    const errors = html(<WaitlistForm fields="full" preview="error" />);
    for (const message of [
      'Please enter your first name.',
      'Please enter a valid email address.',
      'Please choose your state.',
      'Please confirm you are 21 or older.',
      'Please check this box to continue.',
    ]) {
      expect(text(errors)).toContain(message);
    }
    // The note (and its rules link) is styled on the canvas from the Error state.
    expect(errors).toContain('data-vfg-note="not-eligible"');
    expect(errors).toContain('href="/official-rules"');
    expect(text(errors)).toContain("can't enter the sweepstakes");
  });

  it('Checkout: the button wording and the checkbox texts are exact (Official Rules, REQ-ELIG-3)', () => {
    const t = text(html(<Checkout />));
    expect(t).toContain('BECOME A MEMBER');
    expect(t).toContain(CONSENT_TEXTS.termsRulesRefund);
    expect(t).toContain(CONSENT_TEXTS.ageResidency);
    expect(t).toContain(CONSENT_TEXTS.recurringAuth);
    expect(t).toContain('No purchase necessary. See Official Rules for a free method of entry.');
    expect(t).toContain('Full name on card');
    expect(t).toContain('You are buying: Patron · Monthly: $25.00 / month');
    // K14: the notes and the anchor Kirill's entry asterisks link to.
    expect(t).toContain(
      'Secure checkout. Your card details go straight to our payment processor, Authorize.Net.',
    );
    expect(t).toContain('it is your address of record for the membership and the sweepstakes');
    expect(t).toContain(`${ENTRIES_NOTE} No purchase necessary.`);
    expect(html(<Checkout />)).toMatch(/<p id="entries-note"/);
    expect(text(html(<Checkout entriesNote="*A new drawing." />))).toContain(
      '*A new drawing. No purchase necessary.',
    );
  });

  it('Checkout: every state Kirill designs', () => {
    expect(text(html(<Checkout preview="errors" />))).toContain('You must be 21 or older');
    expect(html(<Checkout preview="processing" />)).toMatch(
      /<button[^>]*disabled[^>]*>Processing…<\/button>/,
    );
    expect(text(html(<Checkout preview="declined" />))).toContain('Your card was declined');
    const success = text(html(<Checkout preview="success" />));
    expect(success).toContain('Welcome to Voyage for Good!');
    expect(success).toContain("We've emailed you a link to set your password");
    expect(success).toContain('Go to my dashboard');
    expect(text(html(<Checkout preview="held" />))).toContain('Your payment is being reviewed');
    expect(text(html(<Checkout preview="closed" />))).toContain(
      'Membership enrollment is not open right now.',
    );
  });

  it('login pages', () => {
    expect(text(html(<LoginForm />))).toContain('Forgot your password?');
    expect(text(html(<LoginForm preview="error" />))).toContain(
      'The email or password is not right',
    );
    expect(text(html(<ForgotPassword preview="sent" />))).toContain(
      'If an account exists for that email',
    );
    expect(text(html(<ResetPassword />))).toContain('Save my password');
    expect(text(html(<ResetPassword preview="invalid" />))).toContain(
      'This link has expired or was already used',
    );
  });

  it('account page', () => {
    const active = text(html(<ManageSubscription />));
    expect(active).toContain('Patron · Monthly');
    expect(active).toContain('Next payment: May 15, 2027');
    expect(active).toContain('Turn off renewal');
    expect(text(html(<ManageSubscription preview="renewal_off" />))).toContain(
      'Active through May 14, 2027',
    );
    expect(text(html(<ManageSubscription preview="renewal_off" />))).toContain(
      'Turn renewal back on',
    );
    const pastDue = text(html(<ManageSubscription preview="past_due" />));
    expect(pastDue).toContain('by May 21, 2027');
    expect(pastDue).toContain('Pay now');
    expect(text(html(<ManageSubscription preview="change_waiting" />))).toContain(
      'From May 15, 2027, your plan will be Ambassador · Monthly at $50.00.',
    );
    expect(text(html(<ManageSubscription preview="none" />))).toContain(
      "You don't have a membership yet.",
    );
    expect(text(html(<CardUpdate />))).toContain('Card on file: Visa ending 1111');
    expect(text(html(<CardUpdate preview="updated" />))).toContain('Your card is updated');
    expect(text(html(<ProfileForm />))).toContain('To change your name or email');
    expect(text(html(<ChangePassword />))).toContain('Current password');
    expect(text(html(<BillingHistory />))).toContain('$25.00');
    expect(text(html(<EntryHistory />))).toContain(
      '100 entries in the Q2 2027 Sweepstakes (provisional',
    );
    expect(text(html(<MemberSettings server="staging" />))).toContain(
      'Member data · staging server',
    );
  });
});

describe('live page, first render (Framer pre-renders: no window/document during render)', () => {
  it('before the script runs, a form leaks nothing: no named fields, POST, submit disabled (H2)', () => {
    setRenderTarget('PREVIEW');
    const forms = [
      <WaitlistForm key="w" server="staging" />,
      <WaitlistForm key="wf" server="staging" fields="full" />,
      <Checkout key="c" server="staging" />,
      <LoginForm key="l" server="staging" />,
      <ForgotPassword key="f" server="staging" />,
      <ResetPassword key="r" server="staging" />,
      <CardUpdate key="u" server="staging" collapsed={false} />,
      <ChangePassword key="p" server="staging" />,
    ];
    for (const form of forms) {
      const markup = html(form);
      const names = [...markup.matchAll(/<(?:input|select|textarea)[^>]*\sname="([^"]*)"/g)].map(
        (m) => m[1],
      );
      expect(names.filter((n) => n !== 'vfg_hp')).toEqual([]);
      expect(markup).toMatch(/<form[^>]*method="post"/);
      expect(markup).toMatch(/<button type="submit"[^>]*disabled/);
    }
  });

  it('every component renders before its data arrives', () => {
    setRenderTarget('PREVIEW');
    // Collapsed (the default, K14): no card field at all until "Update card" is pressed.
    expect(html(<CardUpdate server="staging" />)).not.toMatch(/<input/);
    expect(text(html(<Checkout server="staging" />))).toContain('BECOME A MEMBER');
    expect(text(html(<WaitlistForm server="staging" />))).toContain('Join the waitlist');
    expect(html(<ResetPassword server="staging" />)).toMatch(/<button[^>]*disabled/);
    expect(text(html(<ManageSubscription server="staging" />))).toBe('Loading your membership…');
    expect(text(html(<ProfileForm server="staging" />))).toBe('Loading your details…');
    expect(text(html(<EntryHistory server="staging" />))).toBe('Loading your entries…');
    expect(text(html(<BillingHistory server="staging" />))).toBe('Loading…');
    expect(html(<MemberSettings server="staging" />)).toBe('');
  });

  it('dashboard overrides: blank while loading (never the mockup numbers, C4); canvas untouched', () => {
    const Text = (p: Record<string, unknown>) => <span>{String(p.text)}</span>;
    const Badge = () => <span>VIP</span>;
    const FirstName = withFirstName(Text as ComponentType<Record<string, unknown>>);
    const Vip = withVipOnly(Badge as ComponentType<Record<string, unknown>>);
    expect(html(<FirstName text="Placeholder" />)).toBe('<span>Placeholder</span>');
    expect(html(<Vip />)).toBe('<span>VIP</span>');
    setRenderTarget('PREVIEW');
    expect(html(<FirstName text="250" />)).toBe('<span> </span>');
    expect(html(<Vip />)).toBe('');
  });

  it("Plan Summary override: the canvas keeps Kirill's chosen variant", () => {
    const Summary = (p: Record<string, unknown>) => <span>{String(p.variant)}</span>;
    const Wrapped = withPlanSummary(Summary as ComponentType<Record<string, unknown>>);
    expect(html(<Wrapped variant="Patron Annual" />)).toBe('<span>Patron Annual</span>');
  });
});

describe('rows of the history lists', () => {
  it('payments: newest first as given, with plain words', () => {
    expect(
      paymentRows([
        {
          date: '2027-05-10T15:00:00.000Z',
          kind: 'recurring',
          status: 'completed',
          amountCents: 2500,
          amount: '$25.00',
          tierCode: 'patron',
          tierName: 'Patron',
          billingPeriod: 'monthly',
          periodStart: null,
          periodEnd: null,
        },
        {
          date: '2027-04-12T15:00:00.000Z',
          kind: 'refund',
          status: 'completed',
          amountCents: -2500,
          amount: '-$25.00',
          tierCode: null,
          tierName: null,
          billingPeriod: null,
          periodStart: null,
          periodEnd: null,
        },
      ]).map(({ title, detail, amount }) => [title, detail, amount]),
    ).toEqual([
      ['May 10, 2027 · Renewal', 'Patron · Monthly · Paid', '$25.00'],
      ['April 12, 2027 · Refund', 'Paid', '-$25.00'],
    ]);
  });

  it('entries: months with Early Bird, bonus, limit, not counted, still to come', () => {
    const e: Entries = {
      sweepstakes: {
        code: 'q2-2027',
        name: 'Q2 2027 Sweepstakes',
        drawDate: '2027-07-14',
        lastDay: '2027-06-30',
      },
      status: 'provisional',
      total: 350,
      computedAt: null,
      months: [
        {
          month: '2027-04',
          tierCode: 'ambassador',
          tierName: 'Ambassador',
          entries: 50,
          earlyBird: 50,
          earlyBirdKept: true,
        },
      ],
      bonus: { tierCode: 'ambassador', tierName: 'Ambassador', entries: 50 },
      adjustments: [-5],
      capAdjustment: { amount: -20, limit: 'per_person_cap' },
      upcoming: [
        { month: '2027-05', tierCode: 'ambassador', entries: 50, earlyBird: 50, source: 'monthly' },
      ],
      stillToCome: 100,
      removed: [
        {
          month: '2027-04',
          source: 'monthly',
          tierCode: 'ambassador',
          entries: 50,
          reason: 'refund',
        },
      ],
      vip: {
        state: 'lost',
        verified: true,
        atRisk: false,
        lostReason: 'unsubscribed',
        message: null,
      },
    };
    expect(
      entryRows(e).map(({ title, detail, amount, kind }) => [title, detail, amount, kind]),
    ).toEqual([
      ['April 2027', 'Ambassador · 50 + 50 Early Bird (kept)', '100', 'counted'],
      ['Annual bonus', 'Ambassador', '50', 'counted'],
      ['Correction', '', '−5', 'counted'],
      ['Limit of entries per person', '', '−20', 'counted'],
      ['April 2027', 'Not counted: Payment refunded', '50', 'removed'],
      ['May 2027', 'Still to come if you stay a member', '100', 'upcoming'],
    ]);
  });
});

describe('property names never change (Kirill: renaming wipes the settings)', () => {
  const STYLE = [
    'font',
    'textColor',
    'labelColor',
    'inputBackground',
    'inputBorder',
    'inputTextColor',
    'errorColor',
    'successColor',
    'buttonColor',
    'buttonTextColor',
    'radius',
    'gap',
    'inputHeight',
    // Kirill's optional refinements (2026-11-07; off unless "Refined styling" is on).
    'refinedStyle',
    'headingFont',
    'buttonFont',
    'linkColor',
    'sectionDividers',
    'sectionRuleColor',
    'sectionGap',
    'noticeSurface',
  ];
  const SERVER = ['server', 'customServer'];
  const keys = (c: object) => Object.keys(propertyControlsOf(c) ?? {}).sort();
  const expected = (own: string[], style = true) =>
    [...SERVER, ...own, ...(style ? STYLE : [])].sort();

  it.each([
    [
      'WaitlistForm',
      WaitlistForm,
      [
        'label',
        'placeholder',
        'buttonLabel',
        'successMessage',
        'layout',
        'preview',
        'appearance',
        'showLabel',
        // X1: the Full form's fields.
        'fields',
        'firstNameLabel',
        'stateLabel',
        'notEligibleNote',
        'rulesPath',
        'privacyPath',
        // Kirill's Availability switch (Framer, Nov 2026); the footer is set to Closed.
        'availability',
        'closedMessage',
        'unavailableMessage',
        'endedMessage',
      ],
    ],
    [
      'Checkout',
      Checkout,
      [
        'showTitles',
        'memberTitle',
        'addressTitle',
        'paymentTitle',
        'cardLogos',
        'showPlanSummary',
        'showPlanLine',
        'successTitle',
        'successPath',
        'dashboardPath',
        'loginPath',
        'accountPath',
        'termsPath',
        'rulesPath',
        'refundPath',
        'preview',
        'entriesNote',
      ],
    ],
    [
      'LoginForm',
      LoginForm,
      ['buttonLabel', 'afterLoginPath', 'forgotPath', 'forgotLabel', 'preview'],
    ],
    ['ForgotPassword', ForgotPassword, ['buttonLabel', 'sentMessage', 'loginPath', 'preview']],
    ['ResetPassword', ResetPassword, ['buttonLabel', 'afterPath', 'forgotPath', 'preview']],
    [
      'ManageSubscription',
      ManageSubscription,
      ['loginPath', 'membershipPath', 'allowPlanChange', 'preview', 'presentation'],
    ],
    [
      'CardUpdate',
      CardUpdate,
      ['loginPath', 'buttonLabel', 'preview', 'presentation', 'cardLogos', 'collapsed'],
    ],
    ['ProfileForm', ProfileForm, ['loginPath', 'buttonLabel']],
    ['ChangePassword', ChangePassword, ['loginPath', 'buttonLabel']],
    [
      'BillingHistory',
      BillingHistory,
      ['show', 'loginPath', 'emptyText', 'dividerColor', 'presentation'],
    ],
    ['EntryHistory', EntryHistory, ['loginPath', 'showUpcoming', 'showRemoved', 'dividerColor']],
  ] as const)('%s', (_name, component, own) => {
    expect(keys(component)).toEqual(expected([...own]));
  });

  it('MemberSettings', () => {
    expect(keys(MemberSettings)).toEqual(expected(['loginPath', 'showCanvasLabel'], false));
  });
});

describe('the Server property (Staging until the live server is up, D74)', () => {
  it('every component that talks to the backend defaults to the staging server', () => {
    const components = {
      WaitlistForm,
      Checkout,
      LoginForm,
      ForgotPassword,
      ResetPassword,
      MemberSettings,
      BillingHistory,
      EntryHistory,
      ManageSubscription,
      CardUpdate,
      ProfileForm,
      ChangePassword,
    };
    for (const [name, component] of Object.entries(components)) {
      const server = propertyControlsOf(component)?.server as { defaultValue?: string } | undefined;
      expect(server?.defaultValue, name).toBe('staging');
    }
  });
});

describe('WaitlistForm Availability (D98)', () => {
  it('the option that needs the unbuilt API part is marked not available', () => {
    const availability = propertyControlsOf(WaitlistForm)?.availability as
      { options?: string[]; optionTitles?: string[]; defaultValue?: string } | undefined;
    // Stored values unchanged (the footer keeps 'closed'); only the third title warns.
    expect(availability?.options).toEqual(['legacy', 'closed', 'server']);
    expect(availability?.optionTitles).toEqual([
      'Existing behavior',
      'Closed',
      'Server controlled (not available)',
    ]);
    expect(availability?.defaultValue).toBe('legacy');
  });
});

describe('BillingHistory month by month (Q11b)', () => {
  it('monthlyRows: "what it funded" under each month once the server sends it', () => {
    const rows = monthlyRows({
      contributions: [
        { month: '2027-04', amountCents: 2500, amount: '$25.00', funded: '5 acres protected' },
        { month: '2027-05', amountCents: 2500, amount: '$25.00', funded: null },
        { month: '2027-06', amountCents: 2500, amount: '$25.00' },
      ],
    } as unknown as Parameters<typeof monthlyRows>[0]);
    expect(rows.map((r) => r.detail)).toEqual(['Funded: 5 acres protected', '', '']);
    expect(rows.map((r) => r.amount)).toEqual(['$25.00', '$25.00', '$25.00']);
  });
});
