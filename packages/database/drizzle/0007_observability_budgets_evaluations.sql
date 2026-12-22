CREATE TABLE "component_heartbeats" (
	"component" text NOT NULL,
	"instance_id" text NOT NULL,
	"host" text NOT NULL,
	"pid" integer NOT NULL,
	"status" text NOT NULL,
	"details" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"beat_at" timestamp with time zone NOT NULL,
	"interval_ms" integer NOT NULL,
	CONSTRAINT "component_heartbeats_component_instance_id_pk" PRIMARY KEY("component","instance_id"),
	CONSTRAINT "component_heartbeats_status_check" CHECK ("component_heartbeats"."status" in ('ok', 'degraded', 'failed', 'stopped'))
);
--> statement-breakpoint
CREATE TABLE "evaluation_results" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"evaluation_run_id" uuid NOT NULL,
	"case_id" text NOT NULL,
	"passed" boolean NOT NULL,
	"checks" jsonb NOT NULL,
	"output_hash" text,
	"duration_ms" integer NOT NULL,
	CONSTRAINT "evaluation_results_run_case_unique" UNIQUE("evaluation_run_id","case_id")
);
--> statement-breakpoint
CREATE TABLE "evaluation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"suite" text NOT NULL,
	"dataset_version" text NOT NULL,
	"agent_key" text NOT NULL,
	"agent_version" text NOT NULL,
	"prompt_version" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"mode" text NOT NULL,
	"case_count" integer NOT NULL,
	"passed_count" integer NOT NULL,
	"fingerprint" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evaluation_runs_mode_check" CHECK ("evaluation_runs"."mode" in ('replay', 'live')),
	CONSTRAINT "evaluation_runs_counts_check" CHECK ("evaluation_runs"."passed_count" between 0 and "evaluation_runs"."case_count")
);
--> statement-breakpoint
CREATE TABLE "trace_spans" (
	"trace_id" text NOT NULL,
	"span_id" text NOT NULL,
	"parent_span_id" text,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"status_message" text,
	"service" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"duration_ms" numeric(14, 3) NOT NULL,
	"project_id" uuid,
	"task_id" uuid,
	"agent_run_id" uuid,
	"workflow_run_id" uuid,
	"attributes" jsonb NOT NULL,
	"events" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "trace_spans_trace_id_span_id_pk" PRIMARY KEY("trace_id","span_id"),
	CONSTRAINT "trace_spans_kind_check" CHECK ("trace_spans"."kind" in ('internal', 'server', 'client', 'producer', 'consumer')),
	CONSTRAINT "trace_spans_status_check" CHECK ("trace_spans"."status" in ('unset', 'ok', 'error'))
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "trace_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "instance_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "last_activity_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "budget_usd" numeric(12, 4);--> statement-breakpoint
ALTER TABLE "tool_calls" ADD COLUMN "trace_id" text;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD COLUMN "span_id" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "traceparent" text;--> statement-breakpoint
ALTER TABLE "evaluation_results" ADD CONSTRAINT "evaluation_results_evaluation_run_id_evaluation_runs_id_fk" FOREIGN KEY ("evaluation_run_id") REFERENCES "public"."evaluation_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "component_heartbeats_beat_idx" ON "component_heartbeats" USING btree ("beat_at");--> statement-breakpoint
CREATE INDEX "evaluation_runs_suite_created_idx" ON "evaluation_runs" USING btree ("suite","created_at");--> statement-breakpoint
CREATE INDEX "trace_spans_started_idx" ON "trace_spans" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "trace_spans_task_idx" ON "trace_spans" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "trace_spans_agent_run_idx" ON "trace_spans" USING btree ("agent_run_id");--> statement-breakpoint
CREATE INDEX "trace_spans_project_started_idx" ON "trace_spans" USING btree ("project_id","started_at");--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_budget_check" CHECK ("projects"."budget_usd" is null or "projects"."budget_usd" > 0);