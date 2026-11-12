/**
 * What the admin page changes (M4.2, REQ-ADMIN-1…8). Every action writes an admin audit row
 * (actor `admin:<id>`, before/after without personal data) besides the history the billing code
 * keeps itself (membership_changes). Entries are never edited by hand (D39): the actions change
 * facts (a refund's billing-error mark, a chargeback, a disqualification, a setting) and the
 * engine recomputes. Changes that touch every member's result (settings, tiers' entries, drawing
 * dates) queue every member at once, so an NSC export can't freeze results made before them.
 */
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import {
  adminAuditLog,
  contentConfig,
  members,
  memberships,
  payments,
  ruleSettings,
  sweepstakes,
  tiers,
  DISQUALIFY_CODES,
  exports,
  reconciliationRuns,
} from '../../db/schema.js';
import { ApiError } from '../../lib/errors.js';
import { ctDate, ctToInstant, isValidDate, type Clock } from '../../lib/time.js';
import {
  markRefundBillingError,
  recordChargeback,
  recordVoid,
  turnRenewalOff,
} from '../billing/lifecycle.js';
import { rearmAllEntries, recomputeMember } from '../entries/ledger.js';
import { entrySettingsSchema } from '../entries/settings.js';
import {
  DEFAULT_SALES_AFTER_CLOSE,
  SALES_AFTER_CLOSE_KEY,
  salesAfterCloseSchema,
} from '../sweepstakes/sales.js';
import { SWEEPSTAKES_LOCK } from '../sweepstakes/manage.js';

export interface ActionDeps {
  db: Db;
  clock: Clock;
}

export class AdminActionError extends Error {
  override name = 'AdminActionError';
}

function requireId(id: string, what: string): string {
  if (!z.uuid().safeParse(id).success) throw new AdminActionError(`${what} not found`);
  return id;
}

/** Nothing about a drawing changes once its NSC file exists (the file is what NSC drew from). */
async function assertNotExported(db: Db, sweepstakesId: string): Promise<void> {
  const [made] = await db
    .select({ id: exports.id })
    .from(exports)
    .where(eq(exports.sweepstakesId, sweepstakesId))
    .limit(1);
  if (made)
    throw new AdminActionError('The NSC file of this drawing is made: it can no longer change');
}

async function audit(
  db: Db,
  actor: string,
  action: string,
  target: { type: string; id: string },
  before: unknown,
  after: unknown,
): Promise<void> {
  await db.insert(adminAuditLog).values({
    actor,
    action,
    targetType: target.type,
    targetId: target.id,
    before: before ?? null,
    after: after ?? null,
  });
}

/** The page shows a member's personal details only after this row is written. */
export async function auditReveal(db: Db, actor: string, memberId: string): Promise<void> {
  await audit(db, actor, 'member.reveal', { type: 'member', id: memberId }, null, null);
}

// ---------------------------------------------------------------------------
// Members and payments
// ---------------------------------------------------------------------------

/** "Cancel" from a contact-form request (REQ-SUB-10): renewal off, access until the paid end. */
export async function adminRenewalOff(
  deps: ActionDeps,
  actor: string,
  membershipId: string,
): Promise<void> {
  const [m] = await deps.db
    .select()
    .from(memberships)
    .where(eq(memberships.id, requireId(membershipId, 'Membership')));
  if (!m) throw new AdminActionError('Membership not found');
  if (!['active', 'past_due'].includes(m.status) || m.billingOwner !== 'backend') {
    throw new AdminActionError('Renewal can only be turned off on an active membership we bill');
  }
  if (m.cancelAtPeriodEnd) throw new AdminActionError('Renewal is already off');
  await turnRenewalOff(deps, membershipId, actor);
  await audit(
    deps.db,
    actor,
    'membership.renewal_off',
    { type: 'membership', id: membershipId },
    { cancelAtPeriodEnd: false },
    { cancelAtPeriodEnd: true, memberId: m.memberId },
  );
}

