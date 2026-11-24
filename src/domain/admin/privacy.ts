/**
 * Privacy requests (M4.3, REQ-SEC-6, decision 6). People email support@voyageforgood.org; the
 * admin checks the request comes from the address on file and runs it on the admin page. Every
 * request is audited (no personal data in the audit row).
 *
 * - **Copy of the data:** everything we hold about a member, as one JSON file: profile,
 *   consents (with the IP and browser recorded at checkout), memberships, payments (card brand
 *   and last 4 only), account changes, entries per drawing and their adjustments, waitlist
 *   record, emails sent, sessions. A waitlist-only person gets their sign-up record.
 * - **Deletion:** refused while a payment is still open (held for review, being charged, or a
 *   checkout in progress): it is decided at Authorize.Net first, so nothing can be captured or
 *   stored for an erased person. Then, in one transaction under the same locks the billing run
 *   and the checkout take: the membership ends now (no further charges), the member leaves the
 *   current drawing (disqualified, `privacy_request`), and their personal details are erased
 *   everywhere we hold them; queued emails to them are cancelled. Payments, entries and the
 *   membership history stay, without the name, for the retention period: an admin setting,
 *   4 years by default (decision 6, D85; Elena's attorney may change it). The nightly clean-up
 *   then removes them (`purgeErasedMembers`). The stored card at Authorize.Net (the customer
 *   profile) is deleted there by hand: its id is shown once and kept in the audit row
 *   (runbook §9).
 *
 * After the NSC file, an erased member's frozen result stays as it was sent; any later export
 * leaves them out (export/nsc.ts reads `erasedAt`).
 */
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import {
  adminAuditLog,
  authTokens,
  checkoutAttempts,
  consents,
  contentConfig,
  emailLog,
  entryAdjustments,
  entryLines,
  entryRuns,
  members,
  membershipChanges,
  memberships,
  outbox,
  payments,
  renewalAttempts,
  sessions,
  stagingMailbox,
  subscriberListEmails,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import { log } from '../../lib/log.js';
import type { Clock } from '../../lib/time.js';
import { emailLookupHmac } from '../entries/ledger.js';
import { CURRENT_WAITLIST_CONSENT_VERSION, WAITLIST_CONSENT_TEXTS } from '../waitlist/consent.js';
import { FIRST_NAME_CONTEXT } from '../waitlist/index.js';
import { formatUsPhone, normalizeEmail } from '../members/contact.js';
import { AdminActionError } from './actions.js';

export interface PrivacyDeps {
  db: Db;
  clock: Clock;
  fieldKeys: FieldKey[];
  /** LOOKUP_HMAC_KEY: finds the person's waitlist rows by email. */
  lookupKey: Buffer;
}

/** The values an erased member keeps (columns that can't be empty). Valid formats on purpose. */
export const ERASED = {
  firstName: 'Erased',
  lastName: 'Member',
  dob: '1900-01-01',
  phone: '+10000000000',
  addressLine1: 'Erased',
  city: 'Erased',
  state: 'XX',
  zip: '00000',
  text: '(erased)',
  email: (memberId: string) => `erased-${memberId}@erased.invalid`,
} as const;

/** Checkout states that are over: anything else may still charge or store a card. */
const FINISHED_CHECKOUTS = ['completed', 'declined', 'failed'];

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function reader(cipher: FieldCipher) {
  return (value: string | null, context: string) => {
    if (!value) return null;
    try {
      return cipher.decrypt(value, context);
    } catch {
      return null;
    }
  };
}

/** The age box has no version of its own: the consent's version, else today's wording. */
const currentWaitlistTexts = WAITLIST_CONSENT_TEXTS[CURRENT_WAITLIST_CONSENT_VERSION]!;

async function waitlistOf(deps: Pick<PrivacyDeps, 'db' | 'fieldKeys'>, hmac: string) {
  const [subscriber] = await deps.db
    .select()
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.emailHmac, hmac));
  if (!subscriber) return null;
  const history = await deps.db
    .select()
    .from(waitlistEvents)
    .where(eq(waitlistEvents.subscriberId, subscriber.id));
  const read = reader(new FieldCipher(deps.fieldKeys));
  const texts = subscriber.consentVersion
    ? WAITLIST_CONSENT_TEXTS[subscriber.consentVersion]
    : undefined;
  return {
    firstSignedUpAt: iso(subscriber.firstSubscribedAt),
    status: subscriber.status,
    // The sign-up form's details (X1); null when not given.
    firstName: read(subscriber.firstNameEnc, FIRST_NAME_CONTEXT),
    state: subscriber.state,
    ageConfirmed: subscriber.ageConfirmedAt
      ? { at: iso(subscriber.ageConfirmedAt), text: (texts ?? currentWaitlistTexts).age }
      : null,
    emailConsent: subscriber.consentAt
      ? { at: iso(subscriber.consentAt), version: subscriber.consentVersion, text: texts?.email }
      : null,
    // The ad source tags of their first visit (X1.6); null when none.
    adSourceTags:
      (subscriber.firstTouchSource ??
      subscriber.firstTouchMedium ??
      subscriber.firstTouchCampaign ??
      subscriber.firstTouchContent)
        ? {
            source: subscriber.firstTouchSource,
            medium: subscriber.firstTouchMedium,
            campaign: subscriber.firstTouchCampaign,
            content: subscriber.firstTouchContent,
          }
        : null,
    history: history.map((e) => ({
      at: iso(e.occurredAt),
      type: e.type,
      source: e.source,
      page: e.sourcePage,
      browser: e.userAgent,
    })),
  };
}

