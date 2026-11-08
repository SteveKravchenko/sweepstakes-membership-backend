/**
 * ManageSubscription (M3.3, D55, A11, K9): the membership tab of the account page. Shows the
 * plan, the next payment and the card; turns renewal off (with a confirmation) and back on;
 * changes the plan from the next billing date (no new card, no checkout); pays a missed payment.
 * No pause or freeze (not offered, by the client's decision).
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 560
 */
import { useEffect, useState } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  accountMessage,
  callApi,
  cardLabel,
  fixMessage,
  formatDate,
  formatLastDay,
  formatUsd,
  membershipStatusLabel,
  PERIOD_LABELS,
  planLabel,
  type ApiError,
  type BillingPeriod,
  type FixStatus,
  type PlanChangePreview,
  type PlansResponse,
  type Subscription,
} from './VfgCore.tsx';
import {
  Button,
  ConfirmEmailNotice,
  getPlans,
  isDesignMode,
  loadMemberData,
  refreshAccountViews,
  makeStyles,
  Notice,
  previewControl,
  SelectInput,
  serverControls,
  setMemberData,
  styleControls,
  SUBSCRIPTION_PATH,
  toLogin,
  useApiBase,
  useMemberData,
  useOnce,
  type ServerProps,
  type StyleProps,
  type SubscriptionData,
  type Tone,
} from './VfgUi.tsx';

type Preview = 'active' | 'renewal_off' | 'past_due' | 'change_waiting' | 'none';

interface Props extends ServerProps, StyleProps {
  presentation?: 'standard' | 'editorial';
  loginPath?: string;
  membershipPath?: string;
  allowPlanChange?: boolean;
  preview?: Preview;
}

const SAMPLE: Subscription = {
  status: 'active',
  tierCode: 'patron',
  tierName: 'Patron',
  billingPeriod: 'monthly',
  priceCents: 2500,
  price: '$25.00',
  cancelAtPeriodEnd: false,
  accessUntil: null,
  nextBillingDate: '2027-05-15',
  pendingChange: null,
  pastDue: null,
  card: { brand: 'Visa', last4: '1111' },
  selfService: true,
};

function sample(preview: Preview): Subscription | null {
  switch (preview) {
    case 'none':
      return null;
    case 'renewal_off':
      return {
        ...SAMPLE,
        cancelAtPeriodEnd: true,
        nextBillingDate: null,
        accessUntil: '2027-05-15T05:00:00.000Z',
      };
    case 'past_due':
      return {
        ...SAMPLE,
        status: 'past_due',
        nextBillingDate: null,
        pastDue: { dueDate: '2027-05-15', fixBefore: '2027-05-22T05:00:00.000Z' },
      };
    case 'change_waiting':
      return {
        ...SAMPLE,
        pendingChange: {
          tierCode: 'ambassador',
          tierName: 'Ambassador',
          billingPeriod: 'monthly',
          priceCents: 5000,
          effectiveOn: '2027-05-15',
        },
      };
    case 'active':
      return SAMPLE;
  }
}

