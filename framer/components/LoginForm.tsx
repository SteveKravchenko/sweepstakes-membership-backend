/**
 * LoginForm (M3.3, D40, REQ-AUTH-1/2): email + password on the /login page. The session is a
 * cookie on the API host (HttpOnly: the page never sees it). After logging in the member goes
 * to `?next=` (a path on this site only) or the dashboard.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 420
 */
import { useEffect, useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import { callApi, isEmail, MESSAGES, NETWORK_ERROR, safeNextPath } from './VfgCore.tsx';
import {
  Button,
  goTo,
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
  afterLoginPath?: string;
  forgotPath?: string;
  forgotLabel?: string;
  preview?: 'form' | 'error';
}

export default function LoginForm(props: Props) {
  const {
    buttonLabel = 'Log in',
    afterLoginPath = '/dashboard',
    forgotPath = '/forgot-password',
    forgotLabel = 'Forgot your password?',
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const [problem, setProblem] = useState<string | null>(null);
  const submit = useOnce();

  const next = () =>
    safeNextPath(new URLSearchParams(window.location.search).get('next'), afterLoginPath);

  // Already logged in (e.g. back button after login): go straight on.
  useEffect(() => {
    if (!base || design) return;
    void callApi(base, 'GET', '/v1/me').then((r) => {
      if (r.ok) goTo(next());
    });
  }, [base, design]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design) return;
    const found = {
      email: isEmail(email) ? undefined : MESSAGES.email,
      password: password ? undefined : 'Please enter your password.',
    };
    setErrors(found);
    if (found.email || found.password) return;
    if (!base) {
      setProblem('This form is not set up yet (Server).');
      return;
    }
    await submit.run(async () => {
      const result = await callApi(base, 'POST', '/v1/auth/login', {
        body: { email: email.trim(), password },
      });
      if (result.ok) {
        goTo(next());
        return;
      }
      setPassword('');
      setProblem(
        result.error.code === 'INVALID_CREDENTIALS'
          ? 'The email or password is not right. Please try again, or reset your password.'
          : result.error.code === 'RATE_LIMITED'
            ? 'Too many tries. Please wait a few minutes and try again.'
            : result.status === 0
              ? NETWORK_ERROR
              : result.error.message,
      );
    });
  }

  const shownProblem =
    design && preview === 'error'
      ? 'The email or password is not right. Please try again, or reset your password.'
      : problem;

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      <TextInput
        s={s}
        label="Email address"
        name="email"
        type="email"
        inputMode="email"
        autoComplete="username"
        placeholder="you@example.com"
        value={email}
        onChange={setEmail}
        error={errors.email}
      />
      <TextInput
        s={s}
        label="Password"
        name="password"
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={setPassword}
        error={errors.password}
      />
      {shownProblem ? (
        <Notice s={s} tone="error">
          {shownProblem}
        </Notice>
      ) : null}
      <Button s={s} type="submit" label={buttonLabel} busy={submit.busy} busyLabel="Logging in…" />
      <a href={forgotPath} style={{ ...s.link, ...s.muted }}>
        {forgotLabel}
      </a>
    </form>
  );
}

addPropertyControls(LoginForm, {
  ...serverControls,
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Log in' },
  afterLoginPath: { type: ControlType.String, title: 'After login', defaultValue: '/dashboard' },
  forgotPath: { type: ControlType.String, title: 'Forgot page', defaultValue: '/forgot-password' },
  forgotLabel: {
    type: ControlType.String,
    title: 'Forgot text',
    defaultValue: 'Forgot your password?',
  },
  preview: previewControl(['form', 'error'], ['Form', 'Wrong password']),
  ...styleControls,
});
