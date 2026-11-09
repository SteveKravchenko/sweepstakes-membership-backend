CREATE TABLE "app"."reconciliation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"settled_from" timestamp with time zone NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app"."reconciliation_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "reconciliation_runs_started" ON "app"."reconciliation_runs" USING btree ("started_at");--> statement-breakpoint
REVOKE ALL ON "app"."reconciliation_runs" FROM anon, authenticated;
