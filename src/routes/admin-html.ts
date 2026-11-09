/**
 * The admin page's HTML (M4.2): plain server-rendered pages and forms, no framework. The CSS and
 * the small script are served from /admin/assets, so the Content-Security-Policy allows no inline
 * code. Every value is escaped; personal details appear only on a revealed member page.
 */
import { escapeHtml } from '../dev/html.js';
import { formatUsd } from '../lib/money.js';
import { toCtWallTime } from '../lib/time.js';

export const e = (value: unknown): string => {
  if (typeof value === 'string') return escapeHtml(value);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return escapeHtml(String(value));
  }
  if (value && typeof value === 'object') return escapeHtml(JSON.stringify(value));
  return '';
};

/** A date and time in Central Time, e.g. 2027-04-01 09:30 CT. */
export function ct(value: Date | string | null | undefined): string {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const w = toCtWallTime(d);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${w.year}-${p(w.month)}-${p(w.day)} ${p(w.hour)}:${p(w.minute)} CT`;
}

export const usd = (cents: number | null | undefined) =>
  cents === null || cents === undefined ? '' : formatUsd(cents);

export interface Layout {
  title: string;
  body: string;
  /** Signed in: the navigation and the sign-out form. */
  admin?: { name: string; csrf: string };
  flash?: { kind: 'ok' | 'error'; text: string } | null;
  environment: string;
}

const NAV: [string, string][] = [
  ['/admin', 'Overview'],
  ['/admin/members', 'Members'],
  ['/admin/waitlist', 'Waitlist'],
  ['/admin/payments', 'Payment checks'],
  ['/admin/export', 'NSC export'],
  ['/admin/settings', 'Settings'],
  ['/admin/audit', 'Audit log'],
];

export function page(l: Layout): string {
  const banner =
    l.environment === 'production'
      ? ''
      : `<div class="env">${e(l.environment.toUpperCase())} · test data only</div>`;
  const nav = l.admin
    ? `<nav>${NAV.map(([href, label]) => `<a href="${href}">${e(label)}</a>`).join('')}
        <form method="post" action="/admin/logout" class="inline">${csrfField(l.admin.csrf)}
        <button type="submit" class="link">Sign out (${e(l.admin.name)})</button></form></nav>`
    : '';
  const flash = l.flash
    ? `<p class="flash ${l.flash.kind}" role="status">${e(l.flash.text)}</p>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${e(l.title)} · Voyage for Good admin</title>
<link rel="stylesheet" href="/admin/assets/admin.css">
<script src="/admin/assets/admin.js" defer></script>
</head><body>${banner}
<header><strong>Voyage for Good</strong> · admin</header>${nav}
<main><h1>${e(l.title)}</h1>${flash}${l.body}</main>
</body></html>`;
}

export const csrfField = (token: string) =>
  `<input type="hidden" name="_csrf" value="${e(token)}">`;

export function table(headers: string[], rows: string[][], empty = 'Nothing yet.'): string {
  if (!rows.length) return `<p class="muted">${e(empty)}</p>`;
  return `<div class="scroll"><table><thead><tr>${headers
    .map((h) => `<th>${e(h)}</th>`)
    .join('')}</tr></thead><tbody>${rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

/** A POST form with the CSRF field. `confirm` asks "Are you sure?" first (admin.js). */
export function form(
  action: string,
  csrf: string,
  inner: string,
  button: string,
  opts: { confirm?: string; danger?: boolean; multipart?: boolean } = {},
): string {
  return `<form method="post" action="${e(action)}"${
    opts.multipart ? ' enctype="multipart/form-data"' : ''
  }${opts.confirm ? ` data-confirm="${e(opts.confirm)}"` : ''}>${csrfField(csrf)}${inner}
<button type="submit"${opts.danger ? ' class="danger"' : ''}>${e(button)}</button></form>`;
}

export const field = (
  label: string,
  name: string,
  opts: { type?: string; value?: string; required?: boolean; hint?: string; attrs?: string } = {},
) =>
  `<label>${e(label)}<input type="${opts.type ?? 'text'}" name="${e(name)}" value="${e(
    opts.value ?? '',
  )}"${opts.required ? ' required' : ''}${opts.attrs ? ` ${opts.attrs}` : ''}>${
    opts.hint ? `<small>${e(opts.hint)}</small>` : ''
  }</label>`;

export const ADMIN_CSS = `
:root{--ink:#1d2b33;--muted:#5d6b74;--line:#d9e1e5;--bg:#f6f8f9;--ok:#1e6b3a;--err:#a32020;--accent:#193f47}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:var(--ink);background:var(--bg)}
header{padding:12px 16px;background:var(--accent);color:#fff}
.env{background:#f2c94c;color:#3a2e00;padding:6px 16px;font-weight:600;font-size:13px}
nav{display:flex;flex-wrap:wrap;gap:4px 14px;align-items:center;padding:10px 16px;background:#fff;border-bottom:1px solid var(--line)}
nav a{color:var(--accent);text-decoration:none;font-weight:600}nav a:hover{text-decoration:underline}
main{max-width:1100px;margin:0 auto;padding:16px}
h1{font-size:22px;margin:8px 0 16px}h2{font-size:17px;margin:24px 0 8px}
section,.card{background:#fff;border:1px solid var(--line);border-radius:8px;padding:14px 16px;margin:0 0 16px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.stat{background:#fff;border:1px solid var(--line);border-radius:8px;padding:12px}.stat b{display:block;font-size:24px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;background:#fff;font-size:14px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{background:#edf2f4;font-weight:600}
form{margin:0 0 10px}form.inline{display:inline;margin:0}
label{display:block;margin:0 0 10px;font-weight:600}label small{display:block;font-weight:400;color:var(--muted)}
input,select,textarea{display:block;width:100%;max-width:520px;margin-top:4px;padding:8px;border:1px solid #b9c5cb;border-radius:6px;font:inherit}
input[type=checkbox]{display:inline;width:auto;margin-right:6px}textarea{min-height:80px}
button{padding:8px 14px;border:0;border-radius:6px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.danger{background:var(--err)}button.link{background:none;color:var(--accent);padding:0;text-decoration:underline}
.flash{padding:10px 12px;border-radius:6px}.flash.ok{background:#e3f4e8;color:var(--ok)}.flash.error{background:#fbe5e5;color:var(--err)}
.muted{color:var(--muted)}.pill{display:inline-block;padding:1px 8px;border-radius:10px;background:#edf2f4;font-size:13px}
.secret{font:600 22px/1.3 ui-monospace,Consolas,monospace;letter-spacing:2px;background:#fff8dc;padding:10px 14px;border-radius:6px;display:inline-block}
.qr{width:220px;height:220px;background:#fff;padding:8px;border:1px solid var(--line)}
@media (max-width:600px){main{padding:12px}nav{gap:4px 10px}}
`;

/**
 * The only script: the setup link's token comes in the address fragment (never sent to a server
 * or a log) and is put in the form; forms with data-confirm ask first.
 */
export const ADMIN_JS = `
document.addEventListener('DOMContentLoaded', function () {
  var token = document.querySelector('input[name="token"][data-from-hash]');
  if (token && location.hash.length > 1) {
    token.value = decodeURIComponent(location.hash.slice(1));
    history.replaceState(null, '', location.pathname);
  }
  document.querySelectorAll('form[data-confirm]').forEach(function (f) {
    f.addEventListener('submit', function (ev) {
      if (!window.confirm(f.getAttribute('data-confirm'))) ev.preventDefault();
    });
  });
});
`;
