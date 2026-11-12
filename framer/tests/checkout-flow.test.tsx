// @vitest-environment happy-dom
/**
 * The Checkout component in a (simulated) browser: never charged twice (T26, review of D67 H1).
 * The real component, with the API and Accept.js replaced: an unknown answer pins the request
 * and the key; a failed card check, a rate limit, a reload never free them; only success or
 * proof of no charge (declined) does. Also: the plan pickers wait while pending, and every
 * copy of ResetPassword gets the token. Synthetic data only.
 */
import type { ComponentType, CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BillingHistory from '../components/BillingHistory.tsx';
import CardUpdate from '../components/CardUpdate.tsx';
import Checkout from '../components/Checkout.tsx';
import EntryHistory from '../components/EntryHistory.tsx';
import LoginForm from '../components/LoginForm.tsx';
import ManageSubscription from '../components/ManageSubscription.tsx';
import ProfileForm from '../components/ProfileForm.tsx';
import {
  PLAN_SUMMARY_VARIANTS,
  withPickAnnual,
  withPickPatron,
  withPlanSummary,
} from '../components/CheckoutOverrides.tsx';
import ResetPassword from '../components/ResetPassword.tsx';
import { LOCKED_NOTE, PENDING_STORAGE_KEY } from '../components/VfgCore.tsx';
import {
  checkoutLocked,
  checkoutPlan,
  setMemberData,
  SUBSCRIPTION_PATH,
} from '../components/VfgUi.tsx';
import { setRenderTarget } from './framer-stub.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const API = 'https://api.test';
const API_OFF = 'https://api-payments-off.test';
/** After the drawing has ended, with sales between drawings on (Q12, D93). */
const API_BETWEEN = 'https://api-between-drawings.test';
const CONFIG = {
  sweepstakes: {
    code: 'q2-2027',
    name: 'Q2 2027 Sweepstakes',
    drawDate: '2027-07-14',
    perPersonCap: 350,
  },
  enrollmentOpen: true,
  authorizeNet: {
    environment: 'sandbox',
    apiLoginId: 'test-login',
    clientKey: 'test-client-key',
    acceptJsUrl: 'https://jstest.authorize.net/v1/Accept.js',
  },
  supportEmail: 'support@voyageforgood.org',
};
const variant = (cents: number, unit: string) => ({
  priceCents: cents,
  price: `$${cents / 100}.00`,
  priceLabel: `$${cents / 100}.00 / ${unit}`,
  billingLine: '',
  autoRenewLine: '',
});
const PLANS = {
  currency: 'USD',
  sweepstakes: 'q2-2027',
  tiers: [
    ['explorer', 'Explorer', 1000, 10000],
    ['patron', 'Patron', 2500, 25000],
    ['ambassador', 'Ambassador', 5000, 50000],
  ].map(([code, name, m, a]) => ({
    code,
    name,
    entriesPerMonth: 10,
    earlyBirdEntriesPerMonth: 20,
    annualBonus: 10,
    maxEntriesViaMembership: 70,
    plans: { monthly: variant(m as number, 'month'), annual: variant(a as number, 'year') },
  })),
};
const ACTIVE = {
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

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const apiError = (status: number, code: string, message = code) =>
  json(status, { error: { code, message } });

let sent: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
let answers: (() => Response)[] = [];
let accept: ({ ok: true } | { ok: false; code: string })[] = [];
let nonce = 0;
/** What GET /v1/me/subscription answers (default: no membership). */
let subscriptionAnswer: unknown = { subscription: null };
/** What GET /v1/me/payments answers (default: no payments). */
let paymentsAnswer: unknown = { payments: [] };
let dispatched = 0;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-04-10T17:00:00Z'));
  setRenderTarget('PREVIEW');
  sent = [];
  answers = [];
  accept = [];
  subscriptionAnswer = { subscription: null };
  paymentsAnswer = { payments: [] };
  window.sessionStorage.clear();
  checkoutLocked.set(false);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      if (url.pathname === '/v1/config/public') {
        // The live server with payments off (D68): nothing to buy, no card form.
        const off = url.origin === API_OFF;
        if (url.origin === API_BETWEEN) {
          return Promise.resolve(json(200, { ...CONFIG, betweenDrawings: true }));
        }
        return Promise.resolve(
          json(200, off ? { ...CONFIG, enrollmentOpen: false, authorizeNet: null } : CONFIG),
        );
      }
      if (url.pathname === '/v1/plans') return Promise.resolve(json(200, PLANS));
      if (url.pathname === '/v1/me/subscription') {
        return Promise.resolve(json(200, subscriptionAnswer));
      }
      if (url.pathname === '/v1/me/payments') return Promise.resolve(json(200, paymentsAnswer));
      const headers = (init.headers ?? {}) as Record<string, string>;
      sent.push({
        path: url.pathname,
        key: headers['Idempotency-Key'] ?? null,
        body: JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<
          string,
          unknown
        >,
      });
      const next = answers.shift();
      // No answer queued: the request never got an answer (timeout, dropped connection).
      return next ? Promise.resolve(next()) : Promise.reject(new TypeError('Failed to fetch'));
    }),
  );
  (window as unknown as { Accept: unknown }).Accept = {
    dispatchData: (_data: unknown, callback: (r: unknown) => void) => {
      dispatched += 1;
      const next = accept.shift() ?? { ok: true };
      callback(
        next.ok
          ? {
              opaqueData: {
                dataDescriptor: 'COMMON.ACCEPT.INAPP.PAYMENT',
                dataValue: `nonce-${++nonce}`,
              },
              messages: { resultCode: 'Ok', message: [] },
            }
          : { messages: { resultCode: 'Error', message: [{ code: next.code, text: 'x' }] } },
      );
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setRenderTarget('CANVAS');
});

