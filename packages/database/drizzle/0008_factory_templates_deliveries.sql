CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"task_id" uuid,
	"workspace_id" uuid NOT NULL,
	"branch" text NOT NULL,
	"head" text,
	"template_id" text,
	"status" text DEFAULT 'building' NOT NULL,
	"checks_passed" boolean,
	"package_artifact_id" uuid,
	"report_document_id" uuid,
	"preview_url" text,
	"error" jsonb,
	"created_by_type" text NOT NULL,
	"created_by_id" text NOT NULL,
	"instance_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "deliveries_status_check" CHECK ("deliveries"."status" in ('building', 'ready', 'failed')),
	CONSTRAINT "deliveries_created_by_type_check" CHECK ("deliveries"."created_by_type" in ('user', 'agent', 'system'))
);
--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_type_check";--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "template_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "template_version" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "template_rationale" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "template_selected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "scaffold" jsonb;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_package_artifact_id_artifacts_id_fk" FOREIGN KEY ("package_artifact_id") REFERENCES "public"."artifacts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_report_document_id_documents_id_fk" FOREIGN KEY ("report_document_id") REFERENCES "public"."documents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deliveries_project_created_idx" ON "deliveries" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "deliveries_one_building_per_project_idx" ON "deliveries" USING btree ("project_id") WHERE "deliveries"."status" = 'building';--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_type_check" CHECK ("documents"."type" in ('brief', 'clarification_request', 'clarification_response', 'requirements', 'project_plan', 'implementation_report', 'qa_test_plan', 'qa_report', 'delivery_report'));