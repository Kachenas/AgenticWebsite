CREATE TABLE "workflow_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"workflow_run_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"correlation_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sequence" integer GENERATED ALWAYS AS IDENTITY (sequence name "workflow_events_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	CONSTRAINT "workflow_events_type_check" CHECK ("workflow_events"."event_type" in ('workflow.started', 'workflow.phase_changed', 'workflow.waiting', 'workflow.resumed', 'workflow.pause_requested', 'workflow.paused', 'workflow.cancelled', 'workflow.completed', 'workflow.failed', 'workflow.recovered', 'approval.requested', 'approval.approved', 'approval.rejected', 'approval.revision_requested', 'clarification.answered')),
	CONSTRAINT "workflow_events_actor_type_check" CHECK ("workflow_events"."actor_type" in ('user', 'agent', 'system'))
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "workflow_step" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "workflow_run_id" uuid;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "graph_version" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "outcome" text;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "pending_action" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "summary" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "pause_requested" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "error" jsonb;--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD COLUMN "correlation_id" text;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_workflow_run_id_workflow_runs_id_fk" FOREIGN KEY ("workflow_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_events_workflow_sequence_idx" ON "workflow_events" USING btree ("workflow_run_id","sequence");--> statement-breakpoint
CREATE INDEX "workflow_events_project_occurred_idx" ON "workflow_events" USING btree ("project_id","occurred_at");--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_workflow_run_id_workflow_runs_id_fk" FOREIGN KEY ("workflow_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_workflow_step_attempt_idx" ON "agent_runs" USING btree ("workflow_run_id","workflow_step","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_one_pending_per_workflow_idx" ON "approvals" USING btree ("workflow_run_id") WHERE "approvals"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_runs_one_active_per_project_idx" ON "workflow_runs" USING btree ("project_id","graph_name") WHERE "workflow_runs"."status" in ('running', 'waiting', 'paused');--> statement-breakpoint
ALTER TABLE "workflow_runs" ADD CONSTRAINT "workflow_runs_outcome_check" CHECK ("workflow_runs"."outcome" is null or "workflow_runs"."outcome" in ('approved', 'rejected'));