async function settle(ms = 1000) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mount(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
    await Promise.resolve();
  });
  await settle();
}

const field = (name: string) =>
  container.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-field="${name}"]`)!;

async function type(name: string, value: string) {
  const el = field(name);
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
    await Promise.resolve();
  });
}

async function fillCard() {
  await type('nameOnCard', 'Avery Lane');
  await type('cardNumber', '4111111111111111');
  await type('expiry', '1230');
  await type('cvc', '123');
}

async function fill(email = 'flow.buyer@example.com') {
  await type('email', email);
  await type('firstName', 'Avery');
  await type('lastName', 'Lane');
  await type('dob', '06/15/1985');
  await type('phone', '(512) 555-0142');
  await type('addressLine1', '1 Test St');
  await type('city', 'Austin');
  await type('state', 'TX');
  await type('zip', '78701');
  await fillCard();
  for (const box of ['termsRulesRefund', 'ageResidency', 'recurringAuth']) {
    await act(async () => {
      (field(box) as HTMLInputElement).click();
      await Promise.resolve();
    });
  }
}

/** One press of BECOME A MEMBER, then time passes (the automatic retries wait up to 29 s). */
async function clickButton(label: string) {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!button) throw new Error(`no button "${label}"`);
  await act(async () => {
    button.click();
    await Promise.resolve();
  });
}

async function press() {
  await act(async () => {
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await settle(40_000);
}

const checkouts = () => sent.filter((r) => r.path === '/v1/checkout');
const page = () => container.textContent ?? '';
const without = (body: Record<string, unknown>) => ({ ...body, payment: undefined });

describe('Checkout: never charged twice', () => {
  it('path A: unknown answer, then the card check fails → still the same key and request', async () => {
    await mount(<Checkout server="custom" customServer={API} />);
    await fill();
    await press();
    expect(checkouts()).toHaveLength(5); // the first press retries on its own
    const key = checkouts()[0]!.key;
    expect(new Set(checkouts().map((r) => r.key))).toEqual(new Set([key]));
    expect(page()).toContain('We could not confirm your payment yet');
    expect(page()).toContain(LOCKED_NOTE);
    expect((field('email') as HTMLInputElement).disabled).toBe(true);
    expect(window.sessionStorage.getItem(PENDING_STORAGE_KEY)).toContain(key);

    accept.push({ ok: false, code: 'E_WC_21' }); // Accept.js unavailable on the next press
    await press();
    expect(checkouts()).toHaveLength(5); // nothing sent
    expect((field('email') as HTMLInputElement).disabled).toBe(true);
    expect(page()).toContain(LOCKED_NOTE);

    answers.push(() => json(201, ACTIVE));
    await press();
    const last = checkouts().at(-1)!;
    expect(last.key).toBe(key);
    expect(without(last.body)).toEqual(without(checkouts()[0]!.body));
    // The name on the card goes along (Authorize.Net's bill-to name, K10).
    expect(last.body.payment).toMatchObject({ nameOnCard: 'Avery Lane' });
    expect(page()).toContain('Welcome to Voyage for Good!');
    expect(window.sessionStorage.getItem(PENDING_STORAGE_KEY)).toBeNull();
    expect(checkoutLocked.get()).toBe(false);
  });

  it('path B: rate limited while pinned keeps the key (one request per later press); declined frees it', async () => {
    await mount(<Checkout server="custom" customServer={API} />);
    await fill();
    await press();
    const key = checkouts()[0]!.key;

    answers.push(() => apiError(429, 'RATE_LIMITED', 'Too many attempts.'));
    await press();
    expect(checkouts()).toHaveLength(6); // one request, no burst
    expect(checkouts()[5]!.key).toBe(key);
    expect((field('email') as HTMLInputElement).disabled).toBe(true);

    answers.push(() => apiError(402, 'CARD_DECLINED', 'Your card was declined.'));
    await press();
    expect(checkouts()[6]!.key).toBe(key);
    expect((field('email') as HTMLInputElement).disabled).toBe(false); // nothing charged: free again
    expect(page()).toContain('Your card was declined.');

    await fillCard();
    answers.push(() => json(201, ACTIVE));
    await press();
    expect(checkouts().at(-1)!.key).not.toBe(key); // a new purchase, new key
  });

  it('a reload keeps the pinned purchase: the same request and key, details locked', async () => {
    await mount(<Checkout server="custom" customServer={API} />);
    await fill('reload.buyer@example.com');
    await press();
    const key = checkouts()[0]!.key;
    // Reload: a new page (module state is fresh; only this tab's storage remains).
    act(() => root.unmount());
    checkoutLocked.set(false);
    root = createRoot(container);
    await mount(<Checkout server="custom" customServer={API} />);
    expect((field('email') as HTMLInputElement).value).toBe('reload.buyer@example.com');
    expect((field('email') as HTMLInputElement).disabled).toBe(true);
    expect(page()).toContain('We are still checking your earlier payment');

    await fillCard();
    answers.push(() => json(201, ACTIVE));
    await press();
    expect(checkouts().at(-1)!.key).toBe(key);
    expect((checkouts().at(-1)!.body.member as { email: string }).email).toBe(
      'reload.buyer@example.com',
    );
  });

  it('the plan pickers wait while a purchase is pending', async () => {
    const Chip = (p: Record<string, unknown>) => (
      <button type="button" onClick={p.onClick as () => void}>
        Patron
      </button>
    );
    const Pick = withPickPatron(Chip as ComponentType<Record<string, unknown>>);
    await mount(<Pick />);
    checkoutPlan.set({ tier: 'explorer', period: 'monthly' });
    checkoutLocked.set(true);
    await act(async () => {
      container.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(checkoutPlan.get().tier).toBe('explorer');
    checkoutLocked.set(false);
    await act(async () => {
      container.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(checkoutPlan.get().tier).toBe('patron');
  });
});

describe('plan buttons and the Plan Summary on the live page (K14)', () => {
  const Chip = (p: Record<string, unknown>) => (
    <div
      role={p.role as string}
      tabIndex={p.tabIndex as number}
      aria-pressed={p['aria-pressed'] as boolean}
      aria-disabled={p['aria-disabled'] as boolean | undefined}
      style={p.style as CSSProperties}
      onClick={p.onClick as () => void}
      onKeyDown={p.onKeyDown as (e: ReactKeyboardEvent) => void}
    >
      chip
    </div>
  );
  const key = async (el: HTMLElement, k: string) =>
    act(async () => {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));
      await Promise.resolve();
    });

  it('the chosen one at full strength, the others dimmed; Enter and Space choose; disabled during a purchase', async () => {
    const Patron = withPickPatron(Chip as ComponentType<Record<string, unknown>>);
    const Annual = withPickAnnual(Chip as ComponentType<Record<string, unknown>>);
    // The buttons read the plan from the address on load (K4): start from a known one.
    window.history.replaceState(null, '', '/checkout?tier=explorer&period=monthly');
    checkoutLocked.set(false);
    checkoutPlan.set({ tier: 'explorer', period: 'monthly' });
    await mount(
      <>
        <Patron />
        <Annual />
      </>,
    );
    const [patron, annual] = [...container.querySelectorAll('[role="button"]')] as HTMLElement[];
    expect(patron!.getAttribute('aria-pressed')).toBe('false');
    expect(patron!.style.opacity).toBe('0.6');
    expect(patron!.tabIndex).toBe(0);
    await key(patron!, 'Enter');
    expect(checkoutPlan.get()).toEqual({ tier: 'patron', period: 'monthly' });
    expect(patron!.getAttribute('aria-pressed')).toBe('true');
    expect(patron!.style.opacity).toBe('1');
    await key(annual!, ' ');
    expect(checkoutPlan.get()).toEqual({ tier: 'patron', period: 'annual' });
    await key(annual!, 'a'); // other keys do nothing
    await act(async () => {
      checkoutLocked.set(true);
      await Promise.resolve();
    });
    expect(patron!.getAttribute('aria-disabled')).toBe('true');
    expect(patron!.style.opacity).toBe('0.4');
    expect(patron!.tabIndex).toBe(-1);
    checkoutPlan.set({ tier: 'explorer', period: 'monthly' });
    await key(patron!, 'Enter');
    expect(checkoutPlan.get().tier).toBe('explorer');
    checkoutLocked.set(false);
  });

  it('the Plan Summary gets Kirill\x27s exact variant names, with a middle dot', async () => {
    expect(Object.values(PLAN_SUMMARY_VARIANTS).flatMap((v) => [v.monthly, v.annual])).toEqual([
      'Explorer · Monthly',
      'Explorer · Annual',
      'Patron · Monthly',
      'Patron · Annual',
      'Ambassador · Monthly',
      'Ambassador · Annual',
    ]);
    const Summary = (p: Record<string, unknown>) => <span data-v={String(p.variant)} />;
    const Wrapped = withPlanSummary(Summary as ComponentType<Record<string, unknown>>);
    // As from the membership page's link (K4).
    window.history.replaceState(null, '', '/checkout?tier=ambassador&period=annual');
    await mount(<Wrapped variant="Explorer · Monthly" />);
    expect(container.querySelector('span')!.getAttribute('data-v')).toBe('Ambassador · Annual');
  });
});

describe('CardUpdate collapsed until opened (K14)', () => {
  it('"Update card" opens the form; Cancel closes it and clears what was typed', async () => {
    await mount(<CardUpdate server="custom" customServer={API} />);
    expect(container.querySelector('input')).toBeNull();
    await clickButton('Update card');
    await type('cardNumber', '4111111111111111');
    expect(container.querySelector('[data-field="cardNumber"]')).not.toBeNull();
    await clickButton('Cancel');
    expect(container.querySelector('input')).toBeNull();
    await clickButton('Update card');
    expect((container.querySelector('[data-field="cardNumber"]') as HTMLInputElement).value).toBe(
      '',
    );
    expect(sent.some((r) => r.path === '/v1/me/payment-method')).toBe(false);
  });

  it('the opener is never reused as the submit button (review M1): opening flags no field', async () => {
    await mount(<CardUpdate server="custom" customServer={API} />);
    const opener = [...container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Update card',
    )!;
    await clickButton('Update card');
    const submit = container.querySelector('button[type="submit"]');
    expect(submit).not.toBeNull();
    expect(submit).not.toBe(opener);
    expect(container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(0);
  });

  it('with Start collapsed off the form stays open after an update (review L1)', async () => {
    await mount(<CardUpdate server="custom" customServer={API} collapsed={false} />);
    await fillCard();
    answers.push(() =>
      json(200, { card: { brand: 'Visa', last4: '4242' }, fix: null, subscription: null }),
    );
    await press();
    expect(container.querySelector('[data-field="cardNumber"]')).not.toBeNull();
    expect(page()).toContain('Your card is updated: Visa ending 4242.');
  });

  it('a missed payment opens the form by itself, without Cancel', async () => {
    setMemberData(API, SUBSCRIPTION_PATH, {
      subscription: {
        membershipId: '00000000-0000-4000-8000-000000000002',
        status: 'past_due',
        tierCode: 'patron',
        tierName: 'Patron',
        billingPeriod: 'monthly',
        price: '$25.00',
        priceCents: 2500,
        cancelAtPeriodEnd: false,
        accessUntil: null,
        nextBillingDate: '2027-05-10',
        pastDue: { dueDate: '2027-05-10', fixBefore: '2027-05-18T05:00:00.000Z' },
        pendingChange: null,
        card: { brand: 'Visa', last4: '1111' },
        selfService: true,
      },
    });
    await mount(<CardUpdate server="custom" customServer={API} />);
    expect(container.querySelector('[data-field="cardNumber"]')).not.toBeNull();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Cancel')).toBe(
      false,
    );
  });

  it('after a successful update it closes again and shows the new card', async () => {
    await mount(<CardUpdate server="custom" customServer={API} />);
    await clickButton('Update card');
    await fillCard();
    answers.push(() =>
      json(200, { card: { brand: 'Visa', last4: '4242' }, fix: null, subscription: null }),
    );
    await press();
    expect(container.querySelector('input')).toBeNull();
    expect(page()).toContain('Your card is updated: Visa ending 4242.');
  });
});

describe('the payment history follows a card update at once (M4 run, day 1)', () => {
  it('a missed payment paid by a new card shows in BillingHistory without a page reload', async () => {
    const declined = {
      date: '2027-05-10',
      kind: 'recurring',
      status: 'declined',
      amountCents: 2500,
      amount: '$25.00',
      tierCode: 'patron',
      tierName: 'Patron',
      billingPeriod: 'monthly',
      periodStart: null,
      periodEnd: null,
    };
    paymentsAnswer = { payments: [declined] };
    await mount(
      <>
        <CardUpdate server="custom" customServer={API} collapsed={false} />
        <BillingHistory server="custom" customServer={API} />
      </>,
    );
    expect(page()).toContain('Renewal');
    expect(page()).not.toContain('Missed payment');
    paymentsAnswer = {
      payments: [{ ...declined, kind: 'recovery', status: 'completed' }, declined],
    };
    await fillCard();
    answers.push(() =>
      json(200, { card: { brand: 'Visa', last4: '4242' }, fix: 'paid', subscription: null }),
    );
    await press();
    expect(page()).toContain('The missed payment went through.');
    expect(page()).toContain('Missed payment');
  });
});

describe('membership status banners (K14)', () => {
  const membership = (over: Record<string, unknown>) => ({
    subscription: {
      membershipId: '00000000-0000-4000-8000-000000000001',
      status: 'active',
      tierCode: 'patron',
      tierName: 'Patron',
      billingPeriod: 'monthly',
      price: '$25.00',
      priceCents: 2500,
      cancelAtPeriodEnd: false,
      accessUntil: null,
      nextBillingDate: '2027-05-10',
      pastDue: null,
      pendingChange: null,
      card: { brand: 'Visa', last4: '1111' },
      selfService: true,
      ...over,
    },
  });

  it('renewal off: active through the last paid day, can be turned back on', async () => {
    setMemberData(
      API,
      SUBSCRIPTION_PATH,
      membership({
        cancelAtPeriodEnd: true,
        accessUntil: '2027-05-10T05:00:00.000Z',
        nextBillingDate: null,
      }),
    );
    await mount(<ManageSubscription server="custom" customServer={API} />);
    expect(page()).toContain(
      'Renewal is off. Your membership stays active through May 9, 2027; you can turn renewal back on until then.',
    );
  });

  it('no renewal banner without self-service; a refused first payment did not start; no plan change on an ended membership', async () => {
    setMemberData(
      API,
      SUBSCRIPTION_PATH,
      membership({
        cancelAtPeriodEnd: true,
        accessUntil: '2027-05-10T05:00:00.000Z',
        selfService: false,
      }),
    );
    await mount(<ManageSubscription server="custom" customServer={API} />);
    expect(page()).not.toContain('Renewal is off');
    setMemberData(
      API,
      SUBSCRIPTION_PATH,
      membership({ status: 'canceled', nextBillingDate: null }),
    );
    await settle();
    expect(page()).toContain('Your membership did not start: the first payment was not approved.');
    expect(page()).not.toContain('has ended');
    setMemberData(
      API,
      SUBSCRIPTION_PATH,
      membership({
        status: 'terminated',
        pendingChange: {
          tierCode: 'ambassador',
          tierName: 'Ambassador',
          billingPeriod: 'annual',
          priceCents: 50000,
          effectiveOn: null,
        },
      }),
    );
    await settle();
    expect(page()).toContain('Your membership has ended.');
    expect(page()).not.toContain('your plan will be');
  });

  it('an ended membership says so, with the way back', async () => {
    setMemberData(API, SUBSCRIPTION_PATH, membership({ status: 'expired', nextBillingDate: null }));
    await mount(<ManageSubscription server="custom" customServer={API} />);
    expect(page()).toContain('Your membership has ended.');
    expect(page()).toContain('Become a member again');
    expect(page()).not.toContain('Renewal is off');
  });
});

describe('CardUpdate sends the name on the card (K10)', () => {
  it('the trimmed name goes with the token to PUT /v1/me/payment-method', async () => {
    await mount(<CardUpdate server="custom" customServer={API} />);
    await clickButton('Update card'); // collapsed until opened (K14)
    await fillCard();
    await type('nameOnCard', '  Kay Cardholder ');
    answers.push(() =>
      json(200, { card: { brand: 'Visa', last4: '1111' }, fix: null, subscription: null }),
    );
    await press();
    const put = sent.find((r) => r.path === '/v1/me/payment-method')!;
    expect(put.body).toMatchObject({ nameOnCard: 'Kay Cardholder' });
    expect(JSON.stringify(put.body)).not.toMatch(/4111|cardNumber|cvc/);
  });
});

describe('Checkout on the live server with payments off (D68)', () => {
  it('says enrollment is not open; pressing the button sends nothing and loads no card form', async () => {
    await mount(<Checkout server="custom" customServer={API_OFF} />);
    expect(page()).toContain('Membership enrollment is not open right now.');
    await fill();
    const before = dispatched;
    await press();
    expect(checkouts()).toHaveLength(0);
    expect(dispatched).toBe(before);
  });

  it('the card update says card changes are not available, with no card form', async () => {
    await mount(<CardUpdate server="custom" customServer={API_OFF} />);
    expect(page()).toContain('Card changes are not available right now');
    expect(container.querySelector('[data-field="cardNumber"]')).toBeNull();
  });
});

describe('Checkout between drawings (Q12, D93)', () => {
  it('shows the no-entries box and note; nothing is sent until it is ticked; then it goes along', async () => {
    await mount(<Checkout server="custom" customServer={API_BETWEEN} />);
    expect(page()).toContain('earns no entries in the drawing that has ended');
    expect(page()).not.toContain('Entries are earned for each paid month');
    await fill();
    await press();
    expect(checkouts()).toHaveLength(0);
    expect(page()).toContain('Please check the highlighted fields.');

    await act(async () => {
      (field('noEntriesNow') as HTMLInputElement).click();
      await Promise.resolve();
    });
    answers.push(() => json(201, ACTIVE));
    await press();
    expect(checkouts()).toHaveLength(1);
    expect(checkouts()[0]!.body.consents).toMatchObject({ noEntriesNow: true });
  });

  it('during paid enrollment there is no such box and the request is unchanged', async () => {
    await mount(<Checkout server="custom" customServer={API} />);
    expect(container.querySelector('[data-field="noEntriesNow"]')).toBeNull();
    await fill();
    answers.push(() => json(201, ACTIVE));
    await press();
    expect(checkouts()[0]!.body.consents).not.toHaveProperty('noEntriesNow');
  });
});

describe('ResetPassword: every copy on the page gets the token (Framer breakpoints)', () => {
  it('the token is read once, removed from the address, and sent by any copy', async () => {
    const token = '0b9c6f1e-2c4d-4c55-9a1b-1c2d3e4f5a6b.secretPart_123';
    window.history.replaceState(null, '', `/reset-password#token=${token}`);
    await mount(
      <>
        <ResetPassword server="custom" customServer={API} />
        <ResetPassword server="custom" customServer={API} />
      </>,
    );
    expect(window.location.hash).toBe('');
    expect(container.querySelectorAll('form')).toHaveLength(2);
    expect(page()).not.toContain('This link has expired');

    const second = container.querySelectorAll('form')[1]!;
    const inputs = second.querySelectorAll<HTMLInputElement>('input');
    for (const input of inputs) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          'a long new password 42',
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await Promise.resolve();
      });
    }
    answers.push(() => apiError(400, 'INVALID_LINK', 'This link is no longer valid.'));
    await act(async () => {
      second.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    await settle();
    const reset = sent.find((r) => r.path === '/v1/auth/password/reset')!;
    expect(reset.body.token).toBe(token);
    expect(page()).toContain('This link has expired or was already used');
  });
});

