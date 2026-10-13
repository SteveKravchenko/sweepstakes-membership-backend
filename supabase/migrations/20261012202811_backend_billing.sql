CREATE TABLE "app"."renewal_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"membership_id" uuid NOT NULL,
	"due_date" date NOT NULL,
	"kind" text NOT NULL,
	"seq" integer DEFAULT 1 NOT NULL,
	"tier_code" text NOT NULL,
	"billing_period" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"period_start_at" timestamp with time zone NOT NULL,
	"period_end_at" timestamp with time zone NOT NULL,
	"invoice_number" text NOT NULL,
	"state" text DEFAULT 'charging' NOT NULL,
	"lease_token" uuid,
	"locked_until" timestamp with time zone,
	"charge_attempted_at" timestamp with time zone,
	"anet_transaction_id" text,
	"payment_id" uuid,
	"error_code" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "renewal_attempts_invoice_number_unique" UNIQUE("invoice_number"),
	CONSTRAINT "renewal_attempts_kind" CHECK ("app"."renewal_attempts"."kind" in ('due', 'retry', 'fix')),
	CONSTRAINT "renewal_attempts_state" CHECK ("app"."renewal_attempts"."state" in ('charging', 'approved', 'held', 'declined', 'failed')),
	CONSTRAINT "renewal_attempts_billing_period" CHECK ("app"."renewal_attempts"."billing_period" in ('monthly', 'annual')),
	CONSTRAINT "renewal_attempts_amount_positive" CHECK ("app"."renewal_attempts"."amount_cents" > 0),
	CONSTRAINT "renewal_attempts_period_order" CHECK ("app"."renewal_attempts"."period_start_at" < "app"."renewal_attempts"."period_end_at"),
	CONSTRAINT "renewal_attempts_seq" CHECK ("app"."renewal_attempts"."seq" >= 1 and ("app"."renewal_attempts"."kind" = 'fix' or "app"."renewal_attempts"."seq" = 1)),
	CONSTRAINT "renewal_attempts_invoice_number" CHECK ("app"."renewal_attempts"."invoice_number" ~ '^[A-Za-z0-9-]{1,20}$')
);
--> statement-breakpoint
ALTER TABLE "app"."renewal_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "billing_owner" text DEFAULT 'backend' NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "billing_anchor_date" date;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "billing_cycles_paid" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "next_billing_date" date;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "pending_tier_code" text;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "pending_billing_period" text;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "pending_change_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD COLUMN "past_due_date" date;--> statement-breakpoint
ALTER TABLE "app"."renewal_attempts" ADD CONSTRAINT "renewal_attempts_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "app"."memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."renewal_attempts" ADD CONSTRAINT "renewal_attempts_tier_code_tiers_code_fk" FOREIGN KEY ("tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."renewal_attempts" ADD CONSTRAINT "renewal_attempts_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "app"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_attempts_one_per_try" ON "app"."renewal_attempts" USING btree ("membership_id","due_date","kind","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "renewal_attempts_one_open_per_due" ON "app"."renewal_attempts" USING btree ("membership_id","due_date") WHERE "app"."renewal_attempts"."state" in ('charging', 'held', 'approved');--> statement-breakpoint
CREATE INDEX "renewal_attempts_open" ON "app"."renewal_attempts" USING btree ("state","locked_until");--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_pending_tier_code_tiers_code_fk" FOREIGN KEY ("pending_tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memberships_billing_due" ON "app"."memberships" USING btree ("billing_owner","status","next_billing_date");--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_billing_owner" CHECK ("app"."memberships"."billing_owner" in ('backend', 'arb', 'review'));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_pending_change" CHECK (("app"."memberships"."pending_tier_code" is null) = ("app"."memberships"."pending_billing_period" is null) and ("app"."memberships"."pending_tier_code" is null) = ("app"."memberships"."pending_change_requested_at" is null));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_pending_billing_period" CHECK ("app"."memberships"."pending_billing_period" is null or "app"."memberships"."pending_billing_period" in ('monthly', 'annual'));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_past_due_date" CHECK (("app"."memberships"."status" = 'past_due') = ("app"."memberships"."past_due_date" is not null));--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_cycles_positive" CHECK ("app"."memberships"."billing_cycles_paid" >= 1);