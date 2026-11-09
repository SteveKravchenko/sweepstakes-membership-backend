CREATE TABLE "app"."subscriber_list_emails" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"upload_id" uuid NOT NULL,
	"email_hmac" text NOT NULL,
	"unsubscribed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."subscriber_list_emails" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."subscriber_list_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sweepstakes_id" uuid NOT NULL,
	"file_sha256" text NOT NULL,
	"row_count" integer NOT NULL,
	"uploaded_at" timestamp with time zone NOT NULL,
	"uploaded_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscriber_list_uploads_sha256" CHECK ("app"."subscriber_list_uploads"."file_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "subscriber_list_uploads_row_count" CHECK ("app"."subscriber_list_uploads"."row_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."subscriber_list_uploads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" DROP CONSTRAINT "entry_runs_status";--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "tier_code" text;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "billing_period" text;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "due_date" date;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "billing_error_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "billing_error_by" text;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "billing_error_reason" text;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD COLUMN "reversed_at" timestamp with time zone;--> statement-breakpoint
-- Hand-written backfill (D44): charges made before this migration take the plan of their
-- membership (only checkout charges exist so far, and a membership's plan can't change yet),
-- and an approved charge was approved when it was submitted.
UPDATE "app"."payments" p
SET "tier_code" = m."tier_code", "billing_period" = m."billing_period"
FROM "app"."memberships" m
WHERE p."membership_id" = m."id" AND p."kind" NOT IN ('refund', 'chargeback');--> statement-breakpoint
UPDATE "app"."payments" SET "approved_at" = "submitted_at"
WHERE "status" IN ('captured', 'settled') AND "kind" NOT IN ('refund', 'chargeback');--> statement-breakpoint
ALTER TABLE "app"."subscriber_list_emails" ADD CONSTRAINT "subscriber_list_emails_upload_id_subscriber_list_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "app"."subscriber_list_uploads"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."subscriber_list_uploads" ADD CONSTRAINT "subscriber_list_uploads_sweepstakes_id_sweepstakes_id_fk" FOREIGN KEY ("sweepstakes_id") REFERENCES "app"."sweepstakes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "subscriber_list_emails_upload_email" ON "app"."subscriber_list_emails" USING btree ("upload_id","email_hmac");--> statement-breakpoint
CREATE INDEX "subscriber_list_uploads_latest" ON "app"."subscriber_list_uploads" USING btree ("sweepstakes_id","uploaded_at");--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_tier_code_tiers_code_fk" FOREIGN KEY ("tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD CONSTRAINT "entry_runs_status" CHECK ("app"."entry_runs"."status" in ('provisional', 'final', 'ineligible'));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_charge_plan" CHECK ("app"."payments"."kind" in ('refund', 'chargeback') or ("app"."payments"."tier_code" is not null and "app"."payments"."billing_period" is not null and "app"."payments"."period_start_at" is not null));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_billing_period" CHECK ("app"."payments"."billing_period" is null or "app"."payments"."billing_period" in ('monthly', 'annual'));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_billing_error_refund_only" CHECK ("app"."payments"."billing_error_at" is null or ("app"."payments"."kind" = 'refund' and "app"."payments"."billing_error_by" is not null and length(trim("app"."payments"."billing_error_reason")) > 0));--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_reversed_chargeback_only" CHECK ("app"."payments"."reversed_at" is null or "app"."payments"."kind" = 'chargeback');