/** A member's data as one JSON document (REQ-SEC-6 access request). */
export async function exportMemberData(
  deps: PrivacyDeps,
  actor: string,
  memberId: string,
): Promise<{ fileName: string; json: string }> {
  const [m] = await deps.db.select().from(members).where(eq(members.id, memberId));
  if (!m) throw new AdminActionError('Member not found');
  if (m.erasedAt) throw new AdminActionError('This member’s details were erased');
  const read = reader(new FieldCipher(deps.fieldKeys));
  const ms = await deps.db.select().from(memberships).where(eq(memberships.memberId, memberId));
  const ids = ms.map((x) => x.id);
  const pays = ids.length
    ? await deps.db.select().from(payments).where(inArray(payments.membershipId, ids))
    : [];
  const changes = ids.length
    ? await deps.db
        .select()
        .from(membershipChanges)
        .where(inArray(membershipChanges.membershipId, ids))
    : [];
  const consentRows = await deps.db.select().from(consents).where(eq(consents.memberId, memberId));
  const adjustments = await deps.db
    .select()
    .from(entryAdjustments)
    .where(eq(entryAdjustments.memberId, memberId));
  const sessionRows = await deps.db.select().from(sessions).where(eq(sessions.memberId, memberId));
  const runs = await deps.db
    .selectDistinctOn([entryRuns.sweepstakesId], {
      id: entryRuns.id,
      sweepstakes: sweepstakes.code,
      status: entryRuns.status,
      total: entryRuns.total,
      vipState: entryRuns.vipState,
      computedAt: entryRuns.computedAt,
    })
    .from(entryRuns)
    .innerJoin(sweepstakes, eq(sweepstakes.id, entryRuns.sweepstakesId))
    .where(eq(entryRuns.memberId, memberId))
    .orderBy(
      entryRuns.sweepstakesId,
      sql`${entryRuns.computedAt} desc`,
      sql`${entryRuns.createdAt} desc`,
    );
  const lines = runs.length
    ? await deps.db
        .select()
        .from(entryLines)
        .where(
          inArray(
            entryLines.runId,
            runs.map((r) => r.id),
          ),
        )
    : [];
  const emails = await deps.db.select().from(emailLog).where(eq(emailLog.memberId, memberId));
  const phone = read(m.phoneEnc, 'members.phone');

  const document = {
    madeAt: deps.clock.now().toISOString(),
    about: 'The personal data Voyage for Good LLC holds about you (membership and sweepstakes).',
    profile: {
      firstName: m.firstName,
      lastName: m.lastName,
      email: m.email,
      emailConfirmedAt: iso(m.emailVerifiedAt),
      phone: phone ? formatUsPhone(phone) : null,
      dateOfBirth: read(m.dobEnc, 'members.dob'),
      address: {
        line1: m.addressLine1,
        city: m.city,
        state: m.state,
        zip: m.zip,
        country: m.country,
      },
      storedCard: m.cardLast4
        ? { brand: m.cardBrand, last4: m.cardLast4, expires: m.cardExp }
        : null,
      eligibility: m.eligibilityStatus,
      disqualification: m.disqualifiedCode
        ? { reason: m.disqualifiedCode, at: iso(m.disqualifiedAt) }
        : null,
      createdAt: iso(m.createdAt),
    },
    consents: consentRows.map((c) => ({
      kind: c.kind,
      wording: c.text,
      version: c.textVersion,
      acceptedAt: iso(c.acceptedAt),
      ipAddress: read(c.ipEnc, 'consents.ip'),
      browser: c.userAgent,
    })),
    memberships: ms.map((x) => ({
      tier: x.tierCode,
      billingPeriod: x.billingPeriod,
      status: x.status,
      priceCents: x.priceCents,
      startedAt: iso(x.startedAt),
      paidUntil: iso(x.currentPeriodEndAt),
      endedAt: iso(x.endedAt),
      endReason: x.endReason,
      renewal: x.cancelAtPeriodEnd ? 'off' : 'on',
    })),
    payments: pays.map((p) => ({
      kind: p.kind,
      status: p.status,
      amountCents: p.amountCents,
      at: iso(p.approvedAt ?? p.submittedAt),
      periodStart: iso(p.periodStartAt),
      periodEnd: iso(p.periodEndAt),
      transactionId: p.anetTransactionId,
    })),
    accountChanges: changes.map((c) => ({
      type: c.type,
      at: iso(c.effectiveAt),
      by: c.actor === 'member' ? 'you' : 'us',
    })),
    entries: runs.map((r) => ({
      drawing: r.sweepstakes,
      status: r.status,
      total: r.total,
      earlyBird: r.vipState,
      worked: iso(r.computedAt),
      lines: lines
        .filter((l) => l.runId === r.id)
        .map((l) => ({ month: l.month, source: l.source, tier: l.tierCode, entries: l.amount })),
    })),
    entryCorrections: adjustments.map((a) => ({
      amount: a.amount,
      reason: a.reason,
      at: iso(a.createdAt),
    })),
    waitlist: await waitlistOf(deps, emailLookupHmac(deps.lookupKey, m.emailNormalized)),
    emailsSent: emails.map((e) => ({
      template: e.template,
      sentAt: iso(e.sentAt),
      status: e.status,
    })),
    signIns: sessionRows.map((s) => ({
      startedAt: iso(s.createdAt),
      lastSeenAt: iso(s.lastSeenAt),
      browser: s.userAgent,
    })),
  };
  await deps.db.insert(adminAuditLog).values({
    actor,
    action: 'member.privacy_export',
    targetType: 'member',
    targetId: memberId,
  });
  const day = deps.clock.now().toISOString().slice(0, 10);
  return { fileName: `voyage-member-data-${day}.json`, json: JSON.stringify(document, null, 2) };
}

