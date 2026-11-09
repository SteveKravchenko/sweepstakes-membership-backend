/**
 * WaitlistForm (M3.3, REQ-WL-1…6, K2): replaces the native Framer waitlist forms in the footer,
 * on /join-the-movement and on /join. Posts to `POST /v1/waitlist`; the server records the
 * sign-up time itself (Early Bird counts Feb 1 – Mar 31, 2027 by OUR clock, D23).
 *
 * The answer is the same for a new and a known email (the page never tells who is on the list).
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 420
 */
import { useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import { callApi, isEmail, MESSAGES, NETWORK_ERROR } from './VfgCore.tsx';
import {
  Button,
  Honeypot,
  isDesignMode,
  makeStyles,
  Notice,
  previewControl,
  serverControls,
  styleControls,
  TextInput,
  useApiBase,
  useOnce,
  type ServerProps,
  type StyleProps,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  label?: string;
  placeholder?: string;
  buttonLabel?: string;
  successMessage?: string;
  layout?: 'row' | 'stacked';
  appearance?: 'standard' | 'inset';
  showLabel?: boolean;
  preview?: 'form' | 'success' | 'error';
}

export default function WaitlistForm(props: Props) {
  const {
    label = 'Email address',
    placeholder = 'Enter your email',
    buttonLabel = 'Join the waitlist',
    successMessage = "Thank you! You're on the list.",
    layout = 'row',
    appearance = 'standard',
    showLabel = true,
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const inset = appearance === 'inset';
  if (!showLabel) {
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
  const [email, setEmail] = useState('');
  const [honeypot, setHoneypot] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const submit = useOnce();

  const showSuccess = design ? preview === 'success' : done;
  const fieldError = design && preview === 'error' ? MESSAGES.email : problem;

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design) return;
    if (!isEmail(email)) {
      setProblem(MESSAGES.email);
      return;
    }
    if (!base) {
      setProblem('This form is not set up yet (Server).');
      return;
    }
    await submit.run(async () => {
      const result = await callApi(base, 'POST', '/v1/waitlist', {
        body: { email: email.trim(), sourcePage: window.location.pathname, vfg_hp: honeypot },
      });
      if (result.ok) {
        setDone(true);
        setProblem(null);
      } else if (result.error.code === 'VALIDATION') {
        setProblem(MESSAGES.email);
      } else if (result.error.code === 'RATE_LIMITED') {
        setProblem('Too many tries. Please wait a little and try again.');
      } else {
        setProblem(result.status === 0 ? NETWORK_ERROR : 'Something went wrong. Please try again.');
      }
    });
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
        <TextInput
          s={s}
          label={label}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder={placeholder}
          value={email}
          onChange={(v) => {
            setEmail(v);
            if (problem) setProblem(null);
          }}
          error={fieldError}
          // Same rule as the field box (VfgUi cell): a width floor, no 220px height when stacked.
          style={{ flex: '1 1 0', minWidth: inset ? 'min(120px, 100%)' : 'min(220px, 100%)' }}
        />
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

addPropertyControls(WaitlistForm, {
  ...serverControls,
  appearance: {
    type: ControlType.Enum,
    title: 'Appearance',
    options: ['standard', 'inset'],
    optionTitles: ['Standard', 'Inset'],
    defaultValue: 'standard',
  },
  showLabel: { type: ControlType.Boolean, title: 'Show label', defaultValue: true },
  label: { type: ControlType.String, title: 'Label', defaultValue: 'Email address' },
  placeholder: { type: ControlType.String, title: 'Placeholder', defaultValue: 'Enter your email' },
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
  preview: previewControl(['form', 'success', 'error'], ['Form', 'Success', 'Error']),
  ...styleControls,
});
