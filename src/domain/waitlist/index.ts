/**
 * Waitlist and Early Bird capture (M2.6, REQ-WL-*, D23, D24, D39).
 *
 * - `joinWaitlist`: our website form (`POST /v1/waitlist`) is the official clock (REQ-WL-2). The
 *   first sign-up time never changes; history is kept as events; only these `website` events can
 *   ever create Early Bird (D23). The email is stored encrypted and as a keyed HMAC, the same HMAC
 *   the entry ledger matches members with (`emailLookupHmac`).
 * - `recordEmailToolEvents` / `importUnsubscribes`: unsubscribes and resubscribes from the email
 *   tool (webhook, or a CSV export as the fallback). They never create Early Bird.
 * - `previewSubscriberList` / `storeSubscriberList`: the client's July 1 export (D39): stored as
 *   HMACs only; anyone with VIP who is missing from it loses VIP (T41). The preview lists them
 *   before the admin confirms (E4).
 * Every change re-arms the entries of the member(s) it can affect.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { AppConfig } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import {
  entryRuns,
  exports,
  members,
  outbox,
  subscriberListEmails,
  subscriberListUploads,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { FieldCipher, lookupHmac } from '../../lib/crypto.js';
import { log, maskEmail } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { ELIGIBLE_STATES } from '../eligibility/index.js';
import { emailLookupHmac, markEntriesDirty, rearmAllEntries } from '../entries/ledger.js';
import { normalizeEmail } from '../members/contact.js';
import { parseSubscriberExport, type SubscriberRow } from './csv.js';
import { firstTouchFrom, type FirstTouch } from './first-touch.js';

export interface WaitlistDeps {
  db: Db;
  clock: Clock;
  config: Pick<AppConfig, 'FIELD_ENCRYPTION_KEYS' | 'LOOKUP_HMAC_KEY'>;
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** Re-arms the entries of the member with this email, if there is one. */
async function rearmMemberByEmail(db: Db | Tx, email: string): Promise<void> {
  const [member] = await db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.emailNormalized, normalizeEmail(email)));
  if (member) await markEntriesDirty(db, member.id);
}

export type JoinOutcome = 'subscribed' | 'resubscribed' | 'already';

/** `OT` on the form: a US territory or outside the US (X1). */
export const OTHER_REGION = 'OT';
/** What the form's state list may send: the 50 states + DC, and `OT`. */
export const WAITLIST_STATES: ReadonlySet<string> = new Set([
  ...ELIGIBLE_STATES,
  'NY',
  'FL',
  OTHER_REGION,
]);

/** The optional details of the full sign-up form (X1). `consentVersion` = the box was ticked. */
export interface WaitlistDetails {
  firstName?: string;
  state?: string;
  ageConfirmed?: boolean;
  consentVersion?: string;
  /** The ad source tags the person first arrived with (X1.6), already cleaned. */
  firstTouch?: FirstTouch | null;
}

type FirstTouchColumns = Pick<
  typeof waitlistSubscribers.$inferSelect,
  'firstTouchSource' | 'firstTouchMedium' | 'firstTouchCampaign' | 'firstTouchContent'
>;
const firstTouchOf = (row: FirstTouchColumns): FirstTouchColumns => ({
  firstTouchSource: row.firstTouchSource,
  firstTouchMedium: row.firstTouchMedium,
  firstTouchCampaign: row.firstTouchCampaign,
  firstTouchContent: row.firstTouchContent,
});
const hasFirstTouch = (row: FirstTouchColumns): boolean =>
  Object.values(firstTouchOf(row)).some((v) => v !== null);

/** Context of the encrypted first name (FieldCipher binds it to this column). */
export const FIRST_NAME_CONTEXT = 'waitlist_subscribers.first_name';

/**
 * A sign-up from our website form. Idempotent per email: a second sign-up while subscribed
 * changes nothing at all (the first time stays the official one, and nobody can add or change
 * a name, state or consent on someone else's record by typing their email: review of X1, M1).
 * The form's details are stored only with a sign-up or a resubscribe, so each one has its
 * dated event (page, IP hash, browser) behind it. A resubscribe is a new opt-in: the boxes are
 * what was ticked THIS time (an email-only rejoin clears an older consent); a name and state
 * already there stay, a missing one is filled in; so do the ad source tags (kept as a set, never
 * mixed from two visits). Queues the email-tool contact and the notice.
 */
