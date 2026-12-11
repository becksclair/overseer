import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const marker = process.env.SKY_BOX_RUN_ID;
if (!marker) throw new Error("Run mise run desktop:qa from the worktree to use its guest.");
const build = resolve("dist/desktop-qa");
const interactive = process.argv.includes("--interactive");
process.env.PLAYWRIGHT_BROWSERS_PATH = join(build, "media");
const require = createRequire(import.meta.url);
const { _electron } = require(join(build, "playwright-core"));
const home = await mkdtemp(join(tmpdir(), "overseer-guest-qa-"));
const token = randomUUID();
const fixture = spawn(join(build, "control-fixture"), [join(home, "sessions.sqlite"), marker], {
  cwd: home,
  env: { HOME: home, PATH: "/usr/bin:/bin", OVERSEER_CONTROL_TOKEN: token },
  stdio: ["ignore", "pipe", "inherit"],
});
const exited = once(fixture, "exit");
let app;
async function closeApp() {
  if (!app) return;
  const child = app.process();
  const ended =
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  try {
    // The production shell normally hides on close. Destroy only this fixture's
    // windows to finish their recordings before the Electron process exits.
    const quit = app
      .evaluate(({ app: application, BrowserWindow }) => {
        for (const window of BrowserWindow.getAllWindows()) window.destroy();
        setImmediate(() => application.exit(0));
      })
      .catch(() => undefined);
    await Promise.race([
      Promise.all([quit, ended]),
      delay(15000, undefined, { ref: false }).then(() => {
        throw new Error("Guest Electron did not exit within 15 seconds");
      }),
    ]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await ended;
    }
    app = undefined;
  }
}
try {
  const lines = createInterface({ input: fixture.stdout });
  const [line] = await Promise.race([
    once(lines, "line", { signal: AbortSignal.timeout(20000) }),
    exited.then(([code]) => {
      throw new Error(`Fixture exited early (${code})`);
    }),
  ]);
  const { port } = JSON.parse(line);
  assert(Number.isInteger(port) && port > 0);
  app = await _electron.launch({
    ...(interactive
      ? {}
      : { recordVideo: { dir: join(home, "video"), size: { width: 520, height: 720 } } }),
    executablePath: join(build, "Electron.app/Contents/MacOS/Electron"),
    args: [resolve("apps/desktop"), `--user-data-dir=${join(home, "profile")}`],
    env: {
      HOME: home,
      PATH: "/usr/bin:/bin",
      OVERSEER_CONTROL_URL: `ws://127.0.0.1:${port}/v1/control`,
      OVERSEER_CONTROL_TOKEN: token,
    },
  });
  // Electron can create the floating voice bubble before the main window.
  await app.firstWindow();
  const deadline = Date.now() + 20000;
  let page;
  while (!page && Date.now() < deadline) {
    page = app.windows().find((window) => window.url().endsWith("/renderer.html"));
    if (!page) await delay(100);
  }
  assert(page, "Main renderer did not open");
  const browse = page.getByRole("button", { name: "Open navigation menu" });
  await browse.waitFor({ state: "visible" });
  // Hold each verified state long enough to read in the recording.
  if (!interactive) await delay(800);
  await browse.click();
  await page.getByRole("menuitem", { name: "Sessions", exact: true }).click();
  const card = page.locator(`[role="option"][data-session-id="${marker}"]`);
  await card.waitFor({ state: "visible" });
  if (interactive) {
    await writeFile(process.env.SKY_BOX_READY_FILE, marker);
    await Promise.race([once(process, "SIGTERM"), once(process, "SIGINT"), once(app, "close")]);
  } else {
    await card.focus();
    await page.keyboard.press("Tab");
    assert(await card.evaluate((element) => element !== document.activeElement));
    await page.keyboard.press("Shift+Tab");
    assert(await card.evaluate((element) => element === document.activeElement));
    await page.keyboard.press("Enter");
    await page.waitForFunction(
      (id) =>
        document.querySelector(`[data-session-id="${id}"]`)?.getAttribute("aria-selected") ===
        "true",
      marker,
    );
    await page.waitForFunction(
      (id) => document.activeElement?.getAttribute("data-session-id") === id,
      marker,
      { timeout: 5000 },
    );
    await mkdir("test-results", { recursive: true });
    await page.screenshot({ path: "test-results/session-library.png" });
    await delay(1000);
    const video = page.video();
    assert(video, "Missing desktop recording");
    await closeApp();
    await video.saveAs("test-results/session-library.webm");
    await writeFile(
      "test-results/session-library.json",
      JSON.stringify({ marker, selected: true, focused: true, port }),
    );
  }
} catch (error) {
  await mkdir("test-results", { recursive: true });
  const windows = app?.windows() ?? [];
  await Promise.all(
    windows.map(async (window, index) => {
      await window
        .screenshot({ path: `test-results/window-${index}.png`, timeout: 3000 })
        .catch(() => undefined);
      await writeFile(
        `test-results/window-${index}.txt`,
        [
          window.url(),
          await window
            .locator("body")
            .innerText({ timeout: 3000 })
            .catch(() => ""),
        ].join("\n"),
      );
    }),
  );
  throw error;
} finally {
  await closeApp().catch(() => undefined);
  if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill("SIGTERM");
  await Promise.race([exited, delay(5000, undefined, { ref: false })]);
  if (fixture.exitCode === null && fixture.signalCode === null) {
    fixture.kill("SIGKILL");
    await exited;
  }
  await rm(home, { recursive: true, force: true });
}
