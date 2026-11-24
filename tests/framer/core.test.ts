/**
 * The Framer components' shared logic (framer/components/VfgCore.tsx, M3.3): what the pages
 * check, send, retry and say. The copies of server rules (consent wording, password limits,
 * states, phone format) are compared with the server's own code, so they can't drift.
 * REQ-CHK-1…9, REQ-PLAN-5, REQ-AUTH-1/2, D40, D42, K4, K8, K10, Q21, T26. Synthetic data only.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  acceptCardData,
  afterCheckout,
  drawingStatusLabel,
  formFromRequest,
  LOCKED_NOTE,
  acceptJsProblem,
  ACCEPTED_BRANDS,
  apiBase,
  callApi,
  cardBrand,
  cardLabel,
  cardProblems,
  CHECKOUT_RETRY_DELAYS_MS,
  checkoutMessage,
  checkoutProblems,
  checkoutRequest,
  CONSENT_TEXTS,
  CONSENT_VERSION,
  ctToday,
  dashboardTexts,
  EMPTY_CHECKOUT_FORM,
  errorField,
  fixMessage,
  formatCardNumber,
  formatDate,
  formatExpiry,
  formatInstant,
  formatLastDay,
  formatMonth,
  formatUsd,
  INELIGIBLE_STATES,
  isAcceptJsUrl,
  loginRedirect,
  withArticle,
  luhnValid,
  membershipStatusLabel,
  mustReuseKey,
  NOT_CHARGED_CODES,
  pendingFromStore,
  pendingToStore,
  PENDING_MAX_AGE_MS,
  retryDelaysFor,
  newIdempotencyKey,
  parseBirthDate,
  parseExpiry,
  parsePlanParams,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
  readHashToken,
  safeLink,
  safeNextPath,
  submitCheckout,
  toE164,
  NO_ENTRIES_NOW_TEXT,
  UNCONFIRMED_MESSAGE,
  US_STATES,
  EMPTY_WAITLIST_FORM,
  adTag,
  FIRST_TOUCH_KEYS,
  firstTouchFor,
  firstTouchFrom,
  firstTouchFromSearch,
  firstTouchFromStore,
  WAITLIST_CONSENT_TEXTS,
  WAITLIST_CONSENT_VERSION,
  WAITLIST_FLAGGED_STATES,
  WAITLIST_STATES,
  waitlistProblems,
  waitlistRequest,
  type ApiResult,
  type CheckoutForm,
  type CheckoutKeyState,
  type CheckoutResponse,
  type Dashboard,
  type FixStatus,
  type TokenizeResult,
} from '../../framer/components/VfgCore';
import {
  CONSENT_TEXTS as SERVER_CONSENTS,
  CURRENT_CONSENT_VERSION,
  NO_ENTRIES_NOW_TEXT as SERVER_NO_ENTRIES_NOW_TEXT,
} from '../../src/domain/checkout/consents';
import { checkoutBody, IDEMPOTENCY_KEY } from '../../src/domain/checkout/input';
import { ELIGIBLE_STATES, EXCLUDED_REGIONS } from '../../src/domain/eligibility';
import {
  CURRENT_WAITLIST_CONSENT_VERSION,
  WAITLIST_CONSENT_TEXTS as SERVER_WAITLIST_TEXTS,
} from '../../src/domain/waitlist/consent';
import { WAITLIST_STATES as SERVER_WAITLIST_STATES } from '../../src/domain/waitlist';
import {
  adTag as serverAdTag,
  FIRST_TOUCH_KEYS as SERVER_FIRST_TOUCH_KEYS,
  firstTouchFrom as serverFirstTouchFrom,
} from '../../src/domain/waitlist/first-touch';
import { toE164 as serverToE164 } from '../../src/domain/members/contact';
import {
  PASSWORD_MAX_LENGTH as SERVER_MAX,
  PASSWORD_MIN_LENGTH as SERVER_MIN,
} from '../../src/lib/password';

const TODAY = '2027-04-10';

const VALID: CheckoutForm = {
  ...EMPTY_CHECKOUT_FORM,
  email: ' Avery.Lane@Example.com ',
  firstName: 'Avery',
  lastName: 'Lane',
  dob: '06/15/1985',
  phone: '(512) 555-0142',
  addressLine1: '1 Test St',
  city: 'Austin',
  state: 'TX',
  zip: '78701',
  nameOnCard: 'Avery Lane',
  cardNumber: '4111 1111 1111 1111',
  expiry: '12 / 30',
  cvc: '123',
  termsRulesRefund: true,
  ageResidency: true,
  recurringAuth: true,
};

describe('copies of server rules stay identical (no drift)', () => {
  it('checkbox wording and version match the server text it stores (REQ-ELIG-3)', () => {
    expect(CONSENT_VERSION).toBe(CURRENT_CONSENT_VERSION);
    expect(CONSENT_TEXTS).toEqual({
      termsRulesRefund: SERVER_CONSENTS[CURRENT_CONSENT_VERSION]!.terms_rules_refund,
      ageResidency: SERVER_CONSENTS[CURRENT_CONSENT_VERSION]!.age_residency,
      recurringAuth: SERVER_CONSENTS[CURRENT_CONSENT_VERSION]!.recurring_auth,
    });
  });

  it('the waitlist form (X1): its box wording, version and state list are the server rules', () => {
    expect(WAITLIST_CONSENT_VERSION).toBe(CURRENT_WAITLIST_CONSENT_VERSION);
    expect(WAITLIST_CONSENT_TEXTS).toEqual(SERVER_WAITLIST_TEXTS[CURRENT_WAITLIST_CONSENT_VERSION]);
    expect(new Set(WAITLIST_STATES.map(([code]) => code))).toEqual(SERVER_WAITLIST_STATES);
    expect(WAITLIST_STATES).toHaveLength(52);
    // Flagged = every listed code the sweepstakes doesn't accept.
    const notEligible = WAITLIST_STATES.map(([code]) => code).filter(
      (code) => !ELIGIBLE_STATES.has(code),
    );
    expect(new Set(notEligible)).toEqual(new Set(WAITLIST_FLAGGED_STATES));
  });

  it('the waitlist body: Email only = the pre-X1 body; Full = every detail, checked first', () => {
    const form = {
      ...EMPTY_WAITLIST_FORM,
      firstName: ' Avery ',
      email: ' a.lane@example.com ',
      state: 'TX',
      ageConfirmed: true,
      emailConsent: true,
    };
    expect(waitlistRequest(form, 'email', '/join', '')).toEqual({
      email: 'a.lane@example.com',
      sourcePage: '/join',
      vfg_hp: '',
    });
    expect(waitlistRequest(form, 'full', '/join', '')).toEqual({
      email: 'a.lane@example.com',
      sourcePage: '/join',
      vfg_hp: '',
      firstName: 'Avery',
      state: 'TX',
      ageConfirmed: true,
      emailConsent: true,
      consentVersion: 'wl-1',
    });
    expect(waitlistProblems(form, 'full')).toEqual({});
    expect(waitlistProblems({ ...EMPTY_WAITLIST_FORM, email: 'x@example.com' }, 'email')).toEqual(
      {},
    );
    expect(Object.keys(waitlistProblems(EMPTY_WAITLIST_FORM, 'full')).sort()).toEqual([
      'ageConfirmed',
      'email',
      'emailConsent',
      'firstName',
      'state',
    ]);
    expect(waitlistProblems({ ...form, state: 'PR' }, 'full')).toHaveProperty('state');
    expect(waitlistProblems({ ...form, firstName: 'x'.repeat(101) }, 'full')).toHaveProperty(
      'firstName',
    );
  });

  it('ad source tags (X1.6) are cleaned exactly like the server; the body carries them in both modes', () => {
    const samples: unknown[] = [
      'facebook',
      ' Facebook ',
      'Paid Social',
      'paid  social\t2',
      'creator_ann.smith',
      'beach-trip_video_v2',
      '=HYPERLINK("x")',
      '-paid',
      '_x',
      'a/b',
      '<b>',
      'Été',
      'İstanbul',
      '',
      '   ',
      'a'.repeat(100),
      'a'.repeat(101),
      5,
      null,
      undefined,
      ['facebook'],
    ];
    for (const raw of samples) expect(adTag(raw)).toBe(serverAdTag(raw));
    for (const raw of [
      { source: ' Facebook ', medium: 'Paid Social', campaign: 'x/y', content: 7 },
      { source: '', medium: '' },
      {},
      'facebook',
      ['a'],
      null,
    ]) {
      expect(firstTouchFrom(raw)).toEqual(serverFirstTouchFrom(raw));
    }
    expect(FIRST_TOUCH_KEYS).toEqual(SERVER_FIRST_TOUCH_KEYS);

    const form = { ...EMPTY_WAITLIST_FORM, email: 'a.lane@example.com' };
    const touch = { source: 'facebook', campaign: 'prelaunch_2027' };
    expect(waitlistRequest(form, 'email', '/join', '', touch)).toEqual({
      email: 'a.lane@example.com',
      sourcePage: '/join',
      vfg_hp: '',
      firstTouch: touch,
    });
    expect(waitlistRequest(form, 'email', '/join', '', null)).not.toHaveProperty('firstTouch');
  });

  it('the first touch of a tab: read from the address, kept once stored, a later page never replaces it', () => {
    expect(
      firstTouchFromSearch(
        '?utm_source=Facebook&utm_medium=paid+social&utm_campaign=prelaunch_2027&utm_content=beach_video_v1&utm_term=x&fbclid=abc',
      ),
    ).toEqual({
      source: 'facebook',
      medium: 'paid_social',
      campaign: 'prelaunch_2027',
      content: 'beach_video_v1',
    });
    expect(firstTouchFromSearch('')).toBeNull();
    expect(firstTouchFromSearch('?ref=abc')).toBeNull();
    expect(firstTouchFromSearch('?utm_source=%3Dcmd')).toBeNull();

    // Landing page with tags: stored.
    const landing = firstTouchFor(null, '?utm_source=instagram');
    expect(landing).toEqual({
      touch: { source: 'instagram' },
      store: JSON.stringify({ source: 'instagram' }),
    });
    // A later page with other tags: the stored first touch wins, nothing new stored.
    expect(firstTouchFor(landing.store, '?utm_source=google')).toEqual({
      touch: { source: 'instagram' },
      store: null,
    });
    // A later page without tags still sends the first touch.
    expect(firstTouchFor(landing.store, '').touch).toEqual({ source: 'instagram' });
    // A damaged or tampered stored value is ignored (and cleaned, never trusted).
    expect(firstTouchFor('{not json', '?utm_source=google').touch).toEqual({ source: 'google' });
    expect(firstTouchFromStore(JSON.stringify({ source: '=cmd', medium: 'Email' }))).toEqual({
      medium: 'email',
    });
    expect(firstTouchFor(null, '')).toEqual({ touch: null, store: null });
  });

  it('password limits, phone format and states are the server rules', () => {
    expect([PASSWORD_MIN_LENGTH, PASSWORD_MAX_LENGTH]).toEqual([SERVER_MIN, SERVER_MAX]);
    for (const phone of [
      '(512) 555-0142',
      '512.555.0142',
      '+1 512 555 0142',
      '112-555-0142',
      '555-0142',
    ]) {
      expect(toE164(phone)).toBe(serverToE164(phone));
    }
    const listed = US_STATES.map(([code]) => code);
    expect(listed).toHaveLength(51);
    expect(new Set(listed.filter((c) => !INELIGIBLE_STATES.includes(c)))).toEqual(ELIGIBLE_STATES);
    for (const code of INELIGIBLE_STATES) expect(EXCLUDED_REGIONS.has(code)).toBe(true);
  });

  it('the checkout body the page builds is exactly what the server accepts', () => {
    const body = {
      ...checkoutRequest(VALID, { tier: 'patron', period: 'annual' }),
      payment: {
        opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'nonce' },
      },
    };
    const parsed = checkoutBody.safeParse(body);
    expect(parsed.success).toBe(true);
    // Between drawings (D93) the extra box is accepted too.
    const between = checkoutRequest(
      { ...VALID, noEntriesNow: true },
      { tier: 'patron', period: 'annual' },
    );
    expect(checkoutBody.safeParse({ ...body, consents: between.consents }).success).toBe(true);
    expect(body.member).toMatchObject({
      email: 'Avery.Lane@Example.com',
      dob: '1985-06-15',
      phone: '+15125550142',
    });
    expect(body.consents).toEqual({
      version: CURRENT_CONSENT_VERSION,
      termsRulesRefund: true,
      ageResidency: true,
      recurringAuth: true,
    });
    // No card data in what goes to our API (REQ-CHK-2).
    expect(JSON.stringify(body)).not.toMatch(/4111|123|Avery Lane"/);
  });

  it('a new Idempotency-Key fits the server format and is new each time (T26)', () => {
    const a = newIdempotencyKey();
    expect(IDEMPOTENCY_KEY.test(a)).toBe(true);
    expect(newIdempotencyKey()).not.toBe(a);
  });
});

describe('servers and addresses', () => {
  it('Live / Staging / Custom (https only; http only for localhost)', () => {
    expect(apiBase('live')).toBe('https://api.voyageforgood.org');
    expect(apiBase('staging')).toBe('https://api-staging.voyageforgood.org');
    expect(apiBase('custom', 'https://voyage-for-good-backend-rose.vercel.app/')).toBe(
      'https://voyage-for-good-backend-rose.vercel.app',
    );
    expect(apiBase('custom', 'http://localhost:3000')).toBe('http://localhost:3000');
    expect(apiBase('custom', 'http://example.com')).toBeNull();
    expect(apiBase('custom', 'not a url')).toBeNull();
    expect(apiBase('custom', '')).toBeNull();
  });

  it('Accept.js only from Authorize.Net', () => {
    expect(isAcceptJsUrl('https://jstest.authorize.net/v1/Accept.js')).toBe(true);
    expect(isAcceptJsUrl('https://js.authorize.net/v1/Accept.js')).toBe(true);
    expect(isAcceptJsUrl('https://evil.example/v1/Accept.js')).toBe(false);
  });

  it('?tier=&period= picks the plan; Explorer · Monthly otherwise (K4)', () => {
    const tiers = ['explorer', 'patron', 'ambassador'];
    expect(parsePlanParams('', tiers)).toEqual({ tier: 'explorer', period: 'monthly' });
    expect(parsePlanParams('?tier=Ambassador&period=annual', tiers)).toEqual({
      tier: 'ambassador',
      period: 'annual',
    });
    expect(parsePlanParams('?tier=patron&period=yearly', tiers)).toEqual({
      tier: 'patron',
      period: 'annual',
    });
    expect(parsePlanParams('?tier=platinum&period=weekly', tiers)).toEqual({
      tier: 'explorer',
      period: 'monthly',
    });
  });

  it('after login, only a path on this site (no open redirect)', () => {
    expect(safeNextPath('/account?tab=card', '/dashboard')).toBe('/account?tab=card');
    for (const bad of [
      null,
      '',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '/a b',
      'javascript:alert(1)',
      `/${'a'.repeat(300)}`,
    ]) {
      expect(safeNextPath(bad, '/dashboard')).toBe('/dashboard');
    }
    expect(loginRedirect('/login', '/account')).toBe('/login?next=%2Faccount');
    expect(loginRedirect('/login', '//evil.example')).toBe('/login');
  });

  it('content links: https or a page of this site (REQ-DASH-3)', () => {
    expect(safeLink('/luxury-catalog')).toBe('/luxury-catalog');
    expect(safeLink('https://partner.example/report')).toBe('https://partner.example/report');
    for (const bad of [
      null,
      '',
      '//evil.example',
      'http://partner.example',
      'javascript:alert(1)',
    ]) {
      expect(safeLink(bad)).toBeNull();
    }
  });

  it('the password link token comes from the # part only (D40, K8)', () => {
    const token = '0b9c6f1e-2c4d-4c55-9a1b-1c2d3e4f5a6b.abcDEF_123-xyz';
    expect(readHashToken(`#token=${token}`)).toBe(token);
    expect(readHashToken('')).toBeNull();
    expect(readHashToken('#token=<script>')).toBeNull();
    expect(readHashToken('#other=1')).toBeNull();
  });
});

describe('form checks (the server checks again)', () => {
  it('a complete form has no problems', () => {
    expect(checkoutProblems(VALID, TODAY)).toEqual({});
  });

  it('21 on the day of the birthday, not the day before (CT date, T23)', () => {
    expect(checkoutProblems({ ...VALID, dob: '04/10/2006' }, TODAY).dob).toBeUndefined();
    expect(checkoutProblems({ ...VALID, dob: '04/11/2006' }, TODAY).dob).toMatch(/21 or older/);
    expect(parseBirthDate('2/29/2000')).toBe('2000-02-29');
    expect(parseBirthDate('2/30/2000')).toBeNull();
    expect(parseBirthDate('1985-06-15')).toBe('1985-06-15');
  });

  it('New York and Florida are refused; every field and box is required', () => {
    expect(checkoutProblems({ ...VALID, state: 'NY' }, TODAY).state).toMatch(
      /New York and Florida/,
    );
    expect(checkoutProblems({ ...VALID, state: 'FL' }, TODAY).state).toMatch(
      /New York and Florida/,
    );
    const empty = checkoutProblems(EMPTY_CHECKOUT_FORM, TODAY);
    // The 'no entries now' box only between drawings (D93).
    const always = Object.keys(EMPTY_CHECKOUT_FORM).filter((k) => k !== 'noEntriesNow');
    expect(Object.keys(empty).sort()).toEqual(always.sort());
    expect(Object.keys(checkoutProblems(EMPTY_CHECKOUT_FORM, TODAY, true)).sort()).toEqual(
      Object.keys(EMPTY_CHECKOUT_FORM).sort(),
    );
  });

  it('between drawings (D93): the box is required and sent only when ticked', () => {
    expect(checkoutProblems(VALID, TODAY, true).noEntriesNow).toBeDefined();
    expect(checkoutProblems({ ...VALID, noEntriesNow: true }, TODAY, true)).toEqual({});
    const plan = { tier: 'explorer', period: 'monthly' as const };
    expect(checkoutRequest(VALID, plan).consents).not.toHaveProperty('noEntriesNow');
    expect(checkoutRequest({ ...VALID, noEntriesNow: true }, plan).consents.noEntriesNow).toBe(
      true,
    );
    expect(NO_ENTRIES_NOW_TEXT).toBe(SERVER_NO_ENTRIES_NOW_TEXT);
  });

  it('cards: brand, Luhn, expiry, code (Visa, Mastercard, Discover only: Q21)', () => {
    expect(ACCEPTED_BRANDS).toEqual(['visa', 'mastercard', 'discover']);
    expect(cardBrand('4111111111111111')).toBe('visa');
    expect(cardBrand('5555555555554444')).toBe('mastercard');
    expect(cardBrand('2223000048400011')).toBe('mastercard');
    expect(cardBrand('6011000000000012')).toBe('discover');
    expect(cardBrand('6500000000000002')).toBe('discover');
    expect(cardBrand('378282246310005')).toBe('amex');
    expect(cardBrand('3530111333300000')).toBe('other');
    expect(cardBrand('3')).toBeNull();
    expect(luhnValid('4111111111111111')).toBe(true);
    expect(luhnValid('4111111111111112')).toBe(false);
    const card = {
      nameOnCard: 'A B',
      cardNumber: '4111 1111 1111 1111',
      expiry: '12/30',
      cvc: '123',
    };
    expect(cardProblems(card, TODAY)).toEqual({});
    expect(cardProblems({ ...card, cardNumber: '3782 822463 10005' }, TODAY).cardNumber).toMatch(
      /Visa, Mastercard and Discover/,
    );
    expect(cardProblems({ ...card, cardNumber: '4111 1111 1111 1112' }, TODAY).cardNumber).toMatch(
      /valid card number/,
    );
    expect(cardProblems({ ...card, expiry: '03/27' }, TODAY).expiry).toMatch(/expired/);
    expect(cardProblems({ ...card, expiry: '04/27' }, TODAY).expiry).toBeUndefined();
    expect(cardProblems({ ...card, expiry: '13/30' }, TODAY).expiry).toMatch(/MM \/ YY/);
    expect(cardProblems({ ...card, cvc: '12' }, TODAY).cvc).toBeDefined();
    expect(cardProblems({ ...card, nameOnCard: ' ' }, TODAY).nameOnCard).toBeDefined();
  });

  it('typing helpers and what Accept.js receives (the name on the card goes with it: K10)', () => {
    expect(formatCardNumber('4111111111111111999')).toBe('4111 1111 1111 1111');
    expect(formatExpiry('1')).toBe('1');
    expect(formatExpiry('1228')).toBe('12 / 28');
    expect(parseExpiry('12 / 28')).toEqual({ month: '12', year: '2028' });
    expect(parseExpiry('1228')).toEqual({ month: '12', year: '2028' });
    expect(parseExpiry('4/2031')).toEqual({ month: '04', year: '2031' });
    expect(parseExpiry('00/28')).toBeNull();
    expect(
      acceptCardData({
        nameOnCard: '  Avery Lane ',
        cardNumber: '4111 1111 1111 1111',
        expiry: '12 / 30',
        cvc: ' 123 ',
      }),
    ).toEqual({
      cardNumber: '4111111111111111',
      month: '12',
      year: '2030',
      cardCode: '123',
      fullName: 'Avery Lane',
    });
  });

  it("Accept.js errors point at the right field; setup errors are not the member's fault", () => {
    expect(acceptJsProblem('E_WC_05').field).toBe('cardNumber');
    expect(acceptJsProblem('E_WC_08')).toEqual({
      field: 'expiry',
      message: 'This card has expired.',
    });
    expect(acceptJsProblem('E_WC_15').field).toBe('cvc');
    expect(acceptJsProblem('E_WC_17').field).toBe('nameOnCard');
    expect(acceptJsProblem('E_WC_21')).toEqual({
      field: null,
      message: expect.stringMatching(/not available/) as string,
    });
  });

  it('a server error points at its form field', () => {
    expect(errorField({ status: 422, code: 'UNDER_21', message: 'x', field: 'dob' })).toBe('dob');
    expect(errorField({ status: 400, code: 'VALIDATION', message: 'x', field: 'member.zip' })).toBe(
      'zip',
    );
    expect(
      errorField({ status: 400, code: 'VALIDATION', message: 'x', field: 'Idempotency-Key' }),
    ).toBeNull();
    expect(errorField({ status: 402, code: 'CARD_DECLINED', message: 'x' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Never charge twice (T26): the press of the button
// ---------------------------------------------------------------------------

const RESPONSE: CheckoutResponse = {
  status: 'active',
  membership: {
    tier: 'patron',
    tierName: 'Patron',
    billingPeriod: 'monthly',
    priceCents: 2500,
    currentPeriodEndAt: '2027-05-10T05:00:00.000Z',
    nextBillingDate: '2027-05-10',
  },
  emailVerified: false,
};

const fail = (status: number, code: string, message = code): ApiResult<CheckoutResponse> => ({
  ok: false,
  status,
  error: { status, code, message },
});
const ok = (data: CheckoutResponse, status = 201): ApiResult<CheckoutResponse> => ({
  ok: true,
  status,
  data,
});

function run(answers: ApiResult<CheckoutResponse>[], tokens: TokenizeResult[] = []) {
  let token = 0;
  const tokenize = vi.fn((): Promise<TokenizeResult> =>
    Promise.resolve(
      tokens.shift() ?? {
        ok: true,
        opaqueData: {
          dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
          dataValue: `nonce-${++token}`,
        },
      },
    ),
  );
  const send = vi.fn(() => Promise.resolve(answers.shift() ?? fail(0, 'NETWORK')));
  const sleep = vi.fn(() => Promise.resolve());
  const onRetry = vi.fn();
  return {
    tokenize,
    send,
    sleep,
    onRetry,
    outcome: submitCheckout({ tokenize, send, sleep, onRetry }),
  };
}

describe('submitCheckout: same key while unknown, new key after a final answer', () => {
  it('which answers keep the key', () => {
    const r = (status: number, code: string) =>
      mustReuseKey({ status, error: { status, code, message: '' } });
    expect(r(0, 'NETWORK')).toBe(true);
    expect(r(409, 'CHECKOUT_IN_PROGRESS')).toBe(true);
    expect(r(503, 'PAYMENT_UNCONFIRMED')).toBe(true);
    expect(r(500, 'INTERNAL')).toBe(true);
    expect(r(504, 'INTERNAL')).toBe(true);
    for (const [status, code] of [
      [402, 'CARD_DECLINED'],
      [502, 'PAYMENT_PROVIDER_ERROR'],
      [422, 'UNDER_21'],
      [409, 'ALREADY_MEMBER'],
      [409, 'LOGIN_REQUIRED'],
      [400, 'VALIDATION'],
      [429, 'RATE_LIMITED'],
      [409, 'ENROLLMENT_CLOSED'],
    ] as const) {
      expect(r(status, code)).toBe(false);
    }
  });

  it('approved at once: one token, one request', async () => {
    const t = run([ok(RESPONSE)]);
    expect(await t.outcome).toEqual({ kind: 'active', response: RESPONSE });
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(t.sleep).not.toHaveBeenCalled();
  });

  it('held for review → the review state', async () => {
    const held = { ...RESPONSE, status: 'pending_review' as const };
    expect(await run([ok(held, 202)]).outcome).toEqual({ kind: 'held', response: held });
  });

  it('"still processing" / no answer → the same request again, each with a fresh token', async () => {
    const t = run([
      fail(409, 'CHECKOUT_IN_PROGRESS'),
      fail(0, 'NETWORK'),
      fail(503, 'PAYMENT_UNCONFIRMED'),
      ok(RESPONSE),
    ]);
    expect((await t.outcome).kind).toBe('active');
    expect(t.send).toHaveBeenCalledTimes(4);
    const nonces = t.send.mock.calls.map(
      (c) => (c as unknown as [{ dataValue: string }])[0].dataValue,
    );
    expect(new Set(nonces).size).toBe(4);
    expect(t.sleep.mock.calls.map((c) => (c as unknown as [number])[0])).toEqual([
      2000, 4000, 8000,
    ]);
    expect(t.onRetry).toHaveBeenCalledTimes(3);
  });

  it('still unknown after the retries → "unconfirmed" (the next press reuses the key)', async () => {
    const t = run([]);
    const outcome = await t.outcome;
    expect(outcome.kind).toBe('unconfirmed');
    expect(t.send).toHaveBeenCalledTimes(CHECKOUT_RETRY_DELAYS_MS.length + 1);
    expect(checkoutMessage(outcome as never)).toBe(UNCONFIRMED_MESSAGE);
    const server = await run(
      Array.from({ length: 5 }, () => fail(503, 'PAYMENT_UNCONFIRMED', 'Wait please.')),
    ).outcome;
    expect(checkoutMessage(server as never)).toBe('Wait please.');
  });

  it('a final answer is not retried', async () => {
    for (const answer of [
      fail(402, 'CARD_DECLINED', 'Declined.'),
      fail(502, 'PAYMENT_PROVIDER_ERROR', 'Re-enter.'),
      fail(409, 'LOGIN_REQUIRED', 'Log in.'),
    ]) {
      const t = run([answer]);
      const outcome = await t.outcome;
      expect(outcome).toEqual({
        kind: 'failed',
        error: answer.ok ? null : answer.error,
        afterUnknown: false,
      });
      expect(t.send).toHaveBeenCalledTimes(1);
    }
    expect(
      checkoutMessage({
        kind: 'failed',
        error: { status: 400, code: 'VALIDATION', message: 'member.zip bad' },
        afterUnknown: false,
      }),
    ).toBe('Please check the highlighted fields.');
  });

  it('Accept.js refuses the card: nothing is sent; on a retry the key is kept', async () => {
    const first = run([], [{ ok: false, field: 'cardNumber', message: 'Bad number' }]);
    expect(await first.outcome).toEqual({
      kind: 'card',
      field: 'cardNumber',
      message: 'Bad number',
      afterUnknown: false,
    });
    expect(first.send).not.toHaveBeenCalled();
    const later = run(
      [fail(0, 'NETWORK')],
      [
        {
          ok: true,
          opaqueData: { dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT', dataValue: 'n1' },
        },
        { ok: false, field: null, message: 'Unavailable' },
      ],
    );
    expect(await later.outcome).toMatchObject({ kind: 'card', afterUnknown: true });
  });

  it('a final answer after an unknown one in the same press says so', async () => {
    const t = run([fail(0, 'NETWORK'), fail(429, 'RATE_LIMITED')]);
    expect(await t.outcome).toMatchObject({ kind: 'failed', afterUnknown: true });
  });
});

// ---------------------------------------------------------------------------
// Between presses: the key and the pinned request (review of D67, H1)
// ---------------------------------------------------------------------------

describe('afterCheckout: the key is freed only by success or proof of no charge', () => {
  const sent = checkoutRequest(VALID, { tier: 'patron', period: 'monthly' });
  const fresh: CheckoutKeyState = { key: 'k'.repeat(20), pinned: null };
  const pinned: CheckoutKeyState = { key: 'k'.repeat(20), pinned: sent };
  const newKey = () => 'n'.repeat(20);
  const err = (status: number, code: string, field?: string) => ({
    status,
    code,
    message: code,
    ...(field ? { field } : {}),
  });

  it('success ends it; an unknown answer pins the request and keeps the key', () => {
    expect(afterCheckout(fresh, sent, { kind: 'active', response: RESPONSE }, newKey)).toBe('done');
    expect(afterCheckout(pinned, sent, { kind: 'held', response: RESPONSE }, newKey)).toBe('done');
    expect(
      afterCheckout(fresh, sent, { kind: 'unconfirmed', error: err(0, 'NETWORK') }, newKey),
    ).toEqual(pinned);
  });

  it('path A: unknown, then the card check fails on the next press → still pinned, same key', () => {
    const card = {
      kind: 'card' as const,
      field: null,
      message: 'Unavailable',
      afterUnknown: false,
    };
    expect(afterCheckout(pinned, sent, card, newKey)).toEqual(pinned);
    // Before anything was unknown, a card problem leaves the details free (nothing was sent).
    expect(afterCheckout(fresh, sent, card, newKey)).toEqual(fresh);
    expect(afterCheckout(fresh, sent, { ...card, afterUnknown: true }, newKey)).toEqual(pinned);
  });

  it('path B: rate limit, a firewall 403, a key mismatch or "already a member" while pinned → still pinned', () => {
    for (const e of [
      err(429, 'RATE_LIMITED'),
      err(403, 'FORBIDDEN'),
      err(422, 'VALIDATION', 'Idempotency-Key'),
      err(409, 'ALREADY_MEMBER'),
      err(409, 'LOGIN_REQUIRED'),
      err(404, 'INTERNAL'),
    ]) {
      expect(
        afterCheckout(pinned, sent, { kind: 'failed', error: e, afterUnknown: false }, newKey),
      ).toEqual(pinned);
      expect(
        afterCheckout(fresh, sent, { kind: 'failed', error: e, afterUnknown: true }, newKey),
      ).toEqual(pinned);
    }
  });

  it('declined or provider error for this key → nothing was charged: a new key, details free', () => {
    for (const code of NOT_CHARGED_CODES) {
      const outcome = { kind: 'failed' as const, error: err(402, code), afterUnknown: true };
      expect(afterCheckout(pinned, sent, outcome, newKey)).toEqual({ key: newKey(), pinned: null });
    }
    // A refusal before anything was unknown (not eligible…) → a new key too.
    expect(
      afterCheckout(
        fresh,
        sent,
        { kind: 'failed', error: err(422, 'UNDER_21', 'dob'), afterUnknown: false },
        newKey,
      ),
    ).toEqual({ key: newKey(), pinned: null });
  });

  it('later presses for a pinned purchase send one request each', () => {
    expect(retryDelaysFor(fresh)).toEqual(CHECKOUT_RETRY_DELAYS_MS);
    expect(retryDelaysFor(pinned)).toEqual([]);
  });

  it('a pinned purchase survives a reload of the tab (well-formed and recent only)', () => {
    const now = Date.parse('2027-04-10T15:00:00Z');
    expect(pendingToStore(fresh, now)).toBeNull();
    const raw = pendingToStore(pinned, now)!;
    expect(raw).not.toMatch(/4111|cvc|cardNumber/);
    expect(pendingFromStore(raw, now + 60_000)).toEqual(pinned);
    expect(pendingFromStore(raw, now + PENDING_MAX_AGE_MS + 1)).toBeNull();
    expect(pendingFromStore(null, now)).toBeNull();
    expect(pendingFromStore('not json', now)).toBeNull();
    const bad = JSON.parse(raw) as { key: string; pinned: { period: string } };
    expect(pendingFromStore(JSON.stringify({ ...bad, key: 'short' }), now)).toBeNull();
    expect(
      pendingFromStore(
        JSON.stringify({ ...bad, pinned: { ...bad.pinned, period: 'weekly' } }),
        now,
      ),
    ).toBeNull();
  });

  it('the restored form shows the same details (the card is typed again)', () => {
    const form = formFromRequest(sent);
    expect(form).toMatchObject({
      email: 'Avery.Lane@Example.com',
      dob: '06/15/1985',
      phone: '(512) 555-0142',
      state: 'TX',
      cardNumber: '',
      cvc: '',
    });
    expect(checkoutRequest(form, { tier: 'patron', period: 'monthly' })).toEqual(sent);
  });

  it('messages: a key mismatch asks for support; the lock is explained', () => {
    expect(
      checkoutMessage({
        kind: 'failed',
        error: err(422, 'VALIDATION', 'Idempotency-Key'),
        afterUnknown: false,
      }),
    ).toMatch(/contact support/);
    expect(LOCKED_NOTE).toMatch(/never charged twice/);
  });
});

// ---------------------------------------------------------------------------
// The HTTP client
// ---------------------------------------------------------------------------

describe('callApi', () => {
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('sends cookies, the CSRF header on changes only, and the Idempotency-Key', async () => {
    const fetchImpl = vi.fn(() => Promise.resolve(json(202, { ok: true })));
    await callApi('https://api.test', 'GET', '/v1/me', { fetchImpl });
    await callApi('https://api.test', 'POST', '/v1/checkout', {
      fetchImpl,
      body: { a: 1 },
      idempotencyKey: 'k'.repeat(20),
    });
    const [get, post] = fetchImpl.mock.calls.map((c) => c as unknown as [string, RequestInit]);
    expect(get![0]).toBe('https://api.test/v1/me');
    expect(get![1]).toMatchObject({ method: 'GET', credentials: 'include' });
    expect(get![1].headers).not.toHaveProperty('X-VFG-Client');
    expect(post![1].headers).toMatchObject({
      'X-VFG-Client': 'framer',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'k'.repeat(20),
    });
    expect(post![1].body).toBe('{"a":1}');
  });

  it('reads our error shape; anything else is a generic error; no answer is status 0', async () => {
    const err = await callApi('https://api.test', 'POST', '/x', {
      fetchImpl: () =>
        Promise.resolve(
          json(422, { error: { code: 'UNDER_21', message: 'Too young.', field: 'dob' } }),
        ),
    });
    expect(err).toEqual({
      ok: false,
      status: 422,
      error: { status: 422, code: 'UNDER_21', message: 'Too young.', field: 'dob' },
    });
    const gateway = await callApi('https://api.test', 'POST', '/x', {
      fetchImpl: () => Promise.resolve(new Response('<html>', { status: 504 })),
    });
    expect(gateway).toMatchObject({ ok: false, status: 504, error: { code: 'INTERNAL' } });
    const noSession = await callApi('https://api.test', 'GET', '/x', {
      fetchImpl: () => Promise.resolve(new Response('', { status: 401 })),
    });
    expect(noSession).toMatchObject({ status: 401, error: { code: 'UNAUTHORIZED' } });
    const offline = await callApi('https://api.test', 'GET', '/x', {
      fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')),
    });
    expect(offline).toMatchObject({ ok: false, status: 0, error: { code: 'NETWORK' } });
    // A success that can't be read (cut off) is an unknown outcome, never a success.
    const cut = await callApi('https://api.test', 'POST', '/x', {
      fetchImpl: () => Promise.resolve(new Response('{"status":"act', { status: 201 })),
    });
    expect(cut).toMatchObject({ ok: false, status: 0, error: { code: 'NETWORK' } });
    const empty = await callApi('https://api.test', 'POST', '/x', {
      fetchImpl: () => Promise.resolve(new Response(null, { status: 204 })),
    });
    expect(empty).toEqual({ ok: true, status: 204, data: null });
  });
});

// ---------------------------------------------------------------------------
// Words and numbers on the page
// ---------------------------------------------------------------------------

describe('words and numbers', () => {
  it('dates are Central Time calendar dates, like the emails', () => {
    expect(formatDate('2027-05-15')).toBe('May 15, 2027');
    expect(formatInstant('2027-04-01T04:59:59Z')).toBe('March 31, 2027');
    expect(formatInstant('2027-04-01T05:00:00Z')).toBe('April 1, 2027');
    // Paid time ending at midnight CT on May 15 runs "through May 14".
    expect(formatLastDay('2027-05-15T05:00:00.000Z')).toBe('May 14, 2027');
    expect(formatMonth('2027-04')).toBe('April 2027');
    expect(ctToday(new Date('2027-04-10T03:00:00Z'))).toBe('2027-04-09');
    expect(formatUsd(123456)).toBe('$1,234.56');
    expect(formatUsd(-1000)).toBe('-$10.00');
  });

  it('entry run status: final, not eligible, otherwise provisional', () => {
    expect(['final', 'ineligible', 'provisional', 'not_started'].map(drawingStatusLabel)).toEqual([
      'Final',
      'Not eligible',
      'Provisional',
      'Provisional',
    ]);
  });

  it('membership status and card wording', () => {
    const base = { cancelAtPeriodEnd: false, accessUntil: null };
    expect(membershipStatusLabel({ ...base, status: 'active' })).toBe('Active');
    expect(membershipStatusLabel({ ...base, status: 'past_due' })).toBe('Payment due');
    expect(
      membershipStatusLabel({
        status: 'active',
        cancelAtPeriodEnd: true,
        accessUntil: '2027-05-15T05:00:00.000Z',
      }),
    ).toBe('Active through May 14, 2027');
    expect(cardLabel({ brand: 'Visa', last4: '1111' })).toBe('Visa ending 1111');
    expect(cardLabel({ brand: 'MasterCard', last4: '0027' })).toBe('Mastercard ending 0027');
    expect(cardLabel(null)).toBe('No card on file');
  });

  it('every missed-payment outcome has a message, except "nothing due"', () => {
    const all: FixStatus[] = [
      'paid',
      'held',
      'declined',
      'not_charged',
      'processing',
      'retry_later',
      'window_over',
      'nothing_due',
      'not_attempted',
    ];
    for (const fix of all) {
      expect(fixMessage(fix) === null).toBe(fix === 'nothing_due');
    }
    expect(fixMessage('paid')?.tone).toBe('success');
    expect(fixMessage('declined')?.tone).toBe('error');
  });

  it('dashboard texts come from the API answer (no mockup numbers, C4)', () => {
    const d: Dashboard = {
      welcome: {
        firstName: 'Avery',
        memberSince: '2027-04-10T15:00:00.000Z',
        membership: {
          tierCode: 'patron',
          tierName: 'Patron',
          billingPeriod: 'monthly',
          status: 'active',
        },
        vip: true,
      },
      thisMonth: {
        month: '2027-04',
        entries: 50,
        drawingTotal: 1050,
        drawingStatus: 'provisional',
        stillToCome: 100,
        monthsAsMember: 1,
        totalContributedCents: 2500,
        totalContributed: '$25.00',
      },
      cause: {
        partnerName: 'Ocean Trust',
        impactReportUrl: null,
        impactUnit: 'acres',
        impactAmount: 1200,
      },
      drawing: {
        name: 'Q2 2027 Sweepstakes',
        prize: null,
        prizeText: null,
        tripUrl: null,
        drawDate: '2027-07-14',
        daysUntilDraw: 95,
      },
      contributions: [],
    };
    expect(dashboardTexts(d)).toEqual({
      firstName: 'Avery',
      welcome: 'Welcome back, Avery',
      memberSince: 'Member since April 2027',
      tierName: 'Patron',
      plan: 'Patron · Monthly',
      entriesThisMonth: '50',
      drawingTotal: '1,050',
      drawingStatus: 'Provisional',
      stillToCome: '100',
      monthsAsMember: '1',
      totalContributed: '$25.00',
      partnerName: 'Ocean Trust',
      impact: '1,200 acres',
      drawingName: 'Q2 2027 Sweepstakes',
      prize: '',
      prizeText: '',
      drawDate: 'July 14, 2027',
      daysUntilDraw: '95',
    });
  });

  it('a plan name in a sentence gets a or an ("an Explorer member", MT3-05)', () => {
    expect(withArticle('Explorer')).toBe('an Explorer');
    expect(withArticle('Ambassador')).toBe('an Ambassador');
    expect(withArticle('Patron')).toBe('a Patron');
  });
});
