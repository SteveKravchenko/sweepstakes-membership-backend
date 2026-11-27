/**
 * WaitlistForm (M3.3, REQ-WL-1…6, K2; X1): the site's waitlist form (in Kirill's Footer component;
 * it can also be placed on a page). Posts to `POST /v1/waitlist`; the server records the sign-up
 * time itself (Early Bird counts Feb 1 – Mar 31, 2027 by OUR clock, D23).
 *
 * Availability (Kirill, Nov 2026): **Closed** shows a message instead of the form and sends
 * nothing (the footer until Feb 1, 2027, when Kirill switches it to **Existing behavior** and
 * publishes); **Existing behavior** = the open form. **Server controlled** would read an opening
 * window from the API, which is NOT built (the automatic Feb 1 opening was left out of the scope,
 * Elena 2026-11-16): with today's API it shows the Unavailable message.
 *
 * Fields (X1): **Email only** (the default, so every form already placed stays as it is) or
 * **Full**: first name, email, state (50 states, DC, "Other"), "I am 21 or older" and the email
 * consent box. New York, Florida and "Other" may join the list (it's an email list): a note says
 * they can't enter the sweepstakes. The boxes' wording is fixed (version wl-1, VfgCore).
 *
 * The answer is the same for a new and a known email (the page never tells who is on the list).
 *
 * Ad source tags (X1.6): in both modes the form keeps the link tags (utm_source, utm_medium,
 * utm_campaign, utm_content) of the first tagged page it is on in this browser tab and sends them
 * with the sign-up; the server stores them as the person's first touch.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 420
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  callApi,
  EMPTY_WAITLIST_FORM,
  FIRST_TOUCH_STORAGE_KEY,
  firstTouchFor,
  isEmail,
  MESSAGES,
  NETWORK_ERROR,
  WAITLIST_CONSENT_TEXTS,
  WAITLIST_FLAGGED_STATES,
  WAITLIST_STATES,
  waitlistProblems,
  waitlistRequest,
  waitlistServerProblem,
  type FirstTouch,
  type WaitlistField,
  type WaitlistFields,
  type WaitlistFormValues,
} from './VfgCore.tsx';
import {
  Button,
  Checkbox,
  focusFirstProblem,
  Honeypot,
  isDesignMode,
  makeStyles,
  Notice,
  previewControl,
  SelectInput,
  serverControls,
  styleControls,
  TextInput,
  useApiBase,
  useOnce,
  type ServerProps,
  type StyleProps,
} from './VfgUi.tsx';

const NOT_ELIGIBLE_NOTE =
  "Residents of New York, Florida and US territories, and people outside the US, can't enter the sweepstakes, but you're welcome to join the list.";

/** This tab's first ad source tags; stores this page's when none are kept yet. */
function rememberFirstTouch(): FirstTouch | null {
  let stored: string | null = null;
  try {
    stored = window.sessionStorage.getItem(FIRST_TOUCH_STORAGE_KEY);
  } catch {
    // Storage blocked (private mode): this page's own tags still go with a sign-up from it.
  }
  const { touch, store } = firstTouchFor(stored, window.location.search);
  if (store) {
    try {
      window.sessionStorage.setItem(FIRST_TOUCH_STORAGE_KEY, store);
    } catch {
      // As above.
    }
  }
  return touch;
}

interface Props extends ServerProps, StyleProps {
  fields?: WaitlistFields;
  label?: string;
  placeholder?: string;
  firstNameLabel?: string;
  stateLabel?: string;
  notEligibleNote?: string;
  rulesPath?: string;
  privacyPath?: string;
  buttonLabel?: string;
  successMessage?: string;
  layout?: 'row' | 'stacked';
  appearance?: 'standard' | 'inset';
  showLabel?: boolean;
  preview?: 'form' | 'success' | 'error' | 'closed' | 'unavailable' | 'ended';
  availability?: 'legacy' | 'closed' | 'server';
  closedMessage?: string;
  unavailableMessage?: string;
  endedMessage?: string;
}

