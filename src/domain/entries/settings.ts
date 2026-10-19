/**
 * Entry rule settings (03-entry-rules.md §4, version 2.1). One row per key in
 * app.rule_settings; every entry run stores the parsed values it used (D33). Keys keep their
 * database names, so the code, the docs and the data use the same words.
 */
import { z } from 'zod';
import { WAITLIST_SOURCES } from '../../db/schema.js';

const days = z.int().min(0).max(60);

export const entrySettingsSchema = z.strictObject({
  /** D39 "paid months"; the option is the Draft 9 literal reading (C16). */
  retention_model: z.enum(['paid_months', 'all_or_nothing_on_deadline']),
  /** Q23: one monthly charge = the month its period starts in, or every month it touches. */
  month_credit_rule: z.enum(['charge_start_month', 'every_paid_month_touched']),
  /** A5: CT days a membership's first charge must cover in its month. */
  partial_month_min_days: z.int().min(1).max(31),
  month_tier_rule: z.enum(['highest_credited_tier']),
  /** A6: annual months on the 1st while active, or all at purchase. */
  annual_month_accrual: z.enum(['first_of_month_if_active', 'all_at_purchase']),
  failed_payment_cure_days: days,
  /** Billing (M2.4): days after the failed due date for the automatic retries. */
  failed_payment_retry_days: z.array(days.min(1)),
  fix_after_end_counts: z.boolean(),
  /** Billing (M2.4). */
  // Billing settings the code doesn't read yet (lifecycle.ts implements these values): any other
  // value is refused instead of being silently ignored (review of D55 → D62).
  upgrade_effective: z.literal('next_cycle'),
  downgrades_allowed: z.boolean(),
  annual_plan_change: z.enum(['at_renewal']),
  bonus_on_switch_to_annual: z.boolean(),
  bonus_on_annual_renewal: z.boolean(),
  annual_bonus_scope: z.enum(['once_per_person_per_sweepstakes']),
  refund_removes_payment_entries: z.boolean(),
  billing_error_mark_restores: z.boolean(),
  partial_refund_counts: z.boolean(),
  /** Billing (M2.4). */
  refund_ends_membership: z.literal(false),
  /** Billing (M2.4). */
  chargeback_ends_membership: z.literal(true),
  eb_sources: z.array(z.enum(WAITLIST_SOURCES)).min(1),
  eb_pre_window_signups_qualify: z.boolean(),
  /** Applied by the fact loader when it looks up the person's waitlist record. */
  eb_email_match: z.enum(['trim_lowercase']),
  eb_requires_verified_email: z.boolean(),
  /** `close` = Jul 7 (end of day); `end` = Jun 30 (end of day). */
  eb_verify_by: z.enum(['close', 'end']),
  eb_requires_continuous_email: z.boolean(),
  eb_resubscribe_restores: z.boolean(),
  eb_subscriber_list_check: z.enum(['july_1_upload', 'none']),
  eb_lost_if_membership_ends: z.boolean(),
  eb_rejoin_restores: z.boolean(),
  /** Export (M4). */
  export_include_zero_entries: z.boolean(),
  /** Ledger (M2.2): final runs are frozen once the NSC file is made. */
  post_export_policy: z.enum(['freeze']),
  cap_at_plan_max: z.boolean(),
});

export type EntrySettings = z.infer<typeof entrySettingsSchema>;

const defaults: EntrySettings = {
  retention_model: 'paid_months',
  month_credit_rule: 'charge_start_month',
  partial_month_min_days: 1,
  month_tier_rule: 'highest_credited_tier',
  annual_month_accrual: 'first_of_month_if_active',
  failed_payment_cure_days: 7,
  failed_payment_retry_days: [3],
  fix_after_end_counts: true,
  upgrade_effective: 'next_cycle',
  downgrades_allowed: true,
  annual_plan_change: 'at_renewal',
  bonus_on_switch_to_annual: true,
  bonus_on_annual_renewal: false,
  annual_bonus_scope: 'once_per_person_per_sweepstakes',
  refund_removes_payment_entries: true,
  billing_error_mark_restores: true,
  partial_refund_counts: true,
  refund_ends_membership: false,
  chargeback_ends_membership: true,
  eb_sources: ['website'],
  eb_pre_window_signups_qualify: false,
  eb_email_match: 'trim_lowercase',
  eb_requires_verified_email: true,
  eb_verify_by: 'close',
  eb_requires_continuous_email: true,
  eb_resubscribe_restores: false,
  eb_subscriber_list_check: 'july_1_upload',
  eb_lost_if_membership_ends: true,
  eb_rejoin_restores: false,
  export_include_zero_entries: false,
  post_export_policy: 'freeze',
  cap_at_plan_max: true,
};

Object.freeze(defaults.eb_sources);
Object.freeze(defaults.failed_payment_retry_days);

/**
 * The defaults, the same values as migration `20261012170901_rule_settings_v2.sql`. Frozen,
 * arrays included: copy before changing (`{ ...DEFAULT_ENTRY_SETTINGS, eb_sources: [...] }`).
 */
export const DEFAULT_ENTRY_SETTINGS: Readonly<EntrySettings> = Object.freeze(defaults);

/**
 * Parses the rule_settings rows of one sweepstakes. A missing, unknown or malformed key is an
 * error: a typo must never silently fall back to a default.
 */
export function parseEntrySettings(
  rows: readonly { key: string; value: unknown }[],
): EntrySettings {
  return entrySettingsSchema.parse(Object.fromEntries(rows.map((r) => [r.key, r.value])));
}
