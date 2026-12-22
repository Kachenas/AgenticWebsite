CREATE TABLE "model_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"requested_model" text NOT NULL,
	"purpose" text NOT NULL,
	"succeeded" boolean NOT NULL,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"cache_write_tokens" integer DEFAULT 0 NOT NULL,
	"estimated_cost_usd" numeric(12, 6),
	"pricing_version" text NOT NULL,
	"provider_request_id" text,
	"duration_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "prompt_version" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "correlation_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "input" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "content_type" text DEFAULT 'application/json' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "size_bytes" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "sha256" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "agent_run_id" uuid;--> statement-breakpoint
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_usage" ADD CONSTRAINT "model_usage_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "model_usage_agent_run_idx" ON "model_usage" USING btree ("agent_run_id");--> statement-breakpoint
CREATE INDEX "model_usage_project_created_idx" ON "model_usage" USING btree ("project_id","created_at");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_project_created_idx" ON "agent_runs" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_one_active_per_agent_idx" ON "agent_runs" USING btree ("project_id","agent_id") WHERE "agent_runs"."status" not in ('completed', 'failed', 'cancelled');--> statement-breakpoint
CREATE INDEX "documents_agent_run_idx" ON "documents" USING btree ("agent_run_id");--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_project_type_version_unique" UNIQUE("project_id","type","version");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_outcome_check" CHECK ("agent_runs"."outcome" is null or "agent_runs"."outcome" in ('clarification_needed', 'plan'));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_size_nonnegative_check" CHECK ("documents"."size_bytes" >= 0);--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_type_check" CHECK ("documents"."type" in ('brief', 'clarification_request', 'clarification_response', 'requirements', 'project_plan'));