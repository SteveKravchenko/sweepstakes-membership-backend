// @vitest-environment happy-dom
/**
 * The WaitlistForm in a (simulated) browser (X1, D94): Full mode sends nothing until every
 * field is right, then exactly the fields the server expects (with the wording version);
 * Email only sends what it sent before X1; New York shows the note; a server refusal lands on
 * its field; the ad source tags of the tab's first tagged page go with the sign-up (X1.6). The
 * API is replaced. Synthetic data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_TOUCH_STORAGE_KEY, WAITLIST_CONSENT_VERSION } from '../components/VfgCore.tsx';
import WaitlistForm from '../components/WaitlistForm.tsx';
import { setRenderTarget } from './framer-stub.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const API = 'https://api.test';
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let sent: Record<string, unknown>[] = [];
let answer: () => Response = () => json(202, { ok: true });
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setRenderTarget('PREVIEW');
  sent = [];
  answer = () => json(202, { ok: true });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL, init: RequestInit = {}) => {
      expect(new URL(String(input)).pathname).toBe('/v1/waitlist');
      sent.push(
        JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>,
      );
      return Promise.resolve(answer());
    }),
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setRenderTarget('CANVAS');
});

async function mount(fields: 'email' | 'full') {
  await act(async () => {
    root.render(<WaitlistForm server="custom" customServer={API} fields={fields} />);
    await Promise.resolve();
  });
}

const field = (name: string) =>
  container.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-field="${name}"]`)!;

async function type(name: string, value: string) {
  const el = field(name);
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(
      new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
    await Promise.resolve();
  });
}

async function tick(name: string) {
  await act(async () => {
    (field(name) as HTMLInputElement).click();
    await Promise.resolve();
  });
}

async function submit() {
  await act(async () => {
    container
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const text = () => container.textContent ?? '';

describe('WaitlistForm, Full (X1)', () => {
  it('sends nothing until every field is right, then exactly the expected body', async () => {
    await mount('full');
    await submit();
    expect(sent).toEqual([]);
    expect(text()).toContain('Please enter your first name.');
    expect(text()).toContain('Please choose your state.');
    expect(text()).toContain('Please confirm you are 21 or older.');

    await type('firstName', '  Avery ');
    await type('email', 'flow.waitlist@example.com');
    await type('state', 'TX');
    await tick('ageConfirmed');
    await submit();
    // Consent still missing.
    expect(sent).toEqual([]);
    expect(text()).toContain('Please check this box to continue.');

    await tick('emailConsent');
    await submit();
    expect(sent).toEqual([
      {
        email: 'flow.waitlist@example.com',
        sourcePage: '/',
        vfg_hp: '',
        firstName: 'Avery',
        state: 'TX',
        ageConfirmed: true,
        emailConsent: true,
        consentVersion: WAITLIST_CONSENT_VERSION,
      },
    ]);
    expect(text()).toContain("Thank you! You're on the list.");
  });

  it('New York, Florida and Other show the note; the person may still join', async () => {
    await mount('full');
    expect(container.querySelector('[data-vfg-note]')).toBeNull();
    await type('state', 'NY');
    expect(text()).toContain("can't enter the sweepstakes, but you're welcome to join the list.");
    await type('state', 'OT');
    expect(container.querySelector('[data-vfg-note]')).not.toBeNull();
    await type('state', 'CA');
    expect(container.querySelector('[data-vfg-note]')).toBeNull();
    await type('state', 'FL');
    await type('firstName', 'Robin');
    await type('email', 'flow.florida@example.com');
    await tick('ageConfirmed');
    await tick('emailConsent');
    await submit();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ state: 'FL' });
  });

  it("a server refusal is shown on its field in the form's words", async () => {
    answer = () =>
      json(400, {
        error: {
          code: 'VALIDATION',
          message: 'firstName contains invalid characters',
          field: 'firstName',
        },
      });
    await mount('full');
    await type('firstName', 'Avery');
    await type('email', 'flow.refused@example.com');
    await type('state', 'TX');
    await tick('ageConfirmed');
    await tick('emailConsent');
    await submit();
    expect(sent).toHaveLength(1);
    expect(text()).toContain('Please check your first name.');
    expect(text()).not.toContain('invalid characters');
    expect(field('firstName').getAttribute('aria-invalid')).toBe('true');
  });

  it('the NY/FL note sits in a live region, so a screen reader announces it', async () => {
    await mount('full');
    const note = () => container.querySelector('[data-vfg-note]');
    await type('state', 'FL');
    expect(note()!.parentElement!.getAttribute('aria-live')).toBe('polite');
  });
});

describe('WaitlistForm, Email only (unchanged by X1)', () => {
  it('sends the email, the page and the honeypot, nothing else', async () => {
    await mount('email');
    expect(field('firstName')).toBeNull();
    await type('email', 'flow.footer@example.com');
    await submit();
    expect(sent).toEqual([{ email: 'flow.footer@example.com', sourcePage: '/', vfg_hp: '' }]);
  });
});

describe('ad source tags (X1.6, D96)', () => {
  it("the landing page's tags go with a sign-up made later on another page", async () => {
    window.history.replaceState(
      null,
      '',
      '/?utm_source=Facebook&utm_medium=paid_social&utm_campaign=prelaunch_2027',
    );
    // The footer form on the landing page keeps the tags for this tab.
    await mount('email');
    // The visitor clicks on to /join, which has other tags in its address.
    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState(null, '', '/join?utm_source=google');
    await mount('email');
    await type('email', 'flow.tags@example.com');
    await submit();
    expect(sent).toEqual([
      {
        email: 'flow.tags@example.com',
        sourcePage: '/join',
        vfg_hp: '',
        firstTouch: { source: 'facebook', medium: 'paid_social', campaign: 'prelaunch_2027' },
      },
    ]);
  });

  it("with storage blocked, the page's own tags still go with the sign-up", async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    window.history.replaceState(null, '', '/join?utm_source=tiktok&utm_content=Clip%201');
    await mount('email');
    await type('email', 'flow.private@example.com');
    await submit();
    expect(sent[0]).toMatchObject({ firstTouch: { source: 'tiktok', content: 'clip_1' } });
  });

  it('on the Framer canvas the form stores nothing (review of X1.6, L4)', async () => {
    setRenderTarget('CANVAS');
    window.history.replaceState(null, '', '/?utm_source=facebook');
    await mount('email');
    expect(window.sessionStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBeNull();
    // On the published page the same address is kept.
    act(() => root.unmount());
    root = createRoot(container);
    setRenderTarget('PREVIEW');
    await mount('email');
    expect(window.sessionStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBe(
      JSON.stringify({ source: 'facebook' }),
    );
  });

  it('no tags in the address: nothing extra is sent', async () => {
    window.history.replaceState(null, '', '/join?ref=friend');
    await mount('email');
    await type('email', 'flow.direct@example.com');
    await submit();
    expect(sent[0]).not.toHaveProperty('firstTouch');
  });
});

describe("Availability (Kirill's switch, merged 2026-11-25)", () => {
  const CLOSED = 'The VIP Founders Waitlist opens February 1, 2027.';

  async function mountWith(props: Record<string, unknown>) {
    await act(async () => {
      root.render(<WaitlistForm server="custom" customServer={API} {...props} />);
      await Promise.resolve();
    });
  }

  it('Closed (the footer until Feb 1): the message instead of the form, nothing is sent', async () => {
    await mountWith({ availability: 'closed', appearance: 'inset' });
    expect(text()).toContain(CLOSED);
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('[data-vfg-waitlist-state="closed"]')).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it('Closed with Full: still only the message (no field, no box)', async () => {
    await mountWith({ availability: 'closed', fields: 'full' });
    expect(text()).toContain(CLOSED);
    expect(field('firstName')).toBeNull();
    expect(field('email')).toBeNull();
  });

  it('Closed still keeps the landing tags for this tab', async () => {
    window.history.replaceState(null, '', '/?utm_source=facebook&utm_campaign=prelaunch_2027');
    await mountWith({ availability: 'closed' });
    expect(window.sessionStorage.getItem(FIRST_TOUCH_STORAGE_KEY)).toBe(
      JSON.stringify({ source: 'facebook', campaign: 'prelaunch_2027' }),
    );
  });

  it('Existing behavior (the default) is the open form, as before', async () => {
    await mountWith({ availability: 'legacy' });
    await type('email', 'flow.open@example.com');
    await submit();
    expect(sent).toEqual([{ email: 'flow.open@example.com', sourcePage: '/', vfg_hp: '' }]);
  });

  it("Server controlled with today's API (no opening window): Unavailable, nothing posted", async () => {
    const asked: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init: RequestInit = {}) => {
        asked.push(`${init.method ?? 'GET'} ${new URL(String(input)).pathname}`);
        return Promise.resolve(json(200, { enrollmentOpen: false, authorizeNet: null }));
      }),
    );
    await mountWith({ availability: 'server' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(text()).toContain('The waitlist is temporarily unavailable.');
    expect(container.querySelector('form')).toBeNull();
    expect(asked).toEqual(['GET /v1/config/public']);
  });

  it('Server controlled with an open window (if the API ever gets one): the form works', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init: RequestInit = {}) => {
        if (new URL(String(input)).pathname === '/v1/config/public') {
          return Promise.resolve(
            json(200, {
              serverNow: '2027-02-02T10:00:00-06:00',
              waitlist: {
                status: 'open',
                opensAt: '2027-02-01T00:00:00-06:00',
                closesAt: '2027-04-01T00:00:00-05:00',
                timeZone: 'America/Chicago',
              },
            }),
          );
        }
        sent.push(
          JSON.parse(typeof init.body === 'string' ? init.body : '{}') as Record<string, unknown>,
        );
        return Promise.resolve(json(202, { ok: true }));
      }),
    );
    await mountWith({ availability: 'server' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await type('email', 'flow.window@example.com');
    await submit();
    expect(sent).toEqual([{ email: 'flow.window@example.com', sourcePage: '/', vfg_hp: '' }]);
  });

  it('on the canvas, the preview "Before opening" shows the Closed message', async () => {
    setRenderTarget('CANVAS');
    await mountWith({ preview: 'closed' });
    expect(text()).toContain(CLOSED);
  });

  // Review of the merge (2026-11-25): the gaps it listed.
  const configWith = (status: 'open' | 'closed') =>
    json(200, {
      serverNow: '2027-02-02T10:00:00-06:00',
      waitlist: {
        status,
        opensAt: '2027-02-01T00:00:00-06:00',
        closesAt: '2027-04-01T00:00:00-05:00',
        timeZone: 'America/Chicago',
      },
    });

  it('on the canvas, Server controlled fetches nothing', async () => {
    const spy = vi.fn(() => Promise.resolve(json(200, {})));
    vi.stubGlobal('fetch', spy);
    setRenderTarget('CANVAS');
    await mountWith({ availability: 'server' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('a "waitlist closed" answer shows the After closing text instead of the form', async () => {
    answer = () =>
      json(409, { error: { code: 'WAITLIST_CLOSED', message: 'The waitlist is closed.' } });
    await mountWith({});
    await type('email', 'flow.ended@example.com');
    await submit();
    expect(sent).toHaveLength(1);
    expect(text()).toContain('The VIP Founders Waitlist is now closed.');
    expect(container.querySelector('form')).toBeNull();
  });

  it('Server controlled: a window that closed after the page loaded blocks the sign-up', async () => {
    let configs = 0;
    const posted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        if (new URL(String(input)).pathname === '/v1/config/public') {
          configs += 1;
          return Promise.resolve(configWith(configs === 1 ? 'open' : 'closed'));
        }
        posted.push(String(input));
        return Promise.resolve(json(202, { ok: true }));
      }),
    );
    await mountWith({ availability: 'server' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    await type('email', 'flow.late@example.com');
    await submit();
    expect(posted).toEqual([]);
    expect(text()).toContain(CLOSED);
  });

  it('Server controlled: no more checks after the form is gone (unmount)', async () => {
    vi.useFakeTimers();
    try {
      const spy = vi.fn(() => Promise.resolve(configWith('open')));
      vi.stubGlobal('fetch', spy);
      await mountWith({ availability: 'server' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(spy).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(spy).toHaveBeenCalledTimes(2);
      act(() => root.unmount());
      root = createRoot(container);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90000);
      });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
