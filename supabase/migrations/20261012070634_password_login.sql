ALTER TABLE "app"."auth_tokens" DROP CONSTRAINT "auth_tokens_purpose";--> statement-breakpoint
ALTER TABLE "app"."members" ADD COLUMN "password_hash" text;--> statement-breakpoint
ALTER TABLE "app"."members" ADD COLUMN "password_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."auth_tokens" ADD CONSTRAINT "auth_tokens_purpose" CHECK ("app"."auth_tokens"."purpose" in ('login_code', 'email_verification', 'password_set', 'password_reset'));