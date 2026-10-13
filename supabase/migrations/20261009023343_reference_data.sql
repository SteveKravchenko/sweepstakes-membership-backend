-- Reference data (hand-written; D33). In a migration, not seed.sql, because seed.sql is never
-- applied to hosted projects. Admins change these values later through the admin page.

-- ---------------------------------------------------------------------------
-- Tiers (REQ-PLAN-1/2/3; Official Rules). Prices in cents.
-- ---------------------------------------------------------------------------
insert into app.tiers
  (code, name, monthly_price_cents, annual_price_cents, entries_per_month, annual_bonus, sort)
values
  ('explorer',   'Explorer',   1000, 10000, 10, 10, 1),
  ('patron',     'Patron',     2500, 25000, 25, 25, 2),
  ('ambassador', 'Ambassador', 5000, 50000, 50, 50, 3);

-- ---------------------------------------------------------------------------
-- Q2 2027 sweepstakes (Official Rules, Draft 9 FINAL). All times are CT.
-- Periods are half-open [start, end): "ends 11:59 p.m. CT June 30" = end at July 1 00:00 CT.
-- ---------------------------------------------------------------------------
insert into app.sweepstakes
  (code, name, timezone,
   period_start_at, period_end_at,
   email_period_start_at, email_period_end_at,
   enrollment_start_at, enrollment_end_at,
   per_person_cap, draw_date, rules_version)
values
  ('q2-2027', 'Voyage for Good Quarterly Sweepstakes – Q2 2027', 'America/Chicago',
   timestamptz '2027-02-01 00:00:00 America/Chicago', timestamptz '2027-07-01 00:00:00 America/Chicago',
   timestamptz '2027-02-01 00:00:00 America/Chicago', timestamptz '2027-04-01 00:00:00 America/Chicago',
   timestamptz '2027-04-01 00:00:00 America/Chicago', timestamptz '2027-07-01 00:00:00 America/Chicago',
   350, date '2027-07-14', 'official-rules-draft-9-final');

-- ---------------------------------------------------------------------------
-- Rule settings with their defaults (03-entry-rules.md §4). `question` = the open question
-- in 06-open-questions.md that can change the value.
-- ---------------------------------------------------------------------------
insert into app.rule_settings (sweepstakes_id, key, value, question)
select s.id, v.key, v.value::jsonb, v.question
from app.sweepstakes s
cross join (values
  ('partial_month_min_days',          '1',                                    'Q1'),
  ('lapse_policy',                    '"current_on_deadline"',                'Q2'),
  ('cancel_policy',                   '"paid_through_deadline_keeps"',        'Q3'),
  ('month_tier_rule',                 '"tier_at_last_active_day"',            'Q4'),
  ('bonus_on_switch_to_annual',       'true',                                 'Q4'),
  ('annual_bonus_scope',              '"once_per_person_per_sweepstakes"',    'Q4/Q5'),
  ('upgrade_effective',               '"next_cycle"',                         'Q4'),
  ('downgrades_allowed',              'true',                                 'Q4'),
  ('annual_tier_upgrade_extra_bonus', 'false',                                'Q4'),
  ('forfeit_ended_membership_months', 'true',                                 'Q5'),
  ('eb_requires_continuous_email',    'true',                                 'Q6'),
  ('eb_resubscribe_restores',         'false',                                'Q6'),
  ('eb_email_match',                  '"trim_lowercase"',                     'Q6'),
  ('eb_pre_window_signups_qualify',   'false',                                'Q6'),
  ('eb_sources',                      '["website"]',                          'Q6/D23'),
  ('eb_requires_verified_email',      'true',                                 'Q6/D24'),
  ('refund_after_deadline_policy',    '"forfeit_if_refunded_before_export"',  'Q7'),
  ('export_include_forfeited',        'false',                                'Q8')
) as v(key, value, question)
where s.code = 'q2-2027';

-- ---------------------------------------------------------------------------
-- Dashboard copy placeholders (REQ-DASH-3). Real values wait on Elena (Q11).
-- ---------------------------------------------------------------------------
insert into app.content_config (key, value) values
  ('partner',        '{"name": null, "impact_report_url": null}'),
  ('impact_formula', '{"unit": "acres protected", "cents_per_unit": null}'),
  ('prize',          '{"headline": "A luxury travel experience (ARV up to $45,000) or $20,000 cash", "trip_url": "/luxury-catalog"}');
