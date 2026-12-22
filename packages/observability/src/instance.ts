import { randomUUID } from "node:crypto";

/**
 * Identity of this process for heartbeats and run ownership (ADR-014). A run is owned by the
 * instance that executes it; if that instance stops beating, the run is orphaned.
 */
export const INSTANCE_ID = randomUUID();