export async function joinWaitlist(
  deps: WaitlistDeps,
  input: {
    email: string;
    sourcePage: string | null;
    ip: string;
    userAgent: string | null;
    details?: WaitlistDetails;
  },
): Promise<JoinOutcome> {
  const email = normalizeEmail(input.email);
  const hmac = emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, email);
  const now = deps.clock.now();
  const cipher = new FieldCipher(deps.config.FIELD_ENCRYPTION_KEYS);
  const event = {
    source: 'website' as const,
    occurredAt: now,
    sourcePage: input.sourcePage,
    ipHash: lookupHmac(deps.config.LOOKUP_HMAC_KEY, 'ip', input.ip),
    userAgent: input.userAgent?.slice(0, 300) ?? null,
  };
  const d = input.details ?? {};
  // Cleaned again here (cleaning twice changes nothing), so no caller can make a sign-up fail on
  // the database's tag check (review of X1.6, L3).
  const touch = firstTouchFrom(d.firstTouch);
  const given = {
    firstNameEnc: d.firstName ? cipher.encrypt(d.firstName, FIRST_NAME_CONTEXT) : null,
    state: d.state ?? null,
    ageConfirmedAt: d.ageConfirmed ? now : null,
    consentVersion: d.consentVersion ?? null,
    consentAt: d.consentVersion ? now : null,
    firstTouchSource: touch?.source ?? null,
    firstTouchMedium: touch?.medium ?? null,
    firstTouchCampaign: touch?.campaign ?? null,
    firstTouchContent: touch?.content ?? null,
  };

  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`waitlist:${hmac}`}))`);
    const [existing] = await tx
      .select()
      .from(waitlistSubscribers)
      .where(eq(waitlistSubscribers.emailHmac, hmac));

    let subscriberId: string;
    let outcome: JoinOutcome;
    if (!existing) {
      const [row] = await tx
        .insert(waitlistSubscribers)
        .values({
          emailHmac: hmac,
          emailEnc: cipher.encrypt(email, 'waitlist_subscribers.email'),
          firstSubscribedAt: now,
          status: 'subscribed',
          ...given,
        })
        .returning({ id: waitlistSubscribers.id });
      subscriberId = row!.id;
      outcome = 'subscribed';
    } else if (existing.status === 'unsubscribed') {
      await tx
        .update(waitlistSubscribers)
        .set({
          status: 'subscribed',
          // Kept when already there, filled in when missing.
          firstNameEnc: existing.firstNameEnc ?? given.firstNameEnc,
          state: existing.state ?? given.state,
          // This opt-in's boxes only (version and time together, or neither).
          ageConfirmedAt: given.ageConfirmedAt,
          consentVersion: given.consentVersion,
          consentAt: given.consentAt,
          // The first visit's tags stay; with none on record, this visit's are the first known.
          ...(hasFirstTouch(existing) ? {} : firstTouchOf(given)),
        })
        .where(eq(waitlistSubscribers.id, existing.id));
      subscriberId = existing.id;
      outcome = 'resubscribed';
    } else {
      return 'already';
    }

    const [saved] = await tx
      .insert(waitlistEvents)
      .values({
        subscriberId,
        type: outcome === 'subscribed' ? 'subscribe' : 'resubscribe',
        ...event,
      })
      .returning({ id: waitlistEvents.id });
    await tx
      .insert(outbox)
      .values([
        {
          type: 'emailtool.add',
          payload: { subscriberId },
          dedupeKey: `emailtool.add:${saved!.id}`,
        },
        // "Elena keeps getting an email for each signup" (Kirill call, Oct 11).
        {
          type: 'email.waitlist_notice',
          payload: { subscriberId, eventId: saved!.id },
          dedupeKey: `email.waitlist_notice:${saved!.id}`,
        },
      ])
      .onConflictDoNothing();
    await rearmMemberByEmail(tx, email);
    return outcome;
  });
}

/**
 * Unsubscribes and resubscribes reported by the email tool (webhook) or found in its export.
 * Only for people on our waitlist; never a subscribe, never Early Bird. Each event is recorded
 * once (same type and time); the subscriber's status follows only the NEWEST event, so an old
 * export never undoes a later sign-up (review of D53). The engine reads the dated history.
 */
export async function recordEmailToolEvents(
  deps: WaitlistDeps,
  events: { email: string; type: 'unsubscribe' | 'resubscribe'; occurredAt: Date }[],
  source: 'emailtool_webhook' | 'csv_import',
  raw: Record<string, unknown> = {},
): Promise<{ recorded: number; unknown: number; unchanged: number }> {
  const result = { recorded: 0, unknown: 0, unchanged: 0 };
  for (const e of events) {
    const hmac = emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, e.email);
    const outcome = await deps.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`waitlist:${hmac}`}))`);
      const [subscriber] = await tx
        .select()
        .from(waitlistSubscribers)
        .where(eq(waitlistSubscribers.emailHmac, hmac));
      if (!subscriber) return 'unknown' as const;
      const history = await tx
        .select({ type: waitlistEvents.type, occurredAt: waitlistEvents.occurredAt })
        .from(waitlistEvents)
        .where(eq(waitlistEvents.subscriberId, subscriber.id));
      const same = history.some(
        (h) => h.type === e.type && h.occurredAt.getTime() === e.occurredAt.getTime(),
      );
      if (same) return 'unchanged' as const;
      const newest = history.every((h) => h.occurredAt <= e.occurredAt);
      const wanted = e.type === 'unsubscribe' ? 'unsubscribed' : 'subscribed';
      // A no-op while the status already matches and nothing newer happened.
      if (newest && subscriber.status === wanted) return 'unchanged' as const;
      if (newest) {
        await tx
          .update(waitlistSubscribers)
          .set({ status: wanted })
          .where(eq(waitlistSubscribers.id, subscriber.id));
      }
      await tx.insert(waitlistEvents).values({
        subscriberId: subscriber.id,
        type: e.type,
        occurredAt: e.occurredAt,
        source,
        raw,
      });
      await rearmMemberByEmail(tx, e.email);
      return 'recorded' as const;
    });
    result[outcome]++;
  }
  return result;
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** What an unsubscribe export would change, worked out without writing anything. */
async function analyzeUnsubscribes(deps: WaitlistDeps, csvText: string) {
  const parsed = parseSubscriberExport(csvText);
  const unsubscribed = parsed.rows.filter((r) => r.status === 'unsubscribed');
  // A date in the future (a typo, a time-zone mix-up) would sort after a real resubscribe and
  // could cost someone VIP: skipped and counted (review of D92, L2). 5 minutes of clock skew.
  const latest = deps.clock.now().getTime() + 5 * 60_000;
  const future = unsubscribed.filter(
    (r) => r.unsubscribedAt && r.unsubscribedAt.getTime() > latest,
  );
  const dated = unsubscribed.filter(
    (r) => r.unsubscribedAt && r.unsubscribedAt.getTime() <= latest,
  );
  // Only people on our waitlist matter: look them all up at once.
  const hmacs = dated.map((r) => emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, r.email));
  const known = new Set<string>();
  for (let i = 0; i < hmacs.length; i += 500) {
    const rows = await deps.db
      .select({ hmac: waitlistSubscribers.emailHmac })
      .from(waitlistSubscribers)
      .where(inArray(waitlistSubscribers.emailHmac, hmacs.slice(i, i + 500)));
    for (const r of rows) known.add(r.hmac);
  }
  const ours = dated.filter((_, i) => known.has(hmacs[i]!));
  return { parsed, unsubscribed, dated, future: future.length, ours, sha256: sha256(csvText) };
}

