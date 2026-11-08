/**
 * Voyage for Good: shared building blocks of the Framer code components (M3.3).
 *
 * Paste into Framer as a code file named `VfgUi`, in the `backend` folder. It holds the
 * "Server" setting, the style properties every component offers, the form fields, Accept.js
 * and the data the components on one page share. The logic lives in `VfgCore`.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { ControlType, RenderTarget, type ControlDescription } from 'framer';
import {
  acceptCardData,
  acceptJsProblem,
  apiBase,
  callApi,
  isAcceptJsUrl,
  loginRedirect,
  parsePlanParams,
  type ApiError,
  type ApiResult,
  type CardFields,
  type OpaqueData,
  type PlansResponse,
  type PublicConfig,
  type ServerChoice,
  type Subscription,
  type TokenizeResult,
} from './VfgCore.tsx';

// ---------------------------------------------------------------------------
// Where the component runs
// ---------------------------------------------------------------------------

/** True on the Framer canvas and in thumbnails: placeholder data, never a network call. */
export function isDesignMode(): boolean {
  const target = RenderTarget.current();
  return (
    target === RenderTarget.canvas ||
    target === RenderTarget.thumbnail ||
    target === RenderTarget.export
  );
}

export function goTo(path: string): void {
  window.location.assign(path);
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Properties shared by the components
// ---------------------------------------------------------------------------

export interface ServerProps {
  server?: ServerChoice;
  customServer?: string;
}

/**
 * The server a component talks to when its "Server" property is left as it is. **Staging until
 * the live server is up**: a page whose setting was forgotten can't point at the live server before
 * it exists. Before the site goes public (the waitlist, by Feb 1, 2027) this one line becomes
 * 'live' (go-live checklist, D74) and every component left at the default switches together.
 */
export const DEFAULT_SERVER: ServerChoice = 'staging';

/** "Server": Staging (the default until the live server is up), Live after that, Custom only on Steve's request (D41). */
export const serverControls: Record<string, ControlDescription> = {
  server: {
    type: ControlType.Enum,
    title: 'Server',
    options: ['live', 'staging', 'custom'],
    optionTitles: ['Live', 'Staging (test pages)', 'Custom'],
    defaultValue: DEFAULT_SERVER,
  },
  customServer: {
    type: ControlType.String,
    title: 'Server URL',
    placeholder: 'https://…',
    defaultValue: '',
    hidden: (props: Record<string, unknown>) => props.server !== 'custom',
  },
};

export function useApiBase(props: ServerProps): string | null {
  return apiBase(props.server ?? DEFAULT_SERVER, props.customServer ?? '');
}

export interface StyleProps {
  /** Optional visual refinements; legacy instances keep their existing appearance. */
  refinedStyle?: boolean;
  headingFont?: CSSProperties;
  buttonFont?: CSSProperties;
  linkColor?: string;
  sectionDividers?: boolean;
  sectionRuleColor?: string;
  sectionGap?: number;
  noticeSurface?: string;
  font?: CSSProperties;
  textColor?: string;
  labelColor?: string;
  inputBackground?: string;
  inputBorder?: string;
  inputTextColor?: string;
  errorColor?: string;
  successColor?: string;
  buttonColor?: string;
  buttonTextColor?: string;
  radius?: number;
  gap?: number;
  inputHeight?: number;
}

/** Look and feel: Kirill matches the page design here (he never renames these properties). */
export const styleControls: Record<string, ControlDescription> = {
  refinedStyle: { type: ControlType.Boolean, title: 'Refined styling', defaultValue: false },
  headingFont: {
    type: ControlType.Font,
    title: 'Headings',
    controls: 'extended',
    defaultFontType: 'serif',
    hidden: (p) => !p.refinedStyle,
  },
  buttonFont: {
    type: ControlType.Font,
    title: 'Button type',
    controls: 'extended',
    defaultFontType: 'serif',
    hidden: (p) => !p.refinedStyle,
  },
  linkColor: {
    type: ControlType.Color,
    title: 'Links',
    defaultValue: '#674326',
    hidden: (p) => !p.refinedStyle,
  },
  sectionDividers: {
    type: ControlType.Boolean,
    title: 'Section rules',
    defaultValue: false,
    hidden: (p) => !p.refinedStyle,
  },
  sectionRuleColor: {
    type: ControlType.Color,
    title: 'Rule color',
    defaultValue: '#C8BDA9',
    hidden: (p) => !p.refinedStyle || !p.sectionDividers,
  },
  sectionGap: {
    type: ControlType.Number,
    title: 'Section space',
    defaultValue: 0,
    min: 0,
    max: 64,
    unit: 'px',
    hidden: (p) => !p.refinedStyle,
  },
  noticeSurface: {
    type: ControlType.Color,
    title: 'Notice fill',
    defaultValue: '#EFE5D8',
    hidden: (p) => !p.refinedStyle,
  },
  font: {
    type: ControlType.Font,
    title: 'Font',
    controls: 'extended',
    defaultFontType: 'sans-serif',
    defaultValue: { fontSize: 16, lineHeight: '1.4em' },
  },
  textColor: { type: ControlType.Color, title: 'Text', defaultValue: '#1D2433' },
  labelColor: { type: ControlType.Color, title: 'Labels', defaultValue: '#344054' },
  inputBackground: { type: ControlType.Color, title: 'Field fill', defaultValue: '#FFFFFF' },
  inputBorder: { type: ControlType.Color, title: 'Field border', defaultValue: '#D0D5DD' },
  inputTextColor: { type: ControlType.Color, title: 'Field text', defaultValue: '#1D2433' },
  errorColor: { type: ControlType.Color, title: 'Errors', defaultValue: '#B42318' },
  successColor: { type: ControlType.Color, title: 'Success', defaultValue: '#027A48' },
  buttonColor: { type: ControlType.Color, title: 'Button', defaultValue: '#13294B' },
  buttonTextColor: { type: ControlType.Color, title: 'Button text', defaultValue: '#FFFFFF' },
  radius: {
    type: ControlType.Number,
    title: 'Radius',
    defaultValue: 8,
    min: 0,
    max: 40,
    unit: 'px',
  },
  gap: { type: ControlType.Number, title: 'Gap', defaultValue: 16, min: 0, max: 64, unit: 'px' },
  inputHeight: {
    type: ControlType.Number,
    title: 'Field height',
    defaultValue: 48,
    min: 32,
    max: 80,
    unit: 'px',
  },
};

export interface Styles {
  root: CSSProperties;
  row: CSSProperties;
  cell: CSSProperties;
  label: CSSProperties;
  input: CSSProperties;
  inputError: CSSProperties;
  fieldError: CSSProperties;
  checkboxRow: CSSProperties;
  button: CSSProperties;
  secondaryButton: CSSProperties;
  link: CSSProperties;
  heading: CSSProperties;
  muted: CSSProperties;
  notice: (tone: Tone) => CSSProperties;
  error: string;
  gap: number;
}

export type Tone = 'success' | 'info' | 'error';

export function makeStyles(p: StyleProps): Styles {
  const font = p.font ?? { fontSize: 16 };
  const refined = p.refinedStyle === true;
  const headingFont = refined && p.headingFont ? p.headingFont : font;
  const buttonFont = refined && p.buttonFont ? p.buttonFont : font;
  const text = p.textColor ?? '#1D2433';
  const error = p.errorColor ?? '#B42318';
  const success = p.successColor ?? '#027A48';
  const radius = p.radius ?? 8;
  const gap = p.gap ?? 16;
  const height = p.inputHeight ?? 48;
  const input: CSSProperties = {
    ...font,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: height,
    padding: '0 14px',
    color: p.inputTextColor ?? text,
    background: p.inputBackground ?? '#FFFFFF',
    border: `1px solid ${p.inputBorder ?? '#D0D5DD'}`,
    borderRadius: radius,
    outlineColor: p.buttonColor ?? '#13294B',
    textAlign: 'left',
  };
  return {
    root: { ...font, color: text, display: 'flex', flexDirection: 'column', gap, width: '100%' },
    row: { display: 'flex', flexWrap: 'wrap', gap },
    // A field box. In a row: at least 200px wide, side by side, wrapping when narrow. A 200px
    // flex-basis would also make a field that sits in a column (email, password) 200px TALL, so the
    // width floor is a min-width and the basis is 0 (no extra height in a column).
    cell: {
      flex: '1 1 0',
      minWidth: 'min(200px, 100%)',
      display: 'flex',
      flexDirection: 'column',
      gap: 6,
    },
    label: { ...font, fontSize: '0.875em', color: p.labelColor ?? '#344054', textAlign: 'left' },
    input,
    inputError: { ...input, borderColor: error },
    fieldError: { ...font, fontSize: '0.8125em', color: error, textAlign: 'left' },
    checkboxRow: { display: 'flex', alignItems: 'flex-start', gap: 10, textAlign: 'left' },
    button: {
      ...buttonFont,
      boxSizing: 'border-box',
      minHeight: height,
      padding: '0 24px',
      border: 'none',
      borderRadius: radius,
      background: p.buttonColor ?? '#13294B',
      color: p.buttonTextColor ?? '#FFFFFF',
      fontWeight: refined && p.buttonFont ? (p.buttonFont.fontWeight ?? 300) : 600,
      cursor: 'pointer',
    },
    secondaryButton: {
      ...buttonFont,
      boxSizing: 'border-box',
      minHeight: height,
      padding: '0 20px',
      borderRadius: radius,
      background: 'transparent',
      color: p.buttonColor ?? '#13294B',
      border: `1px solid ${p.buttonColor ?? '#13294B'}`,
      cursor: 'pointer',
    },
    link: {
      color: refined ? (p.linkColor ?? 'inherit') : 'inherit',
      textDecoration: 'underline',
      ...(refined ? { textUnderlineOffset: '0.2em' } : {}),
    },
    heading: {
      ...headingFont,
      fontSize: refined && p.headingFont ? (p.headingFont.fontSize ?? '1.75em') : '1.25em',
      fontWeight: refined && p.headingFont ? (p.headingFont.fontWeight ?? 300) : 600,
      margin: 0,
      textAlign: 'left',
      ...(refined ? { marginTop: p.sectionGap ?? 0 } : {}),
      ...(refined && p.sectionDividers
        ? {
            borderBottom: `1px solid ${p.sectionRuleColor ?? '#C8BDA9'}`,
            paddingBottom: 14,
            width: '100%',
          }
        : {}),
    },
    muted: { ...font, fontSize: '0.875em', opacity: 0.75, margin: 0, textAlign: 'left' },
    notice: (tone) => ({
      ...font,
      fontSize: '0.9375em',
      margin: 0,
      padding: '12px 14px',
      borderRadius: radius,
      textAlign: 'left',
      color: tone === 'error' ? error : tone === 'success' ? success : text,
      background: refined
        ? (p.noticeSurface ?? 'transparent')
        : tone === 'error'
          ? `${error}14`
          : tone === 'success'
            ? `${success}14`
            : '#F2F4F7',
      border: `1px solid ${tone === 'error' ? error : tone === 'success' ? success : refined ? (p.inputBorder ?? '#C8BDA9') : '#D0D5DD'}`,
      ...(refined ? { padding: '16px 18px', lineHeight: 1.5 } : {}),
    }),
    error,
    gap,
  };
}

/** A "Preview state" property: Kirill styles each state on the canvas without real data. */
export function previewControl(options: string[], titles: string[]): ControlDescription {
  return {
    type: ControlType.Enum,
    title: 'Canvas shows',
    options,
    optionTitles: titles,
    defaultValue: options[0],
  };
}

// ---------------------------------------------------------------------------
// Form parts
// ---------------------------------------------------------------------------

export function Field(props: {
  s: Styles;
  label: string;
  error?: string | null;
  children: (ids: { id: string; describedBy: string | undefined }) => ReactNode;
  style?: CSSProperties;
}): ReactNode {
  const id = useId();
  const errorId = `${id}-error`;
  return (
    <div style={{ ...props.s.cell, ...props.style }}>
      <label htmlFor={id} style={props.s.label}>
        {props.label}
      </label>
      {props.children({ id, describedBy: props.error ? errorId : undefined })}
      {props.error ? (
        <span id={errorId} style={props.s.fieldError}>
          {props.error}
        </span>
      ) : null}
    </div>
  );
}

export function TextInput(props: {
  s: Styles;
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  type?: string;
  autoComplete?: string;
  inputMode?: 'text' | 'email' | 'tel' | 'numeric';
  placeholder?: string;
  maxLength?: number;
  disabled?: boolean;
  style?: CSSProperties;
}): ReactNode {
  return (
    <Field s={props.s} label={props.label} error={props.error} style={props.style}>
      {({ id, describedBy }) => (
        <input
          id={id}
          data-field={props.name}
          type={props.type ?? 'text'}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          autoComplete={props.autoComplete}
          inputMode={props.inputMode}
          placeholder={props.placeholder}
          maxLength={props.maxLength}
          disabled={props.disabled}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={describedBy}
          style={props.error ? props.s.inputError : props.s.input}
        />
      )}
    </Field>
  );
}

export function SelectInput(props: {
  s: Styles;
  label: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly (readonly [string, string])[];
  placeholder: string;
  error?: string | null;
  autoComplete?: string;
  disabled?: boolean;
}): ReactNode {
  return (
    <Field s={props.s} label={props.label} error={props.error}>
      {({ id, describedBy }) => (
        <select
          id={id}
          data-field={props.name}
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
          autoComplete={props.autoComplete}
          disabled={props.disabled}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={describedBy}
          style={props.error ? props.s.inputError : props.s.input}
        >
          <option value="">{props.placeholder}</option>
          {props.options.map(([value, title]) => (
            <option key={value} value={value}>
              {title}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

export function Checkbox(props: {
  s: Styles;
  name: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  error?: string | null;
  disabled?: boolean;
  children: ReactNode;
}): ReactNode {
  const id = useId();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <div style={props.s.checkboxRow}>
        <input
          id={id}
          data-field={props.name}
          type="checkbox"
          checked={props.checked}
          onChange={(e) => props.onChange(e.target.checked)}
          disabled={props.disabled}
          aria-invalid={props.error ? true : undefined}
          aria-describedby={props.error ? `${id}-error` : undefined}
          style={{ marginTop: 3, width: 18, height: 18, flex: '0 0 auto' }}
        />
        <label htmlFor={id} style={{ ...props.s.label, fontSize: '0.9375em' }}>
          {props.children}
        </label>
      </div>
      {props.error ? (
        <span id={`${id}-error`} style={{ ...props.s.fieldError, paddingLeft: 28 }}>
          {props.error}
        </span>
      ) : null}
    </div>
  );
}

export function Notice(props: { s: Styles; tone: Tone; children: ReactNode }): ReactNode {
  return (
    <p role={props.tone === 'error' ? 'alert' : 'status'} style={props.s.notice(props.tone)}>
      {props.children}
    </p>
  );
}

export function Button(props: {
  s: Styles;
  label: string;
  busyLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  type?: 'submit' | 'button';
  secondary?: boolean;
  onClick?: () => void;
  style?: CSSProperties;
}): ReactNode {
  const mounted = useMounted();
  // Before the page's script runs, a native submit would put the fields in the address bar.
  const early = props.type === 'submit' && !mounted && !isDesignMode();
  const off = props.busy || props.disabled || early;
  return (
    <button
      type={props.type ?? 'button'}
      onClick={props.onClick}
      disabled={off}
      aria-busy={props.busy ? true : undefined}
      style={{
        ...(props.secondary ? props.s.secondaryButton : props.s.button),
        ...(off ? { opacity: 0.6, cursor: 'default' } : {}),
        ...props.style,
      }}
    >
      {props.busy ? (props.busyLabel ?? props.label) : props.label}
    </button>
  );
}

/** False during the server-made first render and until the component is running in the page. */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

/** Off-screen honeypot (`vfg_hp`): people never see it; bots fill it in (REQ-WL-6, D53). */
export function Honeypot(props: { value: string; onChange: (value: string) => void }): ReactNode {
  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        left: -10000,
        top: 'auto',
        width: 1,
        height: 1,
        overflow: 'hidden',
      }}
    >
      <label>
        Leave this empty
        <input
          type="text"
          name="vfg_hp"
          tabIndex={-1}
          autoComplete="off"
          value={props.value}
          onChange={(e) => props.onChange(e.target.value)}
        />
      </label>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Data shared by the components of one page
// ---------------------------------------------------------------------------

export interface Store<T> {
  get: () => T;
  set: (value: T) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createStore<T>(initial: T): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

const onceCache = new Map<string, Promise<ApiResult<unknown>>>();

/** One request per page for data that doesn't change while it is open (plans, settings). */
export function getOnce<T>(base: string, path: string): Promise<ApiResult<T>> {
  const key = `${base}${path}`;
  let request = onceCache.get(key);
  if (!request) {
    request = callApi<unknown>(base, 'GET', path).then((result) => {
      if (!result.ok) onceCache.delete(key);
      return result;
    });
    onceCache.set(key, request);
  }
  return request as Promise<ApiResult<T>>;
}

export function getPublicConfig(base: string): Promise<ApiResult<PublicConfig>> {
  return getOnce<PublicConfig>(base, '/v1/config/public');
}

export function getPlans(base: string): Promise<ApiResult<PlansResponse>> {
  return getOnce<PlansResponse>(base, '/v1/plans');
}

/** The plan picked on the checkout page: shared by Checkout and the Plan Summary overrides. */
export const checkoutPlan = createStore<{ tier: string; period: 'monthly' | 'annual' }>({
  tier: 'explorer',
  period: 'monthly',
});
export const checkoutPlans = createStore<PlansResponse | null>(null);

/** True while a purchase may be under way: the plan can't change (the same request is resent). */
export const checkoutLocked = createStore(false);

let planReadFor: string | null = null;

/**
 * Fills the plan from `?tier=&period=` (Checkout and the overrides share it). Once per page
 * address; `force` (Checkout mounting) reads it again, e.g. after Framer's in-site navigation.
 */
export function readPlanFromUrl(tierCodes: readonly string[], force = false): void {
  if (checkoutLocked.get()) return;
  const here = `${window.location.pathname}${window.location.search}`;
  if (!force && planReadFor === here) return;
  planReadFor = here;
  checkoutPlan.set(parsePlanParams(window.location.search, tierCodes));
}

export type Loaded<T> =
  { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; error: ApiError };

/** The member's data, shared by every component and override on the page (one request each). */
const memberCache = new Map<string, Store<Loaded<unknown>>>();
const memberRequests = new Set<string>();

function memberStore(base: string, path: string): Store<Loaded<unknown>> {
  const key = `${base}${path}`;
  let store = memberCache.get(key);
  if (!store) {
    store = createStore<Loaded<unknown>>({ state: 'loading' });
    memberCache.set(key, store);
  }
  return store;
}

/** Load (or reload) member data; a missing session sends the member to the login page. */
export async function loadMemberData(base: string, path: string, loginPath: string): Promise<void> {
  const store = memberStore(base, path);
  const key = `${base}${path}`;
  if (memberRequests.has(key)) return;
  memberRequests.add(key);
  try {
    const result = await callApi<unknown>(base, 'GET', path);
    if (!result.ok && result.status === 401) {
      goTo(loginRedirect(loginPath, `${window.location.pathname}${window.location.search}`));
      return;
    }
    store.set(
      result.ok ? { state: 'ready', data: result.data } : { state: 'error', error: result.error },
    );
  } finally {
    memberRequests.delete(key);
  }
}

/** Replace member data after a change (the account actions answer with the new summary). */
export function setMemberData(base: string, path: string, data: unknown): void {
  memberStore(base, path).set({ state: 'ready', data });
}

/**
 * Reload the payment history and the dashboard after an account action, when this page shows
 * them: a card update or "Pay now" can add a payment, which must not wait for a page reload.
 */
export function refreshAccountViews(base: string, loginPath: string): void {
  for (const path of [PAYMENTS_PATH, DASHBOARD_PATH]) {
    if (memberCache.has(`${base}${path}`)) void loadMemberData(base, path, loginPath);
  }
}

export function useMemberData<T>(base: string | null, path: string, loginPath: string): Loaded<T> {
  const store = memberStore(base ?? '', path);
  const value = useStore(store) as Loaded<T>;
  useEffect(() => {
    if (!base || isDesignMode()) return;
    if (store.get().state !== 'ready') void loadMemberData(base, path, loginPath);
  }, [base, path, loginPath, store]);
  return value;
}

/** The subscription summary, shared by ManageSubscription and CardUpdate. */
export const SUBSCRIPTION_PATH = '/v1/me/subscription';
export type SubscriptionData = { subscription: Subscription | null };

/**
 * Page-wide settings for the dashboard overrides (they can't have properties): set by the
 * MemberSettings component placed on the same page.
 */
export const memberSettings = createStore<{ base: string; loginPath: string } | null>(null);

// ---------------------------------------------------------------------------
// Accept.js (card → one-time token, straight from the browser to Authorize.Net)
// ---------------------------------------------------------------------------

interface AcceptResponse {
  opaqueData?: OpaqueData;
  messages?: { resultCode?: string; message?: { code?: string; text?: string }[] };
}

interface AcceptJs {
  dispatchData(secureData: unknown, callback: (response: AcceptResponse) => void): void;
}

function acceptJs(): AcceptJs | undefined {
  return (window as unknown as { Accept?: AcceptJs }).Accept;
}

const acceptLoads = new Map<string, Promise<void>>();

/** Adds Authorize.Net's script once (only from Authorize.Net's own addresses). */
export function loadAcceptJs(url: string): Promise<void> {
  if (!isAcceptJsUrl(url))
    return Promise.reject(new Error('Not an Authorize.Net Accept.js address'));
  if (acceptJs()) return Promise.resolve();
  let loading = acceptLoads.get(url);
  if (!loading) {
    loading = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.charset = 'utf-8';
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        acceptLoads.delete(url);
        script.remove();
        reject(new Error('Accept.js did not load'));
      };
      document.head.appendChild(script);
    });
    acceptLoads.set(url, loading);
  }
  return loading;
}

const UNAVAILABLE = acceptJsProblem('');

/** The card fields → Authorize.Net → a one-time token. The card never goes to our API. */
export async function tokenizeCard(
  config: PublicConfig,
  card: CardFields,
  timeoutMs = 30_000,
): Promise<TokenizeResult> {
  const anet = config.authorizeNet;
  if (!anet) return { ok: false, ...UNAVAILABLE };
  try {
    await loadAcceptJs(anet.acceptJsUrl);
  } catch {
    return { ok: false, ...UNAVAILABLE };
  }
  const accept = acceptJs();
  if (!accept) return { ok: false, ...UNAVAILABLE };
  return new Promise<TokenizeResult>((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, ...UNAVAILABLE }), timeoutMs);
    try {
      accept.dispatchData(
        {
          authData: { clientKey: anet.clientKey, apiLoginID: anet.apiLoginId },
          cardData: acceptCardData(card),
        },
        (response) => {
          clearTimeout(timer);
          if (response.messages?.resultCode === 'Ok' && response.opaqueData) {
            resolve({ ok: true, opaqueData: response.opaqueData });
          } else {
            resolve({ ok: false, ...acceptJsProblem(response.messages?.message?.[0]?.code ?? '') });
          }
        },
      );
    } catch {
      clearTimeout(timer);
      resolve({ ok: false, ...UNAVAILABLE });
    }
  });
}

/** Loads the public settings (and Accept.js) when the component appears on a live page. */
export function usePublicConfig(base: string | null, withAcceptJs: boolean): Loaded<PublicConfig> {
  const [value, setValue] = useState<Loaded<PublicConfig>>({ state: 'loading' });
  useEffect(() => {
    if (!base || isDesignMode()) return;
    let live = true;
    void getPublicConfig(base).then((result) => {
      if (!live) return;
      setValue(
        result.ok ? { state: 'ready', data: result.data } : { state: 'error', error: result.error },
      );
      // Start loading Accept.js early so the first press of the button doesn't wait for it.
      const anet = result.ok ? result.data.authorizeNet : null;
      if (anet && withAcceptJs) loadAcceptJs(anet.acceptJsUrl).catch(() => undefined);
    });
    return () => {
      live = false;
    };
  }, [base, withAcceptJs]);
  return value;
}

/** Guards a form against a second submit while the first is still running. */
export function useOnce(): { busy: boolean; run: (task: () => Promise<void>) => Promise<void> } {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  return {
    busy,
    async run(task) {
      if (running.current) return;
      running.current = true;
      setBusy(true);
      try {
        await task();
      } finally {
        running.current = false;
        setBusy(false);
      }
    },
  };
}

/** Scrolls to and focuses the first field with a problem. */
export function focusFirstProblem(root: HTMLElement | null): void {
  const field = root?.querySelector<HTMLElement>('[aria-invalid="true"]');
  if (!field) return;
  field.scrollIntoView({ block: 'center', behavior: 'smooth' });
  field.focus({ preventScroll: true });
}

// ---------------------------------------------------------------------------
// Account pages
// ---------------------------------------------------------------------------

/**
 * Account changes need a confirmed email (D42). Setting a password from any emailed link
 * confirms it, so this sends the member a fresh link (the forgot-password email).
 */
export function ConfirmEmailNotice(props: { s: Styles; base: string | null }): ReactNode {
  const { s, base } = props;
  const [sent, setSent] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  async function send() {
    if (!base || sent === 'sending') return;
    setSent('sending');
    const me = await callApi<{ member: { email: string } }>(base, 'GET', '/v1/me');
    const result = me.ok
      ? await callApi(base, 'POST', '/v1/auth/password/forgot', {
          body: { email: me.data.member.email },
        })
      : me;
    setSent(result.ok ? 'sent' : 'failed');
  }
  return (
    <Notice s={s} tone="info">
      Please confirm your email address first: use the link in our welcome email to set your
      password.{' '}
      {sent === 'sent' ? (
        'We have emailed you a new link (valid for 60 minutes).'
      ) : (
        <button
          type="button"
          onClick={() => void send()}
          style={{
            ...s.link,
            background: 'none',
            border: 'none',
            padding: 0,
            font: 'inherit',
            cursor: 'pointer',
          }}
        >
          {sent === 'failed' ? 'Could not send it. Try again' : 'Email me a new link'}
        </button>
      )}
    </Notice>
  );
}

/** The account-page path for member data that isn't in a shared store yet. */
export const PROFILE_PATH = '/v1/me/profile';
export const PAYMENTS_PATH = '/v1/me/payments';
export const ENTRIES_PATH = '/v1/me/entries';
export const DASHBOARD_PATH = '/v1/me/dashboard';

/** Sends a logged-out member to the login page (an account action answered 401). */
export function toLogin(loginPath: string): void {
  goTo(loginRedirect(loginPath, `${window.location.pathname}${window.location.search}`));
}
