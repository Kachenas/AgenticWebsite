# ADR-015: Website factory, templates, and delivery packages

- **Status:** Accepted
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-22)

## Context

Phase 10 makes website delivery repeatable (IMPLEMENTATION_PLAN.md Phase 10). The plan asks for:

- three templates: a Vue marketing site, Vue + Laravel, and Vue + Node;
- template metadata and compatibility, build and test commands in manifests;
- template selection during planning, and a scaffold tool;
- artifact packaging with a delivery report, preview instructions, and an optional local
  preview URL.

The acceptance criteria are:

- an agent can select an approved template based on project requirements;
- the scaffold is reproducible;
- project-specific customization is isolated from the base template;
- the generated site builds and passes baseline checks;
- the delivery package contains source, docs, QA report, and known limitations.

Constraints from earlier decisions shape the design:

- Workspaces have **no network** and installing dependencies requires human approval, which is
  not built yet (ADR-009). A template that needs `npm install` or `composer install` cannot be
  built or checked inside a workspace.
- The host never touches workspace files directly: git and file access run inside the container
  (ADR-009). Repository content is untrusted.
- No live model calls are made until all phases are complete.

## Decision

1. **Templates live in `templates/`, built from shared layers.**
   - Each template has `templates/<id>/template.json` (a manifest validated by
     `templateManifestSchema` in `@atlas/contracts`) and its own `files/`.
   - Shared code lives in `templates/_layers/` and is applied first, optionally under a
     sub-directory (`into`). `vue-site` is the Vue site; `vue-contact-form` replaces its contact
     section with a form posting to `/api/contact`.
   - The manifest records: id, semantic version, status (`approved`, `experimental`,
     `deprecated`), stack, capabilities, what it suits and does not suit, required toolchains and
     whether building needs network, customization paths and guide, seeds, baseline checks
     (argv, never a shell), build output directory, preview spec, preview instructions, known
     limitations, and a pinned `contentHash`.
2. **Templates need no packages.** Vue 3.5 is vendored as its prebuilt runtime
   (`vue.runtime.esm-browser.prod.js`, MIT, with its licence) and components use render
   functions, so there is no bundler, no template compiler, and no `unsafe-eval`. The build,
   preview server, and tests are dependency-free Node scripts (`node --test`). Sites therefore
   build and pass their checks inside a workspace with no network.
3. **Three templates.**
   - `vue-marketing` (approved): a one-page marketing site driven by
     `src/content/site.json`, validated by the build (sections, navigation targets, alt text,
     language, URL). Static output, sitemap, robots, 404.
   - `vue-node` (approved): the same site plus a dependency-free Node server with
     `GET /api/health` and a validated `POST /api/contact` that stores inquiries, with API tests.
   - `vue-laravel` (**experimental**): the site in `frontend/` and a Laravel 12 API in
     `backend/`. Its backend needs PHP, Composer, and network for `composer install`, which
     workspaces do not have, so it is listed but **never selected**. Its PHP is syntax-checked;
     its Laravel tests have not been run by Atlas.
4. **Compatibility.** A template is _selectable_ when it is `approved` and _available_: the
   environment provides its toolchains (the local workspace image provides `node`, `npm`, and
   `git`, without network) and its files match the pinned `contentHash`. Edited template files
   make it unavailable until `pnpm templates verify --write` re-pins the hash (with a version
   bump when behaviour changes). The catalog is loaded at startup; a malformed manifest stops
   the API.
5. **The Project Manager selects the template with the plan.**
   - The prompt (`pm-brief-analysis-v3`) lists only the selectable templates, as facts
     (capabilities, what they suit and do not suit), never file contents. They are inside
     `<templates>` tags, escaped like other delimited input.
   - The output gains `template: { templateId, rationale }`, required with a plan when templates
     are offered. Validation rejects ids that were not offered, and the model gets one bounded
     repair, as for other validation problems.
   - The choice is stored in the plan document with the template version. The owner approves
     the plan and therefore the template. On approval the project records it (`projects.template_*`)
     and an audit entry `template.selected`. Changing a template after approval is a scope change
     (IMPLEMENTATION_PLAN.md §8).
6. **Reproducible scaffolds with a template lock.**
   - A scaffold is a pure function of the template files and the project name: base files are
     written byte for byte, customizable files receive their seeds (for example the site name),
     and `.atlas/template.lock.json` records every file's git blob id and role (`base` or
     `customizable`).
   - The scaffold is one commit on `main` of a new repository (it refuses a repository with work
     on `main`). Files are written inside the container by a fixed script that refuses paths
     outside the repository and never overwrites. The tree hash is recorded with the commit;
     two projects with the same template and name get the same tree.
   - Scaffolding happens automatically before the first developer task (task branches start
     from it), or on request with the baseline checks (`POST /projects/:id/scaffold`, the office's
     **Scaffold and check**). It is not an agent tool: agents cannot re-scaffold or choose
     another template. `pnpm templates scaffold <id> <dir>` writes the same files locally.