/**
 * The admin's check before saving an unsubscribe export (REQ-ADMIN-5): its counts and the file's
 * fingerprint; nothing is written. Saving then needs the same file (the fingerprint must match).
 */
export async function previewUnsubscribes(
  deps: WaitlistDeps,
  csvText: string,
): Promise<{
  rows: number;
  skipped: number;
  unsubscribedWithDate: number;
  undated: number;
  future: number;
  onOurWaitlist: number;
  sha256: string;
}> {
  const a = await analyzeUnsubscribes(deps, csvText);
  return {
    rows: a.parsed.rows.length,
    skipped: a.parsed.skipped,
    unsubscribedWithDate: a.dated.length,
    undated: a.unsubscribed.length - a.dated.length - a.future,
    future: a.future,
    onOurWaitlist: a.ours.length,
    sha256: a.sha256,
  };
}

/**
 * The fallback when the tool can't call our webhook: the admin uploads its export and its DATED
 * unsubscribes are recorded. An unsubscribe without a date is only counted: stamping it "now"
 * could make an old unsubscribe look recent and cost someone VIP (review of D53); the July 1
 * list catches people who are really gone. A date in the future is skipped too. Never creates
 * Early Bird. With `expectedSha256` (the admin page), only the file just previewed is accepted;
 * `beforeWrite` runs once the file is accepted and before anything is recorded (the admin
 * page's audit row, so a run stopped half-way is still on record; a re-run is harmless).
 */
