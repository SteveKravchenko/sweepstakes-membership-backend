-- Entry rules version 2.2 (D60 decision 4, D64): a VIP who cancels, ends or unsubscribes before
-- Jun 30 keeps the doubled entries already earned for paid months; later months aren't doubled.
-- Two new rule settings per sweepstakes that has settings. Data only, safe to run twice, never
-- overwrites a value already chosen.
-- Apply only AFTER the code that knows these keys is live everywhere it runs against this
-- database: the older code refuses unknown keys (entries, billing policy, plan changes).
-- Rollback of the code below that version: first remove the rows again:
--   delete from app.rule_settings where key in ('eb_lost_doubling', 'eb_unlisted_lost_from');
insert into app.rule_settings (sweepstakes_id, key, value, question)
select distinct r.sweepstakes_id, v.key, v.value::jsonb, v.question
from app.rule_settings r
cross join (values
  ('eb_lost_doubling',      '"keep_earned"', 'A8/D60/D64'),
  ('eb_unlisted_lost_from', '"end"',         'Q31/D64')
) as v(key, value, question)
where not exists (
  select 1 from app.rule_settings x
  where x.sweepstakes_id = r.sweepstakes_id and x.key = v.key
);
