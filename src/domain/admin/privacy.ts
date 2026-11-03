/**
 * Privacy requests (M4.3, REQ-SEC-6, decision 6). Members email support@voyageforgood.org; the
 * admin runs the request on the member's admin page. Both are audited (no personal data in the
 * audit row).
 *
 * - **Copy of the data:** everything we hold about the member, as one JSON file for the admin to
 *   send them: profile, memberships, payments (card brand and last 4 only), entries, waitlist
 *   record, emails sent, account changes.
 * - **Deletion:** the membership ends now (no further charges), the member leaves the current
 *   drawing (disqualified with the reason `privacy_request`: their result becomes ineligible), and
 *   their personal details are erased: name, email, phone, date of birth, address, password,
 *   stored-card details, sessions and links, waitlist rows, checkout payloads. Payment and entry
 *   records stay, without the name, for the retention period (4 years, to confirm with counsel,
 *   A18/Q13). The stored card at Authorize.Net (its customer profile) is deleted there by hand:
 *   the page shows its id once (runbook §9).
 *
 * After the NSC file, a deleted member's frozen result stays as it was sent; a re-export leaves
 * them out (export/nsc.ts reads `erasedAt`).
 */
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  adminAuditLog,
  authTokens,
  checkoutAttempts,
  emailLog,
  entryLines,
  entryRuns,
  members,
  membershipChanges,
  memberships,
  payments,
  sessions,
  stagingMailbox,
  subscriberListEmails,
  sweepstakes,
  waitlistEvents,
  waitlistSubscribers,
} from '../../db/schema.js';
import { FieldCipher, type FieldKey } from '../../lib/crypto.js';
import type { Clock } from '../../lib/time.js';
import { emailLookupHmac } from '../entries/ledger.js';
import { formatUsPhone } from '../members/contact.js';
import { AdminActionError } from './actions.js';

export interface PrivacyDeps {
  db: Db;
  clock: Clock;
  fieldKeys: FieldKey[];
  /** LOOKUP_HMAC_KEY: finds the member's waitlist rows by email. */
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
  email: (memberId: string) => `erased-${memberId}@erased.invalid`,
} as const;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** The member's data as one JSON document (REQ-SEC-6 access request). */
export async function exportMemberData(
  deps: PrivacyDeps,
  actor: string,
  memberId: string,
): Promise<{ fileName: string; json: string }> {
  const [m] = await deps.db.select().from(members).where(eq(members.id, memberId));
  if (!m) throw new AdminActionError('Member not found');
  if (m.erasedAt) throw new AdminActionError('This member’s details were erased');
  const cipher = new FieldCipher(deps.fieldKeys);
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
  const hmac = emailLookupHmac(deps.lookupKey, m.emailNormalized);
  const [waitlist] = await deps.db
    .select()
    .from(waitlistSubscribers)
    .where(eq(waitlistSubscribers.emailHmac, hmac));
  const waitlistHistory = waitlist
    ? await deps.db
        .select()
        .from(waitlistEvents)
        .where(eq(waitlistEvents.subscriberId, waitlist.id))
    : [];
  const emails = await deps.db.select().from(emailLog).where(eq(emailLog.memberId, memberId));

  const read = (run: () => string) => {
    try {
      return run();
    } catch {
      return null;
    }
  };
  const document = {
    madeAt: deps.clock.now().toISOString(),
    about: 'The personal data Voyage for Good LLC holds about you (membership and sweepstakes).',
    profile: {
      firstName: m.firstName,
      lastName: m.lastName,
      email: m.email,
      emailConfirmedAt: iso(m.emailVerifiedAt),
      phone: read(() => formatUsPhone(cipher.decrypt(m.phoneEnc, 'members.phone'))),
      dateOfBirth: read(() => cipher.decrypt(m.dobEnc, 'members.dob')),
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
      createdAt: iso(m.createdAt),
    },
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
    waitlist: waitlist
      ? {
          firstSignedUpAt: iso(waitlist.firstSubscribedAt),
          status: waitlist.status,
          history: waitlistHistory.map((e) => ({
            at: iso(e.occurredAt),
            source: e.source,
            type: e.type,
          })),
        }
      : null,
    emailsSent: emails.map((e) => ({
      template: e.template,
      sentAt: iso(e.sentAt),
      status: e.status,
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
 * Erases a member's personal details (REQ-SEC-6 deletion request, decision 6), in one transaction.
 * Returns the Authorize.Net customer profile id to delete by hand (null if none).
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
          sql`${memberships.status} in ('active','past_due','pending_review')`,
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
        disqualifiedNote: m.disqualifiedCode ? m.disqualifiedNote : null,
        disqualifiedAt: m.disqualifiedAt ?? now,
        erasedAt: now,
      })
      .where(eq(members.id, memberId));
    await tx.delete(sessions).where(eq(sessions.memberId, memberId));
    await tx.delete(authTokens).where(eq(authTokens.memberId, memberId));
    await tx
      .update(checkoutAttempts)
      .set({ payloadEnc: null, emailNormalized: placeholder })
      .where(
        or(
          eq(checkoutAttempts.memberId, memberId),
          eq(checkoutAttempts.emailNormalized, m.emailNormalized),
        ),
      );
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
    await tx.insert(adminAuditLog).values({
      actor,
      action: 'member.privacy_delete',
      targetType: 'member',
      targetId: memberId,
      after: {
        membershipsEnded: live.length,
        customerProfileToDelete: m.anetCustomerProfileId,
      },
    });
    return { customerProfileId: m.anetCustomerProfileId };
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
