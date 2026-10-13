/** Shared bits of the test pages (development kit and the staging pages). */

export const STAGING_BANNER =
  'STAGING · internal backend test page · Authorize.Net sandbox · synthetic data only. ' +
  "Members will see Kirill's design, not this page.";

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]!);
}
