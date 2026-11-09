/**
 * ForgotPassword (M3.3, D40): asks for a reset link (`POST /v1/auth/password/forgot`). The page
 * always says the same thing, whether or not the email has an account (no one can test emails).
 * The link is valid for 60 minutes and opens the ResetPassword page.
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
  buttonLabel?: string;
  sentMessage?: string;
  loginPath?: string;
  preview?: 'form' | 'sent';
}

export const SENT_MESSAGE =
  'If an account exists for that email, we have sent a link to choose a new password. The link works for 60 minutes. Please check your inbox and spam folder.';

export default function ForgotPassword(props: Props) {
  const {
    buttonLabel = 'Email me a link',
    sentMessage = SENT_MESSAGE,
    loginPath = '/login',
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const submit = useOnce();

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design) return;
    if (!isEmail(email)) {
      setError(MESSAGES.email);
      return;
    }
    setError(null);
    if (!base) {
      setProblem('This form is not set up yet (Server).');
      return;
    }
    await submit.run(async () => {
      const result = await callApi(base, 'POST', '/v1/auth/password/forgot', {
        body: { email: email.trim() },
      });
      if (result.ok) setSent(true);
      else
        setProblem(
          result.error.code === 'RATE_LIMITED'
            ? 'Too many requests. Please wait a while before asking for another link.'
            : result.status === 0
              ? NETWORK_ERROR
              : result.error.message,
        );
    });
  }

  if (design ? preview === 'sent' : sent) {
    return (
      <div style={s.root}>
        <Notice s={s} tone="success">
          {sentMessage}
        </Notice>
        <a href={loginPath} style={{ ...s.link, ...s.muted }}>
          Back to log in
        </a>
      </div>
    );
  }

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      <TextInput
        s={s}
        label="Email address"
        name="email"
        type="email"
        inputMode="email"
        autoComplete="email"
        placeholder="you@example.com"
        value={email}
        onChange={setEmail}
        error={error}
      />
      {problem ? (
        <Notice s={s} tone="error">
          {problem}
        </Notice>
      ) : null}
      <Button s={s} type="submit" label={buttonLabel} busy={submit.busy} busyLabel="Sending…" />
      <a href={loginPath} style={{ ...s.link, ...s.muted }}>
        Back to log in
      </a>
    </form>
  );
}

addPropertyControls(ForgotPassword, {
  ...serverControls,
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Email me a link' },
  sentMessage: {
    type: ControlType.String,
    title: 'Sent text',
    defaultValue: SENT_MESSAGE,
    displayTextArea: true,
  },
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  preview: previewControl(['form', 'sent'], ['Form', 'Link sent']),
  ...styleControls,
});
