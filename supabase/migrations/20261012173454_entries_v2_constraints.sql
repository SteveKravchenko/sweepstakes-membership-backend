-- Entry rules v2.1 review fixes (D45): membership end facts for the entry engine, and payment
-- columns tied to the payment status, so a row the engine would misread can't be stored.
-- Before applying to a hosted project (a human runs it), these must all return 0:
--   select count(*) from app.payments where kind not in ('refund','chargeback') and period_start_at is null;
--   select count(*) from app.payments where kind in ('recurring','recovery');
--   select count(*) from app.memberships where ended_at is not null;
--   select count(*) from app.entry_runs where status = 'forfeited';
ALTER TABLE "app"."payments" DROP CONSTRAINT "payments_billing_error_refund_only";--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "end_known_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "end_reason" text;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "cancel_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_end_complete" CHECK (("app"."memberships"."ended_at" is null) = ("app"."memberships"."end_known_at" is null) and ("app"."memberships"."ended_at" is null) = ("app"."memberships"."end_reason" is null));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_end_reason" CHECK ("app"."memberships"."end_reason" is null or "app"."memberships"."end_reason" in ('renewal_off', 'not_fixed', 'chargeback', 'terminated', 'deleted', 'fraud_declined'));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_cancel_requested" CHECK ("app"."memberships"."cancel_requested_at" is null or "app"."memberships"."cancel_at_period_end" or "app"."memberships"."ended_at" is not null);--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_approved_matches_status" CHECK ("app"."payments"."kind" in ('refund', 'chargeback') or "app"."payments"."status" not in ('captured', 'settled') or "app"."payments"."approved_at" is not null);--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_voided_matches_status" CHECK ("app"."payments"."kind" in ('refund', 'chargeback') or "app"."payments"."status" not in ('voided', 'error') or "app"."payments"."approved_at" is null or "app"."payments"."voided_at" is not null);--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_due_date_on_renewals" CHECK ("app"."payments"."kind" not in ('recurring', 'recovery') or "app"."payments"."due_date" is not null);--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_reversal_fields_only" CHECK ("app"."payments"."kind" not in ('refund', 'chargeback') or ("app"."payments"."approved_at" is null and "app"."payments"."voided_at" is null and "app"."payments"."due_date" is null));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_billing_error_refund_only" CHECK ("app"."payments"."billing_error_at" is null or ("app"."payments"."kind" = 'refund' and "app"."payments"."billing_error_by" is not null and "app"."payments"."billing_error_reason" is not null and length(trim("app"."payments"."billing_error_reason")) > 0));