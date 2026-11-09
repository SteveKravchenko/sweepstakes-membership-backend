ALTER TABLE "app"."checkout_attempts" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "arb_requested_at" timestamp with time zone;