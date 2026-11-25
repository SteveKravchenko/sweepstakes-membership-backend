ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "first_touch_source" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "first_touch_medium" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "first_touch_campaign" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD COLUMN "first_touch_content" text;--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ADD CONSTRAINT "waitlist_subscribers_first_touch" CHECK (("app"."waitlist_subscribers"."first_touch_source" is null or "app"."waitlist_subscribers"."first_touch_source" ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and ("app"."waitlist_subscribers"."first_touch_medium" is null or "app"."waitlist_subscribers"."first_touch_medium" ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and ("app"."waitlist_subscribers"."first_touch_campaign" is null or "app"."waitlist_subscribers"."first_touch_campaign" ~ '^[a-z0-9][a-z0-9._-]{0,99}$')
          and ("app"."waitlist_subscribers"."first_touch_content" is null or "app"."waitlist_subscribers"."first_touch_content" ~ '^[a-z0-9][a-z0-9._-]{0,99}$'));