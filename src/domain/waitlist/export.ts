/**
 * The waitlist download for the email tool (X1.1, D94): one CSV of everyone still subscribed,
 * for a manual import into Klaviyo (Klaviyo merges by email, so the whole list each time is
 * safe). Column names: Klaviyo's standard "Email" and "First Name", then the marketing data
 * spec's profile fields (docs/Voyage_for_Good_Data_Spec_pages_19-21.pdf, p. 20).
 *
 * Personal data leaves the system here, so the admin route audits each download (row count
 * only) and the file is never cached. The same formula protection as the NSC file (csvCell): a
 * cell starting with = + - @ gets a leading apostrophe (an address like "-ann@…" is the rare
 * price of that; accepted, review of X1, L4).
 */
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import type { SweepstakesRow } from '../../db/queries/catalog.js';
import { ruleSettings, waitlistSubscribers } from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import { ctDate, ctIsoWithOffset } from '../../lib/time.js';
import { ELIGIBLE_STATES } from '../eligibility/index.js';
import { parseEntrySettings } from '../entries/settings.js';
import { csvText } from '../export/nsc.js';
import { FIRST_NAME_CONTEXT } from './index.js';

export const WAITLIST_EXPORT_COLUMNS = [
  'Email',
  'First Name',
  'state',
  'eligible_state',
  'age_21_confirmed',
  'email_consent',
  'waitlist_joined_at',
  'early_bird_window',
  // The spec's first_touch (p. 20): the ad source tags of the person's first visit (X1.6).
  'first_touch_source',
  'first_touch_medium',
  'first_touch_campaign',
  'first_touch_content',
] as const;

/** A yes/no column: `true`, `false`, or blank when the sign-up didn't say (older sign-ups). */
const flag = (value: boolean | null): string => (value === null ? '' : String(value));

/**
 * The file, its row count and the rows left out because they can't be read (a damaged value
 * or a retired key: logged as a count, never the reason it would need a person's data).
 *
 * `early_bird_window` = the first sign-up counts for the drawing's email period: inside
 * [start, end) of our server time, or before the end when the drawing's
 * `eb_pre_window_signups_qualify` setting is on (as the engine reads it). It is NOT Early Bird
 * status, which also needs a membership, a confirmed email and staying on the list.
 */
export async function waitlistExport(
  deps: { db: Db; fieldKeys: FieldKey[] },
  drawing: Pick<SweepstakesRow, 'id' | 'emailPeriodStartAt' | 'emailPeriodEndAt'>,
  now: Date,
): Promise<{ fileName: string; csv: string; rows: number; unreadable: number }> {
  const cipher = new FieldCipher(deps.fieldKeys);
  const settingRows = await deps.db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, drawing.id));
  const preWindowCounts = parseEntrySettings(settingRows).eb_pre_window_signups_qualify;
  const subscribers = await deps.db
    .select({
      emailEnc: waitlistSubscribers.emailEnc,
      firstNameEnc: waitlistSubscribers.firstNameEnc,
      state: waitlistSubscribers.state,
      ageConfirmedAt: waitlistSubscribers.ageConfirmedAt,
      consentAt: waitlistSubscribers.consentAt,
      firstSubscribedAt: waitlistSubscribers.firstSubscribedAt,
      firstTouchSource: waitlistSubscribers.firstTouchSource,
      firstTouchMedium: waitlistSubscribers.firstTouchMedium,
      firstTouchCampaign: waitlistSubscribers.firstTouchCampaign,
      firstTouchContent: waitlistSubscribers.firstTouchContent,
    })
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.status, 'subscribed'))
    .orderBy(asc(waitlistSubscribers.firstSubscribedAt), asc(waitlistSubscribers.id));

  const read = (value: string | null, context: string): string | null => {
    if (!value) return null;
    try {
      return cipher.decrypt(value, context);
    } catch {
      return null;
    }
  };
  const start = drawing.emailPeriodStartAt.getTime();
  const end = drawing.emailPeriodEndAt.getTime();
  let unreadable = 0;
  const rows: string[][] = [];
  for (const s of subscribers) {
    const email = read(s.emailEnc, 'waitlist_subscribers.email');
    if (!email) {
      unreadable++;
      continue;
    }
    const joined = s.firstSubscribedAt.getTime();
    rows.push([
      email,
      read(s.firstNameEnc, FIRST_NAME_CONTEXT) ?? '',
      s.state ?? '',
      flag(s.state ? ELIGIBLE_STATES.has(s.state) : null),
      flag(s.ageConfirmedAt ? true : null),
      flag(s.consentAt ? true : null),
      ctIsoWithOffset(s.firstSubscribedAt),
      flag((preWindowCounts || joined >= start) && joined < end),
      s.firstTouchSource ?? '',
      s.firstTouchMedium ?? '',
      s.firstTouchCampaign ?? '',
      s.firstTouchContent ?? '',
    ]);
  }
  if (unreadable) log.warn('Waitlist export: rows left out (unreadable)', { unreadable });
  return {
    fileName: `voyage-waitlist-${ctDate(now)}.csv`,
    csv: csvText(WAITLIST_EXPORT_COLUMNS, rows),
    rows: rows.length,
    unreadable,
  };
}