/**
 * Erases a member's personal details (REQ-SEC-6 deletion request, decision 6), in one
 * transaction. Returns the Authorize.Net customer profile id to delete by hand (null if none).
 */
export async function eraseMember(
  deps: PrivacyDeps,
  actor: string,
  memberId: string,
): Promise<{ customerProfileId: string | null }> {
  const now = deps.clock.now();
  const cipher = new FieldCipher(deps.fieldKeys);
  return deps.db.transaction(async (tx) => {
    const [m] = await tx.select().from(members).where(eq(members.id, memberId)).for('update');
    if (!m) throw new AdminActionError('Member not found');
    if (m.erasedAt) throw new AdminActionError('This member’s details were already erased');
    const ms = await tx
      .select({ id: memberships.id, status: memberships.status })
      .from(memberships)
      .where(eq(memberships.memberId, memberId));
    // The same locks as the billing run and the checkout: nothing charges while we decide.
    for (const x of ms) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`renewal:${x.id}`}))`);
    }
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`checkout:${m.emailNormalized}`}))`,
    );

    // 0. Nothing may still be open at Authorize.Net.
    const ids = ms.map((x) => x.id);
    const held = ms.some((x) => x.status === 'pending_review');
    const [openTry] = ids.length
      ? await tx
          .select({ id: renewalAttempts.id })
          .from(renewalAttempts)
          .where(
            and(
              inArray(renewalAttempts.membershipId, ids),
              inArray(renewalAttempts.state, ['charging', 'held']),
            ),
          )
          .limit(1)
      : [];
    const [openCheckout] = await tx
      .select({ id: checkoutAttempts.id })
      .from(checkoutAttempts)
      .where(
        and(
          or(
            eq(checkoutAttempts.memberId, memberId),
            eq(checkoutAttempts.emailNormalized, m.emailNormalized),
          ),
          sql`${checkoutAttempts.state} not in ${FINISHED_CHECKOUTS}`,
        ),
      )
      .limit(1);
    if (held || openTry || openCheckout) {
      throw new AdminActionError(
        'A payment of this member is still open (held for review or being processed). Approve or ' +
          'decline it in Authorize.Net, or wait a few minutes, then delete.',
      );
    }

    // 1. No further charges: the live membership ends now.
    const live = await tx
      .update(memberships)
      .set({
        status: 'terminated',
        endedAt: now,
        endKnownAt: now,
        endReason: 'deleted',
        cancelAtPeriodEnd: true,
        pastDueDate: null,
        pendingTierCode: null,
        pendingBillingPeriod: null,
        pendingChangeRequestedAt: null,
      })
      .where(
        and(
          eq(memberships.memberId, memberId),
          sql`${memberships.status} in ('active','past_due')`,
        ),
      )
      .returning({ id: memberships.id });
    for (const x of live) {
      await tx.insert(membershipChanges).values({
        membershipId: x.id,
        type: 'status',
        toValue: { status: 'terminated', endReason: 'deleted' },
        effectiveAt: now,
        actor,
        reason: 'privacy deletion request (A18)',
      });
    }

    // 2. Out of the current drawing, 3. personal details erased.
    const hmac = emailLookupHmac(deps.lookupKey, m.emailNormalized);
    const placeholder = ERASED.email(m.id);
    await tx
      .update(members)
      .set({
        email: placeholder,
        emailNormalized: placeholder,
        emailVerifiedAt: null,
        passwordHash: null,
        passwordUpdatedAt: null,
        firstName: ERASED.firstName,
        lastName: ERASED.lastName,
        dobEnc: cipher.encrypt(ERASED.dob, 'members.dob'),
        phoneEnc: cipher.encrypt(ERASED.phone, 'members.phone'),
        addressLine1: ERASED.addressLine1,
        city: ERASED.city,
        state: ERASED.state,
        zip: ERASED.zip,
        anetCustomerProfileId: null,
        anetPaymentProfileId: null,
        cardLast4: null,
        cardBrand: null,
        cardExp: null,
        eligibilityStatus: 'disqualified',
        disqualifiedCode: m.disqualifiedCode ?? 'privacy_request',
        disqualifiedNote: null,
        disqualifiedAt: m.disqualifiedAt ?? now,
        erasedAt: now,
      })
      .where(eq(members.id, memberId));
    await tx.delete(sessions).where(eq(sessions.memberId, memberId));
    await tx.delete(authTokens).where(eq(authTokens.memberId, memberId));
    const attempts = await tx
      .update(checkoutAttempts)
      .set({
        payloadEnc: null,
        emailNormalized: placeholder,
        // The masked card number, its type and the profile ids go: only the charge's facts stay.
        charge: sql`case when ${checkoutAttempts.charge} is null then null
          else ${checkoutAttempts.charge} - 'accountNumber' - 'accountType' - 'profile' end`,
      })
      .where(
        or(
          eq(checkoutAttempts.memberId, memberId),
          eq(checkoutAttempts.emailNormalized, m.emailNormalized),
        ),
      )
      .returning({ id: checkoutAttempts.id });
    await tx
      .update(consents)
      .set({ ipEnc: null, userAgent: null })
      .where(
        attempts.length
          ? or(
              eq(consents.memberId, memberId),
              inArray(
                consents.checkoutAttemptId,
                attempts.map((a) => a.id),
              ),
            )
          : eq(consents.memberId, memberId),
      );
    if (ids.length) {
      await tx
        .update(payments)
        .set({ billingErrorReason: ERASED.text })
        .where(
          and(inArray(payments.membershipId, ids), sql`${payments.billingErrorReason} is not null`),
        );
    }
    // Entry adjustments are append-only developer records (a trigger forbids changes); by rule
    // their reason never holds personal details, so they stay as they are.
    const subscribers = await tx
      .select({ id: waitlistSubscribers.id })
      .from(waitlistSubscribers)
      .where(eq(waitlistSubscribers.emailHmac, hmac));
    for (const s of subscribers) {
      await tx.delete(waitlistEvents).where(eq(waitlistEvents.subscriberId, s.id));
      await tx.delete(waitlistSubscribers).where(eq(waitlistSubscribers.id, s.id));
    }
    await tx.delete(subscriberListEmails).where(eq(subscriberListEmails.emailHmac, hmac));
    await tx.delete(stagingMailbox).where(eq(stagingMailbox.toEmail, m.email));

    // 4. Queued emails to them are cancelled (receipts, reminders, the welcome link…).
    const paymentIds = ids.length
      ? (
          await tx
            .select({ id: payments.id })
            .from(payments)
            .where(inArray(payments.membershipId, ids))
        ).map((p) => p.id)
      : [];
    const refs = [memberId, ...ids, ...paymentIds];
    const cancelled = await tx
      .update(outbox)
      .set({ doneAt: now, lastError: 'skipped:erased' })
      .where(
        and(
          isNull(outbox.doneAt),
          sql`${outbox.type} like 'email.%'`,
          sql`(${outbox.payload}->>'memberId' in ${refs}
            or ${outbox.payload}->>'membershipId' in ${refs}
            or ${outbox.payload}->>'paymentId' in ${refs})`,
        ),
      )
      .returning({ id: outbox.id });

    await tx.insert(adminAuditLog).values({
      actor,
      action: 'member.privacy_delete',
      targetType: 'member',
      targetId: memberId,
      after: {
        membershipsEnded: live.length,
        emailsCancelled: cancelled.length,
        customerProfileToDelete: m.anetCustomerProfileId,
      },
    });
    return { customerProfileId: m.anetCustomerProfileId };
  });
}