/**
 * "Recalculate entries" on a member (REQ-ADMIN-2): works their entries out again now instead of
 * waiting for the hourly job. Never an edit: the same calculation from payments and the rules; a
 * drawing whose NSC file exists stays as it was sent (frozen). Returns what happened per drawing.
 */
export async function adminRecalculateEntries(
  deps: ActionDeps & { lookupKey: Buffer },
  actor: string,
  memberId: string,
): Promise<{ written: number; unchanged: number; frozen: number }> {
  const [m] = await deps.db
    .select({ id: members.id })
    .from(members)
    .where(eq(members.id, requireId(memberId, 'Member')));
  if (!m) throw new AdminActionError('Member not found');
  const outcomes = await recomputeMember(deps, m.id);
  const count = (o: string) => outcomes.filter((x) => x === o).length;
  const result = {
    written: count('written'),
    unchanged: count('unchanged'),
    frozen: count('frozen'),
  };
  await audit(deps.db, actor, 'entries.recalculate', { type: 'member', id: m.id }, null, result);
  return result;
}

/**
 * Settings → Sales between drawings (Q12): whether memberships can still be bought after a
 * drawing ends (they earn entries only once the next drawing is added). Audited.
 */
export async function adminUpdateSalesAfterClose(
  deps: ActionDeps,
  actor: string,
  input: { enabled: string },
): Promise<{ enabled: boolean }> {
  if (input.enabled !== 'on' && input.enabled !== 'off') {
    throw new AdminActionError('Choose on or off');
  }
  const value = salesAfterCloseSchema.parse({ enabled: input.enabled === 'on' });
  const [before] = await deps.db
    .select()
    .from(contentConfig)
    .where(eq(contentConfig.key, SALES_AFTER_CLOSE_KEY));
  await deps.db
    .insert(contentConfig)
    .values({ key: SALES_AFTER_CLOSE_KEY, value })
    .onConflictDoUpdate({ target: contentConfig.key, set: { value } });
  await audit(
    deps.db,
    actor,
    'sales.after_close',
    { type: 'setting', id: SALES_AFTER_CLOSE_KEY },
    before?.value ?? { enabled: DEFAULT_SALES_AFTER_CLOSE, default: true },
    value,
  );
  return value;
}

/** A refund done in Authorize.Net was our billing error: its payment's entries come back (A12). */
export async function adminMarkBillingError(
  deps: ActionDeps,
  actor: string,
  refundPaymentId: string,
  reason: string,
): Promise<void> {
  const text = reason.trim();
  if (!text || text.length > 500)
    throw new AdminActionError('A reason of 1–500 characters is needed');
  requireId(refundPaymentId, 'Refund');
  try {
    await markRefundBillingError(deps, refundPaymentId, { by: actor, reason: text });
  } catch (error) {
    if (error instanceof ApiError) throw new AdminActionError(error.message);
    throw error;
  }
  await audit(
    deps.db,
    actor,
    'payment.billing_error',
    { type: 'payment', id: refundPaymentId },
    null,
    { reasonLength: text.length }, // free text can hold personal details: stored on the payment only
  );
}

/** A chargeback seen in the bank's notice or the merchant account, recorded by hand. */
export async function adminRecordChargeback(
  deps: ActionDeps,
  actor: string,
  paymentId: string,
): Promise<void> {
  const [p] = await deps.db
    .select()
    .from(payments)
    .where(eq(payments.id, requireId(paymentId, 'Payment')));
  if (
    !p?.anetTransactionId ||
    !['initial', 'recurring', 'recovery'].includes(p.kind) ||
    !['captured', 'settled'].includes(p.status) ||
    p.voidedAt
  ) {
    throw new AdminActionError('Only a captured charge can have a chargeback');
  }
  const [already] = await deps.db
    .select({ id: payments.id })
    .from(payments)
    .where(and(eq(payments.kind, 'chargeback'), eq(payments.refersToPaymentId, p.id)))
    .limit(1);
  if (already) throw new AdminActionError('A chargeback is already recorded for this charge');
  let chargebackId: string;
  try {
    chargebackId = await recordChargeback(deps, {
      chargeTransId: p.anetTransactionId,
      at: deps.clock.now(),
      actor,
    });
  } catch (error) {
    if (error instanceof ApiError) throw new AdminActionError(error.message);
    throw error;
  }
  await audit(deps.db, actor, 'payment.chargeback', { type: 'payment', id: paymentId }, null, {
    chargebackPaymentId: chargebackId,
  });
}

