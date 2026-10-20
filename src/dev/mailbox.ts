/**
 * Staging test mailbox (M1 staging demo, all emails since M3.2): captured by StagingMailbox,
 * newest first. Served only behind the staging login (routes/dev.ts). Synthetic accounts only.
 * Every value is HTML-escaped: the address and body come from what a tester typed.
 */
import type { CapturedMail } from '../integrations/mail/index.js';
import { STAGING_BANNER, escapeHtml } from './html.js';

/**
 * The password link inside a captured body: a whole line that starts with our own SITE_URL.
 * Anchoring matters: the body also holds the first name a tester typed, which could be a URL.
 */
export function passwordLinkIn(body: string, siteUrl: string): string | null {
  const prefix = `${siteUrl}/reset-password#token=`;
  return body.split('\n').find((line) => line.startsWith(prefix) && !/\s/.test(line)) ?? null;
}

export function mailboxHtml(mails: readonly CapturedMail[], siteUrl: string): string {
  const items = mails.length
    ? mails
        .map((mail) => {
          const link = passwordLinkIn(mail.body, siteUrl);
          return `<article>
  <p><b>${escapeHtml(mail.subject)}</b><br>
  To ${escapeHtml(mail.toEmail)} · ${escapeHtml(mail.createdAt.toISOString())} (UTC)</p>
  ${link ? `<p><a href="${escapeHtml(link)}" rel="noreferrer">Open the password link</a></p>` : ''}
  <pre>${escapeHtml(mail.body)}</pre>
</article>`;
        })
        .join('\n')
    : '<p>No emails yet. Buy a membership on the test page or use "Forgot password", then reload.</p>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Staging Test Mailbox</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
  body { max-width: 760px; margin: 24px auto; padding: 0 16px; }
  article { border: 1px solid #8884; border-radius: 8px; padding: 4px 14px; margin: 0 0 14px; }
  pre { background: #8881; padding: 12px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }
  .staging { background: #f60; color: #fff; padding: 10px 14px; border-radius: 8px; font-weight: 600; }
</style>
</head>
<body>
<p class="staging">${STAGING_BANNER}</p>
<h1>Test mailbox</h1>
<p>Emails are <b>not delivered</b> from staging. They appear here for 24 hours; each password link works once.
<a href="/dev/checkout-kit">Back to the test page</a> · <a href="/dev/mailbox">Reload</a></p>
${items}
</body>
</html>`;
}
