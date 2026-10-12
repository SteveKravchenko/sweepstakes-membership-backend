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
export const CONSENT_KINDS = ['terms_rules_refund', 'age_residency', 'recurring_auth'] as const;
export const WAITLIST_STATUSES = ['subscribed', 'unsubscribed'] as const;
export const WAITLIST_EVENT_TYPES = ['subscribe', 'unsubscribe', 'resubscribe'] as const;
/** Only `website` (our POST /waitlist) can create Early Bird eligibility (D23). */
export const WAITLIST_SOURCES = ['website', 'csv_import', 'emailtool_webhook', 'admin'] as const;
export const ENTRY_RUN_STATUSES = ['provisional', 'final', 'forfeited', 'ineligible'] as const;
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
      endedAt: tstz('ended_at'),
      anetSubscriptionId: text('anet_subscription_id').unique(),
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [
      index('memberships_member_id').on(t.memberId),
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
      anetSubscriptionPayNum: integer('anet_subscription_pay_num'),
      /** For refunds and chargebacks: the charge they reverse. */
      refersToPaymentId: uuid('refers_to_payment_id').references((): AnyPgColumn => payments.id),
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
      createdAt: createdAt(),
    },
    (t) => [
      uniqueIndex('billing_events_source_external_id').on(t.source, t.externalId),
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
      createdAt: createdAt(),
      updatedAt: updatedAt(),
    },
    (t) => [check('waitlist_subscribers_status', oneOf(t.status, WAITLIST_STATUSES))],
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
      computedAt: tstz('computed_at').notNull(),
      createdAt: createdAt(),
    },
    (t) => [
      index('entry_runs_member_latest').on(t.sweepstakesId, t.memberId, t.computedAt),
      check('entry_runs_status', oneOf(t.status, ENTRY_RUN_STATUSES)),
      check('entry_runs_total_non_negative', sql`${t.total} >= 0`),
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

export const adminUsers = app
  .table('admin_users', {
    id: id(),
    emailNormalized: text('email_normalized').notNull().unique(),
    name: text('name').notNull(),
    active: boolean('active').notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  })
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
