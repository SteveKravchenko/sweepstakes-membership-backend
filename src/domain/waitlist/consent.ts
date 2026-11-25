/**
 * The waitlist form's checkbox wording (X1, D94). Same rule as the checkout boxes
 * (checkout/consents.ts): the server owns the text, the form says which version it showed, and
 * only known versions are accepted. Change the wording on the form → add a new version here and
 * in framer VfgCore (WAITLIST_CONSENT_*), never edit an old one.
 */

export interface WaitlistConsentText {
  /** The email-consent box. On the form, "Privacy Policy" is a link. */
  email: string;
  /** The age box. */
  age: string;
}

/** wl-1 = the first full waitlist form (2026-11). */
export const WAITLIST_CONSENT_TEXTS: Readonly<Record<string, Readonly<WaitlistConsentText>>> = {
  'wl-1': {
    email:
      'Yes, send me emails from Voyage for Good about the waitlist, memberships and the sweepstakes. I can unsubscribe at any time. See the Privacy Policy.',
    age: 'I am 21 or older',
  },
};

/** What the website shows now; older versions stay accepted (a page cached before a change). */
export const CURRENT_WAITLIST_CONSENT_VERSION = 'wl-1';

export function isKnownWaitlistConsentVersion(version: string): boolean {
  return Object.hasOwn(WAITLIST_CONSENT_TEXTS, version);
}
