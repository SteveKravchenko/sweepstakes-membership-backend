ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "first_name_enc" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "state" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "age_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "consent_version" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "consent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD CONSTRAINT "waitlist_subscribers_state" CHECK ("app"."waitlist_subscribers"."state" is null or "app"."waitlist_subscribers"."state" ~ '^[A-Z]{2}$');--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD CONSTRAINT "waitlist_subscribers_consent" CHECK (("app"."waitlist_subscribers"."consent_version" is null) = ("app"."waitlist_subscribers"."consent_at" is null));