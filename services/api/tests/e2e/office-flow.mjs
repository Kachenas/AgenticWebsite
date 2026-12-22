// Atlas Office end-to-end flow, executed in the QA browser container against a real API and the
// built office (Phase 7). Prints one JSON line with the steps passed; exits non-zero on failure.
import fs from "node:fs";

import { chromium } from "/opt/atlas/node_modules/playwright-core/index.mjs";

const BASE = process.env.BASE_URL;
const CONTROL = process.env.CONTROL_URL;
const TOKEN = process.env.TOKEN;
const OUT = "/out";
const steps = [];
const step = (name) => steps.push(name);
const api = (path, init = {}) =>
  fetch(`${BASE}/api${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
const control = (path) => fetch(`${CONTROL}${path}`, { method: "POST" }).then((r) => r.json());

const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
page.setDefaultTimeout(20_000);
const consoleErrors = [];
page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
// three.js and the office models must not load until the office is opened (Phase 8).
const lazyRequests = [];
page.on("request", (r) => {
  if (/\/assets\/(scene-[^/]*\.js|[^/]*\.glb)$/.test(new URL(r.url()).pathname))
    lazyRequests.push(r.url());
});
const AGENTS = [
  "project-manager",
  "ui-ux-designer",
  "software-architect",
  "full-stack-developer",
  "qa-engineer",
  "code-reviewer",
  "devops-engineer",
];
let perf;

try {
  // 1. Unauthenticated users land on sign-in; a wrong token is refused.
  await page.goto(`${BASE}/`);
  await page.waitForURL(/\/login/);
  await page.getByLabel("Access token").fill("wrong-token-wrong-token-wrong-token");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("alert").filter({ hasText: "Invalid access token" }).waitFor();
  await page.getByLabel("Access token").fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Projects" }).waitFor();
  await page.getByTestId("connection").filter({ hasText: "online" }).waitFor();
  step("signed in; live connection online");

  // 2. Create a project and submit a brief.
  await page.getByLabel("Project name").fill("Boutique hotel");
  await page.getByRole("button", { name: "Create project" }).click();
  await page.getByRole("heading", { name: "Boutique hotel" }).waitFor();
  const projectId = page.url().split("/projects/")[1];
  await page
    .getByLabel("Website brief")
    .fill(
      "Build a responsive marketing website for a boutique hotel with room listings, an inquiry form, gallery, location information, and an admin-managed content area.",
    );
  await page.getByRole("button", { name: "Submit brief to the Project Manager" }).click();
  step("project created; brief submitted");

  // 3. Clarification questions arrive live; answer them.
  await page.getByRole("heading", { name: "The Project Manager needs some answers" }).waitFor();
  for (const box of await page.locator('textarea[id^="q-"]').all()) {
    if ((await box.inputValue()).trim() === "")
      await box.fill("Two languages: English and Spanish.");
  }
  await page.getByRole("button", { name: "Send answers" }).click();
  step("clarifications answered");

  // 4. Review requirements and plan; approve.
  const review = page.getByTestId("plan-review");
  await review.waitFor();
  await review.getByRole("heading", { name: "Functional requirements" }).waitFor();
  await page.screenshot({ path: `${OUT}/plan-review.png`, fullPage: true });
  await page.getByRole("button", { name: "Approve plan" }).click();
  await page.getByTestId("task-T1").waitFor();
  step("plan approved; tasks shown");

  // 5. Board shows persisted state.
  const tasks = await (await api(`/projects/${projectId}/tasks`)).json();
  const t1 = tasks.items.find((t) => t.planKey === "T1");
  const ready = await page.getByTestId("task-T1").getByText("ready").count();
  if (ready !== 1 || t1.status !== "ready")
    throw new Error(`T1 should be ready (ui ${ready}, api ${t1.status})`);
  if ((await page.getByTestId("task-T2").getByText("pending").count()) !== 1)
    throw new Error("T2 should be pending");
  step("task statuses match the API");

  // 6. A change made elsewhere appears live (realtime event), without reloading.
  const moved = await api(`/tasks/${t1.id}/transition`, {
    method: "POST",
    body: JSON.stringify({ to: "in_progress", reason: "e2e" }),
  });
  if (!moved.ok) throw new Error(`transition failed ${moved.status}`);
  await page.locator(".column", { hasText: "In progress" }).getByTestId("task-T1").waitFor();
  step("live update without reload");

  // 7. Missed events: stop publishing, refuse and drop sockets, change state, then reconnect.
  await control("/pause");
  await page.getByTestId("connection").filter({ hasNotText: "online" }).waitFor();
  const blocked = await api(`/tasks/${t1.id}/transition`, {
    method: "POST",
    body: JSON.stringify({ to: "blocked", reason: "e2e offline change" }),
  });
  if (!blocked.ok) throw new Error(`transition failed ${blocked.status}`);
  // The change happened while disconnected and the publisher is stopped: no event will come.
  await control("/resume");
  await page.getByTestId("connection").filter({ hasText: "online" }).waitFor({ timeout: 30_000 });
  await page.locator(".column", { hasText: "Blocked" }).getByTestId("task-T1").waitFor();
  step("recovered after reconnect by re-fetching state");

  // 8. Activity timeline shows the history.
  await page.getByRole("tab", { name: "activity" }).click();
  await page.locator('[data-event-type="approval.approved"]').first().waitFor();
  await page.locator('[data-event-type="task.status_changed"]').first().waitFor();
  await page.screenshot({ path: `${OUT}/activity.png`, fullPage: true });
  step("activity timeline");

  // 9. Approval inbox is empty; agents directory lists the project manager.
  await page.getByRole("link", { name: "Approvals" }).click();
  await page.getByText("Nothing is waiting for you.").waitFor();
  await page.getByRole("link", { name: "Agents" }).click();
  await page.getByTestId("agent-project-manager").waitFor();
  step("approval inbox and agent directory");

  // 10. Approval decisions are authenticated server-side.
  const approvals = await (await api(`/projects/${projectId}/approvals`)).json();
  const anonymous = await fetch(`${BASE}/api/approvals/${approvals.items[0].id}/decision`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ decision: "approve" }),
  });
  if (anonymous.status !== 401) throw new Error(`anonymous decision returned ${anonymous.status}`);
  step("anonymous approval decision refused (401)");

  // 11. The 3D office: lazy, placed by role, driven only by backend state, safe to lose.
  if (lazyRequests.length > 0) throw new Error(`3D code loaded early: ${lazyRequests.join(", ")}`);
  await page.getByRole("link", { name: "Office", exact: true }).click();
  await page.getByTestId("roster-project-manager").waitFor();
  const stage = page.locator('[data-testid="office-stage"]');
  await stage.waitFor();
  await page
    .locator('[data-testid="office-stage"][data-state="ready"], [data-testid="office-failure"]')
    .first()
    .waitFor({ timeout: 30_000 });
  if ((await stage.getAttribute("data-state")) !== "ready")
    throw new Error(`3D office failed: ${await page.getByTestId("office-failure").innerText()}`);
  for (const key of AGENTS) await page.locator(`.office-label[data-agent="${key}"]`).waitFor();
  step("3D office loaded lazily; every agent placed");

  const canvasBox = await page.locator(".office-canvas").boundingBox();
  const at = async (key) => {
    const label = page.locator(`.office-label[data-agent="${key}"]`);
    return {
      x: Number(await label.getAttribute("data-x")),
      y: Number(await label.getAttribute("data-y")),
    };
  };
  const onCanvas = (p) => p.x >= 0 && p.y >= 0 && p.x <= canvasBox.width && p.y <= canvasBox.height;
  await page
    .getByRole("navigation", { name: "Rooms" })
    .getByRole("button", { name: "Executive office" })
    .click();
  await page.waitForTimeout(900);
  if (!onCanvas(await at("project-manager"))) throw new Error("PM is not in the executive office");
  for (const key of ["full-stack-developer", "qa-engineer", "devops-engineer"])
    if (onCanvas(await at(key))) throw new Error(`${key} is visible in the executive office`);
  step("agents sit in their role's room");

  // Nothing runs: the avatar stays idle (no invented activity).
  const pmLabel = (status) =>
    page.locator(
      `.office-label[data-agent="project-manager"]${status ? `[data-status="${status}"]` : ""}`,
    );
  await pmLabel("idle").waitFor({ timeout: 15_000 });
  for (let i = 0; i < 6; i++) {
    const status = await pmLabel().getAttribute("data-status");
    if (status !== "idle") throw new Error(`PM avatar shows ${status} with no run`);
    await page.waitForTimeout(250);
  }
  // Start a real (offline) Project Manager run elsewhere; the avatar must follow it.
  const other = await (
    await api("/projects", { method: "POST", body: JSON.stringify({ name: "Office e2e" }) })
  ).json();
  const started = await api(`/projects/${other.id}/workflows`, {
    method: "POST",
    body: JSON.stringify({
      brief:
        "Build a small portfolio website for a photographer with a gallery and a contact form.",
    }),
  });
  if (!started.ok) throw new Error(`workflow start failed ${started.status}`);
  await pmLabel("completed").waitFor({ timeout: 30_000 });
  const pmRuns = (await (await api("/agents/project-manager/runs?limit=1")).json()).items;
  if (pmRuns[0]?.status !== "completed" || pmRuns[0]?.projectId !== other.id)
    throw new Error(`PM avatar completed but the latest run is ${pmRuns[0]?.status}`);

  // Select the avatar by clicking it in the scene: the profile shows that run.
  const pm = await at("project-manager");
  await page.mouse.click(canvasBox.x + pm.x, canvasBox.y + pm.y);
  const profile = page.locator('[data-testid="agent-profile"][data-agent="project-manager"]');
  await profile.waitFor();
  const shownRun = await profile.getByTestId("profile-run").getAttribute("data-run");
  if (shownRun !== pmRuns[0].id)
    throw new Error(`profile shows run ${shownRun}, not ${pmRuns[0].id}`);
  await page.screenshot({ path: `${OUT}/office.png` });
  step("clicking an avatar shows its agent and current run");

  // The celebration is brief: back to idle once the persisted run has been over for a while.
  await pmLabel("idle").waitFor({ timeout: 20_000 });
  step("avatar state follows backend runs");

  // Performance, measured in this browser.
  await page
    .getByRole("navigation", { name: "Rooms" })
    .getByRole("button", { name: "Whole office" })
    .click();
  await page.getByLabel("Performance").check();
  await page.waitForTimeout(4_000);
  const perfPanel = page.getByTestId("office-perf");
  perf = {
    fps: Number(await perfPanel.getAttribute("data-fps")),
    frameMsP95: Number(await perfPanel.getAttribute("data-frame-p95")),
    drawCalls: Number(await perfPanel.getAttribute("data-draw-calls")),
    readyMs: Number(await perfPanel.getAttribute("data-ready-ms")),
  };
  await page.screenshot({ path: `${OUT}/office-overview.png` });
  step("performance measured");

  // If the 3D assets cannot load, the office falls back and the dashboard keeps working.
  const brokenContext = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  await brokenContext.addCookies(await page.context().cookies());
  const broken = await brokenContext.newPage();
  await broken.route("**/*.glb", (route) => route.abort());
  await broken.goto(`${BASE}/office`);
  await broken.getByTestId("office-failure").waitFor();
  await broken.getByTestId("floor-plan").locator('[data-agent="project-manager"]').waitFor();
  await broken.getByRole("link", { name: "Projects" }).click();
  await broken.getByRole("heading", { name: "Projects" }).waitFor();
  await brokenContext.close();
  step("3D asset failure falls back to the floor plan");

  // 12. Monitoring (Phase 9): heartbeats, spend against budgets, and a trace of a real request.
  await page.getByRole("link", { name: "Monitoring" }).click();
  await page.locator('[data-testid="components"] [data-component="api"]').waitFor();
  await page.getByTestId("spend").getByText("Boutique hotel").waitFor();
  const traceLink = page.getByTestId("recent-traces").locator("a").first();
  await traceLink.waitFor({ timeout: 15_000 });
  await traceLink.click();
  await page.locator(".waterfall .span-row").first().waitFor();
  await page.screenshot({ path: `${OUT}/monitoring-trace.png`, fullPage: true });
  await page.goto(`${BASE}/monitoring`);
  await page.getByTestId("agent-stats").getByText("project-manager").first().waitFor();
  await page.screenshot({ path: `${OUT}/monitoring.png`, fullPage: true });
  await page.goto(`${BASE}/projects/${projectId}`);
  await page.getByTestId("budget-panel").getByTestId("budget-state").waitFor();
  step("monitoring: components, budgets, and a request trace");

  // 13. Website factory (ADR-015): the approved plan selected a template; the catalog explains
  // which templates can be used.
  const website = page.getByTestId("website-panel");
  await website.getByTestId("selected-template").getByText("Vue site with Node API").waitFor();
  await website.getByTestId("scaffold-button").waitFor();
  await page.screenshot({ path: `${OUT}/website.png`, fullPage: true });
  await page.getByRole("link", { name: "Templates", exact: true }).click();
  await page.getByTestId("template-vue-marketing").getByText("selectable").waitFor();
  await page.getByTestId("template-vue-laravel").getByText("does not provide php").waitFor();
  await page.screenshot({ path: `${OUT}/templates.png`, fullPage: true });
  step("website template chosen with the plan; catalog shown");

  // 14. Signing out ends the session.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/login/);
  step("signed out");

  if (consoleErrors.some((e) => !e.includes("401")))
    throw new Error(`console errors: ${consoleErrors.join(" | ")}`);
  process.stdout.write(JSON.stringify({ ok: true, steps, perf }));
} catch (error) {
  await page.screenshot({ path: `${OUT}/failure.png`, fullPage: true }).catch(() => undefined);
  fs.writeFileSync(`${OUT}/failure.txt`, `${error?.stack ?? error}\nsteps: ${steps.join(" > ")}\n`);
  process.stdout.write(
    JSON.stringify({ ok: false, steps, error: String(error?.message ?? error) }),
  );
  process.exitCode = 1;
} finally {
  await browser.close();
}
