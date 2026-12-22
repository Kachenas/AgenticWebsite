export {
  DEFAULT_TEMPLATES_DIR,
  LOCAL_WORKSPACE_ENVIRONMENT,
  TemplateCatalog,
  templateAvailability,
  templateOptions,
  type CatalogEntry,
  type TemplateOption,
} from "./catalog.js";
export {
  LOCK_PATH,
  MAX_TEMPLATE_FILE_BYTES,
  TemplateError,
  contentHashOf,
  gitBlobId,
  isCustomizable,
  matchesGlob,
  resolveTemplateFiles,
  type TemplateFile,
} from "./files.js";
export {
  classifyFiles,
  parseLsTree,
  renderScaffold,
  seedProjectName,
  type FileClassification,
  type RenderedScaffold,
  type ScaffoldParams,
} from "./scaffold.js";
export { createTar, createTarGz, type TarEntry } from "./tar.js";
