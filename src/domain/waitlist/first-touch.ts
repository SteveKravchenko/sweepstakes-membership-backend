/**
 * Ad source tags (X1.6, D96): the link tags (UTM) a person first arrived with, stored on their
 * waitlist record as the "first touch" (the marketing data spec, p. 20-21: source, medium,
 * campaign, content; lowercase, no spaces).
 *
 * Tags come from a page address anyone can type, so they are cleaned, never trusted: trimmed,
 * lowercased, spaces become `_`, and a tag that still isn't letters, digits, `.`, `_` or `-`
 * (starting with a letter or digit, at most 100 characters) is dropped. A bad tag never stops a
 * sign-up. The Framer form cleans them the same way (`framer/components/VfgCore.tsx`,
 * parity-tested); the server's cleaning is the one that counts.
 */
export const FIRST_TOUCH_KEYS = ['source', 'medium', 'campaign', 'content'] as const;
export type FirstTouchKey = (typeof FIRST_TOUCH_KEYS)[number];
export type FirstTouch = Partial<Record<FirstTouchKey, string>>;

/** Starts with a letter or digit (so a spreadsheet never reads it as a formula), ≤ 100. */
export const AD_TAG = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** One cleaned tag, or undefined when it is missing or unusable. */
export function adTag(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase().replace(/\s+/g, '_');
  return AD_TAG.test(value) ? value : undefined;
}

/**
 * How many of the four tags were given (a non-blank text) but can't be used, e.g. a campaign
 * name with `|` or an accent. Logged as a count only, so "no tag" in the reports can be
 * explained (review of X1.6, L2).
 */
export function droppedTagCount(raw: unknown): number {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 0;
  return FIRST_TOUCH_KEYS.filter((key) => {
    const value = (raw as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() !== '' && adTag(value) === undefined;
  }).length;
}

/** The usable tags of `{ source, medium, campaign, content }`; null when none is usable. */
export function firstTouchFrom(raw: unknown): FirstTouch | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const touch: FirstTouch = {};
  for (const key of FIRST_TOUCH_KEYS) {
    const value = adTag((raw as Record<string, unknown>)[key]);
    if (value) touch[key] = value;
  }
  return Object.keys(touch).length ? touch : null;
}
