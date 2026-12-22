import type { EvalSuite } from "../types.js";
import { projectManagerSuite } from "./project-manager.js";
import { qaSuite } from "./qa.js";

/** Every evaluation suite, keyed by the `evaluationSuiteId` in the agent registry. */
export const SUITES: readonly EvalSuite[] = [projectManagerSuite, qaSuite];

export { projectManagerSuite, qaSuite };
