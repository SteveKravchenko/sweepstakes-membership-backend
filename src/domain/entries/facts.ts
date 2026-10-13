/**
 * Loads the billing facts of one member for the entry engine (03 §2, D46): memberships with
 * their end facts, charges, refunds and chargebacks, straight from the `payments` rows the
 * checkout and the renewal scheduler write. Waitlist facts and corrections come with the
 * ledger (M2.2).
 */
import { eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { memberships, payments } from '../../db/schema.js';
import type { EntryCharge, EntryChargeback, EntryMembership, EntryRefund } from './engine.js';

export interface BillingFacts {
  memberships: EntryMembership[];
  charges: EntryCharge[];
  refunds: EntryRefund[];
  chargebacks: EntryChargeback[];
}

const LIVE = new Set(['active', 'past_due', 'pending_review']);

export async function loadBillingFacts(db: Db, memberId: string): Promise<BillingFacts> {
  const ms = await db.select().from(memberships).where(eq(memberships.memberId, memberId));
  const ids = ms.map((m) => m.id);
  const rows = ids.length
    ? await db.select().from(payments).where(inArray(payments.membershipId, ids))
    : [];

  return {
    memberships: ms.map((m) => {
      const renewingMonthly =
        LIVE.has(m.status) &&
        m.billingOwner === 'backend' &&
        !m.cancelAtPeriodEnd &&
        m.nextBillingDate !== null &&
        (m.pendingBillingPeriod ?? m.billingPeriod) === 'monthly';
      // Renewal off: the paid time's end is the scheduled end, until it happens.
      const scheduledEndAt = m.cancelAtPeriodEnd
        ? (m.currentPeriodEndAt ?? null)
        : m.endReason === 'renewal_off'
          ? m.endedAt
          : null;
      return {
        id: m.id,
        endedAt: m.endedAt,
        endKnownAt: m.endKnownAt,
        scheduledEndAt,
        scheduledEndSetAt: m.cancelRequestedAt,
        nextCharge: renewingMonthly
          ? { dueDate: m.nextBillingDate!, tierCode: m.pendingTierCode ?? m.tierCode }
          : null,
      };
    }),
    charges: rows
      .filter((p) => p.kind === 'initial' || p.kind === 'recurring' || p.kind === 'recovery')
      .filter((p) => p.tierCode && p.billingPeriod && p.periodStartAt && p.periodEndAt)
      .map((p) => ({
        id: p.id,
        membershipId: p.membershipId,
        kind: p.kind as EntryCharge['kind'],
        tierCode: p.tierCode!,
        billingPeriod: p.billingPeriod!,
        amountCents: p.amountCents,
        periodStartAt: p.periodStartAt!,
        periodEndAt: p.periodEndAt!,
        approvedAt: p.approvedAt,
        voidedAt: p.voidedAt,
      })),
    refunds: rows
      .filter((p) => p.kind === 'refund' && p.refersToPaymentId)
      .map((p) => ({
        id: p.id,
        chargeId: p.refersToPaymentId!,
        amountCents: p.amountCents,
        at: p.submittedAt,
        billingErrorAt: p.billingErrorAt,
      })),
    chargebacks: rows
      .filter((p) => p.kind === 'chargeback' && p.refersToPaymentId)
      .map((p) => ({
        id: p.id,
        chargeId: p.refersToPaymentId!,
        at: p.submittedAt,
        reversedAt: p.reversedAt,
      })),
  };
}
