// @vitest-environment happy-dom
/**
 * The member-page overrides on a live page: "Log out" on a page without MemberSettings talks to
 * the components' default server (D74), never a fixed one. Synthetic data only.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withLogout } from '../components/MemberOverrides.tsx';
import { apiBase } from '../components/VfgCore.tsx';
import { DEFAULT_SERVER, memberSettings } from '../components/VfgUi.tsx';
import { setRenderTarget } from './framer-stub.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let calls: string[] = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  setRenderTarget('PREVIEW');
  calls = [];
  memberSettings.set(null);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string | URL) => {
      calls.push(String(input));
      return Promise.resolve(new Response('{}', { status: 200 }));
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
  setRenderTarget('CANVAS');
});

const Link = (props: { onClick?: () => void }) => (
  <button type="button" onClick={props.onClick}>
    Log out
  </button>
);

describe('Log out without MemberSettings on the page (D74)', () => {
  it("calls the components' default server, not the live server", async () => {
    const LogOut = withLogout(Link);
    await act(async () => {
      root.render(<LogOut />);
      await Promise.resolve();
    });
    await act(async () => {
      container.querySelector('button')!.click();
      await Promise.resolve();
    });
    expect(calls).toEqual([`${apiBase(DEFAULT_SERVER)}/v1/auth/logout`]);
  });
});