/**
 * A charge the payment check reported with a settlement error, confirmed in the merchant account
 * as not settled (T38): the same consequences as a void (the payment's entries go; a first
 * payment ends the membership; a renewal becomes a missed payment).
 */
export async function adminConfirmNotSettled(
  deps: ActionDeps,
  actor: string,
  transId: string,
): Promise<void> {
  if (!/^\d{1,20}$/.test(transId)) throw new AdminActionError('Not a transaction id');
  // Only a charge the payment check reported with a settlement error, still counted as paid.
  const [reported] = await deps.db
    .select({ id: reconciliationRuns.id })
    .from(reconciliationRuns)
    .where(
      sql`${reconciliationRuns.findings} @> ${JSON.stringify([{ kind: 'settlement_error', transId }])}::jsonb`,
    )
    .limit(1);
  const [p] = await deps.db
    .select({ status: payments.status })
    .from(payments)
    .where(eq(payments.anetTransactionId, transId));
  if (!reported || !p || !['captured', 'settled'].includes(p.status)) {
    throw new AdminActionError('Only a paid charge the payment check reported can be confirmed');
  }
  const result = await recordVoid(deps, { transId, at: deps.clock.now(), as: 'error' });
  await audit(deps.db, actor, 'payment.not_settled', { type: 'transaction', id: transId }, null, {
    outcome: result.outcome,
    paymentId: result.paymentId,
  });
}

