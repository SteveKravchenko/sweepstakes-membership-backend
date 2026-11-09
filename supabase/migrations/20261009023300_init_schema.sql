CREATE SCHEMA "app";
--> statement-breakpoint
CREATE TABLE "app"."admin_audit_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"before" jsonb,
	"after" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."admin_audit_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."admin_users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_normalized" text NOT NULL,
	"name" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_users_email_normalized_unique" UNIQUE("email_normalized")
);
--> statement-breakpoint
ALTER TABLE "app"."admin_users" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."auth_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_tokens_purpose" CHECK ("app"."auth_tokens"."purpose" in ('login_code', 'email_verification'))
);
--> statement-breakpoint
ALTER TABLE "app"."auth_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."billing_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"external_id" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_events_source" CHECK ("app"."billing_events"."source" in ('webhook', 'api', 'reconcile', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "app"."billing_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."checkout_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"email_normalized" text NOT NULL,
	"tier_code" text NOT NULL,
	"billing_period" text NOT NULL,
	"state" text DEFAULT 'started' NOT NULL,
	"anet_transaction_id" text,
	"member_id" uuid,
	"membership_id" uuid,
	"result" jsonb,
	"error_code" text,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkout_attempts_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "checkout_attempts_state" CHECK ("app"."checkout_attempts"."state" in ('started', 'charged', 'held_for_review', 'recorded', 'completed', 'declined', 'failed')),
	CONSTRAINT "checkout_attempts_billing_period" CHECK ("app"."checkout_attempts"."billing_period" in ('monthly', 'annual'))
);
--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"checkout_attempt_id" uuid NOT NULL,
	"member_id" uuid,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"text_version" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"ip_enc" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "consents_kind" CHECK ("app"."consents"."kind" in ('terms_rules_refund', 'age_residency', 'recurring_auth'))
);
--> statement-breakpoint
ALTER TABLE "app"."consents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."content_config" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."content_config" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."email_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid,
	"template" text NOT NULL,
	"postmark_message_id" text,
	"status" text NOT NULL,
	"error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."email_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."entry_adjustments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"sweepstakes_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"reason" text NOT NULL,
	"actor" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entry_adjustments_amount_non_zero" CHECK ("app"."entry_adjustments"."amount" <> 0),
	CONSTRAINT "entry_adjustments_reason_present" CHECK (length(trim("app"."entry_adjustments"."reason")) > 0)
);
--> statement-breakpoint
ALTER TABLE "app"."entry_adjustments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."entry_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"source" text NOT NULL,
	"month" date,
	"tier_code" text,
	"amount" integer NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entry_lines_source" CHECK ("app"."entry_lines"."source" in ('monthly', 'early_bird', 'annual_bonus', 'adjustment', 'cap_adjustment'))
);
--> statement-breakpoint
ALTER TABLE "app"."entry_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."entry_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sweepstakes_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"inputs_hash" text NOT NULL,
	"settings" jsonb NOT NULL,
	"rules_version" text NOT NULL,
	"status" text NOT NULL,
	"total" integer NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "entry_runs_status" CHECK ("app"."entry_runs"."status" in ('provisional', 'final', 'forfeited', 'ineligible')),
	CONSTRAINT "entry_runs_total_non_negative" CHECK ("app"."entry_runs"."total" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."exports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sweepstakes_id" uuid NOT NULL,
	"created_by" text NOT NULL,
	"row_count" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."exports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"email_normalized" text NOT NULL,
	"email_verified_at" timestamp with time zone,
	"first_name" text NOT NULL,
	"last_name" text NOT NULL,
	"dob_enc" text NOT NULL,
	"phone_enc" text NOT NULL,
	"address_line1" text NOT NULL,
	"city" text NOT NULL,
	"state" text NOT NULL,
	"zip" text NOT NULL,
	"country" text DEFAULT 'US' NOT NULL,
	"anet_customer_profile_id" text,
	"anet_payment_profile_id" text,
	"card_last4" text,
	"card_brand" text,
	"card_exp" text,
	"eligibility_status" text DEFAULT 'eligible' NOT NULL,
	"disqualified_code" text,
	"disqualified_note" text,
	"disqualified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "members_email_normalized_unique" UNIQUE("email_normalized"),
	CONSTRAINT "members_anet_customer_profile_id_unique" UNIQUE("anet_customer_profile_id"),
	CONSTRAINT "members_country_us" CHECK ("app"."members"."country" = 'US'),
	CONSTRAINT "members_state_format" CHECK ("app"."members"."state" ~ '^[A-Z]{2}$'),
	CONSTRAINT "members_zip_format" CHECK ("app"."members"."zip" ~ '^[0-9]{5}(-[0-9]{4})?$'),
	CONSTRAINT "members_card_last4_format" CHECK ("app"."members"."card_last4" is null or "app"."members"."card_last4" ~ '^[0-9]{4}$'),
	CONSTRAINT "members_eligibility_status" CHECK ("app"."members"."eligibility_status" in ('eligible', 'disqualified')),
	CONSTRAINT "members_disqualified_code" CHECK ("app"."members"."disqualified_code" is null or "app"."members"."disqualified_code" in ('duplicate_account', 'automated_entry', 'ineligible_state', 'under_age', 'employee_or_family', 'fraud_or_tampering', 'other')),
	CONSTRAINT "members_disqualified_consistent" CHECK (("app"."members"."eligibility_status" = 'disqualified') = ("app"."members"."disqualified_code" is not null))
);
--> statement-breakpoint
ALTER TABLE "app"."members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."membership_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"membership_id" uuid NOT NULL,
	"type" text NOT NULL,
	"from_value" jsonb,
	"to_value" jsonb,
	"effective_at" timestamp with time zone NOT NULL,
	"actor" text NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "membership_changes_type" CHECK ("app"."membership_changes"."type" in ('created', 'upgrade', 'downgrade', 'switch', 'cancel', 'resume', 'status'))
);
--> statement-breakpoint
ALTER TABLE "app"."membership_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"tier_code" text NOT NULL,
	"billing_period" text NOT NULL,
	"status" text NOT NULL,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"price_cents" integer NOT NULL,
	"current_period_start_at" timestamp with time zone,
	"current_period_end_at" timestamp with time zone,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"anet_subscription_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memberships_anet_subscription_id_unique" UNIQUE("anet_subscription_id"),
	CONSTRAINT "memberships_billing_period" CHECK ("app"."memberships"."billing_period" in ('monthly', 'annual')),
	CONSTRAINT "memberships_status" CHECK ("app"."memberships"."status" in ('pending_review', 'active', 'past_due', 'canceled', 'expired', 'terminated')),
	CONSTRAINT "memberships_price_positive" CHECK ("app"."memberships"."price_cents" > 0),
	CONSTRAINT "memberships_period_order" CHECK ("app"."memberships"."current_period_start_at" is null or "app"."memberships"."current_period_start_at" < "app"."memberships"."current_period_end_at")
);
--> statement-breakpoint
ALTER TABLE "app"."memberships" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"dedupe_key" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"done_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_dedupe_key_unique" UNIQUE("dedupe_key")
);
--> statement-breakpoint
ALTER TABLE "app"."outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"membership_id" uuid NOT NULL,
	"anet_transaction_id" text,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"amount_cents" integer NOT NULL,
	"period_start_at" timestamp with time zone,
	"period_end_at" timestamp with time zone,
	"anet_subscription_pay_num" integer,
	"refers_to_payment_id" uuid,
	"submitted_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_anet_transaction_id_unique" UNIQUE("anet_transaction_id"),
	CONSTRAINT "payments_kind" CHECK ("app"."payments"."kind" in ('initial', 'recurring', 'recovery', 'refund', 'chargeback')),
	CONSTRAINT "payments_status" CHECK ("app"."payments"."status" in ('held_for_review', 'captured', 'settled', 'declined', 'voided', 'error')),
	CONSTRAINT "payments_amount_positive" CHECK ("app"."payments"."amount_cents" > 0),
	CONSTRAINT "payments_period_order" CHECK ("app"."payments"."period_start_at" is null or "app"."payments"."period_start_at" < "app"."payments"."period_end_at"),
	CONSTRAINT "payments_transaction_id_required" CHECK ("app"."payments"."anet_transaction_id" is not null or "app"."payments"."kind" = 'chargeback')
);
--> statement-breakpoint
ALTER TABLE "app"."payments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start_at" timestamp with time zone NOT NULL,
	"count" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."rate_limits" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."rule_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sweepstakes_id" uuid NOT NULL,
	"key" text NOT NULL,
	"value" jsonb NOT NULL,
	"question" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."rule_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "app"."sessions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."sweepstakes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"timezone" text DEFAULT 'America/Chicago' NOT NULL,
	"period_start_at" timestamp with time zone NOT NULL,
	"period_end_at" timestamp with time zone NOT NULL,
	"email_period_start_at" timestamp with time zone NOT NULL,
	"email_period_end_at" timestamp with time zone NOT NULL,
	"enrollment_start_at" timestamp with time zone NOT NULL,
	"enrollment_end_at" timestamp with time zone NOT NULL,
	"effective_end_at" timestamp with time zone,
	"per_person_cap" integer NOT NULL,
	"draw_date" date NOT NULL,
	"rules_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sweepstakes_code_unique" UNIQUE("code"),
	CONSTRAINT "sweepstakes_period_order" CHECK ("app"."sweepstakes"."period_start_at" < "app"."sweepstakes"."period_end_at"),
	CONSTRAINT "sweepstakes_email_period_order" CHECK ("app"."sweepstakes"."email_period_start_at" < "app"."sweepstakes"."email_period_end_at"),
	CONSTRAINT "sweepstakes_enrollment_order" CHECK ("app"."sweepstakes"."enrollment_start_at" < "app"."sweepstakes"."enrollment_end_at"),
	CONSTRAINT "sweepstakes_cap_positive" CHECK ("app"."sweepstakes"."per_person_cap" > 0)
);
--> statement-breakpoint
ALTER TABLE "app"."sweepstakes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."tiers" (
	"code" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"monthly_price_cents" integer NOT NULL,
	"annual_price_cents" integer NOT NULL,
	"entries_per_month" integer NOT NULL,
	"annual_bonus" integer NOT NULL,
	"sort" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tiers_code_format" CHECK ("app"."tiers"."code" ~ '^[a-z][a-z0-9_]*$'),
	CONSTRAINT "tiers_prices_positive" CHECK ("app"."tiers"."monthly_price_cents" > 0 and "app"."tiers"."annual_price_cents" > 0),
	CONSTRAINT "tiers_entries_non_negative" CHECK ("app"."tiers"."entries_per_month" >= 0 and "app"."tiers"."annual_bonus" >= 0)
);
--> statement-breakpoint
ALTER TABLE "app"."tiers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."waitlist_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"source_page" text,
	"ip_hash" text,
	"user_agent" text,
	"raw" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_events_type" CHECK ("app"."waitlist_events"."type" in ('subscribe', 'unsubscribe', 'resubscribe')),
	CONSTRAINT "waitlist_events_source" CHECK ("app"."waitlist_events"."source" in ('website', 'csv_import', 'emailtool_webhook', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "app"."waitlist_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "app"."waitlist_subscribers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email_hmac" text NOT NULL,
	"email_enc" text NOT NULL,
	"first_subscribed_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"emailtool_contact_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "waitlist_subscribers_email_hmac_unique" UNIQUE("email_hmac"),
	CONSTRAINT "waitlist_subscribers_status" CHECK ("app"."waitlist_subscribers"."status" in ('subscribed', 'unsubscribed'))
);
--> statement-breakpoint
ALTER TABLE "app"."waitlist_subscribers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "app"."auth_tokens" ADD CONSTRAINT "auth_tokens_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_tier_code_tiers_code_fk" FOREIGN KEY ("tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."checkout_attempts" ADD CONSTRAINT "checkout_attempts_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "app"."memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."consents" ADD CONSTRAINT "consents_checkout_attempt_id_checkout_attempts_id_fk" FOREIGN KEY ("checkout_attempt_id") REFERENCES "app"."checkout_attempts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."consents" ADD CONSTRAINT "consents_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."email_log" ADD CONSTRAINT "email_log_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_adjustments" ADD CONSTRAINT "entry_adjustments_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_adjustments" ADD CONSTRAINT "entry_adjustments_sweepstakes_id_sweepstakes_id_fk" FOREIGN KEY ("sweepstakes_id") REFERENCES "app"."sweepstakes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_lines" ADD CONSTRAINT "entry_lines_run_id_entry_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "app"."entry_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_lines" ADD CONSTRAINT "entry_lines_tier_code_tiers_code_fk" FOREIGN KEY ("tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD CONSTRAINT "entry_runs_sweepstakes_id_sweepstakes_id_fk" FOREIGN KEY ("sweepstakes_id") REFERENCES "app"."sweepstakes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."entry_runs" ADD CONSTRAINT "entry_runs_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."exports" ADD CONSTRAINT "exports_sweepstakes_id_sweepstakes_id_fk" FOREIGN KEY ("sweepstakes_id") REFERENCES "app"."sweepstakes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."membership_changes" ADD CONSTRAINT "membership_changes_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "app"."memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."memberships" ADD CONSTRAINT "memberships_tier_code_tiers_code_fk" FOREIGN KEY ("tier_code") REFERENCES "app"."tiers"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_membership_id_memberships_id_fk" FOREIGN KEY ("membership_id") REFERENCES "app"."memberships"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."payments" ADD CONSTRAINT "payments_refers_to_payment_id_payments_id_fk" FOREIGN KEY ("refers_to_payment_id") REFERENCES "app"."payments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."rule_settings" ADD CONSTRAINT "rule_settings_sweepstakes_id_sweepstakes_id_fk" FOREIGN KEY ("sweepstakes_id") REFERENCES "app"."sweepstakes"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."sessions" ADD CONSTRAINT "sessions_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "app"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app"."waitlist_events" ADD CONSTRAINT "waitlist_events_subscriber_id_waitlist_subscribers_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "app"."waitlist_subscribers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_audit_log_target" ON "app"."admin_audit_log" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE INDEX "auth_tokens_member_purpose" ON "app"."auth_tokens" USING btree ("member_id","purpose","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "billing_events_source_external_id" ON "app"."billing_events" USING btree ("source","external_id");--> statement-breakpoint
CREATE INDEX "billing_events_unprocessed" ON "app"."billing_events" USING btree ("received_at") WHERE "app"."billing_events"."processed_at" is null;--> statement-breakpoint
CREATE INDEX "checkout_attempts_email" ON "app"."checkout_attempts" USING btree ("email_normalized");--> statement-breakpoint
CREATE UNIQUE INDEX "consents_attempt_kind" ON "app"."consents" USING btree ("checkout_attempt_id","kind");--> statement-breakpoint
CREATE INDEX "consents_member_id" ON "app"."consents" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "email_log_member_id" ON "app"."email_log" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "entry_adjustments_member" ON "app"."entry_adjustments" USING btree ("sweepstakes_id","member_id");--> statement-breakpoint
CREATE INDEX "entry_lines_run_id" ON "app"."entry_lines" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "entry_runs_member_latest" ON "app"."entry_runs" USING btree ("sweepstakes_id","member_id","computed_at");--> statement-breakpoint
CREATE INDEX "membership_changes_membership_id" ON "app"."membership_changes" USING btree ("membership_id","effective_at");--> statement-breakpoint
CREATE INDEX "memberships_member_id" ON "app"."memberships" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_one_live_per_member" ON "app"."memberships" USING btree ("member_id") WHERE "app"."memberships"."status" in ('pending_review', 'active', 'past_due');--> statement-breakpoint
CREATE INDEX "outbox_pending" ON "app"."outbox" USING btree ("next_attempt_at") WHERE "app"."outbox"."done_at" is null;--> statement-breakpoint
CREATE INDEX "payments_membership_id" ON "app"."payments" USING btree ("membership_id","submitted_at");--> statement-breakpoint
CREATE UNIQUE INDEX "rule_settings_sweepstakes_key" ON "app"."rule_settings" USING btree ("sweepstakes_id","key");--> statement-breakpoint
CREATE INDEX "sessions_member_id" ON "app"."sessions" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "waitlist_events_subscriber" ON "app"."waitlist_events" USING btree ("subscriber_id","occurred_at");