# ADR-002: Monorepo tooling, build, lint, and test conventions

- **Status:** Accepted
- **Date:** 2026-12-18
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-18)

## Context

PROJECT.md fixes pnpm workspaces + Turborepo, strict TypeScript, ESM, and requires unit and
integration tests, lint, and typecheck for every phase. It does not choose a test runner, a
TypeScript version, a package-naming scheme, or how internal packages are built and consumed.
Phase 0 needs these settled so every later package follows the same pattern.

## Decision

1. **Runtime and package manager.** Node.js `>=22.12` (`.nvmrc` → 24). pnpm is pinned through the
   `packageManager` field (`pnpm@11.29.1`) and provisioned with Corepack. pnpm 12 is not used
   because Corepack 0.34 (bundled with Node 24.5) cannot launch it.
2. **Workspace layout.** `apps/*`, `services/*`, `packages/*`, matching ARCHITECTURE.md §3.
   Packages are created only once they have a real consumer.
3. **Package naming.** Internal packages use the `@atlas/` scope, are `private`, and use `"type": "module"`.
4. **TypeScript 6.0.x (not 7.x).** Pinned with `~6.0.3`. TypeScript 7 (native port) is the current
   `latest`, but typescript-eslint 8 supports only `<6.1` because type-aware linting needs the
   JavaScript compiler API. Revisit when typescript-eslint supports TS 7.
5. **Shared config.** `@atlas/config` provides `tsconfig/base.json` (strict, `NodeNext`,
   `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`) and
   `tsconfig/node-library.json`, plus a flat ESLint config factory (`@atlas/config/eslint`) built on
   `typescript-eslint` `strictTypeChecked` + `stylisticTypeChecked`, `no-explicit-any: error`,
   `no-console: error` (use Pino), and `eslint-config-prettier`.
6. **Formatting.** Prettier at the repository root (`pnpm format` / `pnpm format:check`). The four
   source-of-truth documents are excluded from automatic reformatting.
7. **Build strategy.** Library packages compile with `tsc -p tsconfig.build.json` to `dist/` (ESM +
   `.d.ts`) and expose it through `exports`. `tsconfig.json` (includes tests) is used for
   `typecheck` with `--noEmit`. Turborepo runs `build`, `typecheck`, `lint`, and `test` with
   `dependsOn: ["^build"]`.
8. **Test runner: Vitest** for unit and integration tests in all TypeScript packages; Playwright
   remains the browser QA/E2E tool per PROJECT.md.

## Alternatives considered

- **Jest** — weaker native ESM/TypeScript support; Vitest aligns with Vite used by the office app.
- **`node:test`** — no extra dependency, but weaker ergonomics for mocking and Vue component tests.
- **Source-only internal packages (no build step)** — faster iteration, but Node services would need
  a TS loader at runtime and published types would drift from emitted JS. Can be revisited per package.
- **tsup/tsdown bundling** — unnecessary for internal Node libraries; `tsc` keeps output transparent.
- **TypeScript 7** — rejected for now (see Decision 4), not on merit.
- **Biome instead of ESLint + Prettier** — PROJECT.md / IMPLEMENTATION_PLAN.md name ESLint/Prettier.

## Consequences

- Every new package copies the `@atlas/contracts` pattern (`tsconfig.json`, `tsconfig.build.json`,
  `eslint.config.js`, `vitest.config.ts`, standard scripts).
- Vue packages (Phase 7) will need a browser/Vue variant of the tsconfig and ESLint config
  (`eslint-plugin-vue`, `vue-tsc`); that extension belongs to Phase 7.
- Strict type-aware linting is slower than syntax-only linting; Turborepo caching offsets this.
