CREATE TABLE "task_dependencies" (
	"task_id" uuid NOT NULL,
	"depends_on_task_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_dependencies_pk" PRIMARY KEY("task_id","depends_on_task_id"),
	CONSTRAINT "task_dependencies_not_self_check" CHECK ("task_dependencies"."task_id" <> "task_dependencies"."depends_on_task_id")
);
--> statement-breakpoint
CREATE TABLE "task_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"correlation_id" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sequence" integer GENERATED ALWAYS AS IDENTITY (sequence name "task_events_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	CONSTRAINT "task_events_type_check" CHECK ("task_events"."event_type" in ('task.created', 'task.assigned', 'task.status_changed', 'task.dependency_added', 'task.dependency_removed')),
	CONSTRAINT "task_events_actor_type_check" CHECK ("task_events"."actor_type" in ('user', 'agent', 'system'))
);
--> statement-breakpoint
ALTER TABLE "workflow_events" DROP CONSTRAINT "workflow_events_type_check";--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "workflow_run_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "source_document_id" uuid;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "plan_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "milestone_key" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "completion_evidence" jsonb;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_depends_on_task_id_tasks_id_fk" FOREIGN KEY ("depends_on_task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_events" ADD CONSTRAINT "task_events_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_dependencies_depends_on_idx" ON "task_dependencies" USING btree ("depends_on_task_id");--> statement-breakpoint
CREATE INDEX "task_events_task_sequence_idx" ON "task_events" USING btree ("task_id","sequence");--> statement-breakpoint
CREATE INDEX "task_events_project_occurred_idx" ON "task_events" USING btree ("project_id","occurred_at");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_workflow_run_id_workflow_runs_id_fk" FOREIGN KEY ("workflow_run_id") REFERENCES "public"."workflow_runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_source_document_id_documents_id_fk" FOREIGN KEY ("source_document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_source_plan_key_idx" ON "tasks" USING btree ("source_document_id","plan_key");--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_type_check" CHECK ("workflow_events"."event_type" in ('workflow.started', 'workflow.phase_changed', 'workflow.waiting', 'workflow.resumed', 'workflow.pause_requested', 'workflow.paused', 'workflow.cancelled', 'workflow.completed', 'workflow.failed', 'workflow.recovered', 'approval.requested', 'approval.approved', 'approval.rejected', 'approval.revision_requested', 'clarification.answered', 'tasks.created'));