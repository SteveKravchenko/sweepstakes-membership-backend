/**
 * Checkout checkbox wording (REQ-ELIG-3). The server owns the text: the client only says which
 * version it showed and that each box was ticked, and we store the exact text of that version.
 * Change the wording on the page → add a new version here; never edit an old one.
 */
import type { CONSENT_KINDS } from '../../db/schema.js';

export type ConsentKind = (typeof CONSENT_KINDS)[number];

/** v1 = Kirill's handoff, 2026-10-06 ("Checkboxes"). */
export const CONSENT_TEXTS: Readonly<Record<string, Readonly<Record<ConsentKind, string>>>> = {
  v1: {
    terms_rules_refund:
      'I agree to the Terms & Conditions, Official Rules, and Cancellation & Refund Policy',
    age_residency: 'I confirm I am 21 or older and not a resident of New York or Florida',
    recurring_auth:
      'I authorize Voyage for Good LLC to charge my card on a recurring basis until I cancel',
  },
  /** v2 = "Terms of Service", as the page is named (Kirill, 2026-11-08); the rest unchanged. */
  v2: {
    terms_rules_refund:
      'I agree to the Terms of Service, Official Rules, and Cancellation & Refund Policy',
    age_residency: 'I confirm I am 21 or older and not a resident of New York or Florida',
    recurring_auth:
      'I authorize Voyage for Good LLC to charge my card on a recurring basis until I cancel',
  },
};

/** What the website shows now; older versions stay accepted (a page cached before a change). */
export const CURRENT_CONSENT_VERSION = 'v2';

export function isKnownConsentVersion(version: string): boolean {
  return Object.hasOwn(CONSENT_TEXTS, version);
}

/**
 * The texts to store for an accepted checkout. The recurring authorization also records the
 * plan's auto-renewal line (amount + frequency), which is the evidence a chargeback needs.
 */
export function consentRecords(
  version: string,
  autoRenewLine: string,
): Array<{ kind: ConsentKind; text: string }> {
  const texts = CONSENT_TEXTS[version];
  if (!texts) throw new Error(`Unknown consent text version: ${version}`);
  return [
    { kind: 'terms_rules_refund', text: texts.terms_rules_refund },
    { kind: 'age_residency', text: texts.age_residency },
    { kind: 'recurring_auth', text: `${texts.recurring_auth}. ${autoRenewLine}` },
  ];
}
