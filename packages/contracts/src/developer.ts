import { z } from "zod";

/**
 * Persisted input of a Full-stack Developer run (Phase 5, ADR-009). References only: the
 * handoff is rebuilt from the task, and code lives in the workspace, never in the run record.
 */
export const developerRunInputSchema = z.strictObject({
  kind: z.literal("developer_task"),
  taskId: z.uuid(),
  workspaceId: z.uuid().nullable(),
  /** Git branch the work is done on, e.g. `atlas/task-t3`. */
  branch: z.string(),
  /** Commit the branch started from, once the worktree exists. */
  baseCommit: z.string().nullable(),
  /** Context reference ids from the handoff (documents, dependency tasks). */
  contextRefIds: z.array(z.string()),
});
export type DeveloperRunInput = z.infer<typeof developerRunInputSchema>;
