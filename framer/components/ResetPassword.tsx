/**
 * ResetPassword (M3.3, D40, D42, K8): the page the emailed links open, `/reset-password#token=…`.
 * The welcome email ("set your password") and "forgot password" both land here. Setting the
 * password also confirms the email address (D24: needed for Early Bird VIP).
 *
 * The token is in the `#` part, which browsers never send to any server. This component reads
 * it, removes it from the address bar at once, and asks for no referrer. The page itself must
 * load no analytics or other third-party scripts (Kirill's page settings, D42).
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 420
 */
import { useEffect, useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import { callApi, MESSAGES, NETWORK_ERROR, passwordProblem, readHashToken } from './VfgCore.tsx';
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
  afterPath?: string;
  forgotPath?: string;
  preview?: 'form' | 'invalid';
}

const INVALID = 'This link has expired or was already used. Please ask for a new one.';

/** Reads the token once and wipes it from the address bar (and the browser history entry). */
let pageToken: string | null = null;

export function takeTokenFromAddress(): string | null {
  // Framer may mount one copy per breakpoint: the first one clears the address, all get the token.
  const token = readHashToken(window.location.hash);
  if (token) pageToken = token;
  if (window.location.hash) {
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}`,
    );
  }
  return pageToken;
}

/** A strict referrer policy for this page, in case the page settings don't set one. */
function noReferrer(): void {
  if (document.querySelector('meta[name="referrer"]')) return;
  const meta = document.createElement('meta');
  meta.name = 'referrer';
  meta.content = 'no-referrer';
  document.head.appendChild(meta);
}

export default function ResetPassword(props: Props) {
  const {
    buttonLabel = 'Save my password',
    afterPath = '/dashboard',
    forgotPath = '/forgot-password',
    preview = 'form',
  } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const [token, setToken] = useState<string | null | undefined>(undefined);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errors, setErrors] = useState<{ password?: string; confirm?: string }>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const submit = useOnce();

  useEffect(() => {
    if (design) return;
    noReferrer();
    setToken(takeTokenFromAddress());
  }, [design]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design || !token) return;
    const found = {
      password: passwordProblem(password) ?? undefined,
      confirm: password === confirm ? undefined : MESSAGES.passwordMismatch,
    };
    setErrors(found);
    if (found.password || found.confirm) return;
    if (!base) {
      setProblem('This form is not set up yet (Server).');
      return;
    }
    await submit.run(async () => {
      const result = await callApi(base, 'POST', '/v1/auth/password/reset', {
        body: { token, password },
      });
      if (result.ok) {
        goTo(afterPath);
        return;
      }
      if (result.error.code === 'INVALID_LINK') {
        setInvalid(true);
        return;
      }
      if (result.error.code === 'VALIDATION' && result.error.field === 'password') {
        setErrors({ password: passwordProblem(password) ?? MESSAGES.passwordShort });
        return;
      }
      setProblem(
        result.error.code === 'RATE_LIMITED'
          ? 'Too many tries. Please wait a few minutes and try again.'
          : result.status === 0
            ? NETWORK_ERROR
            : result.error.message,
      );
    });
  }

  const showInvalid = design ? preview === 'invalid' : invalid || token === null;
  if (showInvalid) {
    return (
      <div style={s.root}>
        <Notice s={s} tone="error">
          {INVALID}
        </Notice>
        <a href={forgotPath} style={s.link}>
          Get a new link
        </a>
      </div>
    );
  }

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      <TextInput
        s={s}
        label="New password"
        name="password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={setPassword}
        error={errors.password}
        placeholder="At least 10 characters"
      />
      <TextInput
        s={s}
        label="Repeat the password"
        name="confirm"
        type="password"
        autoComplete="new-password"
        value={confirm}
        onChange={setConfirm}
        error={errors.confirm}
      />
      {problem ? (
        <Notice s={s} tone="error">
          {problem}
        </Notice>
      ) : null}
      <Button
        s={s}
        type="submit"
        label={buttonLabel}
        busy={submit.busy}
        busyLabel="Saving…"
        disabled={!design && token === undefined}
      />
    </form>
  );
}

addPropertyControls(ResetPassword, {
  ...serverControls,
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Save my password' },
  afterPath: { type: ControlType.String, title: 'After saving', defaultValue: '/dashboard' },
  forgotPath: { type: ControlType.String, title: 'Forgot page', defaultValue: '/forgot-password' },
  preview: previewControl(['form', 'invalid'], ['Form', 'Expired link']),
  ...styleControls,
});
