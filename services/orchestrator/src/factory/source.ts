import type { TemplateEnvironment } from "@atlas/contracts";
import type { TemplateCatalog } from "@atlas/templates";

/** The template catalog and the environment that decides which templates can be built (ADR-015). */
export interface TemplateSource {
  catalog: TemplateCatalog;
  environment: TemplateEnvironment;
}
