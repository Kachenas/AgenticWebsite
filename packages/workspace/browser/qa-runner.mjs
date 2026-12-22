// Atlas QA runner, executed INSIDE the QA browser container (ADR-010).
//
// Reads {"baseUrl","plan","stepTimeoutMs","caseTimeoutMs"} as JSON on stdin, executes each test
// case in a fresh Chromium context, writes screenshots and traces to /artifacts, and prints one
// JSON result object on stdout. The plan is declarative (no scripts): every action below is a
// fixed operation, and requests to anything but the preview origin are aborted.
import fs from "node:fs";
import path from "node:path";

import { chromium } from "playwright-core";

const ARTIFACTS = "/artifacts";
const VIEWPORTS = { desktop: [1280, 800], tablet: [820, 1180], mobile: [390, 844] };
const MAX_LIST = 50;

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function short(message) {
  const first =
    String(message ?? "")
      .split("\n")
      .find((line) => line.trim().length > 0) ?? "";
  return first.replace(/\s+/g, " ").trim().slice(0, 500);
}

function describeTarget(t) {
  if (t.role) return `${t.role}${t.name ? ` "${t.name}"` : ""}`;
  for (const key of ["text", "label", "placeholder", "testId", "css"]) {
    if (t[key] !== undefined) return `${key} "${t[key]}"`;
  }
  return "element";
}

function locate(page, t) {
  if (t.role) return page.getByRole(t.role, t.name ? { name: t.name } : {}).first();
  if (t.text !== undefined) return page.getByText(t.text).first();
  if (t.label !== undefined) return page.getByLabel(t.label).first();
  if (t.placeholder !== undefined) return page.getByPlaceholder(t.placeholder).first();
  if (t.testId !== undefined) return page.getByTestId(t.testId).first();
  return page.locator(t.css).first();
}

