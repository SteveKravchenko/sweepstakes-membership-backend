CREATE TABLE "app"."admin_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"admin_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"mfa_passed_at" timestamp with time zone,
	"mfa_attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "app"."admin_sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "password_hash" text;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "password_updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "totp_secret_enc" text;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "totp_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "totp_last_step" integer;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "lockouts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "locked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "setup_token_hash" text;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "setup_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD COLUMN "last_login_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app"."admin_sessions" ADD CONSTRAINT "admin_sessions_admin_id_admin_users_id_fk" FOREIGN KEY ("admin_id") REFERENCES "app"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_sessions_admin_id" ON "app"."admin_sessions" USING btree ("admin_id");--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD CONSTRAINT "admin_users_setup_token_hash_unique" UNIQUE("setup_token_hash");--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD CONSTRAINT "admin_users_email_lower" CHECK ("app"."admin_users"."email_normalized" = lower("app"."admin_users"."email_normalized"));--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD CONSTRAINT "admin_users_setup_pair" CHECK (("app"."admin_users"."setup_token_hash" is null) = ("app"."admin_users"."setup_expires_at" is null));--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD CONSTRAINT "admin_users_totp_enabled" CHECK ("app"."admin_users"."totp_enabled_at" is null or ("app"."admin_users"."totp_secret_enc" is not null and "app"."admin_users"."password_hash" is not null));--> statement-breakpoint
ALTER TABLE "app"."admin_users" ADD CONSTRAINT "admin_users_failed_attempts" CHECK ("app"."admin_users"."failed_attempts" >= 0 and "app"."admin_users"."lockouts" >= 0);