/**
 * Database schema (04-architecture.md §4, conventions D33).
 *
 * Source of truth for tables. `pnpm db:generate` turns changes into SQL migrations in
 * supabase/migrations/. Security (RLS, grants), triggers, and reference data live in the
 * hand-written migrations next to the generated ones.
 *
 * - Everything is in the private schema `app` (not exposed by the Supabase Data API).
 * - Timestamps are timestamptz (UTC). Periods are half-open: [start_at, end_at).
 * - Money is integer cents (REQ-PLAN-3).
 * - DOB, phone, IP addresses and waitlist emails are stored encrypted (`*_enc`) by the app.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export const app = pgSchema('app');

// ---------------------------------------------------------------------------
// Allowed values (text + CHECK, D33)
// ---------------------------------------------------------------------------

export const BILLING_PERIODS = ['monthly', 'annual'] as const;
export const MEMBERSHIP_STATUSES = [
  'pending_review',
  'active',
  'past_due',
  'canceled',
  'expired',
  'terminated',
] as const;
/**
 * Who charges a membership's renewals (D46). Only `backend` memberships are charged by our
 * scheduler; `arb` = an Authorize.Net ARB subscription exists (legacy, M1 sandbox runs);
 * `review` = an ARB subscription may exist (its create answer was lost or still retrying):
 * nothing charges it until a human checks the profile and hands it over.
 */
export const BILLING_OWNERS = ['backend', 'arb', 'review'] as const;
/** `due` = on the billing date, `retry` = the automatic day-3 retry, `fix` = member's card update. */
export const RENEWAL_ATTEMPT_KINDS = ['due', 'retry', 'fix'] as const;
/**
 * charging → approved | held | declined | failed. `charging` with an expired lease = the
 * outcome is unknown: look it up by invoice number before ever charging again (D46).
 */
export const RENEWAL_ATTEMPT_STATES = [
  'charging',
  'approved',
  'held',
  'declined',
  'failed',
] as const;
/** Why a membership ended (03 §2 "Membership end"). */
export const MEMBERSHIP_END_REASONS = [
  'renewal_off',
  'not_fixed',
  'chargeback',
  'terminated',
  'deleted',
  'fraud_declined',
] as const;
/** A member may have at most one membership in these statuses (REQ-ELIG-4). */
export const LIVE_MEMBERSHIP_STATUSES = ['pending_review', 'active', 'past_due'] as const;
export const MEMBERSHIP_CHANGE_TYPES = [
  'created',
  'upgrade',
  'downgrade',
  'switch',
  'cancel',
  'resume',
  'status',
] as const;
export const PAYMENT_KINDS = ['initial', 'recurring', 'recovery', 'refund', 'chargeback'] as const;
export const PAYMENT_STATUSES = [
  'held_for_review',
  'captured',
  'settled',
  'declined',
  'voided',
  'error',
] as const;
/**
 * charging → charged | held_for_review | declined | failed → recorded → completed.
 * `charging` with an expired lease = the charge outcome is unknown: look it up by invoice
 * number before ever charging again (REQ-CHK-5/6).
 */
export const CHECKOUT_STATES = [
  'charging',
  'charged',
  'held_for_review',
  'recorded',
  'completed',
  'declined',
  'failed',
] as const;
export const BILLING_EVENT_SOURCES = ['webhook', 'api', 'reconcile', 'admin'] as const;
export const CONSENT_KINDS = [
  'terms_rules_refund',
  'age_residency',
  'recurring_auth',
  /** Between drawings only (Q12, D93): the buyer confirmed there are no entries now. */
  'no_entries_now',
] as const;
export const WAITLIST_STATUSES = ['subscribed', 'unsubscribed'] as const;
/** Every member email (M3.2, REQ-MAIL); the templates live in integrations/mail/templates.ts. */
export const EMAIL_TEMPLATES = [
  'password_set',
  'password_reset',
  'receipt',
  'payment_failed',
  'renewal_reminder',
  'cancellation',
  'card_updated',
  'plan_changed',
  'vip_confirmed',
  'waitlist_notice',
  /** To Elena + the developer: the system's new ALERTs, at most once an hour (Q20). */
  'alert_digest',
] as const;
export const WAITLIST_EVENT_TYPES = ['subscribe', 'unsubscribe', 'resubscribe'] as const;
/** Only `website` (our POST /waitlist) can create Early Bird eligibility (D23). */
export const WAITLIST_SOURCES = ['website', 'csv_import', 'emailtool_webhook', 'admin'] as const;
/** `forfeited` was dropped with the "paid months" rules (03 v2.1, D43): a total can simply be 0. */
export const ENTRY_RUN_STATUSES = ['provisional', 'final', 'ineligible'] as const;
/** Early Bird (VIP) state of a run (03 §3 step 6). */
export const VIP_STATES = ['none', 'pending', 'kept', 'lost'] as const;
export const VIP_LOST_REASONS = [
  'unsubscribed',
  'not_on_list',
  'membership_ended',
  'not_verified',
] as const;
export const ENTRY_LINE_SOURCES = [
  'monthly',
  'early_bird',
  'annual_bonus',
  'adjustment',
  'cap_adjustment',
] as const;
export const ELIGIBILITY_STATUSES = ['eligible', 'disqualified'] as const;
/** Reason codes for disqualification (REQ-ELIG-7). */
export const DISQUALIFY_CODES = [
  'duplicate_account',
  'automated_entry',
  'ineligible_state',
  'under_age',
  'employee_or_family',
  'fraud_or_tampering',
  /** The member asked us to delete their data (M4.3, decision 6): out of the drawing. */
  'privacy_request',
  'other',
] as const;
/** `login_code` is kept for old rows only; login is by password since D40. */
export const AUTH_TOKEN_PURPOSES = [
  'login_code',
  'email_verification',
  'password_set',
  'password_reset',
] as const;

// ---------------------------------------------------------------------------
// Column helpers
// ---------------------------------------------------------------------------

const id = () => uuid('id').primaryKey().defaultRandom();
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => tstz('created_at').notNull().defaultNow();
/** Kept current by the app.set_updated_at() trigger. */
const updatedAt = () => tstz('updated_at').notNull().defaultNow();

