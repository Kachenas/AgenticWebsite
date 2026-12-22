CREATE TABLE "tool_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_run_id" uuid NOT NULL,
	"task_id" uuid,
	"workspace_id" uuid,
	"tool_name" text NOT NULL,
	"status" text NOT NULL,
	"input_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output_summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" jsonb,
	"duration_ms" integer DEFAULT 0 NOT NULL,
	"correlation_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"sequence" integer GENERATED ALWAYS AS IDENTITY (sequence name "tool_calls_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	CONSTRAINT "tool_calls_status_check" CHECK ("tool_calls"."status" in ('succeeded', 'failed', 'denied'))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text,
	"root_path" text NOT NULL,
	"status" text DEFAULT 'provisioning' NOT NULL,
	"image" text NOT NULL,
	"network_policy" text DEFAULT 'none' NOT NULL,
	"resource_limits" jsonb NOT NULL,
	"last_error" jsonb,
	"destroyed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspaces_status_check" CHECK ("workspaces"."status" in ('provisioning', 'ready', 'stopped', 'destroyed', 'failed')),
	CONSTRAINT "workspaces_network_policy_check" CHECK ("workspaces"."network_policy" = 'none')
);
--> statement-breakpoint
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_outcome_check";--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_type_check";--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tool_calls_agent_run_sequence_idx" ON "tool_calls" USING btree ("agent_run_id","sequence");--> statement-breakpoint
CREATE INDEX "tool_calls_project_started_idx" ON "tool_calls" USING btree ("project_id","started_at");--> statement-breakpoint
CREATE INDEX "workspaces_project_status_idx" ON "workspaces" USING btree ("project_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "workspaces_one_live_per_project_idx" ON "workspaces" USING btree ("project_id") WHERE "workspaces"."status" in ('provisioning', 'ready', 'stopped');--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_outcome_check" CHECK ("agent_runs"."outcome" is null or "agent_runs"."outcome" in ('clarification_needed', 'plan', 'implemented', 'needs_review', 'blocked'));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_type_check" CHECK ("documents"."type" in ('brief', 'clarification_request', 'clarification_response', 'requirements', 'project_plan', 'implementation_report'));