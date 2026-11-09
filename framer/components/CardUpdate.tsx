/**
 * CardUpdate (M3.3, D55, REQ-SUB-5/7): the payment-method tab of the account page. The new card
 * goes from the browser to Authorize.Net (Accept.js); our API gets a one-time token and updates
 * the stored card. While a payment is missed, the update also pays it (`fix`).
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 480
 */
import { useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  accountMessage,
  callApi,
  cardLabel,
  cardProblems,
  ctToday,
  fixMessage,
  formatCardNumber,
  formatExpiry,
  submitCardUpdate,
  type CardField,
  type CardFields,
  type FixStatus,
  type Subscription,
} from './VfgCore.tsx';
import {
  Button,
  ConfirmEmailNotice,
  isDesignMode,
  loadMemberData,
  refreshAccountViews,
  makeStyles,
  Notice,
  previewControl,
  serverControls,
  setMemberData,
  styleControls,
  SUBSCRIPTION_PATH,
  TextInput,
  toLogin,
  tokenizeCard,
  useApiBase,
  useMemberData,
  useOnce,
  usePublicConfig,
  type ServerProps,
  type StyleProps,
  type SubscriptionData,
  type Tone,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  presentation?: 'standard' | 'editorial';
  cardLogos?: string;
  loginPath?: string;
  buttonLabel?: string;
  /** Closed until "Update card" is pressed, with Cancel to close it (K14). */
  collapsed?: boolean;
  preview?: 'form' | 'updated' | 'declined' | 'collapsed';
}

const LOST_ANSWER =
  'We could not get an answer in time. Your membership below is up to date; please check it before trying again.';

const EMPTY: CardFields = { nameOnCard: '', cardNumber: '', expiry: '', cvc: '' };