async function poll(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await check();
    if (last.ok) return;
    if (Date.now() > deadline) throw new Error(last.message);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function runStep(page, step, state, stepTimeoutMs) {
  switch (step.action) {
    case "goto": {
      const response = await page.goto(step.path, { waitUntil: "load", timeout: stepTimeoutMs });
      const status = response?.status() ?? 0;
      if (status === 0 || status >= 400)
        throw new Error(`GET ${step.path} returned ${status || "no response"}`);
      return;
    }
    case "click":
      return locate(page, step.target).click();
    case "fill":
      return locate(page, step.target).fill(step.value);
    case "press":
      return locate(page, step.target).press(step.key);
    case "select":
      await locate(page, step.target).selectOption(step.value);
      return;
    case "expectVisible":
      try {
        await locate(page, step.target).waitFor({ state: "visible", timeout: stepTimeoutMs });
      } catch {
        throw new Error(
          `Expected ${describeTarget(step.target)} to be visible, but it was not found`,
        );
      }
      return;
    case "expectHidden":
      try {
        await locate(page, step.target).waitFor({ state: "hidden", timeout: stepTimeoutMs });
      } catch {
        throw new Error(`Expected ${describeTarget(step.target)} to be hidden, but it is visible`);
      }
      return;
    case "expectText": {
      const locator = locate(page, step.target);
      return poll(async () => {
        const content = (await locator.textContent({ timeout: 1_000 }).catch(() => null)) ?? "";
        return {
          ok: content.includes(step.text),
          message: `Expected ${describeTarget(step.target)} to contain "${step.text}", got "${content.trim().slice(0, 200)}"`,
        };
      }, stepTimeoutMs);
    }
    case "expectTitle":
      return poll(async () => {
        const title = await page.title();
        return {
          ok: title.includes(step.text),
          message: `Expected the title to contain "${step.text}", got "${title}"`,
        };
      }, stepTimeoutMs);
    case "expectUrl":
      return poll(async () => {
        const current = new URL(page.url()).pathname;
        return {
          ok: current === step.path,
          message: `Expected to be on ${step.path}, but on ${current}`,
        };
      }, stepTimeoutMs);
    case "expectNoConsoleErrors":
      if (state.consoleErrors.length > 0) {
        throw new Error(`Console errors: ${state.consoleErrors.slice(0, 3).join(" | ")}`);
      }
      return;
    case "expectNoFailedRequests":
      if (state.failedRequests.length > 0) {
        throw new Error(`Failed requests: ${state.failedRequests.slice(0, 3).join(" | ")}`);
      }
      return;
    case "screenshot": {
      const file = `${state.key}-${step.name}.png`;
      await page.screenshot({ path: path.join(ARTIFACTS, file), fullPage: true });
      state.screenshots.push({ name: step.name, file });
      return;
    }
    default:
      throw new Error(`Unknown action ${String(step.action)}`);
  }
}

async function runCase(browser, testCase, input) {
  const started = Date.now();
  const origin = new URL(input.baseUrl).origin;
  const [width, height] = VIEWPORTS[testCase.viewport] ?? VIEWPORTS.desktop;
  const state = { key: testCase.key, consoleErrors: [], failedRequests: [], screenshots: [] };
  const result = {
    key: testCase.key,
    status: "passed",
    failedStep: null,
    error: null,
    durationMs: 0,
    finalPath: null,
    screenshots: state.screenshots,
    trace: null,
    consoleErrors: state.consoleErrors,
    failedRequests: state.failedRequests,
  };

  let context;
  try {
    context = await browser.newContext({
      baseURL: input.baseUrl,
      viewport: { width, height },
      isMobile: testCase.viewport === "mobile",
      hasTouch: testCase.viewport !== "desktop",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    // Only the preview is reachable; abort anything else (defence in depth: no network anyway).
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort("blockedbyclient"),
    );
    await context.tracing.start({ screenshots: true, snapshots: true });
    const page = await context.newPage();
    page.setDefaultTimeout(input.stepTimeoutMs);
    const pathOf = (url) => {
      try {
        const u = new URL(url);
        return u.origin === origin ? u.pathname : u.origin;
      } catch {
        return "?";
      }
    };
    page.on("console", (m) => {
      if (m.type() === "error" && state.consoleErrors.length < MAX_LIST)
        state.consoleErrors.push(short(m.text()));
    });
    page.on("pageerror", (e) => {
      if (state.consoleErrors.length < MAX_LIST) state.consoleErrors.push(short(e.message));
    });
    page.on("requestfailed", (r) => {
      if (state.failedRequests.length < MAX_LIST) {
        state.failedRequests.push(
          `${r.method()} ${pathOf(r.url())} ${r.failure()?.errorText ?? "failed"}`,
        );
      }
    });
    page.on("response", (r) => {
      if (r.status() >= 400 && state.failedRequests.length < MAX_LIST) {
        state.failedRequests.push(`${r.status()} ${r.request().method()} ${pathOf(r.url())}`);
      }
    });

    const deadline = started + input.caseTimeoutMs;
    for (const [index, step] of testCase.steps.entries()) {
      try {
        if (Date.now() > deadline) throw new Error("The test case exceeded its time limit");
        await runStep(page, step, state, input.stepTimeoutMs);
      } catch (error) {
        result.status = "failed";
        result.failedStep = index;
        result.error = short(error?.message ?? error);
        await page
          .screenshot({ path: path.join(ARTIFACTS, `${testCase.key}-failure.png`), fullPage: true })
          .then(() =>
            state.screenshots.push({ name: "failure", file: `${testCase.key}-failure.png` }),
          )
          .catch(() => undefined);
        break;
      }
    }
    try {
      result.finalPath = new URL(page.url()).pathname;
    } catch {
      result.finalPath = null;
    }
    if (result.status === "failed") {
      const trace = `${testCase.key}-trace.zip`;
      await context.tracing.stop({ path: path.join(ARTIFACTS, trace) });
      result.trace = trace;
    } else {
      await context.tracing.stop();
    }
  } catch (error) {
    // The case could not run at all (browser or context failure): not a product defect.
    result.status = "error";
    result.error = short(error?.message ?? error);
  } finally {
    await context?.close().catch(() => undefined);
  }
  result.durationMs = Date.now() - started;
  return result;
}

const input = JSON.parse(await readStdin());
fs.mkdirSync(ARTIFACTS, { recursive: true });
const browser = await chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
const cases = [];
try {
  for (const testCase of input.plan.cases) cases.push(await runCase(browser, testCase, input));
} finally {
  await browser.close().catch(() => undefined);
}
process.stdout.write(JSON.stringify({ browser: `chromium ${browser.version()}`, cases }));
