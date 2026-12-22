CREATE TABLE "defects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"source_task_id" uuid NOT NULL,
	"defect_task_id" uuid NOT NULL,
	"found_by_run_id" uuid NOT NULL,
	"last_checked_run_id" uuid NOT NULL,
	"test_case_key" text NOT NULL,
	"criterion" text NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"reproduction_steps" jsonb NOT NULL,
	"expected" text NOT NULL,
	"actual" text NOT NULL,
	"evidence" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"fix_attempts" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "defects_status_check" CHECK ("defects"."status" in ('open', 'verified', 'escalated', 'cancelled')),
	CONSTRAINT "defects_severity_check" CHECK ("defects"."severity" in ('critical', 'major', 'minor'))
);
--> statement-breakpoint
CREATE TABLE "qa_loops" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"qa_runs" integer DEFAULT 0 NOT NULL,
	"max_qa_runs" integer NOT NULL,
	"max_fix_attempts" integer NOT NULL,
	"escalation_reason" text,
	"correlation_id" text,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_loops_status_check" CHECK ("qa_loops"."status" in ('active', 'passed', 'escalated', 'cancelled')),
	CONSTRAINT "qa_loops_limits_check" CHECK ("qa_loops"."max_qa_runs" > 0 and "qa_loops"."max_fix_attempts" > 0)
);
--> statement-breakpoint
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_outcome_check";--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_type_check";--> statement-breakpoint
ALTER TABLE "task_events" DROP CONSTRAINT "task_events_type_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "kind" text DEFAULT 'work' NOT NULL;--> statement-breakpoint
ALTER TABLE "defects" ADD CONSTRAINT "defects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defects" ADD CONSTRAINT "defects_source_task_id_tasks_id_fk" FOREIGN KEY ("source_task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defects" ADD CONSTRAINT "defects_defect_task_id_tasks_id_fk" FOREIGN KEY ("defect_task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defects" ADD CONSTRAINT "defects_found_by_run_id_agent_runs_id_fk" FOREIGN KEY ("found_by_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "defects" ADD CONSTRAINT "defects_last_checked_run_id_agent_runs_id_fk" FOREIGN KEY ("last_checked_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_loops" ADD CONSTRAINT "qa_loops_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_loops" ADD CONSTRAINT "qa_loops_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "defects_source_task_idx" ON "defects" USING btree ("source_task_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "defects_defect_task_idx" ON "defects" USING btree ("defect_task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "defects_one_open_per_case_idx" ON "defects" USING btree ("source_task_id","test_case_key") WHERE "defects"."status" in ('open', 'escalated');--> statement-breakpoint
CREATE INDEX "qa_loops_project_idx" ON "qa_loops" USING btree ("project_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "qa_loops_one_active_per_task_idx" ON "qa_loops" USING btree ("task_id") WHERE "qa_loops"."status" = 'active';--> statement-breakpoint
CREATE INDEX "tasks_parent_idx" ON "tasks" USING btree ("parent_task_id");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_outcome_check" CHECK ("agent_runs"."outcome" is null or "agent_runs"."outcome" in ('clarification_needed', 'plan', 'implemented', 'needs_review', 'blocked', 'qa_passed', 'qa_failed'));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_type_check" CHECK ("documents"."type" in ('brief', 'clarification_request', 'clarification_response', 'requirements', 'project_plan', 'implementation_report', 'qa_test_plan', 'qa_report'));--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_type_check" CHECK ("task_events"."event_type" in ('task.created', 'task.assigned', 'task.status_changed', 'task.dependency_added', 'task.dependency_removed', 'task.qa_completed', 'task.defect_reported', 'task.escalated'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_kind_check" CHECK ("tasks"."kind" in ('work', 'defect'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_defect_has_parent_check" CHECK ("tasks"."kind" <> 'defect' or "tasks"."parent_task_id" is not null);