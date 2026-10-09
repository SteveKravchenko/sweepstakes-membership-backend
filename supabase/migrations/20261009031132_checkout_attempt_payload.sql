ALTER TABLE "app"."checkout_attempts" ADD COLUMN "charge_attempted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "payload_enc" text;