// ---------------------------------------------------------------------------
// Waitlist-only people (no membership): found by the email HMAC
// ---------------------------------------------------------------------------

export type PersonLookup =
  | { kind: 'member'; memberId: string }
  | { kind: 'subscriber'; firstSignedUpAt: string | null; status: string; events: number }
  | { kind: 'none' };

/** Who an email belongs to: a member (use the member page), a waitlist sign-up, or nobody. */
export async function findPerson(deps: PrivacyDeps, email: string): Promise<PersonLookup> {
  const normalized = normalizeEmail(email);
  const [member] = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.emailNormalized, normalized));
  if (member) return { kind: 'member', memberId: member.id };
  const record = await waitlistOf(deps, emailLookupHmac(deps.lookupKey, normalized));
  if (!record) return { kind: 'none' };
  return {
    kind: 'subscriber',
    firstSignedUpAt: record.firstSignedUpAt,
    status: record.status,
    events: record.history.length,
  };
}

async function subscriberId(deps: PrivacyDeps, email: string): Promise<string> {
  const hmac = emailLookupHmac(deps.lookupKey, normalizeEmail(email));
  const [s] = await deps.db
    .select({ id: waitlistSubscribers.id })
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.emailHmac, hmac));
  if (!s) throw new AdminActionError('No waitlist sign-up with that email');
  return s.id;
}