/** Disqualification with a reason code (REQ-ADMIN-4, REQ-ELIG-7); optionally renewal off too. */
export async function adminDisqualify(
  deps: ActionDeps,
  actor: string,
  input: { memberId: string; code: string; note: string; renewalOff: boolean },
): Promise<void> {
  const code = z.enum(DISQUALIFY_CODES).safeParse(input.code);
  if (!code.success) throw new AdminActionError('Choose a reason');
  const note = input.note.trim();
  if (note.length > 500) throw new AdminActionError('The note is too long (500 characters)');
  const now = deps.clock.now();
  const [row] = await deps.db
    .update(members)
    .set({
      eligibilityStatus: 'disqualified',
      disqualifiedCode: code.data,
      disqualifiedNote: note || null,
      disqualifiedAt: now,
    })
    .where(
      and(
        eq(members.id, requireId(input.memberId, 'Member')),
        eq(members.eligibilityStatus, 'eligible'),
      ),
    )
    .returning({ id: members.id });
  if (!row) throw new AdminActionError('Member not found or already disqualified');
  await audit(
    deps.db,
    actor,
    'member.disqualify',
    { type: 'member', id: input.memberId },
    { eligibility: 'eligible' },
    { eligibility: 'disqualified', code: code.data, noteLength: note.length },
  );
  if (input.renewalOff) {
    const live = await deps.db
      .select({ id: memberships.id })
      .from(memberships)
      .where(
        and(
          eq(memberships.memberId, input.memberId),
          sql`${memberships.status} in ('active','past_due')`,
          eq(memberships.billingOwner, 'backend'),
          eq(memberships.cancelAtPeriodEnd, false),
        ),
      );
    // A payment held for review is approved or refused at Authorize.Net; nothing to turn off yet.
    for (const m of live) await adminRenewalOff(deps, actor, m.id);
  }
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const text = (max: number) => z.string().trim().max(max);
/** https, or a path on the site ("/official-rules"), as the dashboard accepts. */
const link = z
  .string()
  .trim()
  .max(500)
  .refine((v) => {
    if (!v) return true;
    if (/^\/(?!\/)[^\s\\]*$/.test(v)) return true;
    try {
      return new URL(v).protocol === 'https:';
    } catch {
      return false;
    }
  }, 'must start with https:// or /');

/** The dashboard cards Elena edits (REQ-DASH-3, D69). */
export const CONTENT_SCHEMAS = {
  prize: z.strictObject({ headline: text(120), text: text(600), trip_url: link }),
  partner: z.strictObject({ name: text(100), impact_report_url: link }),
  impact_formula: z.strictObject({
    unit: text(60),
    cents_per_unit: z.coerce.number().int().min(0).max(100_000_000),
  }),
} as const;
export type ContentKey = keyof typeof CONTENT_SCHEMAS;

export async function adminUpdateContent(
  deps: ActionDeps,
  actor: string,
  key: string,
  values: Record<string, unknown>,
): Promise<void> {
  if (!Object.hasOwn(CONTENT_SCHEMAS, key)) throw new AdminActionError('Unknown card');
  const parsed = CONTENT_SCHEMAS[key as ContentKey].safeParse(values);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AdminActionError(
      `${String(issue?.path[0] ?? key)} ${issue?.message ?? 'is invalid'}`,
    );
  }
  const [before] = await deps.db.select().from(contentConfig).where(eq(contentConfig.key, key));
  await deps.db
    .insert(contentConfig)
    .values({ key, value: parsed.data })
    .onConflictDoUpdate({ target: contentConfig.key, set: { value: parsed.data } });
  await audit(
    deps.db,
    actor,
    'content.update',
    { type: 'content', id: key },
    before?.value,
    parsed.data,
  );
}

/**
 * New prices for one tier, for new purchases and plan changes. Existing members keep the price
 * they joined at (renewals.ts); the Official Rules' prices win (CLAUDE.md), so the page warns.
 */
export async function adminUpdatePrices(
  deps: ActionDeps,
  actor: string,
  input: { code: string; monthlyCents: number; annualCents: number },
): Promise<void> {
  const cents = z.number().int().min(100).max(1_000_000);
  if (!cents.safeParse(input.monthlyCents).success || !cents.safeParse(input.annualCents).success) {
    throw new AdminActionError('Prices must be between $1.00 and $10,000.00');
  }
  const [before] = await deps.db.select().from(tiers).where(eq(tiers.code, input.code));
  if (!before) throw new AdminActionError('Unknown tier');
  await deps.db
    .update(tiers)
    .set({ monthlyPriceCents: input.monthlyCents, annualPriceCents: input.annualCents })
    .where(eq(tiers.code, input.code));
  await audit(
    deps.db,
    actor,
    'tier.prices',
    { type: 'tier', id: input.code },
    { monthlyCents: before.monthlyPriceCents, annualCents: before.annualPriceCents },
    { monthlyCents: input.monthlyCents, annualCents: input.annualCents },
  );
}

/**
 * One rule setting of one drawing (03 §4). The whole set must still pass the strict schema the
 * billing run uses; then every member is queued for a recalculation.
 */
