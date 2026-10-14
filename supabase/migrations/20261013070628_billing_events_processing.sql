ALTER TABLE "app"."billing_events" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "app"."billing_events" ADD COLUMN "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."billing_events" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "billing_events_due" ON "app"."billing_events" USING btree ("next_attempt_at") WHERE "app"."billing_events"."processed_at" is null;