export async function importUnsubscribes(
  deps: WaitlistDeps,
  csvText: string,
  actor: string,
  expectedSha256?: string,
  beforeWrite?: (plan: {
    rows: number;
    onOurWaitlist: number;
    undated: number;
    future: number;
  }) => Promise<void>,
): Promise<{
  rows: number;
  skipped: number;
  undated: number;
  future: number;
  recorded: number;
  unknown: number;
  unchanged: number;
}> {
  const a = await analyzeUnsubscribes(deps, csvText);
  if (expectedSha256 !== undefined && a.sha256 !== expectedSha256) {
    throw new SubscriberListError(
      'This is not the file you just checked. Check it again before saving.',
    );
  }
  const undated = a.unsubscribed.length - a.dated.length - a.future;
  await beforeWrite?.({
    rows: a.parsed.rows.length,
    onOurWaitlist: a.ours.length,
    undated,
    future: a.future,
  });
  const counts = await recordEmailToolEvents(
    deps,
    a.ours.map((r) => ({
      email: r.email,
      type: 'unsubscribe' as const,
      occurredAt: r.unsubscribedAt!,
    })),
    'csv_import',
    { importSha256: a.sha256, actor },
  );
  return {
    rows: a.parsed.rows.length,
    skipped: a.parsed.skipped,
    undated,
    future: a.future,
    ...counts,
    unknown: counts.unknown + (a.dated.length - a.ours.length),
  };
}

// ---------------------------------------------------------------------------
// The July 1 subscriber-list upload (D39, T41)
// ---------------------------------------------------------------------------

/** E: the earlier of the period end and the sponsor's early end (as the engine). */
async function endOf(db: Db, sweepstakesId: string): Promise<Date> {
  const [s] = await db.select().from(sweepstakes).where(eq(sweepstakes.id, sweepstakesId));
  if (!s) throw new Error('Unknown sweepstakes');
  return s.effectiveEndAt && s.effectiveEndAt < s.periodEndAt ? s.effectiveEndAt : s.periodEndAt;
}

/**
 * Rows stored for the engine: subscribed ones, and unsubscribed ones WITH a date (the engine
 * decides with the date: before E = not on the list). Undated unsubscribes and other statuses
 * can't count as "still subscribed" and are left out (= not on the list).
 */
const storable = (r: SubscriberRow) =>
  r.status === 'subscribed' || (r.status === 'unsubscribed' && r.unsubscribedAt !== null);

/** The engine's rule (D39, T41): on the list at E = a stored row, not unsubscribed before E. */
const onListAtEnd = (r: SubscriberRow, end: Date) =>
  storable(r) && !(r.unsubscribedAt && r.unsubscribedAt < end);

export interface SubscriberListPreview {
  sha256: string;
  rows: number;
  skipped: number;
  /** On the list at the end of the sweepstakes (what VIP needs). */
  onList: number;
  unsubscribedBeforeEnd: number;
  unsubscribedWithoutDate: number;
  /** Statuses other than subscribed/unsubscribed (pending, archived, never subscribed…). */
  otherStatus: number;
  unreadableDates: number;
  /** Website sign-ups not yet sent to the email tool: they can't be on this export (E4). */
  pendingToolAdds: number;
  /** Members whose VIP is pending or kept but who aren't on the list at E: they'd lose VIP. */
  vipMissing: { memberId: string; email: string }[];
}

