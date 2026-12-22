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

  // 11. Signing out ends the session.
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL(/\/login/);
  step("signed out");

  if (consoleErrors.some((e) => !e.includes("401")))
    throw new Error(`console errors: ${consoleErrors.join(" | ")}`);
  process.stdout.write(JSON.stringify({ ok: true, steps }));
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
