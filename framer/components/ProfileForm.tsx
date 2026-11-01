/**
 * ProfileForm (M3.3, K13, REQ-ELIG-2, C7): the profile tab of the account page. Phone and
 * address can be changed (the state is checked again: New York and Florida are refused). Name,
 * email and date of birth are shown but not editable online (the email is the login and the
 * Early Bird match; age decides eligibility). The date of birth is never shown back.
 *
 * @framerSupportedLayoutWidth any-prefer-fixed
 * @framerSupportedLayoutHeight auto
 * @framerIntrinsicWidth 520
 */
import { useEffect, useState, type FormEvent } from 'react';
import { addPropertyControls, ControlType } from 'framer';
import {
  accountMessage,
  callApi,
  INELIGIBLE_STATES,
  isZip,
  MESSAGES,
  toE164,
  US_STATES,
  type Profile,
} from './VfgCore.tsx';
import {
  Button,
  ConfirmEmailNotice,
  isDesignMode,
  makeStyles,
  Notice,
  PROFILE_PATH,
  SelectInput,
  serverControls,
  setMemberData,
  styleControls,
  TextInput,
  toLogin,
  useApiBase,
  useMemberData,
  useOnce,
  type ServerProps,
  type StyleProps,
  type Tone,
} from './VfgUi.tsx';

interface Props extends ServerProps, StyleProps {
  loginPath?: string;
  buttonLabel?: string;
}

type Editable = { phone: string; addressLine1: string; city: string; state: string; zip: string };
type Field = keyof Editable;

const SAMPLE: Profile = {
  firstName: 'Ana',
  lastName: 'Sample',
  email: 'ana@example.com',
  emailVerified: true,
  phone: '(512) 555-0100',
  address: { addressLine1: '100 Sample St', city: 'Austin', state: 'TX', zip: '78701' },
};

const editable = (p: Profile): Editable => ({ phone: p.phone ?? '', ...p.address });

export function profileProblems(f: Editable): Partial<Record<Field, string>> {
  const problems: Partial<Record<Field, string>> = {};
  if (!toE164(f.phone)) problems.phone = MESSAGES.phone;
  if (!f.addressLine1.trim()) problems.addressLine1 = MESSAGES.required;
  if (!f.city.trim()) problems.city = MESSAGES.required;
  if (!f.state) problems.state = MESSAGES.state;
  else if (INELIGIBLE_STATES.includes(f.state)) problems.state = MESSAGES.stateNotEligible;
  if (!isZip(f.zip)) problems.zip = MESSAGES.zip;
  return problems;
}

export default function ProfileForm(props: Props) {
  const { loginPath = '/login', buttonLabel = 'Save changes' } = props;
  const s = makeStyles(props);
  const base = useApiBase(props);
  const design = isDesignMode();
  const loaded = useMemberData<{ profile: Profile }>(base, PROFILE_PATH, loginPath);
  const profile = design ? SAMPLE : loaded.state === 'ready' ? loaded.data.profile : null;
  const [form, setForm] = useState<Editable | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [message, setMessage] = useState<{ tone: Tone; text: string } | null>(null);
  const [needsEmail, setNeedsEmail] = useState(false);
  const submit = useOnce();

  useEffect(() => {
    if (profile && !form) setForm(editable(profile));
  }, [profile, form]);

  if (!design && loaded.state === 'error') {
    return (
      <Notice s={s} tone="error">
        {accountMessage(loaded.error)}
      </Notice>
    );
  }
  if (!profile) return <p style={s.muted}>Loading your details…</p>;
  const f = form ?? editable(profile);

  const set = (field: Field, value: string) => {
    setForm({ ...f, [field]: value });
    if (errors[field]) setErrors((e) => ({ ...e, [field]: undefined }));
  };

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (design || !base) return;
    // A new attempt: the last result ("Your details are saved.") must not stay next to new errors.
    setMessage(null);
    const problems = profileProblems(f);
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    await submit.run(async () => {
      setMessage(null);
      setNeedsEmail(false);
      const r = await callApi<{ profile: Profile }>(base, 'PATCH', PROFILE_PATH, {
        body: {
          phone: toE164(f.phone),
          address: {
            addressLine1: f.addressLine1.trim(),
            city: f.city.trim(),
            state: f.state,
            zip: f.zip.trim(),
          },
        },
      });
      if (r.ok) {
        setMemberData(base, PROFILE_PATH, r.data);
        setForm(editable(r.data.profile));
        setMessage({ tone: 'success', text: 'Your details are saved.' });
        return;
      }
      const e = r.error;
      if (e.code === 'UNAUTHORIZED') return toLogin(loginPath);
      if (e.code === 'EMAIL_NOT_VERIFIED') return setNeedsEmail(true);
      const field = e.field?.split('.').pop();
      if (field && field in f)
        setErrors({
          [field]: e.code === 'STATE_NOT_ELIGIBLE' ? MESSAGES.stateNotEligible : e.message,
        });
      setMessage({ tone: 'error', text: accountMessage(e) });
    });
  }

  const readOnly = (label: string, value: string) => (
    <div style={s.cell}>
      <span style={s.label}>{label}</span>
      <span style={{ ...s.input, display: 'flex', alignItems: 'center', opacity: 0.7 }}>
        {value}
      </span>
    </div>
  );

  return (
    <form method="post" onSubmit={(e) => void onSubmit(e)} noValidate style={s.root}>
      <div style={s.row}>
        {readOnly('First name', profile.firstName)}
        {readOnly('Last name', profile.lastName)}
      </div>
      {readOnly('Email address', profile.email)}
      <p style={s.muted}>To change your name or email, please contact support@voyageforgood.org.</p>
      <TextInput
        s={s}
        label="Phone number"
        name="phone"
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        value={f.phone}
        onChange={(v) => set('phone', v)}
        error={errors.phone}
      />
      <TextInput
        s={s}
        label="Street address"
        name="addressLine1"
        autoComplete="address-line1"
        value={f.addressLine1}
        onChange={(v) => set('addressLine1', v)}
        error={errors.addressLine1}
      />
      <div style={s.row}>
        <TextInput
          s={s}
          label="City"
          name="city"
          autoComplete="address-level2"
          value={f.city}
          onChange={(v) => set('city', v)}
          error={errors.city}
        />
        <SelectInput
          s={s}
          label="State"
          name="state"
          value={f.state}
          onChange={(v) => set('state', v)}
          options={US_STATES}
          placeholder="Select your state"
          error={errors.state}
          autoComplete="address-level1"
        />
        <TextInput
          s={s}
          label="ZIP code"
          name="zip"
          inputMode="numeric"
          autoComplete="postal-code"
          value={f.zip}
          onChange={(v) => set('zip', v)}
          error={errors.zip}
          maxLength={10}
        />
      </div>
      <p style={s.muted}>This address is also the billing address for your card.</p>
      {needsEmail ? <ConfirmEmailNotice s={s} base={base} /> : null}
      {message ? (
        <Notice s={s} tone={message.tone}>
          {message.text}
        </Notice>
      ) : null}
      <Button s={s} type="submit" label={buttonLabel} busy={submit.busy} busyLabel="Saving…" />
    </form>
  );
}

addPropertyControls(ProfileForm, {
  ...serverControls,
  loginPath: { type: ControlType.String, title: 'Login page', defaultValue: '/login' },
  buttonLabel: { type: ControlType.String, title: 'Button', defaultValue: 'Save changes' },
  ...styleControls,
});