export default function CardUpdate(props: Props) {
  const {
    loginPath = '/login',
    buttonLabel = 'Update card',
    collapsed = true,
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const config = usePublicConfig(base, true);
  const loaded = useMemberData<SubscriptionData>(base, SUBSCRIPTION_PATH, loginPath);
  const [card, setCard] = useState<CardFields>(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<CardField, string>>>({});
  const [message, setMessage] = useState<{ tone: Tone; text: string } | null>(null);
  const [needsEmail, setNeedsEmail] = useState(false);
  const [payNow, setPayNow] = useState(false);
  const [open, setOpen] = useState(!collapsed);
  const submit = useOnce();

  const set = (field: CardField, value: string) => {
    setCard((c) => ({ ...c, [field]: value }));
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  function afterFix(fix: FixStatus | null, subscription: Subscription | null) {
    if (base) {
      setMemberData(base, SUBSCRIPTION_PATH, { subscription });
      refreshAccountViews(base, loginPath);
    }
    setPayNow(fix === 'retry_later' || fix === 'not_charged');
    return fixMessage(fix);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design) return;
    setMessage(null); // a new attempt: no old result next to new errors
    const problems = cardProblems(card, ctToday());
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    if (!base || config.state !== 'ready') {
      setMessage({
        tone: 'error',
        text: 'Card updates are not available right now. Please try again in a moment.',
      });
      return;
    }
    await submit.run(async () => {
      setMessage(null);
      setNeedsEmail(false);
      const outcome = await submitCardUpdate({
        tokenize: () => tokenizeCard(config.data, card),
        send: (opaqueData) =>
          callApi(base, 'PUT', '/v1/me/payment-method', {
            body: { opaqueData, nameOnCard: card.nameOnCard.trim() },
            timeoutMs: 60_000,
          }),
      });
      if (outcome.kind === 'card') {
        if (outcome.field) setErrors({ [outcome.field]: outcome.message });
        else setMessage({ tone: 'error', text: outcome.message });
        return;
      }
      if (outcome.kind === 'failed') {
        if (outcome.error.code === 'UNAUTHORIZED') return toLogin(loginPath);
        if (outcome.error.code === 'EMAIL_NOT_VERIFIED') setNeedsEmail(true);
        else if (outcome.error.field === 'nameOnCard') {
          setErrors({ nameOnCard: outcome.error.message });
        } else setMessage({ tone: 'error', text: accountMessage(outcome.error) });
        return;
      }
      setCard(EMPTY);
      if (collapsed) setOpen(false);
      const note = afterFix(outcome.fix, outcome.subscription);
      const saved = `Your card is updated: ${cardLabel(outcome.card)}.`;
      setMessage(
        note
          ? { tone: note.tone, text: `${saved} ${note.text}` }
          : { tone: 'success', text: saved },
      );
    });
  }

  async function onPayNow() {
    if (!base) return;
    await submit.run(async () => {
      const r = await callApi<{ fix: FixStatus; subscription: Subscription | null }>(
        base,
        'POST',
        '/v1/me/subscription/fix',
        { timeoutMs: 60_000 },
      );
      if (!r.ok) {
        if (r.error.code === 'UNAUTHORIZED') return toLogin(loginPath);
        if (r.error.code === 'NETWORK') {
          // The charge may have gone through: show the membership as it is now.
          void loadMemberData(base, SUBSCRIPTION_PATH, loginPath);
          refreshAccountViews(base, loginPath);
          setMessage({ tone: 'info', text: LOST_ANSWER });
          return;
        }
        setMessage({ tone: 'error', text: accountMessage(r.error) });
        return;
      }
      const note = afterFix(r.data.fix, r.data.subscription);
      if (note) setMessage(note);
    });
  }

  const current = design
    ? cardLabel({ brand: 'Visa', last4: '1111' })
    : loaded.state === 'ready'
      ? cardLabel(loaded.data.subscription?.card ?? null)
      : '';
  const shownMessage = design
    ? preview === 'updated'
      ? { tone: 'success' as const, text: 'Your card is updated: Visa ending 4242.' }
      : preview === 'declined'
        ? {
            tone: 'error' as const,
            text: 'Your card was declined. Please check the details or use another card.',
          }
        : null
    : message;

  // A missed payment needs a new card: the form opens by itself then.
  const pastDue = loaded.state === 'ready' && Boolean(loaded.data.subscription?.pastDue);
  const showForm = design ? preview !== 'collapsed' : open || pastDue || payNow || submit.busy;
  const close = () => {
    setOpen(false);
    setCard(EMPTY);
    setErrors({});
    setMessage(null);
    setNeedsEmail(false);
  };

  if (!design && config.state === 'ready' && !config.data.authorizeNet) {
    // Payments are off on this server (before the merchant account, D68).
    return (
      <Notice s={s} tone="info">
        Card changes are not available right now. Please contact support@voyageforgood.org.
      </Notice>
    );
  }

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      {current ? (
        props.presentation === 'editorial' ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              padding: '22px 24px',
              background: props.buttonColor ?? '#1F3A2C',
              color: props.buttonTextColor ?? '#EFE5D8',
            }}
          >
            <span
              style={{
                fontSize: 10,
                letterSpacing: '0.12em',
                textTransform: 'uppercase',
                opacity: 0.8,
              }}
            >
              Card on file
            </span>
            <span style={{ ...s.heading, fontSize: 25, marginTop: 0, border: 0, padding: 0 }}>
              {current}
            </span>
          </div>
        ) : (
          <p style={s.muted}>Card on file: {current}</p>
        )
      ) : null}
      {props.cardLogos ? (
        <img
          src={props.cardLogos}
          alt="Visa, Mastercard and Discover"
          style={{
            height: 22,
            width: 'auto',
            maxWidth: '100%',
            alignSelf: 'flex-start',
            objectFit: 'contain',
          }}
        />
      ) : null}
      {showForm ? (
        <>
          <TextInput
            s={s}
            label="Full name on card"
            name="nameOnCard"
            value={card.nameOnCard}
            onChange={(v) => set('nameOnCard', v)}
            error={errors.nameOnCard}
            autoComplete="cc-name"
            maxLength={64}
          />
          <TextInput
            s={s}
            label="Card number"
            name="cardNumber"
            value={card.cardNumber}
            onChange={(v) => set('cardNumber', formatCardNumber(v))}
            error={errors.cardNumber}
            autoComplete="cc-number"
            inputMode="numeric"
            placeholder="0000 0000 0000 0000"
            maxLength={19}
          />
          <div style={s.row}>
            <TextInput
              s={s}
              label="Expiration date"
              name="expiry"
              value={card.expiry}
              onChange={(v) => set('expiry', formatExpiry(v))}
              error={errors.expiry}
              autoComplete="cc-exp"
              inputMode="numeric"
              placeholder="MM / YY"
              maxLength={7}
            />
            <TextInput
              s={s}
              label="Security code"
              name="cvc"
              value={card.cvc}
              onChange={(v) => set('cvc', v.replace(/\D/g, '').slice(0, 3))}
              error={errors.cvc}
              autoComplete="cc-csc"
              inputMode="numeric"
              placeholder="CVC"
              maxLength={3}
            />
          </div>
        </>
      ) : null}
      {needsEmail ? <ConfirmEmailNotice s={s} base={base} /> : null}
      {shownMessage ? (
        <Notice s={s} tone={shownMessage.tone}>
          {shownMessage.text}
        </Notice>
      ) : null}
      <div style={s.row}>
        {showForm ? (
          <Button
            key="save"
            s={s}
            type="submit"
            label={buttonLabel}
            busy={submit.busy}
            busyLabel="Saving…"
          />
        ) : (
          // A different key: React must not reuse this node as the submit button while the
          // click is still being handled (it would submit the empty form, review M1).
          <Button key="open" s={s} label={buttonLabel} onClick={() => setOpen(true)} />
        )}
        {showForm && collapsed && !pastDue && !submit.busy ? (
          <Button s={s} secondary label="Cancel" onClick={close} />
        ) : null}
        {payNow ? (
          <Button
            s={s}
            secondary
            label="Pay now"
            busy={submit.busy}
            onClick={() => void onPayNow()}
          />
        ) : null}
      </div>
    </form>
  );
}

addPropertyControls(CardUpdate, {
  ...serverControls,
  presentation: {
    type: ControlType.Enum,
    title: 'Presentation',
    options: ['standard', 'editorial'],
    defaultValue: 'standard',
  },
  cardLogos: { type: ControlType.Image, title: 'Card logos' },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Update card' },
  collapsed: { type: ControlType.Boolean, title: 'Start collapsed', defaultValue: true },
  preview: previewControl(
    ['form', 'updated', 'declined', 'collapsed'],
    ['Form', 'Updated', 'Declined', 'Collapsed'],
  ),
  ...styleControls,
});
