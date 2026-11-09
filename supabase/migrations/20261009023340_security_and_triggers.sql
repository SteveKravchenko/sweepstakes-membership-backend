-- Security, triggers (hand-written; D33). Applied after 20261009023300_init_schema.sql.

-- ---------------------------------------------------------------------------
-- 1. Lock down the private schema (REQ-SEC-3)
-- `app` is not exposed by the Supabase Data API. On top of that, the anon key's roles get no
-- privileges at all. The API connects as the table owner over DATABASE_URL (server only).
-- ---------------------------------------------------------------------------
revoke all on schema app from public;
revoke all on schema app from anon, authenticated;
revoke all on all tables in schema app from anon, authenticated;
revoke all on all sequences in schema app from anon, authenticated;
alter default privileges in schema app revoke all on tables from anon, authenticated;
alter default privileges in schema app revoke all on sequences from anon, authenticated;
alter default privileges in schema app revoke execute on functions from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. updated_at maintained by the database
-- ---------------------------------------------------------------------------
create function app.set_updated_at() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger set_updated_at before update on app.tiers
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.sweepstakes
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.rule_settings
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.content_config
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.members
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.memberships
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.payments
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.checkout_attempts
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.waitlist_subscribers
  for each row execute function app.set_updated_at();
create trigger set_updated_at before update on app.admin_users
  for each row execute function app.set_updated_at();

-- ---------------------------------------------------------------------------
-- 3. Append-only audit tables (REQ-ENT-8, REQ-SEC-7)
-- Rows are never edited. Corrections are new rows (e.g. an adjustment with a reason).
-- DELETE stays possible for privacy deletion requests (REQ-SEC-6, M4).
-- ---------------------------------------------------------------------------
create function app.forbid_update() returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'app.% is append-only: rows cannot be updated', tg_table_name
    using errcode = 'P0001';
end;
$$;

create trigger forbid_update before update on app.entry_runs
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.entry_lines
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.entry_adjustments
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.membership_changes
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.waitlist_events
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.consents
  for each row execute function app.forbid_update();
create trigger forbid_update before update on app.admin_audit_log
  for each row execute function app.forbid_update();

revoke execute on function app.set_updated_at() from public, anon, authenticated;
revoke execute on function app.forbid_update() from public, anon, authenticated;