/** What the upload would do, for the admin to confirm (E4). Masked emails only. */
export async function previewSubscriberList(
  deps: WaitlistDeps,
  sweepstakesId: string,
  csvText: string,
): Promise<SubscriberListPreview> {
  const parsed = parseSubscriberExport(csvText);
  const end = await endOf(deps.db, sweepstakesId);
  const listed = new Set(
    parsed.rows
      .filter((r) => onListAtEnd(r, end))
      .map((r) => emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, r.email)),
  );

  // The latest run of each member who has VIP so far.
  const vip = await deps.db
    .selectDistinctOn([entryRuns.memberId], {
      memberId: entryRuns.memberId,
      vipState: entryRuns.vipState,
      email: members.emailNormalized,
    })
    .from(entryRuns)
    .innerJoin(members, eq(members.id, entryRuns.memberId))
    .where(eq(entryRuns.sweepstakesId, sweepstakesId))
    .orderBy(entryRuns.memberId, desc(entryRuns.computedAt), desc(entryRuns.createdAt));
  const vipMissing = vip
    .filter((m) => m.vipState === 'pending' || m.vipState === 'kept')
    .filter((m) => !listed.has(emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, m.email)))
    .map((m) => ({ memberId: m.memberId, email: maskEmail(m.email) }));
  const [pending] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(outbox)
    .where(and(eq(outbox.type, 'emailtool.add'), isNull(outbox.doneAt)));

  const rows = parsed.rows;
  return {
    sha256: sha256(csvText),
    rows: rows.length,
    skipped: parsed.skipped,
    onList: listed.size,
    unsubscribedBeforeEnd: rows.filter((r) => r.unsubscribedAt && r.unsubscribedAt < end).length,
    unsubscribedWithoutDate: rows.filter((r) => r.status === 'unsubscribed' && !r.unsubscribedAt)
      .length,
    otherStatus: rows.filter((r) => r.status === 'other').length,
    unreadableDates: parsed.unreadableDates,
    pendingToolAdds: pending?.n ?? 0,
    vipMissing,
  };
}

export class SubscriberListError extends Error {
  override name = 'SubscriberListError';
}

/**
 * Stores the confirmed July 1 upload: the file's hash and the HMACs of the emails on it (never
 * the addresses), then re-arms everyone's entries (the upload changes VIP and makes runs final).
 * Refused before the sweepstakes ends, after the NSC file was made, and if the file isn't the
 * one the admin previewed (review of D53). An upload is never changed; a newer one replaces it.
 */
export async function storeSubscriberList(
  deps: WaitlistDeps,
  input: { sweepstakesId: string; csvText: string; uploadedBy: string; previewSha256: string },
): Promise<{ uploadId: string; stored: number; rearmed: number }> {
  if (sha256(input.csvText) !== input.previewSha256) {
    throw new SubscriberListError('This is not the file that was previewed');
  }
  const now = deps.clock.now();
  if (now < (await endOf(deps.db, input.sweepstakesId))) {
    throw new SubscriberListError('Too early: upload the list after June 30 (the end)');
  }
  const [frozen] = await deps.db
    .select({ id: exports.id })
    .from(exports)
    .where(eq(exports.sweepstakesId, input.sweepstakesId))
    .limit(1);
  if (frozen) throw new SubscriberListError('The NSC file was already made for this sweepstakes');

  const kept = parseSubscriberExport(input.csvText).rows.filter(storable);
  const uploadId = await deps.db.transaction(async (tx) => {
    const [upload] = await tx
      .insert(subscriberListUploads)
      .values({
        sweepstakesId: input.sweepstakesId,
        fileSha256: input.previewSha256,
        rowCount: kept.length,
        uploadedAt: now,
        uploadedBy: input.uploadedBy,
      })
      .returning({ id: subscriberListUploads.id });
    for (let i = 0; i < kept.length; i += 1000) {
      await tx.insert(subscriberListEmails).values(
        kept.slice(i, i + 1000).map((r) => ({
          uploadId: upload!.id,
          emailHmac: emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, r.email),
          unsubscribedAt: r.unsubscribedAt,
        })),
      );
    }
    return upload!.id;
  });
  const rearmed = await rearmAllEntries(deps.db);
  log.info('Subscriber list stored', { uploadId, stored: kept.length, rearmed });
  return { uploadId, stored: kept.length, rearmed };
}

/** For the admin page and tests: a waitlist record's status and events (no email). */
export async function waitlistRecord(deps: WaitlistDeps, email: string) {
  const hmac = emailLookupHmac(deps.config.LOOKUP_HMAC_KEY, email);
  const [subscriber] = await deps.db
    .select()
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.emailHmac, hmac));
  if (!subscriber) return null;
  const events = await deps.db
    .select()
    .from(waitlistEvents)
    .where(eq(waitlistEvents.subscriberId, subscriber.id))
    .orderBy(waitlistEvents.occurredAt);
  return { subscriber, events };
}
