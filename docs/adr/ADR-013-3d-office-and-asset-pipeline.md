# ADR-013: The 3D office, its asset pipeline, and state-driven avatars

- **Status:** Accepted
- **Date:** 2026-12-22
- **Deciders:** Technical lead (proposal); project owner (approved 2026-12-22)

## Context

Phase 8 adds the interactive virtual office as a visualization of real Atlas activity
(IMPLEMENTATION_PLAN.md Phase 8). ARCHITECTURE.md §10 sets these requirements:

- Three.js inside the Vue office;
- an orthographic, isometric-style camera;
- the rooms of §10.2;
- the status-to-animation mapping of §10.3;
- the performance rules of §10.4.

PROJECT.md §1 adds that the 3D office must never fabricate activity.

The acceptance criteria are:

- the office loads without blocking core dashboard functions;
- agents are placed by role or room;
- avatar state changes only in response to backend state;
- selecting an avatar shows agent, task and run data;
- the UI stays usable when 3D assets fail;
- performance is measured on the target machine.

ARCHITECTURE.md §16 and the ADR index list "3D asset pipeline (Phase 8)" as a decision still
to be recorded.

## Decision

1. **The office reads the same state as the dashboard.**
   - The office view loads agents, each agent's recent runs, the tasks of active or latest runs,
     and pending approvals from the API.
   - It re-fetches on realtime events, exactly like the other views (ADR-012).
   - `derivePresence` is a pure function that turns those records into what is shown:
     - the newest unfinished run's status;
     - otherwise `completed` or `failed` for 8 s after a run's persisted `endedAt` (the "brief
       celebration, then idle" of §10.3);
     - otherwise `idle`.
     - Roles Atlas cannot run yet (`executionEnabled: false`) show as `offline`, in a neutral
       tone, with the reason "not executable yet".
   - The scene only draws presences it is given. Animations never feed back into state and are
     never evidence of work.
2. **Asset pipeline: generated glTF, with replaceable conventions.**
   - `environment.ts` builds the office (floors, low partitions, furniture) from the floor-plan
     data in `layout.ts`. `avatar.ts` builds the avatar: one skinned mesh on a seven-bone rig,
     with one animation clip per state in §10.3.
   - `build-assets.ts` exports both to `office.glb` and `avatar.glb`, which are committed. A
     unit test regenerates them and fails if the committed bytes differ.
     `pnpm --filter @atlas/office assets:build` rewrites them.
   - The runtime depends only on these conventions, which it checks on load:
     - `Room_<id>` groups;
     - `Workstation_<id>` anchors (an avatar sits at the origin, facing local +z);
     - the bones `Hips`, `Torso`, `Head`, `ArmL`/`ForearmL`, `ArmR`/`ForearmR`;
     - the materials `Shirt` and `StatusOrb`;
     - the clip names.
   - A hand-made Blender export can therefore replace either file without code changes.
     Today's budgets are 200 KB for the office and 100 KB for the avatar, both checked by tests.
3. **Lazy, isolated loading.**
   - `/office` is a lazy route.
   - three.js and the models load through a dynamic import only after the view mounts. The
     roster, profile and room navigation work before (and without) the scene.
   - The e2e test checks that the entry bundle contains no three.js and that no 3D request is
     made before the office opens.
4. **Fallback and non-3D mode.**
   - A floor-plan view shows the same rooms, agents and indicators as plain HTML. It is
     selectable at any time and remembered.
   - It is also used automatically in these cases:
     - WebGL 2 is unavailable;
     - an asset fails to download, parse or validate;
     - the WebGL context is lost.
   - Each case shows a readable reason and a "Try again" action.
5. **Interaction and indicators.**
   - **Camera:** an orthographic camera with a fixed south-east isometric view. Each room has a
     framing for room navigation; drag pans and the wheel zooms.
   - **Selection:** clicking uses raycasts against per-avatar hit boxes. Avatar labels are HTML
     buttons, so selection also works from the keyboard.
   - **Labels and indicators:** labels show name, status and current task as text; data is never
     injected as HTML. Rooms show counts of unfinished runs, and the executive office shows
     pending approvals.
   - **Profile:** selecting an agent shows its role, model, current task with a link to its
     project, the run (status, outcome, prompt version, tokens) and recent runs.
6. **Performance (ARCHITECTURE.md §10.4).**
   - Repeated furniture is drawn instanced, from one shared unit geometry and a few materials.
   - Each avatar takes two draw calls: body with vertex colours, plus its own shirt material.
   - The pixel ratio is capped at 2 and avatars are never frustum-culled (skinned bounds).
   - Reduced motion holds a still pose and renders only on change.
   - A Performance panel (`?perf` or the checkbox) shows frame rate, 95th-percentile frame time,
     draw calls, triangles, time to first frame, asset sizes and load times, and instanced
     groups.

## Measurements

| Environment                                                                    | Pixel ratio |         Frame rate | p95 frame time | Draw calls | Triangles |                            Ready |
| ------------------------------------------------------------------------------ | ----------: | -----------------: | -------------: | ---------: | --------: | -------------------------------: |
| Target machine: MacBook Pro, Apple M4 (ANGLE Metal), Chrome headless, 1440×900 |           2 | 60 fps (vsync cap) |        16.8 ms |         53 |     13.2k | 240 ms first visit, 60 ms cached |
| Same, Engineering room framed                                                  |           2 |             60 fps |        16.7 ms |         52 |     13.2k |                                — |
| e2e container (Chromium, SwiftShader software GL)                              |           1 |            ≈23 fps |         ≈50 ms |         54 |     13.2k |                           ≈60 ms |

- The models download as 35 KB (office) and 93 KB (avatar).
- Moving the avatar from 15 rigid meshes to one skinned mesh cut draw calls from 222 to 54.
- The e2e test asserts a frame rate above 0 and fewer than 150 draw calls. Software rendering
  in the container is a floor, not the target figure.

## Alternatives considered

- **Procedural scene at runtime, no GLB.** Smaller pipeline, but it leaves no replacement path
  for real art and no asset to budget or validate. Generating the GLB from code keeps both.
- **Rigid avatars (one mesh per body part).** Simpler, but 15 draw calls per avatar, doubled by
  the shadow pass. It also could not load the skinned avatars artists produce.
- **Inferring activity from events alone (for example "typing" while tool calls stream).**
  Rejected: state comes from persisted runs. Events only trigger a re-fetch, so missed events
  cannot leave an avatar animating.
- **A 3D UI framework (TresJS, react-three-fiber style).** An extra abstraction and dependency
  for a single scene; a small imperative scene class owned by one Vue component is enough.

## Consequences

- **Dependencies:** `three` (pinned `~0.187`, old enough for the release-age policy) and
  `@types/three` are added to `@atlas/office`. three.js is a lazy chunk of about 650 KB
  (about 165 KB gzipped).
- **Process:** changing the layout or the avatar means regenerating and committing the GLBs;
  the test enforces it.
- **Agents and security:** no new API, data or permissions. The office reads existing endpoints
  with the owner session (ADR-011), and agent text is rendered as text only.
- **Follow-ups:**
  - per-agent avatar variety;
  - more than one agent of a role (spare engineering desk `engineering-3` exists);
  - showing meeting-room collaboration once multi-agent reviews exist;
  - measuring a headed browser on battery.
