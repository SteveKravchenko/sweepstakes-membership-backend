CREATE TABLE "app"."staging_mailbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"to_email" text NOT NULL,
	"template" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "staging_mailbox_template" CHECK ("app"."staging_mailbox"."template" in ('password_set', 'password_reset'))
);
--> statement-breakpoint
ALTER TABLE "app"."staging_mailbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "staging_mailbox_created" ON "app"."staging_mailbox" USING btree ("created_at");--> statement-breakpoint
-- One-time password links live here on staging: never reachable through the Supabase API roles.
REVOKE ALL ON "app"."staging_mailbox" FROM anon, authenticated;
