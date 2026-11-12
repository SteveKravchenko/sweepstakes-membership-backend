/**
 * Checkout (M3.3, REQ-CHK-1…9, D34, D40): replaces "Checkout details — design only",
 * "Payment details — visual design only" and the "BECOME A MEMBER — design only" button on
 * /checkout. The plan comes from `?tier=&period=` (K4) and the Plan Summary overrides
 * (CheckoutOverrides).
 *
 * - The card goes from the browser to Authorize.Net (Accept.js); our API receives a one-time
 *   token only (REQ-CHK-2).
 * - Never charged twice: one Idempotency-Key per purchase. While the answer is unknown the SAME
 *   request is sent again with the same key, and the details can't be edited (T26).
 * - The server checks everything again (age, state, enrollment dates); its error codes have
 *   their own messages here (REQ-CHK-7).
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 560
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  afterCheckout,
  callApi,
  checkoutMessage,
  checkoutProblems,
  checkoutRequest,
  CONSENT_TEXTS,
  ctToday,
  EMPTY_CHECKOUT_FORM,
  errorField,
  formatCardNumber,
  formatDate,
  formatExpiry,
  formFromRequest,
  LOCKED_NOTE,
  NO_ENTRIES_NOW_TEXT,
  loginRedirect,
  newIdempotencyKey,
  PENDING_STORAGE_KEY,
  pendingFromStore,
  pendingToStore,
  planLabel,
  retryDelaysFor,
  submitCheckout,
  UNCONFIRMED_MESSAGE,
  US_STATES,
  withArticle,
  type CheckoutField,
  type CheckoutForm,
  type CheckoutKeyState,
  type CheckoutOutcome,
  type CheckoutResponse,
} from './VfgCore.tsx';
import {
  Button,
  Checkbox,
  checkoutLocked,
  checkoutPlan,
  checkoutPlans,
  focusFirstProblem,
  getPlans,
  goTo,
  isDesignMode,
  makeStyles,
  Notice,
  previewControl,
  readPlanFromUrl,
  SelectInput,
  serverControls,
  sleep,
  styleControls,
  TextInput,
  tokenizeCard,
  useApiBase,
  useOnce,
  usePublicConfig,
  useStore,
  type ServerProps,
  type Styles,
  type StyleProps,
  type Tone,
} from './VfgUi.tsx';

type Preview =
  'form' | 'errors' | 'processing' | 'declined' | 'success' | 'held' | 'closed' | 'between';

interface Props extends ServerProps, StyleProps {
  showTitles?: boolean;
  memberTitle?: string;
  addressTitle?: string;
  paymentTitle?: string;
  cardLogos?: string;
  showPlanSummary?: boolean;
  showPlanLine?: boolean;
  successPath?: string;
  dashboardPath?: string;
  loginPath?: string;
  accountPath?: string;
  termsPath?: string;
  rulesPath?: string;
  refundPath?: string;
  successTitle?: string;
  /** The asterisk note for the entry numbers (Q25); names the drawing's paid months. */
  entriesNote?: string;
  preview?: Preview;
}

/** Q25 default (Elena to confirm): entries come only from paid months of the drawing. */
export const ENTRIES_NOTE =
  '*Entries are earned for each paid month from April 1 to June 30, 2027.';

/** After a drawing has ended (Q12, D93): shown instead of the entries note. */
export const BETWEEN_DRAWINGS_NOTE =
  'The drawing has ended: a membership bought now earns no entries in it.';

/** The submit button's wording is required by the Official Rules: not a property. */
const BUTTON_LABEL = 'BECOME A MEMBER';

type Banner = { tone: Tone; text: string; action?: { label: string; href: string } } | null;

const SAMPLE_ERRORS: Partial<Record<CheckoutField, string>> = {
  email: 'Please enter a valid email address.',
  dob: 'You must be 21 or older to become a member.',
  state: 'Sorry, residents of New York and Florida are not eligible.',
  cardNumber: 'Please enter a valid card number.',
  recurringAuth: 'Please check this box to continue.',
};

const CARD_FIELDS: readonly CheckoutField[] = ['nameOnCard', 'cardNumber', 'expiry', 'cvc'];

