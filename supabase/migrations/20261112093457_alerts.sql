CREATE TABLE "app"."alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"message" text NOT NULL,
	"context" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"queued_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "app"."alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."consents" DROP CONSTRAINT "consents_kind";--> statement-breakpoint
ALTER TABLE "app"."staging_mailbox" DROP CONSTRAINT "staging_mailbox_template";--> statement-breakpoint
CREATE INDEX "alerts_queued" ON "app"."alerts" USING btree ("queued_at","created_at");--> statement-breakpoint
CREATE INDEX "alerts_created" ON "app"."alerts" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "app"."consents" ADD CONSTRAINT "consents_kind" CHECK ("app"."consents"."kind" in ('terms_rules_refund', 'age_residency', 'recurring_auth', 'no_entries_now'));--> statement-breakpoint
ALTER TABLE "app"."staging_mailbox" ADD CONSTRAINT "staging_mailbox_template" CHECK ("app"."staging_mailbox"."template" in ('password_set', 'password_reset', 'receipt', 'payment_failed', 'renewal_reminder', 'cancellation', 'card_updated', 'plan_changed', 'vip_confirmed', 'waitlist_notice', 'alert_digest'));--> statement-breakpoint
-- Not reachable through the Data API (as staging_mailbox and reconciliation_runs; review of D92, L8).
REVOKE ALL ON "app"."alerts" FROM anon, authenticated;