export default function ManageSubscription(props: Props) {
  const {
    loginPath = '/login',
    membershipPath = '/membership',
    allowPlanChange = true,
    preview = 'active',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const loaded = useMemberData<SubscriptionData>(base, SUBSCRIPTION_PATH, loginPath);
  const [mode, setMode] = useState<'view' | 'confirm_off' | 'change'>('view');
  const [message, setMessage] = useState<{ tone: Tone; text: string } | null>(null);
  const [needsEmail, setNeedsEmail] = useState(false);
  const [plans, setPlans] = useState<PlansResponse | null>(null);
  const [choice, setChoice] = useState<{ tier: string; period: BillingPeriod | '' }>({
    tier: '',
    period: '',
  });
  const [planPreview, setPlanPreview] = useState<PlanChangePreview | null>(null);
  const action = useOnce();

  useEffect(() => {
    if (!base || design || mode !== 'change' || plans) return;
    void getPlans(base).then((r) => r.ok && setPlans(r.data));
  }, [base, design, mode, plans]);

  if (!design && loaded.state === 'loading') return <p style={s.muted}>Loading your membership…</p>;
  if (!design && loaded.state === 'error') {
    return (
      <Notice s={s} tone="error">
        {accountMessage(loaded.error)}
      </Notice>
    );
  }
  const sub = design ? sample(preview) : loaded.state === 'ready' ? loaded.data.subscription : null;

  if (!sub) {
    return (
      <div style={s.root}>
        <p style={s.muted}>You don't have a membership yet.</p>
        <a href={membershipPath} style={s.link}>
          See the memberships
        </a>
      </div>
    );
  }

  async function call<T extends { subscription: Subscription | null }>(
    method: 'POST' | 'DELETE',
    path: string,
    body: unknown,
    done: (data: T) => string,
  ): Promise<T | null> {
    if (!base || design) return null;
    setMessage(null);
    setNeedsEmail(false);
    const result = await callApi<T>(base, method, path, {
      timeoutMs: 60_000,
      ...(body === undefined ? {} : { body }),
    });
    if (result.ok) {
      setMemberData(base, SUBSCRIPTION_PATH, { subscription: result.data.subscription });
      refreshAccountViews(base, loginPath);
      setMessage({ tone: 'success', text: done(result.data) });
      setMode('view');
      return result.data;
    }
    fail(result.error);
    return null;
  }

  function fail(error: ApiError) {
    if (error.code === 'UNAUTHORIZED') return toLogin(loginPath);
    if (error.code === 'NETWORK' && base) {
      // The change (or charge) may have happened: show the membership as it is now.
      void loadMemberData(base, SUBSCRIPTION_PATH, loginPath);
      refreshAccountViews(base, loginPath);
      setMessage({
        tone: 'info',
        text: 'We could not get an answer in time. Your membership above is up to date; please check it before trying again.',
      });
      return;
    }
    if (error.code === 'EMAIL_NOT_VERIFIED') setNeedsEmail(true);
    else setMessage({ tone: 'error', text: accountMessage(error) });
  }

  const periodWord = sub.billingPeriod === 'monthly' ? 'month' : 'year';
  const live = sub.status === 'active' || sub.status === 'past_due';
  const renewing = sub.status === 'active' && !sub.cancelAtPeriodEnd;

  return (
    <div style={s.root}>
      {props.presentation === 'editorial' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'flex-start',
              gap: 16,
              flexWrap: 'wrap',
            }}
          >
            <h3 style={{ ...s.heading, marginTop: 0 }}>
              {planLabel(sub.tierName, sub.billingPeriod)}
            </h3>
            <span
              style={{
                fontSize: 11,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                border: '1px solid currentColor',
                padding: '6px 10px',
                lineHeight: 1.3,
              }}
            >
              {membershipStatusLabel(sub)}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 10 }}>
            <span style={{ ...s.heading, marginTop: 0, fontSize: 48, lineHeight: 1 }}>
              {sub.price}
            </span>
            <span style={{ ...s.muted, fontSize: 15 }}>/ {periodWord}</span>
          </div>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 24,
              paddingTop: 20,
              borderTop: '1px solid currentColor',
            }}
          >
            {sub.nextBillingDate ? (
              <div style={{ flex: '1 1 160px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                <span
                  style={{
                    ...s.muted,
                    fontSize: 10,
                    letterSpacing: '0.08em',
                    textTransform: 'uppercase',
                  }}
                >
                  Next payment
                </span>
                <span>{formatDate(sub.nextBillingDate)}</span>
              </div>
            ) : null}
            <div style={{ flex: '1 1 160px', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <span
                style={{
                  ...s.muted,
                  fontSize: 10,
                  letterSpacing: '0.08em',
                  textTransform: 'uppercase',
                }}
              >
                Payment method
              </span>
              <span>{cardLabel(sub.card)}</span>
            </div>
          </div>
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <h3 style={s.heading}>{planLabel(sub.tierName, sub.billingPeriod)}</h3>
          <p style={s.muted}>
            {sub.price} / {periodWord} · {membershipStatusLabel(sub)}
          </p>
          {sub.nextBillingDate ? (
            <p style={s.muted}>Next payment: {formatDate(sub.nextBillingDate)}</p>
          ) : null}
          <p style={s.muted}>Card: {cardLabel(sub.card)}</p>
        </div>
      )}

      {sub.pastDue ? (
        <Notice s={s} tone="error">
          We couldn't take your payment due {formatDate(sub.pastDue.dueDate)}. Please update your
          card or pay now by {formatLastDay(sub.pastDue.fixBefore)} to keep your membership. Entries
          from months you paid for stay either way.
        </Notice>
      ) : null}

      {/* Status banners (K14): renewal off and an ended membership, besides the ones below. */}
      {sub.status === 'active' && sub.cancelAtPeriodEnd && sub.selfService && !message ? (
        <Notice s={s} tone="info">
          {sub.accessUntil
            ? `Renewal is off. Your membership stays active through ${formatLastDay(sub.accessUntil)}; you can turn renewal back on until then.`
            : 'Renewal is off. You can turn it back on while your membership is active.'}
        </Notice>
      ) : null}
      {!live && sub.status !== 'pending_review' ? (
        <Notice s={s} tone="info">
          {sub.status === 'canceled'
            ? 'Your membership did not start: the first payment was not approved.'
            : 'Your membership has ended.'}
        </Notice>
      ) : null}

      {sub.pendingChange && live ? (
        <Notice s={s} tone="info">
          {sub.pendingChange.effectiveOn
            ? `From ${formatDate(sub.pendingChange.effectiveOn)}, your plan will be `
            : 'Once the missed payment is paid, your plan will be '}
          {planLabel(sub.pendingChange.tierName, sub.pendingChange.billingPeriod)} at{' '}
          {formatUsd(sub.pendingChange.priceCents)}.
        </Notice>
      ) : null}

      {needsEmail ? <ConfirmEmailNotice s={s} base={base} /> : null}
      {message ? (
        <Notice s={s} tone={message.tone}>
          {message.text}
        </Notice>
      ) : null}

      {!sub.selfService ? (
        <p style={s.muted}>To change this membership, please contact support@voyageforgood.org.</p>
      ) : sub.status === 'pending_review' ? (
        <Notice s={s} tone="info">
          Your payment is being reviewed. We will email you as soon as it is approved.
        </Notice>
      ) : !live ? (
        <a href={membershipPath} style={s.link}>
          Become a member again
        </a>
      ) : mode === 'confirm_off' ? (
        <div style={{ ...s.notice('info'), display: 'flex', flexDirection: 'column', gap: 12 }}>
          <span>
            Turn off renewal? You won't be charged again, and your membership stays active through
            the end of the time you paid for. Entries from months you paid for stay.
          </span>
          <div style={s.row}>
            <Button
              s={s}
              label="Turn off renewal"
              busy={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await call<SubscriptionData>(
                    'POST',
                    '/v1/me/subscription/cancel',
                    undefined,
                    (d) =>
                      d.subscription?.accessUntil
                        ? `Renewal is off. Your membership stays active through ${formatLastDay(d.subscription.accessUntil)}.`
                        : 'Renewal is off.',
                  );
                })
              }
            />
            <Button s={s} secondary label="Keep my membership" onClick={() => setMode('view')} />
          </div>
        </div>
      ) : mode === 'change' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: s.gap }}>
          <div style={s.row}>
            <SelectInput
              s={s}
              label="Plan"
              name="tier"
              value={choice.tier}
              onChange={(tier) => {
                setChoice((c) => ({ ...c, tier }));
                setPlanPreview(null);
              }}
              options={(plans?.tiers ?? []).map((t) => [t.code, t.name] as const)}
              placeholder="Choose a plan"
            />
            <SelectInput
              s={s}
              label="Billing"
              name="period"
              value={choice.period}
              onChange={(period) => {
                setChoice((c) => ({ ...c, period: period as BillingPeriod | '' }));
                setPlanPreview(null);
              }}
              options={[
                ['monthly', PERIOD_LABELS.monthly!],
                ['annual', PERIOD_LABELS.annual!],
              ]}
              placeholder="Monthly or annual"
            />
          </div>
          {planPreview ? (
            <Notice s={s} tone="info">
              From {formatDate(planPreview.effectiveOn)}, your plan will be{' '}
              {planLabel(planPreview.to.tierName, planPreview.to.billingPeriod)} at{' '}
              {planPreview.to.priceLabel}. Until then nothing changes and nothing extra is charged.
            </Notice>
          ) : null}
          <div style={s.row}>
            {planPreview ? (
              <Button
                s={s}
                label="Confirm the change"
                busy={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await call<SubscriptionData>(
                      'POST',
                      '/v1/me/subscription/change',
                      { tier: choice.tier, period: choice.period },
                      (d) =>
                        d.subscription?.pendingChange?.effectiveOn
                          ? `Done. Your new plan starts on ${formatDate(d.subscription.pendingChange.effectiveOn)}.`
                          : 'Done. Your plan change is saved.',
                    );
                    setPlanPreview(null);
                  })
                }
              />
            ) : (
              <Button
                s={s}
                label="See the change"
                busy={action.busy}
                disabled={!choice.tier || !choice.period}
                onClick={() =>
                  void action.run(async () => {
                    if (!base) return;
                    setMessage(null);
                    const r = await callApi<{ preview: PlanChangePreview }>(
                      base,
                      'POST',
                      '/v1/me/subscription/change/preview',
                      { body: { tier: choice.tier, period: choice.period } },
                    );
                    if (r.ok) setPlanPreview(r.data.preview);
                    else fail(r.error);
                  })
                }
              />
            )}
            <Button s={s} secondary label="Cancel" onClick={() => setMode('view')} />
          </div>
        </div>
      ) : (
        <div style={s.row}>
          {sub.pastDue ? (
            <Button
              s={s}
              label="Pay now"
              busy={action.busy}
              busyLabel="Paying…"
              onClick={() =>
                void action.run(async () => {
                  const d = await call<SubscriptionData & { fix: FixStatus }>(
                    'POST',
                    '/v1/me/subscription/fix',
                    undefined,
                    (r) => fixMessage(r.fix)?.text ?? 'Done.',
                  );
                  const note = d ? fixMessage(d.fix) : null;
                  if (note) setMessage(note);
                })
              }
            />
          ) : null}
          {allowPlanChange && sub.status === 'active' ? (
            sub.pendingChange ? (
              <Button
                s={s}
                secondary
                label="Undo the plan change"
                busy={action.busy}
                onClick={() =>
                  void action.run(async () => {
                    await call<SubscriptionData>(
                      'DELETE',
                      '/v1/me/subscription/change',
                      undefined,
                      () => 'Your plan stays as it is.',
                    );
                  })
                }
              />
            ) : (
              <Button
                s={s}
                secondary={props.presentation !== 'editorial'}
                label="Change plan"
                onClick={() => setMode('change')}
              />
            )
          ) : null}
          {renewing ? (
            <Button
              s={s}
              secondary
              label="Turn off renewal"
              style={
                props.presentation === 'editorial'
                  ? {
                      borderColor: 'transparent',
                      textDecoration: 'underline',
                      textUnderlineOffset: '0.2em',
                      padding: '0 8px',
                    }
                  : undefined
              }
              onClick={() => setMode('confirm_off')}
            />
          ) : sub.status === 'active' && sub.cancelAtPeriodEnd ? (
            <Button
              s={s}
              label="Turn renewal back on"
              busy={action.busy}
              onClick={() =>
                void action.run(async () => {
                  await call<SubscriptionData>(
                    'POST',
                    '/v1/me/subscription/resume',
                    undefined,
                    (d) =>
                      d.subscription?.nextBillingDate
                        ? `Renewal is back on. Your next payment is on ${formatDate(d.subscription.nextBillingDate)}.`
                        : 'Renewal is back on.',
                  );
                })
              }
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

addPropertyControls(ManageSubscription, {
  ...serverControls,
  presentation: {
    type: ControlType.Enum,
    title: 'Presentation',
    options: ['standard', 'editorial'],
    defaultValue: 'standard',
  },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  membershipPath: { type: ControlType.String, title: 'Plans page', defaultValue: '/membership' },
  allowPlanChange: { type: ControlType.Boolean, title: 'Plan change', defaultValue: true },
  preview: previewControl(
    ['active', 'renewal_off', 'past_due', 'change_waiting', 'none'],
    ['Active', 'Renewal off', 'Payment missed', 'Change waiting', 'No membership'],
  ),
  ...styleControls,
});
