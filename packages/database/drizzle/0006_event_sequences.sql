ALTER TABLE "agent_events" ADD COLUMN "sequence" integer NOT NULL GENERATED ALWAYS AS IDENTITY (sequence name "agent_events_sequence_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1);--> statement-breakpoint
CREATE INDEX "agent_events_sequence_idx" ON "agent_events" USING btree ("sequence");--> statement-breakpoint
CREATE INDEX "task_events_sequence_idx" ON "task_events" USING btree ("sequence");--> statement-breakpoint
CREATE INDEX "workflow_events_sequence_idx" ON "workflow_events" USING btree ("sequence");