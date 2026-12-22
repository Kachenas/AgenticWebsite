import type { ToolName } from "@atlas/contracts";
import { z } from "zod";

/**
 * Validated tool specifications (AGENTS.md §5). Each input schema is the trust boundary for what
 * an agent can ask for; descriptions are shown to the model.
 */

const relativePath = z
  .string()
  .min(1)
  .max(1_024)
  .describe("Path relative to the task workspace root, e.g. src/index.html");

export const TOOL_SPECS = {
  "workspace.list_files": {
    description:
      "List files and directories in the task workspace (recursive, depth-limited). .git is hidden; node_modules is listed but not expanded.",
    input: z.strictObject({
      path: z.string().max(1_024).optional().describe("Directory to list; defaults to the root"),
      maxDepth: z.number().int().min(1).max(12).optional(),
    }),
    modifiesSource: false,
  },
  "workspace.read_file": {
    description: "Read a UTF-8 text file from the task workspace. Large files are truncated.",
    input: z.strictObject({ path: relativePath }),
    modifiesSource: false,
  },
  "workspace.write_file": {
    description:
      "Create or overwrite a file in the task workspace with the given UTF-8 content. Parent directories are created.",
    input: z.strictObject({ path: relativePath, content: z.string() }),
    modifiesSource: true,
  },
  "workspace.apply_patch": {
    description:
      "Apply a unified diff (as produced by `git diff`) to the task workspace. Paths are relative to the workspace root.",
    input: z.strictObject({ patch: z.string().min(1) }),
    modifiesSource: true,
  },
  "workspace.execute_command": {
    description:
      "Run one command in the workspace container as an argv array (no shell: pipes, redirects, and && do not work). There is no network. Installing dependencies, pushing, and merging are refused. Returns the exit code and bounded output.",
    input: z.strictObject({
      command: z.array(z.string()).min(1).max(64).describe('e.g. ["npm", "run", "build"]'),
      cwd: z.string().max(1_024).optional().describe("Working directory relative to the root"),
      timeoutSeconds: z.number().int().min(1).max(7_200).optional(),
    }),
    modifiesSource: true,
  },
  "workspace.run_tests": {
    description:
      "Run a package.json script (default: test) with npm and return the exit code and bounded output.",
    input: z.strictObject({
      script: z
        .string()
        .regex(/^[A-Za-z0-9:_-]{1,64}$/)
        .optional()
        .describe("Script name, e.g. test, lint, typecheck, build"),
    }),
    modifiesSource: true,
  },
  "workspace.git_status": {
    description: "Show the git status of the task branch (porcelain format).",
    input: z.strictObject({}),
    modifiesSource: false,
  },
  "workspace.git_diff": {
    description: "Show uncommitted changes on the task branch as a diff (or a summary with stat).",
    input: z.strictObject({ stat: z.boolean().optional() }),
    modifiesSource: false,
  },
} as const satisfies Partial<
  Record<ToolName, { description: string; input: z.ZodObject; modifiesSource: boolean }>
>;

export type ImplementedToolName = keyof typeof TOOL_SPECS;
export type ToolInput<N extends ImplementedToolName> = z.infer<(typeof TOOL_SPECS)[N]["input"]>;

export function isImplementedTool(name: string): name is ImplementedToolName {
  return Object.hasOwn(TOOL_SPECS, name);
}
