-- Entry rules version 2.1, "paid months" (03-entry-rules.md §4, D39, D43, D44).
-- Replaces the version-1 rule settings (all-or-nothing on June 30) with the new keys.
-- `question` = the open question or assumption in 06 / the client review doc (A1–A18).

-- ---------------------------------------------------------------------------
-- 1. Rule settings
-- ---------------------------------------------------------------------------
delete from app.rule_settings
where key in (
  'lapse_policy',
  'cancel_policy',
  'forfeit_ended_membership_months',
  'refund_after_deadline_policy',
  'export_include_forfeited',
  'annual_tier_upgrade_extra_bonus',
  'month_tier_rule'
);

insert into app.rule_settings (sweepstakes_id, key, value, question)
select s.id, v.key, v.value::jsonb, v.question
from app.sweepstakes s
cross join (values
  ('retention_model',                 '"paid_months"',                        'D39/C16/N4'),
  ('month_credit_rule',               '"charge_start_month"',                 'Q23'),
  ('month_tier_rule',                 '"highest_credited_tier"',              'D43'),
  ('annual_month_accrual',            '"first_of_month_if_active"',           'A6'),
  ('failed_payment_cure_days',        '7',                                    'A10'),
  ('failed_payment_retry_days',       '[3]',                                  'A10'),
  ('fix_after_end_counts',            'true',                                 'C16'),
  ('annual_plan_change',              '"at_renewal"',                         'A11'),
  ('bonus_on_annual_renewal',         'false',                                'Q12'),
  ('refund_removes_payment_entries',  'true',                                 'A12'),
  ('billing_error_mark_restores',     'true',                                 'A12'),
  ('partial_refund_counts',           'true',                                 'Q22'),
  ('refund_ends_membership',          'false',                                'Q22'),
  ('chargeback_ends_membership',      'true',                                 'A12'),
  ('eb_verify_by',                    '"close"',                              'A9/D44'),
  ('eb_subscriber_list_check',        '"july_1_upload"',                      'D39/E4'),
  ('eb_lost_if_membership_ends',      'true',                                 'A8'),
  ('eb_rejoin_restores',              'false',                                'A8/Q24'),
  ('export_include_zero_entries',     'false',                                'A17'),
  ('post_export_policy',              '"freeze"',                             'N6'),
  ('cap_at_plan_max',                 'true',                                 'Review doc M4')
) as v(key, value, question)
where s.code = 'q2-2027';

-- The kept keys now point at the client review document's assumptions.
update app.rule_settings set question = v.question
from (values
  ('partial_month_min_days',          'A5/Q1'),
  ('upgrade_effective',               'A11'),
  ('downgrades_allowed',              'A11'),
  ('bonus_on_switch_to_annual',       'A11'),
  ('annual_bonus_scope',              'A11'),
  ('eb_sources',                      'A7/D23'),
  ('eb_pre_window_signups_qualify',   'A7'),
  ('eb_email_match',                  'A9'),
  ('eb_requires_verified_email',      'A9/D24'),
  ('eb_requires_continuous_email',    'A8'),
  ('eb_resubscribe_restores',         'A8')
) as v(key, question)
where app.rule_settings.key = v.key;

-- ---------------------------------------------------------------------------
-- 2. The July 1 subscriber-list upload is an audit record: never edited.
-- ---------------------------------------------------------------------------
create trigger forbid_update before update on app.subscriber_list_uploads
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.subscriber_list_emails
  for each row execute function app.forbid_update();