/**
 * The "Server controlled" contract (Kirill's proposal): GET /v1/config/public would carry
 * `serverNow` and `waitlist { status, opensAt, closesAt, timeZone }`. NOT built (out of the agreed
 * scope), so this mode fails closed and shows the Unavailable message. Kept so the option can be
 * switched on if the API ever gets this window.
 *
 * Closed is a DISPLAY switch only: the API has no opening window and accepts POST /v1/waitlist at
 * any time (a direct post, or a form left on Existing behavior). That is harmless for the rules:
 * Early Bird counts by the server's own time (Feb 1 – Mar 31, 2027 CT), never by this switch.
 */
type WaitlistState = 'open' | 'closed' | 'ended' | 'unavailable';
function readWaitlistState(data: unknown): WaitlistState {
  const config = data as {
    serverNow?: unknown;
    waitlist?: {
      status?: unknown;
      opensAt?: unknown;
      closesAt?: unknown;
      timeZone?: unknown;
    };
  } | null;
  const w = config?.waitlist;
  if (
    !w ||
    typeof config?.serverNow !== 'string' ||
    typeof w.opensAt !== 'string' ||
    typeof w.closesAt !== 'string' ||
    w.timeZone !== 'America/Chicago'
  )
    return 'unavailable';
  const zonedTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
  if (![config.serverNow, w.opensAt, w.closesAt].every((value) => zonedTimestamp.test(value)))
    return 'unavailable';
  const now = Date.parse(config.serverNow);
  const opens = Date.parse(w.opensAt);
  const closes = Date.parse(w.closesAt);
  if (![now, opens, closes].every(Number.isFinite) || opens >= closes) return 'unavailable';
  if (w.status === 'closed') return now >= closes ? 'ended' : 'closed';
  if (w.status !== 'open') return 'unavailable';
  // Uses the server's response time, never the visitor's clock.
  return now < opens ? 'closed' : now >= closes ? 'ended' : 'open';
}

