ALTER TABLE "app"."members" DROP CONSTRAINT "members_disqualified_code";--> statement-breakpoint
ALTER TABLE "app"."members" ADD COLUMN "erased_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."members" ADD CONSTRAINT "members_disqualified_code" CHECK ("app"."members"."disqualified_code" is null or "app"."members"."disqualified_code" in ('duplicate_account', 'automated_entry', 'ineligible_state', 'under_age', 'employee_or_family', 'fraud_or_tampering', 'privacy_request', 'other'));--> statement-breakpoint
-- Consents stay append-only, with one exception (M4.3, D79): a privacy deletion erases the IP
-- address and browser recorded at checkout. Every other column must stay as it was (the proof
-- of what was agreed, when).
create function app.consents_guard() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.ip_enc is null and new.user_agent is null
    and new.id = old.id
    and new.checkout_attempt_id = old.checkout_attempt_id
    and new.member_id is not distinct from old.member_id
    and new.kind = old.kind
    and new.text = old.text
    and new.text_version = old.text_version
    and new.accepted_at = old.accepted_at
    and new.created_at = old.created_at then
    return new;
  end if;
  raise exception 'app.consents is append-only: only the IP address and browser can be erased'
    using errcode = 'P0001';
end;
$$;--> statement-breakpoint
revoke execute on function app.consents_guard() from public, anon, authenticated;--> statement-breakpoint
drop trigger forbid_update on app.consents;--> statement-breakpoint
create trigger consents_guard before update on app.consents
  for each row execute function app.consents_guard();
