ALTER TABLE "app"."entry_runs" ADD COLUMN "vip_state" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD COLUMN "vip_lost_reason" text;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD COLUMN "summary" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD CONSTRAINT "entry_runs_vip_state" CHECK ("app"."entry_runs"."vip_state" in ('none', 'pending', 'kept', 'lost'));--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD CONSTRAINT "entry_runs_vip_lost_reason" CHECK (("app"."entry_runs"."vip_state" = 'lost') = ("app"."entry_runs"."vip_lost_reason" is not null));--> statement-breakpoint
-- Entry ledger (M2.2): every change to a member's billing facts re-arms ONE pending
-- `entries.recompute` job for that member, in the same transaction as the change, so no code
-- path (checkout, renewals, webhooks, admin actions) can forget to recalculate entries.
-- Waitlist events and the July 1 upload match by email HMAC, which the database can't compute:
-- the app marks those (src/domain/entries/ledger.ts).
create function app.mark_entries_dirty(p_member_id uuid) returns void
language sql
security definer
set search_path = ''
as $$
  insert into app.outbox (type, payload, dedupe_key)
  values ('entries.recompute', jsonb_build_object('memberId', p_member_id), 'entries:' || p_member_id)
  on conflict (dedupe_key) do update
    set done_at = null, next_attempt_at = now(), attempts = 0, last_error = null;
$$;
--> statement-breakpoint
create function app.entries_dirty_from_payment() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app.mark_entries_dirty(m.member_id) from app.memberships m where m.id = new.membership_id;
  return null;
end;
$$;
--> statement-breakpoint
create function app.entries_dirty_from_member_row() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app.mark_entries_dirty(new.member_id);
  return null;
end;
$$;
--> statement-breakpoint
create function app.entries_dirty_from_member() returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app.mark_entries_dirty(new.id);
  return null;
end;
$$;
--> statement-breakpoint
create trigger entries_dirty after insert or update on app.payments
  for each row execute function app.entries_dirty_from_payment();
--> statement-breakpoint
create trigger entries_dirty after insert or update on app.memberships
  for each row execute function app.entries_dirty_from_member_row();
--> statement-breakpoint
create trigger entries_dirty after insert on app.entry_adjustments
  for each row execute function app.entries_dirty_from_member_row();
--> statement-breakpoint
-- Email verification (VIP, D24) and disqualification change a member's entries. Only a real
-- change counts: setting a password lists email_verified_at even when it stays the same.
create trigger entries_dirty
  after update of email_verified_at, email_normalized, eligibility_status, disqualified_at
  on app.members
  for each row
  when (old.email_verified_at is distinct from new.email_verified_at
        or old.email_normalized is distinct from new.email_normalized
        or old.eligibility_status is distinct from new.eligibility_status
        or old.disqualified_at is distinct from new.disqualified_at)
  execute function app.entries_dirty_from_member();
--> statement-breakpoint
revoke execute on function app.mark_entries_dirty(uuid) from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function app.entries_dirty_from_payment() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function app.entries_dirty_from_member_row() from public, anon, authenticated;
--> statement-breakpoint
revoke execute on function app.entries_dirty_from_member() from public, anon, authenticated;