export async function adminUpdateSetting(
  deps: ActionDeps,
  actor: string,
  input: { sweepstakesId: string; key: string; json: string },
): Promise<void> {
  if (!Object.hasOwn(entrySettingsSchema.shape, input.key)) {
    throw new AdminActionError('Unknown setting');
  }
  let value: unknown;
  try {
    value = JSON.parse(input.json);
  } catch {
    throw new AdminActionError('The value must be JSON (text in "quotes", true/false, a number)');
  }
  const rows = await deps.db
    .select({ key: ruleSettings.key, value: ruleSettings.value })
    .from(ruleSettings)
    .where(eq(ruleSettings.sweepstakesId, requireId(input.sweepstakesId, 'Drawing')));
  if (!rows.length) throw new AdminActionError('Unknown drawing');
  await assertNotExported(deps.db, input.sweepstakesId);
  const before = rows.find((r) => r.key === input.key)?.value;
  const all = { ...Object.fromEntries(rows.map((r) => [r.key, r.value])), [input.key]: value };
  const parsed = entrySettingsSchema.safeParse(all);
  if (!parsed.success) throw new AdminActionError(`${input.key}: that value isn't allowed`);
  const stored = parsed.data[input.key as keyof typeof parsed.data];
  await deps.db
    .insert(ruleSettings)
    .values({ sweepstakesId: input.sweepstakesId, key: input.key, value: stored })
    .onConflictDoUpdate({
      target: [ruleSettings.sweepstakesId, ruleSettings.key],
      set: { value: stored },
    });
  await audit(
    deps.db,
    actor,
    'setting.update',
    { type: 'rule_setting', id: `${input.sweepstakesId}:${input.key}` },
    before ?? null,
    stored,
  );
  await rearmAllEntries(deps.db);
}

/**
 * The sponsor's early end (REQ-ENT-11) and the draw date of a drawing. The early end is a CT
 * midnight inside the period and not in the past; then every member is queued.
 */
export async function adminUpdateDrawing(
  deps: ActionDeps,
  actor: string,
  input: { sweepstakesId: string; earlyEndDate: string | null; drawDate: string },
): Promise<void> {
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SWEEPSTAKES_LOCK}))`);
    const [s] = await tx
      .select()
      .from(sweepstakes)
      .where(eq(sweepstakes.id, requireId(input.sweepstakesId, 'Drawing')));
    if (!s) throw new AdminActionError('Unknown drawing');
    await assertNotExported(tx, s.id);
    let earlyEnd: Date | null = null;
    if (input.earlyEndDate) {
      if (!isValidDate(input.earlyEndDate)) throw new AdminActionError('Not a date');
      // The early end is the first day the drawing is over (00:00 CT that day).
      earlyEnd = ctToInstant(input.earlyEndDate);
    }
    const unchanged = (earlyEnd?.getTime() ?? null) === (s.effectiveEndAt?.getTime() ?? null);
    if (!unchanged) {
      // An early end that has passed is history: it can't be moved or cleared (that would reopen
      // an ended drawing).
      if (s.effectiveEndAt && s.effectiveEndAt <= now) {
        throw new AdminActionError(
          'The drawing has already ended early; that date can no longer change',
        );
      }
      if (earlyEnd && (earlyEnd <= s.periodStartAt || earlyEnd >= s.periodEndAt)) {
        throw new AdminActionError('The early end must be inside the period');
      }
      if (earlyEnd && earlyEnd < now)
        throw new AdminActionError('The early end cannot be in the past');
    }
    if (!isValidDate(input.drawDate)) throw new AdminActionError('Not a draw date');
    const end = earlyEnd ?? s.periodEndAt;
    if (input.drawDate < ctDate(end)) {
      throw new AdminActionError('The draw date must be after the end');
    }
    await tx
      .update(sweepstakes)
      .set({ effectiveEndAt: earlyEnd, drawDate: input.drawDate })
      .where(eq(sweepstakes.id, s.id));
    await tx.insert(adminAuditLog).values({
      actor,
      action: 'sweepstakes.update',
      targetType: 'sweepstakes',
      targetId: s.id,
      before: { effectiveEndAt: s.effectiveEndAt?.toISOString() ?? null, drawDate: s.drawDate },
      after: { effectiveEndAt: earlyEnd?.toISOString() ?? null, drawDate: input.drawDate },
    });
  });
  await rearmAllEntries(deps.db);
}