function readSession(): string | null {
  try {
    return window.sessionStorage.getItem(PENDING_STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Keeps a purchase that may have charged across a reload of this tab (no card data in it). */
function writeSession(state: CheckoutKeyState): void {
  try {
    const value = pendingToStore(state, Date.now());
    if (value) window.sessionStorage.setItem(PENDING_STORAGE_KEY, value);
    else window.sessionStorage.removeItem(PENDING_STORAGE_KEY);
  } catch {
    // Storage blocked (private mode): the lock still holds while the page stays open.
  }
}

export default function Checkout(props: Props) {
  const {
    showTitles = true,
    memberTitle = 'Member details',
    addressTitle = 'Billing address',
    paymentTitle = 'Payment details',
    cardLogos = '',
    showPlanSummary = false,
    showPlanLine = true,
    successPath = '',
    dashboardPath = '/dashboard',
    loginPath = '/login',
    accountPath = '/account',
    termsPath = '/terms-of-service',
    rulesPath = '/official-rules',
    refundPath = '/refund-policy',
    successTitle = 'Welcome to Voyage for Good!',
    entriesNote = ENTRIES_NOTE,
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const config = usePublicConfig(base, true);
  // After a drawing has ended (Q12, D93): no entries now, and one more box to tick.
  const betweenDrawings =
    (design && preview === 'between') ||
    (!design && config.state === 'ready' && config.data.betweenDrawings === true);
  const plan = useStore(checkoutPlan);
  const [form, setForm] = useState<CheckoutForm>(EMPTY_CHECKOUT_FORM);
  const [errors, setErrors] = useState<Partial<Record<CheckoutField, string>>>({});
  const [banner, setBanner] = useState<Banner>(null);
  const [result, setResult] = useState<CheckoutResponse | null>(null);
  const once = useOnce();
  const root = useRef<HTMLFormElement>(null);
  /** The key for the next press and, while a charge may have happened, the request it repeats. */
  const keys = useRef<CheckoutKeyState>({ key: '', pinned: null });
  const locked = useStore(checkoutLocked);
  const plans = useStore(checkoutPlans);

  const pin = (next: CheckoutKeyState) => {
    keys.current = next;
    checkoutLocked.set(next.pinned !== null);
    writeSession(next);
  };

  // A purchase that may have charged before a reload: shown again, locked, never bought twice.
  useEffect(() => {
    if (design) return;
    const restored = pendingFromStore(readSession(), Date.now());
    if (!restored?.pinned) return;
    keys.current = restored;
    checkoutLocked.set(true);
    checkoutPlan.set({ tier: restored.pinned.tier, period: restored.pinned.period });
    setForm(formFromRequest(restored.pinned));
    setBanner({
      tone: 'info',
      text: `We are still checking your earlier payment. Please enter your card again and press the button to check. ${LOCKED_NOTE}`,
    });
  }, [design]);

  useEffect(() => {
    if (!base || design) return;
    void getPlans(base).then((r) => {
      if (!r.ok) return;
      checkoutPlans.set(r.data);
      readPlanFromUrl(
        r.data.tiers.map((t) => t.code),
        true,
      );
    });
  }, [base, design]);

  const set = <K extends CheckoutField>(field: K, value: CheckoutForm[K]) => {
    setForm((f) => ({ ...f, [field]: value }));
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design) return;
    await once.run(async () => {
      const before = keys.current;
      const problems = checkoutProblems(form, ctToday(), betweenDrawings);
      if (before.pinned) {
        // Only the card can change while we check the earlier payment.
        for (const field of Object.keys(problems) as CheckoutField[]) {
          if (!CARD_FIELDS.includes(field)) delete problems[field];
        }
      }
      setErrors(problems);
      if (Object.keys(problems).length > 0) {
        setBanner({ tone: 'error', text: 'Please check the highlighted fields.' });
        requestAnimationFrame(() => focusFirstProblem(root.current));
        return;
      }
      const sending = before.pinned ?? checkoutRequest(form, plan);
      const known = checkoutPlans.get()?.tiers.some((t) => t.code === sending.tier) ?? false;
      if (!base || config.state !== 'ready' || !known) {
        setBanner({
          tone: 'error',
          text: 'The checkout is not available right now. Please try again in a moment.',
        });
        return;
      }
      if (!config.data.enrollmentOpen && !before.pinned) {
        setBanner({ tone: 'error', text: 'Membership enrollment is not open right now.' });
        return;
      }
      setBanner(null);
      const state: CheckoutKeyState = before.key
        ? before
        : { key: newIdempotencyKey(), pinned: null };
      // From the first send the money may move: a reload must repeat exactly this request.
      pin({ key: state.key, pinned: sending });
      let outcome: CheckoutOutcome;
      try {
        outcome = await submitCheckout(
          {
            tokenize: () => tokenizeCard(config.data, form),
            send: (opaqueData) =>
              callApi<CheckoutResponse>(base, 'POST', '/v1/checkout', {
                // The name on the card is Authorize.Net's bill-to name (K10).
                body: { ...sending, payment: { opaqueData, nameOnCard: form.nameOnCard.trim() } },
                idempotencyKey: state.key,
                timeoutMs: 60_000,
              }),
            sleep,
            onRetry: () =>
              setBanner({
                tone: 'info',
                text: 'Still confirming your payment. Please keep this page open…',
              }),
          },
          retryDelaysFor(state),
        );
      } catch {
        outcome = {
          kind: 'unconfirmed',
          error: { status: 0, code: 'NETWORK', message: UNCONFIRMED_MESSAGE },
        };
      }

      const next = afterCheckout(state, sending, outcome, newIdempotencyKey);
      if (next === 'done') {
        pin({ key: '', pinned: null });
        setForm((f) => ({ ...f, cardNumber: '', expiry: '', cvc: '' }));
        if (outcome.kind === 'active' && successPath) {
          goTo(successPath);
          return;
        }
        if (outcome.kind === 'active' || outcome.kind === 'held') setResult(outcome.response);
        return;
      }
      pin(next);
      if (outcome.kind === 'active' || outcome.kind === 'held') return;
      const note = next.pinned ? ` ${LOCKED_NOTE}` : '';
      if (outcome.kind === 'card') {
        if (outcome.field) setErrors({ [outcome.field]: outcome.message });
        setBanner({ tone: 'error', text: `${outcome.message}${note}` });
        return;
      }
      const field = errorField(outcome.error);
      // While a purchase is held only the card can change, so only its fields are marked.
      if (field && (!next.pinned || CARD_FIELDS.includes(field))) {
        setErrors({ [field]: outcome.error.message });
      }
      const code = outcome.error.code;
      const here = `${window.location.pathname}${window.location.search}`;
      setBanner({
        tone: 'error',
        text: `${checkoutMessage(outcome)}${note}`,
        ...(code === 'LOGIN_REQUIRED'
          ? { action: { label: 'Log in', href: loginRedirect(loginPath, here) } }
          : code === 'ALREADY_MEMBER'
            ? { action: { label: 'Go to my account', href: accountPath } }
            : {}),
      });
    });
  }

  /** The plan this press buys, next to the button (the pinned one while checking). */
  const buying = keys.current.pinned
    ? { tier: keys.current.pinned.tier, period: keys.current.pinned.period }
    : plan;
  const buyingTier = plans?.tiers.find((t) => t.code === buying.tier);
  const planLine = design
    ? 'Patron · Monthly: $25.00 / month'
    : buyingTier
      ? `${planLabel(buyingTier.name, buying.period)}: ${buyingTier.plans[buying.period].priceLabel}`
      : null;

  // ---- Canvas preview states -------------------------------------------------------------
  const shown: Preview = design
    ? preview
    : result
      ? result.status === 'active'
        ? 'success'
        : 'held'
      : 'form';
  const shownErrors = design && preview === 'errors' ? SAMPLE_ERRORS : errors;
  const shownBanner: Banner = design
    ? preview === 'errors'
      ? { tone: 'error', text: 'Please check the highlighted fields.' }
      : preview === 'declined'
        ? {
            tone: 'error',
            text: 'Your card was declined. Please check the details or use another card.',
          }
        : null
    : banner;
  const closed =
    (design && preview === 'closed') ||
    (!design && config.state === 'ready' && !config.data.enrollmentOpen);

  if (shown === 'success' || shown === 'held') {
    const membership = result?.membership;
    return (
      <div style={s.root}>
        <h2 style={s.heading}>{shown === 'success' ? successTitle : 'Thank you!'}</h2>
        {shown === 'success' ? (
          <>
            <p style={s.muted}>
              {membership
                ? `You're now ${withArticle(membership.tierName)} member. Your next payment is on ${formatDate(membership.nextBillingDate)}.`
                : "You're now a member."}
            </p>
            <Notice s={s} tone="info">
              We've emailed you a link to set your password. Please use it within 7 days: it also
              confirms your email address.
            </Notice>
            <Button
              s={s}
              label="Go to my dashboard"
              onClick={() => !design && goTo(dashboardPath)}
            />
          </>
        ) : (
          <Notice s={s} tone="info">
            Your payment is being reviewed. We will email you as soon as it is approved.
          </Notice>
        )}
      </div>
    );
  }

  const busy = once.busy || (design && preview === 'processing');
  const lockedFields = locked || busy;
  const text = (
    field: CheckoutField,
    label: string,
    extra: Partial<Parameters<typeof TextInput>[0]> = {},
  ) => (
    <TextInput
      s={s}
      label={label}
      name={field}
      value={String(form[field])}
      onChange={(v) => set(field, v)}
      error={shownErrors[field]}
      disabled={lockedFields}
      {...extra}
    />
  );
  const link = (href: string, label: string): ReactNode => (
    <a href={href} target="_blank" rel="noopener" style={s.link}>
      {label}
    </a>
  );

  return (
    <form ref={root} method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      {closed ? (
        <Notice s={s} tone="info">
          Membership enrollment is not open right now.
        </Notice>
      ) : null}
      {showPlanSummary ? <PlanSummary s={s} /> : null}

      <Section s={s} title={showTitles ? memberTitle : null}>
        {text('email', 'Email address', {
          type: 'email',
          inputMode: 'email',
          autoComplete: 'email',
          placeholder: 'you@example.com',
        })}
        <div style={s.row}>
          {text('firstName', 'First name', {
            autoComplete: 'given-name',
            placeholder: 'First name',
          })}
          {text('lastName', 'Last name', { autoComplete: 'family-name', placeholder: 'Last name' })}
        </div>
        <div style={s.row}>
          {text('dob', 'Date of birth', {
            autoComplete: 'bday',
            inputMode: 'numeric',
            placeholder: 'mm/dd/yyyy',
            maxLength: 10,
          })}
          {text('phone', 'Phone number', {
            type: 'tel',
            inputMode: 'tel',
            autoComplete: 'tel-national',
            placeholder: '(555) 000-0000',
          })}
        </div>
      </Section>

      <Section s={s} title={showTitles ? addressTitle : null}>
        {text('addressLine1', 'Street address', {
          autoComplete: 'address-line1',
          placeholder: 'Street address',
        })}
        <div style={s.row}>
          {text('city', 'City', { autoComplete: 'address-level2', placeholder: 'City' })}
          <SelectInput
            s={s}
            label="State"
            name="state"
            value={form.state}
            onChange={(v) => set('state', v)}
            options={US_STATES}
            placeholder="Select your state"
            error={shownErrors.state}
            autoComplete="address-level1"
            disabled={lockedFields}
          />
          {text('zip', 'ZIP code', {
            autoComplete: 'postal-code',
            inputMode: 'numeric',
            placeholder: 'ZIP code',
            maxLength: 10,
          })}
        </div>
        <p style={s.muted}>
          Your home address: it is your address of record for the membership and the sweepstakes,
          and it is sent with your card payment.
        </p>
      </Section>

      <Section s={s} title={showTitles ? paymentTitle : null}>
        <p style={{ ...s.muted, display: 'flex', alignItems: 'center', gap: 6 }}>
          <svg width="12" height="14" viewBox="0 0 12 14" aria-hidden="true" focusable="false">
            <path
              d="M3 6V4a3 3 0 0 1 6 0v2h1a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h1Zm1.5 0h3V4a1.5 1.5 0 0 0-3 0v2Z"
              fill="currentColor"
            />
          </svg>
          Secure checkout. Your card details go straight to our payment processor, Authorize.Net.
        </p>
        {cardLogos ? (
          <img
            src={cardLogos}
            alt="Visa, Mastercard, Discover"
            style={{ height: 28, width: 'auto', alignSelf: 'flex-start' }}
          />
        ) : null}
        <TextInput
          s={s}
          label="Full name on card"
          name="nameOnCard"
          value={form.nameOnCard}
          onChange={(v) => set('nameOnCard', v)}
          error={shownErrors.nameOnCard}
          autoComplete="cc-name"
          placeholder="Name as shown on card"
          maxLength={64}
          disabled={busy}
        />
        <TextInput
          s={s}
          label="Card number"
          name="cardNumber"
          value={form.cardNumber}
          onChange={(v) => set('cardNumber', formatCardNumber(v))}
          error={shownErrors.cardNumber}
          autoComplete="cc-number"
          inputMode="numeric"
          placeholder="0000 0000 0000 0000"
          maxLength={19}
          disabled={busy}
        />
        <div style={s.row}>
          <TextInput
            s={s}
            label="Expiration date"
            name="expiry"
            value={form.expiry}
            onChange={(v) => set('expiry', formatExpiry(v))}
            error={shownErrors.expiry}
            autoComplete="cc-exp"
            inputMode="numeric"
            placeholder="MM / YY"
            maxLength={7}
            disabled={busy}
          />
          <TextInput
            s={s}
            label="Security code"
            name="cvc"
            value={form.cvc}
            onChange={(v) => set('cvc', v.replace(/\D/g, '').slice(0, 3))}
            error={shownErrors.cvc}
            autoComplete="cc-csc"
            inputMode="numeric"
            placeholder="CVC"
            maxLength={3}
            disabled={busy}
          />
        </div>
      </Section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Checkbox
          s={s}
          name="termsRulesRefund"
          checked={form.termsRulesRefund}
          onChange={(v) => set('termsRulesRefund', v)}
          error={shownErrors.termsRulesRefund}
          disabled={lockedFields}
        >
          I agree to the {link(termsPath, 'Terms of Service')}, {link(rulesPath, 'Official Rules')},
          and {link(refundPath, 'Cancellation & Refund Policy')}
        </Checkbox>
        <Checkbox
          s={s}
          name="ageResidency"
          checked={form.ageResidency}
          onChange={(v) => set('ageResidency', v)}
          error={shownErrors.ageResidency}
          disabled={lockedFields}
        >
          {CONSENT_TEXTS.ageResidency}
        </Checkbox>
        <Checkbox
          s={s}
          name="recurringAuth"
          checked={form.recurringAuth}
          onChange={(v) => set('recurringAuth', v)}
          error={shownErrors.recurringAuth}
          disabled={lockedFields}
        >
          {CONSENT_TEXTS.recurringAuth}
        </Checkbox>
        {betweenDrawings ? (
          <Checkbox
            s={s}
            name="noEntriesNow"
            checked={form.noEntriesNow}
            onChange={(v) => set('noEntriesNow', v)}
            error={shownErrors.noEntriesNow}
            disabled={lockedFields}
          >
            {NO_ENTRIES_NOW_TEXT}
          </Checkbox>
        ) : null}
      </div>

      {/* Kirill's asterisks on the entry numbers link here: #entries-note (Q25). */}
      <p id="entries-note" style={s.muted}>
        {betweenDrawings ? BETWEEN_DRAWINGS_NOTE : entriesNote} No purchase necessary. See{' '}
        {link(rulesPath, 'Official Rules')} for a free method of entry.
      </p>

      {shownBanner ? (
        <Notice s={s} tone={shownBanner.tone}>
          {shownBanner.text}
          {shownBanner.action ? (
            <>
              {' '}
              <a href={shownBanner.action.href} style={s.link}>
                {shownBanner.action.label}
              </a>
            </>
          ) : null}
        </Notice>
      ) : null}

      {showPlanLine && planLine ? <p style={s.muted}>You are buying: {planLine}</p> : null}

      <Button
        s={s}
        type="submit"
        label={BUTTON_LABEL}
        busy={busy}
        busyLabel="Processing…"
        disabled={closed}
      />
    </form>
  );
}

function Section(props: { s: Styles; title: string | null; children: ReactNode }) {
  return (
    <fieldset
      style={{
        border: 'none',
        margin: 0,
        padding: 0,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: props.s.gap,
      }}
    >
      {props.title ? (
        <legend style={{ ...props.s.heading, padding: 0, marginBottom: props.s.gap }}>
          {props.title}
        </legend>
      ) : null}
      {props.children}
    </fieldset>
  );
}

/** A plain plan summary, for test pages without Kirill's Plan Summary component. */
function PlanSummary(props: { s: Styles }) {
  const { s } = props;
  const plan = useStore(checkoutPlan);
  const locked = useStore(checkoutLocked);
  const plans = useStore(checkoutPlans);
  const tier = plans?.tiers.find((t) => t.code === plan.tier);
  const variant = tier?.plans[plan.period];
  return (
    <div style={{ ...s.notice('info'), display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ ...s.row, gap: 8 }}>
        {(plans?.tiers ?? []).map((t) => (
          <Button
            key={t.code}
            s={s}
            secondary={t.code !== plan.tier}
            label={t.name}
            disabled={locked}
            onClick={() => checkoutPlan.set({ ...plan, tier: t.code })}
          />
        ))}
      </div>
      <div style={{ ...s.row, gap: 8 }}>
        {(['monthly', 'annual'] as const).map((p) => (
          <Button
            key={p}
            s={s}
            secondary={p !== plan.period}
            label={p === 'monthly' ? 'Monthly' : 'Annual'}
            disabled={locked}
            onClick={() => checkoutPlan.set({ ...plan, period: p })}
          />
        ))}
      </div>
      <strong>{tier ? planLabel(tier.name, plan.period) : 'Your membership'}</strong>
      {variant ? (
        <>
          <span>{variant.priceLabel}</span>
          <span style={s.muted}>{variant.autoRenewLine}</span>
        </>
      ) : null}
    </div>
  );
}

addPropertyControls(Checkout, {
  ...serverControls,
  showTitles: { type: ControlType.Boolean, title: 'Section titles', defaultValue: true },
  memberTitle: {
    type: ControlType.String,
    title: 'Title 1',
    defaultValue: 'Member details',
    hidden: (p: Record<string, unknown>) => p.showTitles === false,
  },
  addressTitle: {
    type: ControlType.String,
    title: 'Title 2',
    defaultValue: 'Billing address',
    hidden: (p: Record<string, unknown>) => p.showTitles === false,
  },
  paymentTitle: {
    type: ControlType.String,
    title: 'Title 3',
    defaultValue: 'Payment details',
    hidden: (p: Record<string, unknown>) => p.showTitles === false,
  },
  cardLogos: { type: ControlType.Image, title: 'Card logos' },
  showPlanSummary: { type: ControlType.Boolean, title: 'Own plan picker', defaultValue: false },
  showPlanLine: { type: ControlType.Boolean, title: 'Plan above button', defaultValue: true },
  successTitle: {
    type: ControlType.String,
    title: 'Success title',
    defaultValue: 'Welcome to Voyage for Good!',
  },
  entriesNote: {
    type: ControlType.String,
    title: 'Entries note',
    defaultValue: ENTRIES_NOTE,
    displayTextArea: true,
  },
  successPath: {
    type: ControlType.String,
    title: 'Success page',
    defaultValue: '',
    placeholder: 'empty = show here',
  },
  dashboardPath: { type: ControlType.String, title: 'Dashboard page', defaultValue: '/dashboard' },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  accountPath: { type: ControlType.String, title: 'Account page', defaultValue: '/account' },
  termsPath: { type: ControlType.String, title: 'Terms page', defaultValue: '/terms-of-service' },
  rulesPath: { type: ControlType.String, title: 'Rules page', defaultValue: '/official-rules' },
  refundPath: { type: ControlType.String, title: 'Refund page', defaultValue: '/refund-policy' },
  preview: previewControl(
    ['form', 'errors', 'processing', 'declined', 'success', 'held', 'closed', 'between'],
    [
      'Form',
      'Field errors',
      'Processing',
      'Declined',
      'Success',
      'Payment review',
      'Enrollment closed',
      'Between drawings',
    ],
  ),
  ...styleControls,
});
