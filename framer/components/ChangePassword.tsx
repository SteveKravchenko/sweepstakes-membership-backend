/**
 * ChangePassword (M3.3, D40): on the account page. Needs the current password; other devices
 * are logged out, this one stays in.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 420
 */
import { useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import { accountMessage, callApi, MESSAGES, passwordProblem } from './VfgCore.tsx';
import {
  Button,
  isDesignMode,
  makeStyles,
  Notice,
  serverControls,
  styleControls,
  TextInput,
  toLogin,
  useApiBase,
  useOnce,
  type ServerProps,
  type StyleProps,
  type Tone,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  loginPath?: string;
  buttonLabel?: string;
}

type Field = 'current' | 'next' | 'confirm';

export default function ChangePassword(props: Props) {
  const { loginPath = '/login', buttonLabel = 'Change password' } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const [values, setValues] = useState<Record<Field, string>>({
    current: '',
    next: '',
    confirm: '',
  });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [message, setMessage] = useState<{ tone: Tone; text: string } | null>(null);
  const submit = useOnce();

  const set = (field: Field, value: string) => {
    setValues((v) => ({ ...v, [field]: value }));
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design || !base) return;
    setMessage(null); // a new attempt: no old result next to new errors
    const found: Partial<Record<Field, string>> = {
      current: values.current ? undefined : 'Please enter your current password.',
      next: passwordProblem(values.next) ?? undefined,
      confirm: values.next === values.confirm ? undefined : MESSAGES.passwordMismatch,
    };
    setErrors(found);
    if (found.current || found.next || found.confirm) return;
    await submit.run(async () => {
      setMessage(null);
      const r = await callApi(base, 'POST', '/v1/me/password', {
        body: { currentPassword: values.current, newPassword: values.next },
      });
      if (r.ok) {
        setValues({ current: '', next: '', confirm: '' });
        setMessage({
          tone: 'success',
          text: 'Your password is changed. Your other devices were logged out.',
        });
        return;
      }
      if (r.error.code === 'UNAUTHORIZED') return toLogin(loginPath);
      if (r.error.code === 'INVALID_CREDENTIALS') {
        setErrors({ current: 'This is not your current password.' });
        return;
      }
      setMessage({ tone: 'error', text: accountMessage(r.error) });
    });
  }

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      <TextInput
        s={s}
        label="Current password"
        name="currentPassword"
        type="password"
        autoComplete="current-password"
        value={values.current}
        onChange={(v) => set('current', v)}
        error={errors.current}
      />
      <TextInput
        s={s}
        label="New password"
        name="newPassword"
        type="password"
        autoComplete="new-password"
        placeholder="At least 10 characters"
        value={values.next}
        onChange={(v) => set('next', v)}
        error={errors.next}
      />
      <TextInput
        s={s}
        label="Repeat the new password"
        name="confirmPassword"
        type="password"
        autoComplete="new-password"
        value={values.confirm}
        onChange={(v) => set('confirm', v)}
        error={errors.confirm}
      />
      {message ? (
        <Notice s={s} tone={message.tone}>
          {message.text}
        </Notice>
      ) : null}
      <Button s={s} type="submit" label={buttonLabel} busy={submit.busy} busyLabel="Saving…" />
    </form>
  );
}

addPropertyControls(ChangePassword, {
  ...serverControls,
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Change password' },
  ...styleControls,
});
