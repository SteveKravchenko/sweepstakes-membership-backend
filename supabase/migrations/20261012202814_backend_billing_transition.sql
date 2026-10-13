-- Renewals run from our backend against stored Authorize.Net customer profiles, not ARB (D46,
-- docs/source/slack-steve-kirill-billing.md). Data part of the switch.
--
-- Every membership gets ONE billing owner, so ARB and our scheduler can never both charge it:
--   backend = our scheduler charges it (all new memberships);
--   arb     = an ARB subscription is stored (M1 sandbox runs): our scheduler never charges it;
--   review  = an ARB subscription MAY exist (its create answer was lost, or the retry job was
--             still running): nothing charges it from our side until a human checks the
--             customer profile and hands it over (src/domain/billing/transition.ts, with the
--             user's approval for every Authorize.Net call).
-- Before applying to a hosted project (a human runs it), look at what it will change:
--   select status, anet_subscription_id is not null as has_arb, count(*) from app.memberships group by 1, 2;
--   select count(*) from app.outbox where type = 'arb.create' and done_at is null;

-- 1. The new table keeps updated_at current like every other table.
create trigger set_updated_at before update on app.renewal_attempts
  for each row execute function app.set_updated_at();

-- 2. The billing schedule of existing memberships counts from the checkout date (CT); the next
--    renewal is due on the CT date the paid period ends.
update app.memberships
set billing_anchor_date = (started_at at time zone 'America/Chicago')::date,
    next_billing_date = (current_period_end_at at time zone 'America/Chicago')::date
where billing_anchor_date is null;

-- 3. One billing owner per membership.
update app.memberships set billing_owner = 'arb' where anet_subscription_id is not null;
update app.memberships m
set billing_owner = 'review'
where m.anet_subscription_id is null
  and (
    exists (
      select 1 from app.outbox o
      where o.type = 'arb.create' and o.payload ->> 'membershipId' = m.id::text
    )
    or exists (
      select 1 from app.checkout_attempts a
      where a.membership_id = m.id and a.arb_requested_at is not null
    )
  );

-- 4. Retire the ARB retry jobs: no code handles them any more, and none may create a
--    subscription now. Their memberships are `review` (step 3).
update app.outbox
set done_at = now(),
    last_error = 'superseded: backend renewals (D46); membership set to billing_owner review'
where type = 'arb.create' and done_at is null;