export default function WaitlistForm(props: Props) {
  const {
    fields = 'email',
    label = 'Email address',
    placeholder = 'Enter your email',
    firstNameLabel = 'First name',
    stateLabel = 'State',
    notEligibleNote = NOT_ELIGIBLE_NOTE,
    rulesPath = '/official-rules',
    privacyPath = '/privacy-policy',
    buttonLabel = 'Join the waitlist',
    successMessage = "Thank you! You're on the list.",
    layout = 'row',
    appearance = 'standard',
    showLabel = true,
    preview = 'form',
    availability = 'legacy',
    closedMessage = 'The VIP Founders Waitlist opens February 1, 2027. Membership enrollment opens April 1, 2027.',
    unavailableMessage = 'The waitlist is temporarily unavailable. Please try again later.',
    endedMessage = 'The VIP Founders Waitlist is now closed.',
  } = props;
  const full = fields === 'full';
  const s = makeStyles(props);
  // The footer's look (hidden label, inset bar) is for the email-only form; Full always shows
  // its labels, since the check boxes' text is a label.
  const inset = appearance === 'inset' && !full;
  if (!showLabel && !full) {
    s.label = {
      ...s.label,
      position: 'absolute',
      width: 1,
      height: 1,
      padding: 0,
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
    };
    s.cell = { ...s.cell, gap: 0 };
  }
  if (inset) {
    s.input = { ...s.input, background: 'transparent', borderColor: 'transparent' };
    s.inputError = { ...s.input, borderColor: s.error };
  }
  const base = useApiBase(props);
  const design = isDesignMode();
  const [form, setForm] = useState<WaitlistFormValues>(EMPTY_WAITLIST_FORM);
  const [honeypot, setHoneypot] = useState('');
  const [problems, setProblems] = useState<Partial<Record<WaitlistField, string>>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const submit = useOnce();
  const formRef = useRef<HTMLFormElement>(null);

  // The landing page's tags are kept even if the visitor signs up on another page later (also
  // while the form is Closed, so tags from before the opening are not lost in this tab).
  useEffect(() => {
    if (!design) rememberFirstTouch();
  }, [design]);

  const [serverState, setServerState] = useState<WaitlistState>('unavailable');
  const [responseState, setResponseState] = useState<WaitlistState | null>(null);

  async function checkAvailability(): Promise<WaitlistState> {
    if (!base) return 'unavailable';
    const result = await callApi<unknown>(base, 'GET', '/v1/config/public', { timeoutMs: 10000 });
    return result.ok ? readWaitlistState(result.data) : 'unavailable';
  }

  // No more polling once signed up or once the server has answered "not open / closed".
  const settled = done || responseState !== null;
  useEffect(() => {
    if (design || availability !== 'server' || settled) return;
    let active = true;
    let pending = false;
    setServerState('unavailable');
    const refresh = async () => {
      if (pending) return;
      pending = true;
      const next = await checkAvailability();
      pending = false;
      if (active) setServerState(next);
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 30000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [base, availability, design, settled]);

  // Open or not (not the State field): Closed always wins; the canvas shows the chosen preview.
  const waitlistState: WaitlistState = design
    ? preview === 'closed' || preview === 'unavailable' || preview === 'ended'
      ? preview
      : 'open'
    : availability === 'closed'
      ? 'closed'
      : (responseState ?? (availability === 'server' ? serverState : 'open'));

  const showSuccess = design ? preview === 'success' : done;
  // On the canvas, "Error" shows every message (and the note) so each can be styled.
  const designError = design && preview === 'error';
  const shown: Partial<Record<WaitlistField, string>> = designError
    ? full
      ? waitlistProblems(EMPTY_WAITLIST_FORM, 'full')
      : { email: MESSAGES.email }
    : problems;
  const flagged = WAITLIST_FLAGGED_STATES.includes(form.state) || designError;

  function set<K extends WaitlistField>(key: K, value: WaitlistFormValues[K]) {
    setForm((f) => ({ ...f, [key]: value }));
    if (problems[key]) setProblems((p) => ({ ...p, [key]: undefined }));
    if (formError) setFormError(null);
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design || availability === 'closed' || waitlistState !== 'open') return;
    const found = full
      ? waitlistProblems(form, 'full')
      : isEmail(form.email)
        ? {}
        : { email: MESSAGES.email };
    if (Object.keys(found).length) {
      setProblems(found);
      if (full) requestAnimationFrame(() => focusFirstProblem(formRef.current));
      return;
    }
    if (!base) {
      setFormError('This form is not set up yet (Server).');
      return;
    }
    await submit.run(async () => {
      if (availability === 'server') {
        const fresh = await checkAvailability();
        setServerState(fresh);
        if (fresh !== 'open') return;
      }
      const result = await callApi(base, 'POST', '/v1/waitlist', {
        body: waitlistRequest(
          form,
          fields,
          window.location.pathname,
          honeypot,
          rememberFirstTouch(),
        ),
      });
      if (result.ok) {
        setDone(true);
        setProblems({});
        setFormError(null);
      } else if (
        result.error.code === 'WAITLIST_NOT_OPEN' ||
        result.error.code === 'WAITLIST_CLOSED'
      ) {
        // Only for the Server controlled contract above (today's API never answers these).
        const rejectedState = result.error.code === 'WAITLIST_NOT_OPEN' ? 'closed' : 'ended';
        setServerState(rejectedState);
        setResponseState(rejectedState);
        setProblems({});
        setFormError(null);
      } else if (result.error.code === 'VALIDATION') {
        const p = waitlistServerProblem(result.error);
        // Email only: as before X1, any refusal is shown as the email's message.
        if (!full) setProblems({ email: MESSAGES.email });
        else if (p.field) {
          setProblems({ [p.field]: p.message });
          requestAnimationFrame(() => focusFirstProblem(formRef.current));
        } else setFormError(p.message);
      } else if (result.error.code === 'RATE_LIMITED') {
        setFormError('Too many tries. Please wait a little and try again.');
      } else {
        setFormError(
          result.status === 0 ? NETWORK_ERROR : 'Something went wrong. Please try again.',
        );
      }
    });
  }

  if (!showSuccess && waitlistState !== 'open') {
    return (
      <div style={{ ...s.root, position: 'relative' }} data-vfg-waitlist-state={waitlistState}>
        <div
          role="status"
          aria-live="polite"
          style={{
            background: inset ? props.inputBackground : props.noticeSurface,
            padding: '20px 22px',
            borderRadius: props.radius ?? 0,
            border: '1px solid rgba(239,229,216,0.18)',
            lineHeight: 1.55,
          }}
        >
          {waitlistState === 'closed'
            ? closedMessage
            : waitlistState === 'ended'
              ? endedMessage
              : unavailableMessage}
        </div>
      </div>
    );
  }

  if (showSuccess) {
    return (
      <div style={s.root}>
        <Notice s={s} tone="success">
          {successMessage}
        </Notice>
      </div>
    );
  }

  const link = (href: string, text: string): ReactNode => (
    <a href={href} target="_blank" rel="noopener" style={s.link}>
      {text}
    </a>
  );
  const emailInput = (
    <TextInput
      s={s}
      label={label}
      name="email"
      type="email"
      inputMode="email"
      autoComplete="email"
      placeholder={placeholder}
      value={form.email}
      onChange={(v) => set('email', v)}
      // Email only: every message sits under the field, as before X1.
      error={full ? shown.email : (shown.email ?? formError)}
      // Same rule as the field box (VfgUi cell): a width floor, no 220px height when stacked.
      style={{ flex: '1 1 0', minWidth: inset ? 'min(120px, 100%)' : 'min(220px, 100%)' }}
    />
  );

  if (!full) {
    return (
      <form
        method="post"
        onSubmit={(e) => void onSubmit(e)}
        noValidate
        data-vfg-waitlist={inset ? 'inset' : undefined}
        style={{ ...s.root, position: 'relative' }}
      >
        {inset ? (
          <style>
            {'[data-vfg-waitlist="inset"] input::placeholder { color: inherit; opacity: 0.72; }'}
          </style>
        ) : null}
        <div
          style={{
            ...s.row,
            ...(inset
              ? {
                  background: props.inputBackground,
                  padding: 4,
                  gap: 4,
                  borderRadius: props.radius ?? 0,
                  flexWrap: 'nowrap',
                }
              : {}),
            flexDirection: layout === 'row' ? 'row' : 'column',
            alignItems: layout === 'row' ? 'flex-start' : 'stretch',
          }}
        >
          {emailInput}
          <Button
            s={s}
            type="submit"
            label={buttonLabel}
            busy={submit.busy}
            busyLabel="Joining…"
            style={
              layout === 'row'
                ? {
                    alignSelf: inset ? 'flex-start' : 'flex-end',
                    ...(inset ? { flexShrink: 0 } : {}),
                  }
                : undefined
            }
          />
        </div>
        <Honeypot value={honeypot} onChange={setHoneypot} />
      </form>
    );
  }

  const [beforeLink, afterLink] = WAITLIST_CONSENT_TEXTS.email.split('Privacy Policy');
  return (
    <form
      ref={formRef}
      method="post"
      onSubmit={(e) => void onSubmit(e)}
      noValidate
      data-vfg-waitlist="full"
      style={{ ...s.root, position: 'relative' }}
    >
      <div style={{ ...s.row, flexDirection: layout === 'row' ? 'row' : 'column' }}>
        <TextInput
          s={s}
          label={firstNameLabel}
          name="firstName"
          autoComplete="given-name"
          maxLength={100}
          value={form.firstName}
          onChange={(v) => set('firstName', v)}
          error={shown.firstName}
        />
        {emailInput}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <SelectInput
          s={s}
          label={stateLabel}
          name="state"
          autoComplete="address-level1"
          options={WAITLIST_STATES}
          placeholder="Choose your state"
          value={form.state}
          onChange={(v) => set('state', v)}
          error={shown.state}
        />
        {/* Always there, so a screen reader announces the note when it appears. */}
        <div aria-live="polite">
          {flagged ? (
            <p style={s.muted} data-vfg-note="not-eligible">
              {notEligibleNote} {link(rulesPath, 'Official Rules')}
            </p>
          ) : null}
        </div>
      </div>
      <Checkbox
        s={s}
        name="ageConfirmed"
        checked={form.ageConfirmed}
        onChange={(v) => set('ageConfirmed', v)}
        error={shown.ageConfirmed}
      >
        {WAITLIST_CONSENT_TEXTS.age}
      </Checkbox>
      <Checkbox
        s={s}
        name="emailConsent"
        checked={form.emailConsent}
        onChange={(v) => set('emailConsent', v)}
        error={shown.emailConsent}
      >
        {beforeLink}
        {link(privacyPath, 'Privacy Policy')}
        {afterLink}
      </Checkbox>
      {formError ? (
        <Notice s={s} tone="error">
          {formError}
        </Notice>
      ) : null}
      <Button s={s} type="submit" label={buttonLabel} busy={submit.busy} busyLabel="Joining…" />
      <Honeypot value={honeypot} onChange={setHoneypot} />
    </form>
  );
}

/** Property groups: the footer's look only for Email only; the details only for Full. */
const hiddenInFull = (p: Record<string, unknown>) => p.fields === 'full';
const hiddenInEmailOnly = (p: Record<string, unknown>) => p.fields !== 'full';

addPropertyControls(WaitlistForm, {
  ...serverControls,
  fields: {
    type: ControlType.Enum,
    title: 'Fields',
    options: ['email', 'full'],
    optionTitles: ['Email only', 'Full'],
    defaultValue: 'email',
    displaySegmentedControl: true,
  },
  availability: {
    type: ControlType.Enum,
    title: 'Availability',
    options: ['legacy', 'closed', 'server'],
    // The third option stays so a stored 'server' value keeps working, but its title says it
    // can't be used: the API part was not built, so picking it only shows the Unavailable text.
    optionTitles: ['Existing behavior', 'Closed', 'Server controlled (not available)'],
    defaultValue: 'legacy',
    description:
      'Closed until Feb 1, 2027, then Existing behavior (and publish). Server controlled is not available: the API feature it needs was not built, so it only shows the Unavailable message.',
  },
  closedMessage: {
    type: ControlType.String,
    title: 'Before opening',
    displayTextArea: true,
    defaultValue:
      'The VIP Founders Waitlist opens February 1, 2027. Membership enrollment opens April 1, 2027.',
  },
  unavailableMessage: {
    type: ControlType.String,
    title: 'Unavailable',
    displayTextArea: true,
    defaultValue: 'The waitlist is temporarily unavailable. Please try again later.',
  },
  endedMessage: {
    type: ControlType.String,
    title: 'After closing',
    displayTextArea: true,
    defaultValue: 'The VIP Founders Waitlist is now closed.',
  },
  appearance: {
    type: ControlType.Enum,
    title: 'Appearance',
    options: ['standard', 'inset'],
    optionTitles: ['Standard', 'Inset'],
    defaultValue: 'standard',
    hidden: hiddenInFull,
  },
  showLabel: {
    type: ControlType.Boolean,
    title: 'Show label',
    defaultValue: true,
    hidden: hiddenInFull,
  },
  firstNameLabel: {
    type: ControlType.String,
    title: 'First name label',
    defaultValue: 'First name',
    hidden: hiddenInEmailOnly,
  },
  label: { type: ControlType.String, title: 'Label', defaultValue: 'Email address' },
  placeholder: { type: ControlType.String, title: 'Placeholder', defaultValue: 'Enter your email' },
  stateLabel: {
    type: ControlType.String,
    title: 'State label',
    defaultValue: 'State',
    hidden: hiddenInEmailOnly,
  },
  notEligibleNote: {
    type: ControlType.String,
    title: 'NY/FL note',
    defaultValue: NOT_ELIGIBLE_NOTE,
    displayTextArea: true,
    hidden: hiddenInEmailOnly,
  },
  rulesPath: {
    type: ControlType.String,
    title: 'Rules page',
    defaultValue: '/official-rules',
    hidden: hiddenInEmailOnly,
  },
  privacyPath: {
    type: ControlType.String,
    title: 'Privacy page',
    defaultValue: '/privacy-policy',
    hidden: hiddenInEmailOnly,
  },
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Join the waitlist' },
  successMessage: {
    type: ControlType.String,
    title: 'Success text',
    defaultValue: "Thank you! You're on the list.",
    displayTextArea: true,
  },
  layout: {
    type: ControlType.Enum,
    title: 'Layout',
    options: ['row', 'stacked'],
    optionTitles: ['Row', 'Stacked'],
    defaultValue: 'row',
    displaySegmentedControl: true,
  },
  preview: previewControl(
    ['form', 'success', 'error', 'closed', 'unavailable', 'ended'],
    ['Open form', 'Success', 'Error', 'Before opening', 'Unavailable', 'After closing'],
  ),
  ...styleControls,
});