/** A waitlist-only person's sign-up record as JSON. */
export async function exportWaitlistData(
  deps: PrivacyDeps,
  actor: string,
  email: string,
): Promise<{ fileName: string; json: string }> {
  if ((await findPerson(deps, email)).kind === 'member') {
    throw new AdminActionError('This is a member: use the member page');
  }
  const id = await subscriberId(deps, email);
  const normalized = normalizeEmail(email);
  const document = {
    madeAt: deps.clock.now().toISOString(),
    about: 'The personal data Voyage for Good LLC holds about you (the waitlist).',
    email: normalized,
    waitlist: await waitlistOf(deps, emailLookupHmac(deps.lookupKey, normalized)),
  };
  await deps.db.insert(adminAuditLog).values({
    actor,
    action: 'waitlist.privacy_export',
    targetType: 'waitlist_subscriber',
    targetId: id,
  });
  const day = deps.clock.now().toISOString().slice(0, 10);
  return { fileName: `voyage-waitlist-data-${day}.json`, json: JSON.stringify(document, null, 2) };
}

/** Deletes a waitlist-only person's sign-up: the record, its history and the list hashes. */
export async function eraseWaitlistPerson(
  deps: PrivacyDeps,
  actor: string,
  email: string,
): Promise<void> {
  if ((await findPerson(deps, email)).kind === 'member') {
    throw new AdminActionError('This is a member: use the member page');
  }
  const id = await subscriberId(deps, email);
  const normalized = normalizeEmail(email);
  const hmac = emailLookupHmac(deps.lookupKey, normalized);
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`waitlist:${hmac}`}))`);
    await tx.delete(waitlistEvents).where(eq(waitlistEvents.subscriberId, id));
    await tx.delete(waitlistSubscribers).where(eq(waitlistSubscribers.id, id));
    await tx.delete(subscriberListEmails).where(eq(subscriberListEmails.emailHmac, hmac));
    await tx.delete(stagingMailbox).where(eq(stagingMailbox.toEmail, normalized));
    await tx.insert(adminAuditLog).values({
      actor,
      action: 'waitlist.privacy_delete',
      targetType: 'waitlist_subscriber',
      targetId: id,
    });
  });
}

/**
 * Retention for the checkout's kept payloads (D35): once an attempt is finished they are no
 * longer needed (the payment check looks back 3 days); erased 30 days after it finished.
 */
export async function purgeCheckoutPayloads(db: Db, now: Date, days = 30): Promise<number> {
  const before = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const rows = await db
    .update(checkoutAttempts)
    .set({ payloadEnc: null })
    .where(
      and(
        sql`${checkoutAttempts.payloadEnc} is not null`,
        sql`${checkoutAttempts.completedAt} is not null`,
        sql`${checkoutAttempts.completedAt} < ${before.toISOString()}::timestamptz`,
      ),
    )
    .returning({ id: checkoutAttempts.id });
  return rows.length;
}

// ---------------------------------------------------------------------------
// Retention after a deletion (decision 6, D85): an admin setting, then the clean-up
// ---------------------------------------------------------------------------

/** `content_config` key of the setting; no row = the default. */
export const RETENTION_KEY = 'privacy_retention';
export const DEFAULT_RETENTION_YEARS = 4;
/** The stored value: a whole number, no coercion (a hand-edited `true` or "1e1" is invalid). */
export const retentionSchema = z.strictObject({
  years: z.number().int().min(1).max(10),
});

/**
 * How many years an erased member's records stay. `valid: false` = a stored value the schema
 * refuses (only possible by editing the database by hand): the clean-up then does nothing.
 */
export async function retentionYears(db: Db): Promise<{ years: number; valid: boolean }> {
  const [row] = await db.select().from(contentConfig).where(eq(contentConfig.key, RETENTION_KEY));
  if (!row) return { years: DEFAULT_RETENTION_YEARS, valid: true };
  const parsed = retentionSchema.safeParse(row.value);
  return parsed.success
    ? { years: parsed.data.years, valid: true }
    : { years: DEFAULT_RETENTION_YEARS, valid: false };
}

/** Records of a deletion made before this instant are past the retention period. */
export function retentionCutoff(now: Date, years: number): Date {
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
  return cutoff;
}

/** How many erased members the next clean-up removes with this setting (shown before saving). */
export async function retentionDueCount(db: Db, now: Date, years: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(members)
    .where(
      and(
        sql`${members.erasedAt} is not null`,
        sql`${members.erasedAt} < ${retentionCutoff(now, years).toISOString()}::timestamptz`,
      ),
    );
  return row?.n ?? 0;
}

/**
 * The admin changes the setting (her attorney's advice); audited with the before and after.
 * Returns how many erased members tonight's clean-up will remove with the new value, so a
 * lower value's effect is shown while it can still be changed back (review M2).
 */
export async function adminUpdateRetention(
  deps: { db: Db; clock: Clock },
  actor: string,
  input: { years: string },
): Promise<{ years: number; dueTonight: number }> {
  const text = input.years.trim();
  const years = /^\d{1,2}$/.test(text) ? Number(text) : NaN;
  const parsed = retentionSchema.safeParse({ years });
  if (!parsed.success) throw new AdminActionError('Years kept must be a whole number from 1 to 10');
  const [before] = await deps.db
    .select()
    .from(contentConfig)
    .where(eq(contentConfig.key, RETENTION_KEY));
  await deps.db
    .insert(contentConfig)
    .values({ key: RETENTION_KEY, value: parsed.data })
    .onConflictDoUpdate({ target: contentConfig.key, set: { value: parsed.data } });
  await deps.db.insert(adminAuditLog).values({
    actor,
    action: 'privacy.retention',
    targetType: 'setting',
    targetId: RETENTION_KEY,
    before: before?.value ?? { years: DEFAULT_RETENTION_YEARS, default: true },
    after: parsed.data,
  });
  const dueTonight = await retentionDueCount(deps.db, deps.clock.now(), parsed.data.years);
  return { years: parsed.data.years, dueTonight };
}

/**
 * Nightly: members erased more than the retention period ago are removed for good, with
 * everything still kept about them (entries, payments, membership history, consents, checkout
 * and renewal attempts, the email log). One member per transaction, oldest first, at most
 * `limit` a night. Only erased members are ever touched. What stays: the admin audit log (ids,
 * no personal data), the payment checks' reports and Authorize.Net's own notifications (ids and
 * amounts). An NSC file already sent is not affected: erased members are never in a later file.
 */
export async function purgeErasedMembers(
  deps: { db: Db; clock: Clock },
  opts: { limit?: number; budgetMs?: number } = {},
): Promise<{ purged: number; failed: number; years: number; invalidSetting: boolean }> {
  const started = Date.now();
  const { years, valid } = await retentionYears(deps.db);
  if (!valid) {
    log.error('ALERT: the privacy retention setting is invalid; nothing was removed', {
      key: RETENTION_KEY,
    });
    return { purged: 0, failed: 0, years, invalidSetting: true };
  }
  const now = deps.clock.now();
  const cutoff = retentionCutoff(now, years);
  const due = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        sql`${members.erasedAt} is not null`,
        sql`${members.erasedAt} < ${cutoff.toISOString()}::timestamptz`,
      ),
    )
    .orderBy(asc(members.erasedAt), asc(members.id))
    .limit(opts.limit ?? 100);
  let purged = 0;
  let failed = 0;
  for (const { id } of due) {
    // Time-boxed: the nightly cron still needs time for the entries pass (review L3).
    if (Date.now() - started > (opts.budgetMs ?? 15_000)) break;
    try {
      if (await purgeOneErasedMember(deps.db, id, cutoff, years)) purged += 1;
    } catch (error) {
      // One member that can't be removed (a row pointing at it, a lock) must not stop the
      // others or the rest of the nightly work (review M1). Its transaction rolled back whole.
      failed += 1;
      log.error('ALERT: an erased member could not be removed after the retention period', {
        memberId: id,
        error: error instanceof Error ? error.name : 'error',
      });
    }
  }
  return { purged, failed, years, invalidSetting: false };
}

async function purgeOneErasedMember(
  db: Db,
  memberId: string,
  cutoff: Date,
  years: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Checked again under the row lock: only an erased member past the period.
    const [m] = await tx.select().from(members).where(eq(members.id, memberId)).for('update');
    if (!m?.erasedAt || m.erasedAt >= cutoff) return false;
    const ms = (
      await tx
        .select({ id: memberships.id })
        .from(memberships)
        .where(eq(memberships.memberId, memberId))
    ).map((x) => x.id);
    const pays = ms.length
      ? (
          await tx
            .select({ id: payments.id })
            .from(payments)
            .where(inArray(payments.membershipId, ms))
        ).map((x) => x.id)
      : [];
    const attempts = (
      await tx
        .select({ id: checkoutAttempts.id })
        .from(checkoutAttempts)
        .where(
          or(
            eq(checkoutAttempts.memberId, memberId),
            eq(checkoutAttempts.emailNormalized, ERASED.email(memberId)),
            ms.length ? inArray(checkoutAttempts.membershipId, ms) : sql`false`,
          ),
        )
    ).map((x) => x.id);
    const runs = (
      await tx.select({ id: entryRuns.id }).from(entryRuns).where(eq(entryRuns.memberId, memberId))
    ).map((x) => x.id);

    // Children first (no foreign key may point at a removed row).
    const count = async (p: Promise<unknown[]>) => (await p).length;
    const removed = {
      entryLines: runs.length
        ? await count(
            tx
              .delete(entryLines)
              .where(inArray(entryLines.runId, runs))
              .returning({ id: entryLines.id }),
          )
        : 0,
      entryRuns: await count(
        tx
          .delete(entryRuns)
          .where(eq(entryRuns.memberId, memberId))
          .returning({ id: entryRuns.id }),
      ),
      entryAdjustments: await count(
        tx
          .delete(entryAdjustments)
          .where(eq(entryAdjustments.memberId, memberId))
          .returning({ id: entryAdjustments.id }),
      ),
      consents: await count(
        tx
          .delete(consents)
          .where(
            attempts.length
              ? or(eq(consents.memberId, memberId), inArray(consents.checkoutAttemptId, attempts))
              : eq(consents.memberId, memberId),
          )
          .returning({ id: consents.id }),
      ),
      renewalAttempts: ms.length
        ? await count(
            tx
              .delete(renewalAttempts)
              .where(inArray(renewalAttempts.membershipId, ms))
              .returning({ id: renewalAttempts.id }),
          )
        : 0,
      checkoutAttempts: attempts.length
        ? await count(
            tx
              .delete(checkoutAttempts)
              .where(inArray(checkoutAttempts.id, attempts))
              .returning({ id: checkoutAttempts.id }),
          )
        : 0,
      payments: ms.length
        ? await count(
            tx
              .delete(payments)
              .where(inArray(payments.membershipId, ms))
              .returning({ id: payments.id }),
          )
        : 0,
      membershipChanges: ms.length
        ? await count(
            tx
              .delete(membershipChanges)
              .where(inArray(membershipChanges.membershipId, ms))
              .returning({ id: membershipChanges.id }),
          )
        : 0,
      memberships: await count(
        tx
          .delete(memberships)
          .where(eq(memberships.memberId, memberId))
          .returning({ id: memberships.id }),
      ),
      emailLog: await count(
        tx.delete(emailLog).where(eq(emailLog.memberId, memberId)).returning({ id: emailLog.id }),
      ),
    };
    // Gone at the deletion already; removed again in case one was made since.
    await tx.delete(sessions).where(eq(sessions.memberId, memberId));
    await tx.delete(authTokens).where(eq(authTokens.memberId, memberId));
    // Queue rows that name the member (ids only); the erased member's jobs were closed then.
    const refs = [memberId, ...ms, ...pays];
    await tx.delete(outbox).where(
      sql`(${outbox.payload}->>'memberId' in ${refs}
          or ${outbox.payload}->>'membershipId' in ${refs}
          or ${outbox.payload}->>'paymentId' in ${refs})`,
    );
    await tx.delete(members).where(eq(members.id, memberId));
    await tx.insert(adminAuditLog).values({
      actor: 'system:retention',
      action: 'member.retention_purge',
      targetType: 'member',
      targetId: memberId,
      after: { years, erasedOn: m.erasedAt.toISOString().slice(0, 10), removed },
    });
    return true;
  });
}