7. **Customization is isolated and measured.**
   - Each manifest names the project-specific paths (content, theme, images). The developer
     receives the template, its customization paths, and its checks as task context.
   - Deliveries compare the delivered tree with the lock **from the scaffold commit Atlas wrote**
     (its tree hash is verified), not with the branch's copy, which agents can edit. Files are
     classified as unchanged base, modified or removed base (divergence, listed as a limitation),
     customized, or added.
8. **Baseline checks** are the manifest's argv commands, run through the workspace command
   policy in a throwaway detached worktree at the delivered commit. A check whose toolchain is
   missing is `not_run` with the reason; failures are recorded, never hidden.
9. **Delivery packages** (`POST /projects/:id/deliveries`, optionally for a task's branch) are
   built in the background (one at a time per project):
   - source: a `git archive` of the delivered commit made inside the container and stored as is
     (Atlas never extracts archives on the host);
   - documents: the latest requirements and plan, and the task's implementation report;
   - QA: the task's latest QA report, acceptance results, and open defects;
   - the baseline check results and file classification;
   - preview instructions from the manifest;
   - known limitations, assembled from facts: failed or skipped checks, base-file divergence,
     missing or failing QA, QA run on a different commit, open defects, delivering `main`
     (task branches are not merged without approval), and the template's own limitations.

   The package is a deterministic `tar.gz` (`README.md`, `delivery.json`, `source.tar.gz`,
   `docs/`, `qa/`) stored as a `delivery_package` artifact; the report is also stored as a
   `delivery_report` document. Deliveries left building by a stopped process are failed at
   startup.

10. **Optional local preview.** With `LOCAL_PREVIEW_PORT` set, the built output (read through the
    workspace's file operations, text files only) is served on loopback at
    `http://p-<random token>.localhost:<port>/`. Every preview has its own origin, separate
    from the office and the API, with a restrictive CSP. Requests for any other host are refused
    (DNS rebinding). Off by default.
11. **QA uses the template's preview.** For a scaffolded project the default preview is the
    template's (`npm run preview`, which builds and serves on 127.0.0.1:4173 inside the
    workspace), unless a QA run asks for another.

## Alternatives considered

- **Vite and single-file components in the templates.** The usual Vue set-up, but it needs
  `npm install` in the workspace, which needs network and an approval flow that does not exist
  yet. Pre-installing template dependencies into the workspace image was also considered: it
  makes the image template-specific and large and moves dependency updates into image builds.
  Revisit when approved dependency installation exists (Phase 11/12).
- **Laravel built in the workspace.** Adding PHP to the image is easy, but `composer install`
  still needs network. Shipping vendored Laravel packages in the template is too large to keep
  reviewable. The template is kept as experimental instead of pretending it works.
- **A `template.scaffold` agent tool.** Rejected: scaffolding is a one-off, runtime-owned step
  tied to the approved plan. An agent tool would let a run re-scaffold or switch templates
  without approval.
- **Template choice by deterministic rules.** Simpler and free, but it cannot read a brief.
  The agent chooses, validation enforces the catalog, and the human approves; evaluation cases
  check the choice.
- **Packaging by extracting archives on the host, or zip files.** Rejected: extracting
  untrusted archives on the host invites path traversal. Atlas only writes archives, with its
  own minimal tar writer.

## Consequences

- **New package** `@atlas/templates`: catalog loading and validation, content hashes and git blob
  ids, compatibility, scaffold rendering, file classification, a deterministic tar writer, and
  the `pnpm templates` CLI (`list`, `verify [--write]`, `scaffold`).
- **Migration 0008:** `projects.template_id`, `template_version`, `template_rationale`,
  `template_selected_at`; `workspaces.scaffold`; a `deliveries` table (one building delivery per
  project); `delivery_report` document type.
- **Agent changes:** Project Manager 1.2.0, prompt `pm-brief-analysis-v3`, output schema
  `project-manager-output.v2`; `eval.project-manager.v1` dataset `2026-12-22.2` adds template
  selection cases (9 cases).
- **API:** `GET /templates`, `GET /templates/:id`, `GET /projects/:id/template`,
  `POST /projects/:id/scaffold`, `GET|POST /projects/:id/deliveries`, `GET /deliveries/:id`;
  packages download through `/artifacts/:id/content`. A `website-factory` heartbeat.
- **Office:** a Templates page, a Website panel on the project overview (template and rationale,
  scaffold and checks, deliveries and their reports), and **Package delivery** on tasks in
  review or completed.
- **New settings:** `TEMPLATES_DIR`, `LOCAL_PREVIEW_PORT`.
- **Security:** template files are trusted code reviewed in this repository and pinned by hash;
  everything produced in workspaces is still untrusted. Report values are rendered as text.
- **Follow-ups:**
  - Vite-based template variants and a buildable Laravel template once approved dependency
    installation and network egress exist;
  - template upgrades for existing projects (re-applying a newer base using the lock);
  - integrating task branches for delivery (merging needs the approval flow);
  - more templates (business sites, booking, admin portals; PROJECT.md §4).
