/**
 * Route inventory (docs/14 §4, REQ-SEC-3/7/8): every route the app serves is either on the short
 * public list below or refuses a request that has no login, cron secret, signature or staging
 * password. A new route that is neither fails here until someone classifies it on purpose.
 * Staging mode, so the sandbox test pages are mounted and checked too.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { BROWSER_HEADERS, createTestApp, type TestApp } from '../helpers/app';

const CA_PEM = readFileSync(
  fileURLToPath(new URL('../fixtures/test-ca.pem', import.meta.url)),
  'utf8',
);
const STAGING = {
  APP_ENV: 'staging',
  SITE_URL: 'https://voyageforgood.org',
  DATABASE_CA_CERT: CA_PEM,
  STAGING_ACCESS_PASSWORD: 'staging-test-password-0123456789',
};

/** Open on purpose: the website's public calls, the sign-in entry points and static assets. */
const PUBLIC = [
  'GET /health',
  'GET /v1/plans',
  'GET /v1/config/public',
  'POST /v1/waitlist',
  'POST /v1/checkout',
  'POST /v1/auth/login',
  'POST /v1/auth/logout',
  'POST /v1/auth/password/forgot',
  'POST /v1/auth/password/reset',
  'GET /admin/login',
  'POST /admin/login',
  'GET /admin/login/code',
  'POST /admin/login/code',
  'GET /admin/setup',
  'POST /admin/setup',
  'GET /admin/setup/code',
  'POST /admin/setup/code',
  'GET /admin/assets/admin.css',
  'GET /admin/assets/admin.js',
  // Test pages only: a redirect to the (password-protected) kit.
  'GET /reset-password',
];

const ID = '00000000-0000-4000-8000-000000000001';
const concrete = (path: string) =>
  path
    .replace(':id', ID)
    .replace(':key', 'prize')
    .replace(':code', 'explorer')
    .replace(':provider', 'brevo');

let t: TestApp;
let routes: string[];

beforeAll(async () => {
  t = await createTestApp({ env: STAGING });
  routes = [
    ...new Set(t.app.routes.filter((r) => r.method !== 'ALL').map((r) => `${r.method} ${r.path}`)),
  ].sort();
});

/** What a request without any credential gets back (the site's Origin and client header sent). */
async function anonymous(route: string): Promise<Response> {
  const [method, path] = route.split(' ') as [string, string];
  const hasBody = method !== 'GET' && method !== 'DELETE';
  return t.app.request(concrete(path), {
    method,
    headers: path.startsWith('/admin') ? { Origin: 'http://localhost' } : BROWSER_HEADERS,
    ...(hasBody ? { body: '{}' } : {}),
  });
}

describe('route inventory: nothing that needs a login answers without one', () => {
  it('every public route still exists (the list stays honest)', () => {
    for (const r of PUBLIC) expect(routes, r).toContain(r);
  });

  it('every other route refuses a request without a login, secret, signature or password', async () => {
    const protectedRoutes = routes.filter((r) => !PUBLIC.includes(r));
    expect(protectedRoutes.length).toBeGreaterThan(50);
    const allowed: Array<[string, (res: Response) => boolean]> = [
      // Member pages: 401, never data.
      ['/v1/me', (res) => res.status === 401],
      // Vercel Cron only (Bearer CRON_SECRET); billing is 404 while renewal charges are off.
      ['/v1/cron/', (res) => res.status === 401 || res.status === 404],
      // Authorize.Net: signature required; the email tool: 404 until one is connected.
      ['/v1/webhooks/', (res) => res.status === 401 || res.status === 404],
      // Admin: back to the sign-in page, or refused (form token / origin) before any action.
      [
        '/admin',
        (res) =>
          ((res.status === 302 || res.status === 303) &&
            (res.headers.get('location') ?? '').includes('/admin/login')) ||
          res.status === 401 ||
          res.status === 403,
      ],
      // Sandbox test pages: the staging password first.
      ['/dev/', (res) => res.status === 401],
    ];
    const failures: string[] = [];
    for (const route of protectedRoutes) {
      const path = route.split(' ')[1]!;
      const rule = allowed.find(([prefix]) => path.startsWith(prefix));
      if (!rule) {
        failures.push(`${route}: not classified (add it to PUBLIC or to a protected prefix)`);
        continue;
      }
      const res = await anonymous(route);
      if (!rule[1](res)) failures.push(`${route}: answered ${res.status} without a credential`);
    }
    expect(failures).toEqual([]);
  });
});
