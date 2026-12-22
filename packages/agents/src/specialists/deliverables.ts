import { agentTaskOutputSchema } from "@atlas/contracts";
import { z } from "zod";

/**
 * Role-specific deliverables wrapped in the AGENTS.md §3 output envelope. These are wire schemas
 * for structured output: no refinements; semantic checks belong to the executing runtime.
 */

export const designDeliverableSchema = z.strictObject({
  brandDirection: z.string(),
  designTokens: z.strictObject({
    colors: z.array(z.strictObject({ name: z.string(), value: z.string(), usage: z.string() })),
    typography: z.array(
      z.strictObject({
        name: z.string(),
        fontFamily: z.string(),
        size: z.string(),
        weight: z.string(),
      }),
    ),
    spacing: z.array(z.strictObject({ name: z.string(), value: z.string() })),
    radius: z.array(z.strictObject({ name: z.string(), value: z.string() })),
  }),
  sitemap: z.array(
    z.strictObject({
      id: z.string(),
      name: z.string(),
      purpose: z.string(),
      sections: z.array(z.string()),
    }),
  ),
  components: z.array(
    z.strictObject({ name: z.string(), purpose: z.string(), states: z.array(z.string()) }),
  ),
  responsiveGuidelines: z.array(z.string()),
  accessibilityChecklist: z.array(z.string()),
  assetRequirements: z.array(
    z.strictObject({
      description: z.string(),
      source: z.enum(["client", "licensed_stock", "placeholder", "generated"]),
    }),
  ),
  openQuestions: z.array(z.string()),
});

export const architectureDeliverableSchema = z.strictObject({
  overview: z.string(),
  stack: z.array(z.strictObject({ layer: z.string(), choice: z.string(), rationale: z.string() })),
  dataEntities: z.array(
    z.strictObject({ name: z.string(), fields: z.array(z.string()), notes: z.string() }),
  ),
  apiContracts: z.array(
    z.strictObject({ method: z.string(), path: z.string(), purpose: z.string(), auth: z.string() }),
  ),
  integrations: z.array(
    z.strictObject({ name: z.string(), purpose: z.string(), risk: z.string() }),
  ),
  securityConsiderations: z.array(z.string()),
  adrProposals: z.array(
    z.strictObject({ title: z.string(), decision: z.string(), rationale: z.string() }),
  ),
  implementationNotes: z.array(z.string()),
});

export const qaDeliverableSchema = z.strictObject({
  testPlan: z.array(
    z.strictObject({
      id: z.string(),
      criterion: z.string(),
      steps: z.array(z.string()),
      expected: z.string(),
      viewport: z.enum(["mobile", "tablet", "desktop", "any"]),
    }),
  ),
  results: z.array(
    z.strictObject({
      caseId: z.string(),
      result: z.enum(["pass", "fail", "not_run"]),
      evidenceRef: z.string().nullable(),
    }),
  ),
  defects: z.array(
    z.strictObject({
      title: z.string(),
      severity: z.enum(["critical", "major", "minor", "trivial"]),
      reproductionSteps: z.array(z.string()),
      expected: z.string(),
      actual: z.string(),
      evidenceRefs: z.array(z.string()),
    }),
  ),
  limitations: z.array(z.string()),
});

export const reviewDeliverableSchema = z.strictObject({
  recommendation: z.enum(["approve", "revise"]),
  findings: z.array(
    z.strictObject({
      severity: z.enum(["blocking", "major", "minor", "nit"]),
      file: z.string(),
      line: z.number().int().nullable(),
      issue: z.string(),
      suggestion: z.string(),
    }),
  ),
  acceptanceCoverage: z.array(
    z.strictObject({ criterion: z.string(), covered: z.boolean(), note: z.string() }),
  ),
});

export const developerDeliverableSchema = z.strictObject({
  changedFiles: z.array(z.string()),
  commandsRun: z.array(
    z.strictObject({ command: z.string(), exitCode: z.number().int(), summary: z.string() }),
  ),
  knownLimitations: z.array(z.string()),
});

export const devopsDeliverableSchema = z.strictObject({
  changedFiles: z.array(z.string()),
  environments: z.array(z.string()),
  healthChecks: z.array(z.string()),
  rollbackProcedure: z.string(),
});

export const SPECIALIST_OUTPUT_SCHEMAS = {
  "design-output.v1": agentTaskOutputSchema(designDeliverableSchema),
  "architecture-output.v1": agentTaskOutputSchema(architectureDeliverableSchema),
  "qa-output.v1": agentTaskOutputSchema(qaDeliverableSchema),
  "review-output.v1": agentTaskOutputSchema(reviewDeliverableSchema),
  "developer-output.v1": agentTaskOutputSchema(developerDeliverableSchema),
  "devops-output.v1": agentTaskOutputSchema(devopsDeliverableSchema),
} as const;
export type SpecialistOutputSchemaId = keyof typeof SPECIALIST_OUTPUT_SCHEMAS;