describe('Logged out (MT3-12): a member page sends the visitor to log in, and back', () => {
  const visit = (path: string) => window.history.replaceState(null, '', path);
  const navigation = () => vi.spyOn(window.location, 'assign').mockImplementation(() => undefined);

  it('a member page without a session goes to the login page, remembering where to return', async () => {
    const assign = navigation();
    visit('/test-account');
    answers.push(() => apiError(401, 'UNAUTHORIZED', 'Please log in.'));
    await mount(<EntryHistory server="custom" customServer={API} loginPath="/test-login" />);
    expect(sent.map((r) => r.path)).toEqual(['/v1/me/entries']);
    expect(assign).toHaveBeenCalledWith('/test-login?next=%2Ftest-account');
  });

  it('after logging in, the member lands on the page asked for', async () => {
    const assign = navigation();
    visit('/test-login?next=%2Ftest-account');
    answers.push(() => apiError(401, 'UNAUTHORIZED')); // GET /v1/me: not logged in yet
    answers.push(() => json(200, { ok: true })); // POST /v1/auth/login
    await mount(<LoginForm server="custom" customServer={API} afterLoginPath="/test-dashboard" />);
    await type('email', 'flow.member@example.com');
    await type('password', 'correct horse 2028');
    await press();
    expect(sent.map((r) => r.path)).toEqual(['/v1/me', '/v1/auth/login']);
    expect(assign).toHaveBeenLastCalledWith('/test-account');
  });

  it('a next= pointing to another site is ignored (no open redirect)', async () => {
    const assign = navigation();
    visit('/test-login?next=%2F%2Fevil.example');
    answers.push(() => apiError(401, 'UNAUTHORIZED'));
    answers.push(() => json(200, { ok: true }));
    await mount(<LoginForm server="custom" customServer={API} afterLoginPath="/test-dashboard" />);
    await type('email', 'flow.member@example.com');
    await type('password', 'correct horse 2028');
    await press();
    expect(assign).toHaveBeenLastCalledWith('/test-dashboard');
  });
});

describe('Account forms: a new attempt clears the last result (MT3-09)', () => {
  it('ProfileForm: "Your details are saved." does not stay next to a refused state', async () => {
    const profile = {
      firstName: 'Avery',
      lastName: 'Lane',
      email: 'flow.member@example.com',
      emailVerified: true,
      phone: '+15125550142',
      address: { addressLine1: '1 Test St', city: 'Austin', state: 'TX', zip: '78701' },
    };
    answers.push(() => json(200, { profile })); // GET /v1/me/profile
    answers.push(() =>
      json(200, { profile: { ...profile, address: { ...profile.address, zip: '78702' } } }),
    );
    await mount(<ProfileForm server="custom" customServer={API} />);
    await type('zip', '78702');
    await press();
    expect(page()).toContain('Your details are saved.');
    await type('state', 'NY');
    await press();
    expect(page()).toContain('residents of New York and Florida are not eligible');
    expect(page()).not.toContain('Your details are saved.');
    expect(sent.filter((r) => r.path === '/v1/me/profile')).toHaveLength(2); // GET + one PATCH, no second PATCH
  });
});
