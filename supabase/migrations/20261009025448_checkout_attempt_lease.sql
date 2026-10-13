ALTER TABLE "app"."checkout_attempts" DROP CONSTRAINT "checkout_attempts_state";--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ALTER COLUMN "state" SET DEFAULT 'charging';--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "amount_cents" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "invoice_number" text NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD COLUMN "charge" jsonb;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_invoice_number_unique" UNIQUE("invoice_number");--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_amount_positive" CHECK ("app"."checkout_attempts"."amount_cents" > 0);--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_invoice_number" CHECK ("app"."checkout_attempts"."invoice_number" ~ '^[A-Za-z0-9-]{1,20}$');--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_state" CHECK ("app"."checkout_attempts"."state" in ('charging', 'charged', 'held_for_review', 'recorded', 'completed', 'declined', 'failed'));