/** `column in ('a', 'b', …)` for CHECK constraints. Values are our own constants, never input. */
const oneOf = (column: AnyPgColumn, values: readonly string[]): SQL =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`;

// ---------------------------------------------------------------------------
// Plans and sweepstakes (data-driven, REQ-PLAN-2, REQ-ENT-9)
// ---------------------------------------------------------------------------

export const tiers = app
  .table(
    'tiers',
    {
      code: text('code').primaryKey(),
      name: text('name').notNull(),
      monthlyPriceCents: integer('monthly_price_cents').notNull(),
      annualPriceCents: integer('annual_price_cents').notNull(),
      entriesPerMonth: integer('entries_per_month').notNull(),
      annualBonus: integer('annual_bonus').notNull(),
      sort: integer('sort').notNull(),
      active: boolean('active').notNull().default(true),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      check('tiers_code_format', sql`${t.code} ~ '^[a-z][a-z0-9_]*$'`),
      check('tiers_prices_positive', sql`${t.monthlyPriceCents} > 0 and ${t.annualPriceCents} > 0`),
      check('tiers_entries_non_negative', sql`${t.entriesPerMonth} >= 0 and ${t.annualBonus} >= 0`),
    ],
  )
  .enableRLS();

export const sweepstakes = app
  .table(
    'sweepstakes',
    {
      id: id(),
      code: text('code').notNull().unique(),
      name: text('name').notNull(),
      timezone: text('timezone').notNull().default('America/Chicago'),
      periodStartAt: tstz('period_start_at').notNull(),
      periodEndAt: tstz('period_end_at').notNull(),
      emailPeriodStartAt: tstz('email_period_start_at').notNull(),
      emailPeriodEndAt: tstz('email_period_end_at').notNull(),
      enrollmentStartAt: tstz('enrollment_start_at').notNull(),
      enrollmentEndAt: tstz('enrollment_end_at').notNull(),
      /** Sponsor's early end (REQ-ENT-11). The engine uses the earlier of this and period_end_at. */
      effectiveEndAt: tstz('effective_end_at'),
      perPersonCap: integer('per_person_cap').notNull(),
      drawDate: date('draw_date', { mode: 'string' }).notNull(),
      rulesVersion: text('rules_version').notNull(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      check('sweepstakes_period_order', sql`${t.periodStartAt} < ${t.periodEndAt}`),
      check('sweepstakes_email_period_order', sql`${t.emailPeriodStartAt} < ${t.emailPeriodEndAt}`),
      check('sweepstakes_enrollment_order', sql`${t.enrollmentStartAt} < ${t.enrollmentEndAt}`),
      check('sweepstakes_cap_positive', sql`${t.perPersonCap} > 0`),
    ],
  )
  .enableRLS();

/** One row per setting key (03-entry-rules.md §4). Entry runs snapshot the values they used. */
export const ruleSettings = app
  .table(
    'rule_settings',
    {
      id: id(),
      sweepstakesId: uuid('sweepstakes_id')
        .notNull()
        .references(() => sweepstakes.id),
      key: text('key').notNull(),
      value: jsonb('value').notNull(),
      question: text('question'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [uniqueIndex('rule_settings_sweepstakes_key').on(t.sweepstakesId, t.key)],
  )
  .enableRLS();

/** Admin-editable dashboard copy: partner, impact formula, prize text… (REQ-DASH-3). */
export const contentConfig = app
  .table('content_config', {
    key: text('key').primaryKey(),
    value: jsonb('value').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  })
  .enableRLS();

// ---------------------------------------------------------------------------
// Members and memberships
// ---------------------------------------------------------------------------

export const members = app
  .table(
    'members',
    {
      id: id(),
      email: text('email').notNull(),
      emailNormalized: text('email_normalized').notNull().unique(),
      emailVerifiedAt: tstz('email_verified_at'),
      /** scrypt hash (`scrypt$N$r$p$salt$hash`, D40). Null until the member sets a password. */
      passwordHash: text('password_hash'),
      passwordUpdatedAt: tstz('password_updated_at'),
      firstName: text('first_name').notNull(),
      lastName: text('last_name').notNull(),
      /** AES-256-GCM, encrypted by the app (REQ-SEC-1). */
      dobEnc: text('dob_enc').notNull(),
      /** E.164, encrypted by the app. */
      phoneEnc: text('phone_enc').notNull(),
      addressLine1: text('address_line1').notNull(),
      city: text('city').notNull(),
      state: text('state').notNull(),
      zip: text('zip').notNull(),
      country: text('country').notNull().default('US'),
      anetCustomerProfileId: text('anet_customer_profile_id').unique(),
      anetPaymentProfileId: text('anet_payment_profile_id'),
      cardLast4: text('card_last4'),
      cardBrand: text('card_brand'),
      cardExp: text('card_exp'),
      eligibilityStatus: text('eligibility_status', { enum: ELIGIBILITY_STATUSES })
        .notNull()
        .default('eligible'),
      disqualifiedCode: text('disqualified_code', { enum: DISQUALIFY_CODES }),
      disqualifiedNote: text('disqualified_note'),
      disqualifiedAt: tstz('disqualified_at'),
      /** Personal details erased on a privacy request (M4.3); the row stays for the records. */
      erasedAt: tstz('erased_at'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      check('members_country_us', sql`${t.country} = 'US'`),
      check('members_state_format', sql`${t.state} ~ '^[A-Z]{2}$'`),
      check('members_zip_format', sql`${t.zip} ~ '^[0-9]{5}(-[0-9]{4})?$'`),
      check(
        'members_card_last4_format',
        sql`${t.cardLast4} is null or ${t.cardLast4} ~ '^[0-9]{4}$'`,
      ),
      check('members_eligibility_status', oneOf(t.eligibilityStatus, ELIGIBILITY_STATUSES)),
      check(
        'members_disqualified_code',
        sql`${t.disqualifiedCode} is null or ${oneOf(t.disqualifiedCode, DISQUALIFY_CODES)}`,
      ),
      check(
        'members_disqualified_consistent',
        sql`(${t.eligibilityStatus} = 'disqualified') = (${t.disqualifiedCode} is not null)`,
      ),
      // The entry ledger needs the time of a disqualification (D50).
      check(
        'members_disqualified_at',
        sql`(${t.eligibilityStatus} = 'disqualified') = (${t.disqualifiedAt} is not null)`,
      ),
    ],
  )
  .enableRLS();

export const memberships = app
  .table(
    'memberships',
    {
      id: id(),
      memberId: uuid('member_id')
        .notNull()
        .references(() => members.id),
      tierCode: text('tier_code')
        .notNull()
        .references(() => tiers.code),
      billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull(),
      status: text('status', { enum: MEMBERSHIP_STATUSES }).notNull(),
      cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
      priceCents: integer('price_cents').notNull(),
      currentPeriodStartAt: tstz('current_period_start_at'),
      currentPeriodEndAt: tstz('current_period_end_at'),
      startedAt: tstz('started_at').notNull(),
      /**
       * The effective end (03 §2 "Membership end"): end of the last paid period (renewal off),
       * the failed due date (not fixed), or when a chargeback / termination happened.
       */
      endedAt: tstz('ended_at'),
      /**
       * When the end became a fact: = ended_at, except for a failed payment that wasn't fixed
       * (the day after the fix window). Before this moment the membership counts as live.
       */
      endKnownAt: tstz('end_known_at'),
      endReason: text('end_reason', { enum: MEMBERSHIP_END_REASONS }),
      /** When renewal was turned off (the scheduled end is current_period_end). */
      cancelRequestedAt: tstz('cancel_requested_at'),
      /** Who charges the renewals (D46): our scheduler only charges `backend`. */
      billingOwner: text('billing_owner', { enum: BILLING_OWNERS }).notNull().default('backend'),
      /**
       * CT date the billing schedule counts from: the checkout date, or the date of the last
       * monthly ↔ annual switch. Due dates = anchor + n periods, clamped to the month's end
       * (May 31 → Jun 30 → Jul 31), never chained from a clamped date.
       */
      billingAnchorDate: date('billing_anchor_date', { mode: 'string' }),
      /** Periods paid since the anchor (1 after checkout). */
      billingCyclesPaid: integer('billing_cycles_paid').notNull().default(1),
      /** CT date the next renewal is due (= the CT date of current_period_end). */
      nextBillingDate: date('next_billing_date', { mode: 'string' }),
      /** A plan change waiting for the next billing date (A11); applied when that charge succeeds. */
      pendingTierCode: text('pending_tier_code').references(() => tiers.code),
      pendingBillingPeriod: text('pending_billing_period', { enum: BILLING_PERIODS }),
      pendingChangeRequestedAt: tstz('pending_change_requested_at'),
      /** While past due: the failed charge's due date (the fix window counts from it). */
      pastDueDate: date('past_due_date', { mode: 'string' }),
      /** Legacy ARB subscription (M1 sandbox runs, D36). New memberships never get one (D46). */
      anetSubscriptionId: text('anet_subscription_id').unique(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      index('memberships_member_id').on(t.memberId),
      check(
        'memberships_end_complete',
        sql`(${t.endedAt} is null) = (${t.endKnownAt} is null) and (${t.endedAt} is null) = (${t.endReason} is null)`,
      ),
      check(
        'memberships_end_reason',
        sql`${t.endReason} is null or ${oneOf(t.endReason, MEMBERSHIP_END_REASONS)}`,
      ),
      check(
        'memberships_cancel_requested',
        sql`${t.cancelRequestedAt} is null or ${t.cancelAtPeriodEnd} or ${t.endedAt} is not null`,
      ),
      check('memberships_billing_owner', oneOf(t.billingOwner, BILLING_OWNERS)),
      check(
        'memberships_pending_change',
        sql`(${t.pendingTierCode} is null) = (${t.pendingBillingPeriod} is null) and (${t.pendingTierCode} is null) = (${t.pendingChangeRequestedAt} is null)`,
      ),
      check(
        'memberships_pending_billing_period',
        sql`${t.pendingBillingPeriod} is null or ${oneOf(t.pendingBillingPeriod, BILLING_PERIODS)}`,
      ),
      check(
        'memberships_past_due_date',
        sql`(${t.status} = 'past_due') = (${t.pastDueDate} is not null)`,
      ),
      check('memberships_cycles_positive', sql`${t.billingCyclesPaid} >= 1`),
      index('memberships_billing_due').on(t.billingOwner, t.status, t.nextBillingDate),
      // One live membership per member (REQ-ELIG-4).
      uniqueIndex('memberships_one_live_per_member')
        .on(t.memberId)
        .where(oneOf(t.status, LIVE_MEMBERSHIP_STATUSES)),
      check('memberships_billing_period', oneOf(t.billingPeriod, BILLING_PERIODS)),
      check('memberships_status', oneOf(t.status, MEMBERSHIP_STATUSES)),
      check('memberships_price_positive', sql`${t.priceCents} > 0`),
      check(
        'memberships_period_order',
        sql`${t.currentPeriodStartAt} is null or ${t.currentPeriodStartAt} < ${t.currentPeriodEndAt}`,
      ),
    ],
  )
  .enableRLS();

/** History of every tier, period, and status change (entries + audit, REQ-SUB-1). */
export const membershipChanges = app
  .table(
    'membership_changes',
    {
      id: id(),
      membershipId: uuid('membership_id')
        .notNull()
        .references(() => memberships.id),
      type: text('type', { enum: MEMBERSHIP_CHANGE_TYPES }).notNull(),
      fromValue: jsonb('from_value'),
      toValue: jsonb('to_value'),
      effectiveAt: tstz('effective_at').notNull(),
      /** 'member', 'system', 'webhook', 'reconcile', or 'admin:<admin_user_id>'. */
      actor: text('actor').notNull(),
      reason: text('reason'),
      createdAt: createdAt(),
    },
    (t) => [
      index('membership_changes_membership_id').on(t.membershipId, t.effectiveAt),
      check('membership_changes_type', oneOf(t.type, MEMBERSHIP_CHANGE_TYPES)),
    ],
  )
  .enableRLS();

export const payments = app
  .table(
    'payments',
    {
      id: id(),
      membershipId: uuid('membership_id')
        .notNull()
        .references(() => memberships.id),
      /** Null only for a chargeback recorded by hand (REQ-SUB-9). */
      anetTransactionId: text('anet_transaction_id').unique(),
      kind: text('kind', { enum: PAYMENT_KINDS }).notNull(),
      status: text('status', { enum: PAYMENT_STATUSES }).notNull(),
      /** Always positive; `kind` says whether money came in or went out. */
      amountCents: integer('amount_cents').notNull(),
      /** The paid service period. Null for refunds and chargebacks. */
      periodStartAt: tstz('period_start_at'),
      periodEndAt: tstz('period_end_at'),
      /**
       * The plan this charge paid for (03 §2 "Charge"). Set on every charge, so entries never
       * have to guess it from plan-change history. Null for refunds and chargebacks.
       */
      tierCode: text('tier_code').references(() => tiers.code),
      billingPeriod: text('billing_period', { enum: BILLING_PERIODS }),
      /** CT date a renewal or fix was due (the ARB date). Null for the checkout charge. */
      dueDate: date('due_date', { mode: 'string' }),
      /** When the charge was approved; null while held for review or if never approved. */
      approvedAt: tstz('approved_at'),
      /** When an approved charge turned out voided or not settled (we learned it). */
      voidedAt: tstz('voided_at'),
      anetSubscriptionPayNum: integer('anet_subscription_pay_num'),
      /** For refunds and chargebacks: the charge they reverse. */
      refersToPaymentId: uuid('refers_to_payment_id').references((): AnyPgColumn => payments.id),
      /** Refunds only: the admin's "billing error" mark; the entries come back (A12). */
      billingErrorAt: tstz('billing_error_at'),
      billingErrorBy: text('billing_error_by'),
      billingErrorReason: text('billing_error_reason'),
      /** Chargebacks only: reversed in our favour; the charge counts again (03 §2). */
      reversedAt: tstz('reversed_at'),
      submittedAt: tstz('submitted_at').notNull(),
      settledAt: tstz('settled_at'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      index('payments_membership_id').on(t.membershipId, t.submittedAt),
      check('payments_kind', oneOf(t.kind, PAYMENT_KINDS)),
      check('payments_status', oneOf(t.status, PAYMENT_STATUSES)),
      check('payments_amount_positive', sql`${t.amountCents} > 0`),
      check(
        'payments_period_order',
        sql`${t.periodStartAt} is null or ${t.periodStartAt} < ${t.periodEndAt}`,
      ),
      check(
        'payments_transaction_id_required',
        sql`${t.anetTransactionId} is not null or ${t.kind} = 'chargeback'`,
      ),
      check(
        'payments_charge_plan',
        sql`${t.kind} in ('refund', 'chargeback') or (${t.tierCode} is not null and ${t.billingPeriod} is not null and ${t.periodStartAt} is not null)`,
      ),
      check(
        'payments_billing_period',
        sql`${t.billingPeriod} is null or ${oneOf(t.billingPeriod, BILLING_PERIODS)}`,
      ),
      check(
        'payments_billing_error_refund_only',
        sql`${t.billingErrorAt} is null or (${t.kind} = 'refund' and ${t.billingErrorBy} is not null and ${t.billingErrorReason} is not null and length(trim(${t.billingErrorReason})) > 0)`,
      ),
      check(
        'payments_reversed_chargeback_only',
        sql`${t.reversedAt} is null or ${t.kind} = 'chargeback'`,
      ),
      // The engine reads approval and voiding from these times, so they must match the status.
      check(
        'payments_approved_matches_status',
        sql`${t.kind} in ('refund', 'chargeback') or ${t.status} not in ('captured', 'settled') or ${t.approvedAt} is not null`,
      ),
      check(
        'payments_voided_matches_status',
        sql`${t.kind} in ('refund', 'chargeback') or ${t.status} not in ('voided', 'error') or ${t.approvedAt} is null or ${t.voidedAt} is not null`,
      ),
      check(
        'payments_due_date_on_renewals',
        sql`${t.kind} not in ('recurring', 'recovery') or ${t.dueDate} is not null`,
      ),
      check(
        'payments_reversal_fields_only',
        sql`${t.kind} not in ('refund', 'chargeback') or (${t.approvedAt} is null and ${t.voidedAt} is null and ${t.dueDate} is null)`,
      ),
    ],
  )
  .enableRLS();

/**
 * One row per renewal charge try (D46): the charge on the billing date, the automatic day-3
 * retry, or a fix after the member updates the card. The unique key makes two workers unable
 * to start the same try; the lease token makes a worker that lost its lease unable to write.
 * Like a checkout attempt, `charging` with an expired lease means "outcome unknown": it is
 * looked up by invoice number, never charged again blindly.
 */
export const renewalAttempts = app
  .table(
    'renewal_attempts',
    {
      id: id(),
      membershipId: uuid('membership_id')
        .notNull()
        .references(() => memberships.id),
      /** The billing date this try pays for (CT). */
      dueDate: date('due_date', { mode: 'string' }).notNull(),
      kind: text('kind', { enum: RENEWAL_ATTEMPT_KINDS }).notNull(),
      /** 1 for `due` and `retry`; fixes count up (a member may try several cards). */
      seq: integer('seq').notNull().default(1),
      /** The plan and price this try charges; a retry or fix repeats the failed charge's. */
      tierCode: text('tier_code')
        .notNull()
        .references(() => tiers.code),
      billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull(),
      amountCents: integer('amount_cents').notNull(),
      periodStartAt: tstz('period_start_at').notNull(),
      periodEndAt: tstz('period_end_at').notNull(),
      /** ≤ 20 chars, sent as invoiceNumber and refId; how the charge is found again. */
      invoiceNumber: text('invoice_number').notNull().unique(),
      state: text('state', { enum: RENEWAL_ATTEMPT_STATES }).notNull().default('charging'),
      leaseToken: uuid('lease_token'),
      lockedUntil: tstz('locked_until'),
      /** When the charge call started; an unknown outcome is looked up only after a delay. */
      chargeAttemptedAt: tstz('charge_attempted_at'),
      anetTransactionId: text('anet_transaction_id'),
      paymentId: uuid('payment_id').references(() => payments.id),
      errorCode: text('error_code'),
      completedAt: tstz('completed_at'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      uniqueIndex('renewal_attempts_one_per_try').on(t.membershipId, t.dueDate, t.kind, t.seq),
      // At most ONE try per membership and due date that may have charged or still can, of
      // any kind: a day-3 retry and a member's fix (or two fix clicks) can never both charge.
      uniqueIndex('renewal_attempts_one_open_per_due')
        .on(t.membershipId, t.dueDate)
        .where(sql`${t.state} in ('charging', 'held', 'approved')`),
      index('renewal_attempts_open').on(t.state, t.lockedUntil),
      check('renewal_attempts_kind', oneOf(t.kind, RENEWAL_ATTEMPT_KINDS)),
      check('renewal_attempts_state', oneOf(t.state, RENEWAL_ATTEMPT_STATES)),
      check('renewal_attempts_billing_period', oneOf(t.billingPeriod, BILLING_PERIODS)),
      check('renewal_attempts_amount_positive', sql`${t.amountCents} > 0`),
      check('renewal_attempts_period_order', sql`${t.periodStartAt} < ${t.periodEndAt}`),
      check('renewal_attempts_seq', sql`${t.seq} >= 1 and (${t.kind} = 'fix' or ${t.seq} = 1)`),
      check('renewal_attempts_invoice_number', sql`${t.invoiceNumber} ~ '^[A-Za-z0-9-]{1,20}$'`),
    ],
  )
  .enableRLS();

// ---------------------------------------------------------------------------
// Checkout (idempotent submit, REQ-CHK-5/6) and consent proof (REQ-ELIG-3)
// ---------------------------------------------------------------------------

export const checkoutAttempts = app
  .table(
    'checkout_attempts',
    {
      id: id(),
      idempotencyKey: text('idempotency_key').notNull().unique(),
      /** Hash of the request body: the same key with a different body is rejected. */
      requestHash: text('request_hash').notNull(),
      emailNormalized: text('email_normalized').notNull(),
      tierCode: text('tier_code')
        .notNull()
        .references(() => tiers.code),
      billingPeriod: text('billing_period', { enum: BILLING_PERIODS }).notNull(),
      /** Price at the time of the attempt; a retry charges the same amount. */
      amountCents: integer('amount_cents').notNull(),
      /** Sent to Authorize.Net as invoiceNumber (max 20 chars) to find the charge again. */
      invoiceNumber: text('invoice_number').notNull().unique(),
      state: text('state', { enum: CHECKOUT_STATES }).notNull().default('charging'),
      /** Only one request works on an attempt at a time (a lease, not a long transaction). */
      lockedUntil: tstz('locked_until'),
      /**
       * New random value on every claim. Every write checks it, so a request that lost its
       * lease (e.g. a slow gateway call) can't overwrite the new holder's work.
       */
      leaseToken: uuid('lease_token'),
      /** Set BEFORE asking for the ARB subscription: a repeat never asks twice (finding 6). */
      arbRequestedAt: tstz('arb_requested_at'),
      /** When the charge API was last called; an unknown outcome is looked up after a delay. */
      chargeAttemptedAt: tstz('charge_attempted_at'),
      /**
       * The validated member details + consent version, encrypted, so a stuck attempt can be
       * finished without the browser (REQ-CHK-6). Cleared when the attempt ends. Never the nonce.
       */
      payloadEnc: text('payload_enc'),
      anetTransactionId: text('anet_transaction_id'),
      /** Gateway result: transaction id, masked card, profile ids. No card data. */
      charge: jsonb('charge'),
      memberId: uuid('member_id').references(() => members.id),
      membershipId: uuid('membership_id').references(() => memberships.id),
      /** The response to replay for a repeated request. Never contains PII or card data. */
      result: jsonb('result'),
      errorCode: text('error_code'),
      completedAt: tstz('completed_at'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      index('checkout_attempts_email').on(t.emailNormalized),
      check('checkout_attempts_state', oneOf(t.state, CHECKOUT_STATES)),
      check('checkout_attempts_billing_period', oneOf(t.billingPeriod, BILLING_PERIODS)),
      check('checkout_attempts_amount_positive', sql`${t.amountCents} > 0`),
      check('checkout_attempts_invoice_number', sql`${t.invoiceNumber} ~ '^[A-Za-z0-9-]{1,20}$'`),
    ],
  )
  .enableRLS();

export const consents = app
  .table(
    'consents',
    {
      id: id(),
      checkoutAttemptId: uuid('checkout_attempt_id')
        .notNull()
        .references(() => checkoutAttempts.id),
      memberId: uuid('member_id').references(() => members.id),
      kind: text('kind', { enum: CONSENT_KINDS }).notNull(),
      /** The exact checkbox wording shown to the member. */
      text: text('text').notNull(),
      textVersion: text('text_version').notNull(),
      acceptedAt: tstz('accepted_at').notNull(),
      ipEnc: text('ip_enc'),
      userAgent: text('user_agent'),
      createdAt: createdAt(),
    },
    (t) => [
      uniqueIndex('consents_attempt_kind').on(t.checkoutAttemptId, t.kind),
      index('consents_member_id').on(t.memberId),
      check('consents_kind', oneOf(t.kind, CONSENT_KINDS)),
    ],
  )
  .enableRLS();

/** Raw inbox of billing events: the idempotency guard for webhooks and reconciliation. */
export const billingEvents = app
  .table(
    'billing_events',
    {
      id: id(),
      source: text('source', { enum: BILLING_EVENT_SOURCES }).notNull(),
      externalId: text('external_id').notNull(),
      eventType: text('event_type').notNull(),
      payload: jsonb('payload').notNull(),
      receivedAt: tstz('received_at').notNull(),
      processedAt: tstz('processed_at'),
      attempts: integer('attempts').notNull().default(0),
      error: text('error'),
      /** What processing did (e.g. `refund_recorded`, `ignored`): the audit line (M2.3). */
      outcome: text('outcome'),
      /** Retry with backoff when a fact can't apply yet (e.g. a refund before its charge). */
      nextAttemptAt: tstz('next_attempt_at').notNull().defaultNow(),
      /** A worker's claim; free again after it passes. */
      lockedUntil: tstz('locked_until'),
      createdAt: createdAt(),
    },
    (t) => [
      uniqueIndex('billing_events_source_external_id').on(t.source, t.externalId),
      index('billing_events_due')
        .on(t.nextAttemptAt)
        .where(sql`${t.processedAt} is null`),
      index('billing_events_unprocessed')
        .on(t.receivedAt)
        .where(sql`${t.processedAt} is null`),
      check('billing_events_source', oneOf(t.source, BILLING_EVENT_SOURCES)),
    ],
  )
  .enableRLS();

// ---------------------------------------------------------------------------
// Waitlist / Early Bird (REQ-WL-*)
// ---------------------------------------------------------------------------

export const waitlistSubscribers = app
  .table(
    'waitlist_subscribers',
    {
      id: id(),
      /** Keyed HMAC of the normalized email, used for matching (REQ-SEC-9). */
      emailHmac: text('email_hmac').notNull().unique(),
      /** The email itself, encrypted (REQ-WL-7). */
      emailEnc: text('email_enc').notNull(),
      /** First subscribe ever. Never changes once set (REQ-WL-2). */
      firstSubscribedAt: tstz('first_subscribed_at').notNull(),
      status: text('status', { enum: WAITLIST_STATUSES }).notNull(),
      emailtoolContactId: text('emailtool_contact_id'),
      // The sign-up form's details (X1, D94). All optional: older sign-ups and the email-only
      // footer form have none. Stored with a sign-up or a resubscribe only (joinWaitlist).
      /** First name, encrypted like the email (context `waitlist_subscribers.first_name`). */
      firstNameEnc: text('first_name_enc'),
      /** 2 letters of the 50 states + DC, or `OT` = a territory or outside the US. */
      state: text('state'),
      /** When the person ticked "I am 21 or older" (our server time). */
      ageConfirmedAt: tstz('age_confirmed_at'),
      /** The email-consent wording they saw (domain/waitlist/consent.ts) and when they ticked it. */
      consentVersion: text('consent_version'),
      consentAt: tstz('consent_at'),
      // The ad source tags (UTM) the person first arrived with (X1.6, D96), cleaned by
      // domain/waitlist/first-touch.ts. Kept once set: a later sign-up never replaces them.
      firstTouchSource: text('first_touch_source'),
      firstTouchMedium: text('first_touch_medium'),
      firstTouchCampaign: text('first_touch_campaign'),
      firstTouchContent: text('first_touch_content'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      check('waitlist_subscribers_status', oneOf(t.status, WAITLIST_STATUSES)),
      check('waitlist_subscribers_state', sql`${t.state} is null or ${t.state} ~ '^[A-Z]{2}$'`),
      check(
        'waitlist_subscribers_consent',
        sql`(${t.consentVersion} is null) = (${t.consentAt} is null)`,
      ),
      // The same rule as AD_TAG in domain/waitlist/first-touch.ts.
      check(
        'waitlist_subscribers_first_touch',
        sql`(${t.firstTouchSource} is null or ${t.firstTouchSource} ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and (${t.firstTouchMedium} is null or ${t.firstTouchMedium} ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and (${t.firstTouchCampaign} is null or ${t.firstTouchCampaign} ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and (${t.firstTouchContent} is null or ${t.firstTouchContent} ~ '^[a-z0-9][a-z0-9._-]{0,99}$')`,
      ),
    ],
  )
  .enableRLS();

/** Subscription history. Early Bird is computed from these events (03 §3 step 4). */
export const waitlistEvents = app
  .table(
    'waitlist_events',
    {
      id: id(),
      subscriberId: uuid('subscriber_id')
        .notNull()
        .references(() => waitlistSubscribers.id),
      type: text('type', { enum: WAITLIST_EVENT_TYPES }).notNull(),
      /** Our server time for `website`; the provider's time for other sources. */
      occurredAt: tstz('occurred_at').notNull(),
      source: text('source', { enum: WAITLIST_SOURCES }).notNull(),
      sourcePage: text('source_page'),
      ipHash: text('ip_hash'),
      userAgent: text('user_agent'),
      raw: jsonb('raw'),
      createdAt: createdAt(),
    },
    (t) => [
      index('waitlist_events_subscriber').on(t.subscriberId, t.occurredAt),
      check('waitlist_events_type', oneOf(t.type, WAITLIST_EVENT_TYPES)),
      check('waitlist_events_source', oneOf(t.source, WAITLIST_SOURCES)),
    ],
  )
  .enableRLS();

/**
 * The client's July 1 export of the email tool's subscriber list (D39): the VIP "still
 * subscribed" check. An upload is never changed; a new upload replaces the previous one.
 */
export const subscriberListUploads = app
  .table(
    'subscriber_list_uploads',
    {
      id: id(),
      sweepstakesId: uuid('sweepstakes_id')
        .notNull()
        .references(() => sweepstakes.id),
      fileSha256: text('file_sha256').notNull(),
      rowCount: integer('row_count').notNull(),
      uploadedAt: tstz('uploaded_at').notNull(),
      /** 'admin:<admin_user_id>'. */
      uploadedBy: text('uploaded_by').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index('subscriber_list_uploads_latest').on(t.sweepstakesId, t.uploadedAt),
      check('subscriber_list_uploads_sha256', sql`${t.fileSha256} ~ '^[0-9a-f]{64}$'`),
      check('subscriber_list_uploads_row_count', sql`${t.rowCount} >= 0`),
    ],
  )
  .enableRLS();

/** One row per email on an upload: the keyed HMAC only, never the address (REQ-SEC-9). */
export const subscriberListEmails = app
  .table(
    'subscriber_list_emails',
    {
      id: id(),
      uploadId: uuid('upload_id')
        .notNull()
        .references(() => subscriberListUploads.id),
      emailHmac: text('email_hmac').notNull(),
      /** If the file says the contact unsubscribed, when (dates at or after the end are ignored). */
      unsubscribedAt: tstz('unsubscribed_at'),
      createdAt: createdAt(),
    },
    (t) => [uniqueIndex('subscriber_list_emails_upload_email').on(t.uploadId, t.emailHmac)],
  )
  .enableRLS();

// ---------------------------------------------------------------------------
// Entries (REQ-ENT-8: audit trail, deterministic recalculation)
// ---------------------------------------------------------------------------

export const entryRuns = app
  .table(
    'entry_runs',
    {
      id: id(),
      sweepstakesId: uuid('sweepstakes_id')
        .notNull()
        .references(() => sweepstakes.id),
      memberId: uuid('member_id')
        .notNull()
        .references(() => members.id),
      inputsHash: text('inputs_hash').notNull(),
      /** Snapshot of the rule settings used (D33). */
      settings: jsonb('settings').notNull(),
      rulesVersion: text('rules_version').notNull(),
      status: text('status', { enum: ENTRY_RUN_STATUSES }).notNull(),
      total: integer('total').notNull(),
      /** Part of "did the result change" (D45), so kept as columns. */
      vipState: text('vip_state', { enum: VIP_STATES }).notNull().default('none'),
      vipLostReason: text('vip_lost_reason', { enum: VIP_LOST_REASONS }),
      /** For the dashboard (M3): upcoming and removed entries, VIP details, E and the close. */
      summary: jsonb('summary').notNull().default({}),
      computedAt: tstz('computed_at').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index('entry_runs_member_latest').on(t.sweepstakesId, t.memberId, t.computedAt),
      check('entry_runs_status', oneOf(t.status, ENTRY_RUN_STATUSES)),
      check('entry_runs_total_non_negative', sql`${t.total} >= 0`),
      check('entry_runs_vip_state', oneOf(t.vipState, VIP_STATES)),
      check(
        'entry_runs_vip_lost_reason',
        sql`(${t.vipState} = 'lost') = (${t.vipLostReason} is not null)`,
      ),
    ],
  )
  .enableRLS();

export const entryLines = app
  .table(
    'entry_lines',
    {
      id: id(),
      runId: uuid('run_id')
        .notNull()
        .references(() => entryRuns.id),
      source: text('source', { enum: ENTRY_LINE_SOURCES }).notNull(),
      /** First day of the CT month for monthly / early_bird lines. */
      month: date('month', { mode: 'string' }),
      tierCode: text('tier_code').references(() => tiers.code),
      amount: integer('amount').notNull(),
      reason: text('reason'),
      createdAt: createdAt(),
    },
    (t) => [
      index('entry_lines_run_id').on(t.runId),
      check('entry_lines_source', oneOf(t.source, ENTRY_LINE_SOURCES)),
    ],
  )
  .enableRLS();

/** Manual adjustments are input facts: inserted with a reason, never edited (REQ-ENT-8). */
export const entryAdjustments = app
  .table(
    'entry_adjustments',
    {
      id: id(),
      memberId: uuid('member_id')
        .notNull()
        .references(() => members.id),
      sweepstakesId: uuid('sweepstakes_id')
        .notNull()
        .references(() => sweepstakes.id),
      amount: integer('amount').notNull(),
      reason: text('reason').notNull(),
      actor: text('actor').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index('entry_adjustments_member').on(t.sweepstakesId, t.memberId),
      check('entry_adjustments_amount_non_zero', sql`${t.amount} <> 0`),
      check('entry_adjustments_reason_present', sql`length(trim(${t.reason})) > 0`),
    ],
  )
  .enableRLS();

// ---------------------------------------------------------------------------
// Login and sessions (D32, D40)
// ---------------------------------------------------------------------------

export const authTokens = app
  .table(
    'auth_tokens',
    {
      id: id(),
      memberId: uuid('member_id')
        .notNull()
        .references(() => members.id),
      purpose: text('purpose', { enum: AUTH_TOKEN_PURPOSES }).notNull(),
      /** HMAC of the code or link token. The plain value is only ever in the email. */
      tokenHash: text('token_hash').notNull(),
      expiresAt: tstz('expires_at').notNull(),
      attempts: integer('attempts').notNull().default(0),
      consumedAt: tstz('consumed_at'),
      createdAt: createdAt(),
    },
    (t) => [
      index('auth_tokens_member_purpose').on(t.memberId, t.purpose, t.createdAt),
      check('auth_tokens_purpose', oneOf(t.purpose, AUTH_TOKEN_PURPOSES)),
    ],
  )
  .enableRLS();

export const sessions = app
  .table(
    'sessions',
    {
      id: id(),
      memberId: uuid('member_id')
        .notNull()
        .references(() => members.id),
      /** SHA-256 of the cookie token. The token itself is never stored. */
      tokenHash: text('token_hash').notNull().unique(),
      expiresAt: tstz('expires_at').notNull(),
      lastSeenAt: tstz('last_seen_at'),
      revokedAt: tstz('revoked_at'),
      userAgent: text('user_agent'),
      createdAt: createdAt(),
    },
    (t) => [index('sessions_member_id').on(t.memberId)],
  )
  .enableRLS();

/** Fixed-window counters for rate limits (REQ-SEC-8), kept in Postgres (no new service). */
export const rateLimits = app
  .table('rate_limits', {
    key: text('key').primaryKey(),
    windowStartAt: tstz('window_start_at').notNull(),
    count: integer('count').notNull(),
  })
  .enableRLS();

// ---------------------------------------------------------------------------
// Email, jobs, export, admin
// ---------------------------------------------------------------------------

export const emailLog = app
  .table(
    'email_log',
    {
      id: id(),
      memberId: uuid('member_id').references(() => members.id),
      template: text('template').notNull(),
      postmarkMessageId: text('postmark_message_id'),
      status: text('status').notNull(),
      error: text('error'),
      sentAt: tstz('sent_at'),
      createdAt: createdAt(),
    },
    (t) => [index('email_log_member_id').on(t.memberId)],
  )
  .enableRLS();

/** Retry queue for email and email-tool calls. Payloads hold ids, not PII. */
export const outbox = app
  .table(
    'outbox',
    {
      id: id(),
      type: text('type').notNull(),
      payload: jsonb('payload').notNull(),
      /** Optional key so the same job is never queued twice. */
      dedupeKey: text('dedupe_key').unique(),
      attempts: integer('attempts').notNull().default(0),
      nextAttemptAt: tstz('next_attempt_at').notNull().defaultNow(),
      lastError: text('last_error'),
      doneAt: tstz('done_at'),
      createdAt: createdAt(),
    },
    (t) => [
      index('outbox_pending')
        .on(t.nextAttemptAt)
        .where(sql`${t.doneAt} is null`),
    ],
  )
  .enableRLS();

export const exports = app
  .table('exports', {
    id: id(),
    sweepstakesId: uuid('sweepstakes_id')
      .notNull()
      .references(() => sweepstakes.id),
    createdBy: text('created_by').notNull(),
    rowCount: integer('row_count').notNull(),
    sha256: text('sha256').notNull(),
    storagePath: text('storage_path'),
    createdAt: createdAt(),
  })
  .enableRLS();

/**
 * The admin page's users (M4.2, REQ-SEC-7): an allow-list. Login = email + password + a 6-digit
 * authenticator code (TOTP, RFC 6238). An account is made or reset by a human with
 * `pnpm admin:invite`, which sets a one-time setup link; the password and the authenticator are
 * set on that page. Secrets are never stored in clear: scrypt hash, AES-GCM TOTP secret, link hash.
 */
export const adminUsers = app
  .table(
    'admin_users',
    {
      id: id(),
      emailNormalized: text('email_normalized').notNull().unique(),
      name: text('name').notNull(),
      active: boolean('active').notNull().default(true),
      /** scrypt hash (D40 format). Null until set on the setup page. */
      passwordHash: text('password_hash'),
      passwordUpdatedAt: tstz('password_updated_at'),
      /** AES-256-GCM (context 'admin_users.totp'). */
      totpSecretEnc: text('totp_secret_enc'),
      totpEnabledAt: tstz('totp_enabled_at'),
      /** The last 30-second step a code was accepted for: a code is never accepted twice. */
      totpLastStep: integer('totp_last_step'),
      /** Wrong authenticator codes in a row (wrong passwords are limited per email and IP). */
      failedAttempts: integer('failed_attempts').notNull().default(0),
      /** Lockouts since the last sign-in: each one doubles the next lock (15 min … 16 h). */
      lockouts: integer('lockouts').notNull().default(0),
      lockedUntil: tstz('locked_until'),
      /** SHA-256 of the one-time setup link token. */
      setupTokenHash: text('setup_token_hash').unique(),
      setupExpiresAt: tstz('setup_expires_at'),
      lastLoginAt: tstz('last_login_at'),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      check('admin_users_email_lower', sql`${t.emailNormalized} = lower(${t.emailNormalized})`),
      check(
        'admin_users_setup_pair',
        sql`(${t.setupTokenHash} is null) = (${t.setupExpiresAt} is null)`,
      ),
      check(
        'admin_users_totp_enabled',
        sql`${t.totpEnabledAt} is null or (${t.totpSecretEnc} is not null and ${t.passwordHash} is not null)`,
      ),
      check('admin_users_failed_attempts', sql`${t.failedAttempts} >= 0 and ${t.lockouts} >= 0`),
    ],
  )
  .enableRLS();

/**
 * Admin sessions (M4.2): the cookie token's SHA-256 only. A session is first "password only"
 * (5 minutes, nothing but the code page), then full after the authenticator code: 12 hours at
 * most, 30 minutes idle.
 */
export const adminSessions = app
  .table(
    'admin_sessions',
    {
      id: id(),
      adminId: uuid('admin_id')
        .notNull()
        .references(() => adminUsers.id),
      tokenHash: text('token_hash').notNull().unique(),
      mfaPassedAt: tstz('mfa_passed_at'),
      mfaAttempts: integer('mfa_attempts').notNull().default(0),
      expiresAt: tstz('expires_at').notNull(),
      lastSeenAt: tstz('last_seen_at').notNull(),
      revokedAt: tstz('revoked_at'),
      createdAt: createdAt(),
    },
    (t) => [index('admin_sessions_admin_id').on(t.adminId)],
  )
  .enableRLS();

export const adminAuditLog = app
  .table(
    'admin_audit_log',
    {
      id: id(),
      actor: text('actor').notNull(),
      action: text('action').notNull(),
      targetType: text('target_type'),
      targetId: text('target_id'),
      before: jsonb('before'),
      after: jsonb('after'),
      at: tstz('at').notNull().defaultNow(),
    },
    (t) => [index('admin_audit_log_target').on(t.targetType, t.targetId)],
  )
  .enableRLS();

/**
 * Staging mail capture (M1 staging demo): the password emails a tester would get, shown on the
 * protected /dev/mailbox page instead of being sent. Written ONLY when APP_ENV=staging with the
 * staging test pages on (runtime.ts); never in production. Rows hold one-time links, so they are
 * kept for a day at most and the table is never exposed (RLS on, no grants). Synthetic data only.
 */
export const stagingMailbox = app
  .table(
    'staging_mailbox',
    {
      id: id(),
      toEmail: text('to_email').notNull(),
      template: text('template').notNull(),
      subject: text('subject').notNull(),
      body: text('body').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index('staging_mailbox_created').on(t.createdAt),
      // Every member email since M3.2 (D66), not only the password links.
      check('staging_mailbox_template', oneOf(t.template, EMAIL_TEMPLATES)),
    ],
  )
  .enableRLS();

/**
 * Every ALERT the system raises (Q20): kept so the alert email and the admin page can list it.
 * The logger has already masked personal data; the context holds ids and counts. `queued_at`:
 * put in an alert email (at most one an hour).
 */
export const alerts = app
  .table(
    'alerts',
    {
      id: id(),
      message: text('message').notNull(),
      context: jsonb('context'),
      createdAt: createdAt(),
      queuedAt: tstz('queued_at'),
    },
    (t) => [
      index('alerts_queued').on(t.queuedAt, t.createdAt),
      // The admin page's last 7 days and the nightly clean-up (review of D92, L6).
      index('alerts_created').on(t.createdAt),
    ],
  )
  .enableRLS();

/**
 * One nightly reconciliation with Authorize.Net (M2.5, D28): what was compared, what was fixed
 * and what needs a person. Read by the admin page (M4). Holds ids and statuses, no card data.
 */
export const reconciliationRuns = app
  .table(
    'reconciliation_runs',
    {
      id: id(),
      startedAt: tstz('started_at').notNull(),
      finishedAt: tstz('finished_at'),
      /** Settled batches from this time were compared (plus every unsettled transaction). */
      settledFrom: tstz('settled_from').notNull(),
      /** Counts: transactions seen, fixed, alerts. */
      summary: jsonb('summary').notNull().default({}),
      /** [{ kind, severity: 'fixed' | 'alert', transId?, paymentId?, detail? }] */
      findings: jsonb('findings').notNull().default([]),
      /** Set when the run could not read Authorize.Net (nothing was compared). */
      error: text('error'),
      createdAt: createdAt(),
    },
    (t) => [index('reconciliation_runs_started').on(t.startedAt)],
  )
  .enableRLS();
