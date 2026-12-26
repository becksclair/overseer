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
import { proveCamera } from "./camera.mjs";
import { proveCarryOn } from "./carry-on.mjs";
import { proveAnalysisMode } from "./analysis.mjs";
import { proveLock } from "./lock.mjs";
import { openConversation, otherComputer, proveConversation } from "./conversation.mjs";
import { proveWaylandBubble } from "./wayland-bubble.mjs";

const marker = process.env.SKY_BOX_RUN_ID;
if (!marker) throw new Error("Run mise run desktop:qa from the worktree to use its guest.");
const build = resolve("dist/desktop-qa");
const interactive = process.argv.includes("--interactive");
const attachments = process.argv.includes("--attachments");
const media = process.argv.includes("--media");
const whatsapp = process.argv.includes("--whatsapp");
const phoneInbox = process.argv.includes("--phone-inbox");
const look = process.argv.includes("--look");
const apparition = process.argv.includes("--apparition");
const permissions = process.argv.includes("--permissions");
const shell = process.argv.includes("--shell");
const camera = process.argv.includes("--camera");
const simulate = process.argv.includes("--camera-sim");
const analysis = process.argv.includes("--analysis");
const workers = process.argv.includes("--workers");
const waylandBubble = process.argv.includes("--wayland-bubble");
const carryOn = process.argv.includes("--carry-on");
const lock = process.argv.includes("--lock");
const conversation = ![
  shell,
  workers,
  attachments,
  media,
  whatsapp,
  phoneInbox,
  look,
  apparition,
  permissions,
  camera,
  simulate,
  analysis,
  waylandBubble,
  carryOn,
  lock,
].some(Boolean);
process.env.PLAYWRIGHT_BROWSERS_PATH = join(build, "media");
const require = createRequire(import.meta.url);
const { _electron } = require(join(build, "playwright-core"));
const sim = simulate ? await import("../camera-sim/guest.mjs") : undefined;
const cameraSim = await sim?.start();
const home = cameraSim?.home ?? (await mkdtemp(join(tmpdir(), "overseer-guest-qa-")));
const token = randomUUID();
let fixture;
let exited;
let lines;
let port;
/** Starts the daemon, also again on the same port with everything it had. */
async function startDaemon() {
  fixture = spawn(
    join(build, "control-fixture"),
    [
      join(home, "sessions.sqlite"),
      marker,
      ...(conversation || carryOn || lock ? ["--conversation"] : []),
      ...(lock ? ["--results"] : []),
      // This card holds the fixture's only place for work until it is answered.
      ...(conversation ? ["--phone-card"] : []),
      ...(apparition ? ["--apparition"] : []),
      ...(permissions ? ["--permissions"] : []),
      ...(phoneInbox ? ["--phone-inbox"] : []),
      ...(media ? ["--media"] : []),
      ...(whatsapp ? ["--whatsapp"] : []),
      ...(workers ? ["--workers"] : []),
    ],
    {
      cwd: home,
      env: {
        HOME: home,
        PATH: "/usr/bin:/bin",
        OVERSEER_CONTROL_TOKEN: token,
        ...(port && { OVERSEER_QA_PORT: String(port) }),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  exited = once(fixture, "exit");
  lines = createInterface({ input: fixture.stdout });
  const [line] = await Promise.race([
    once(lines, "line", { signal: AbortSignal.timeout(20000) }),
    exited.then(([code]) => {
      throw new Error(`Fixture exited early (${code})`);
    }),
  ]);
  ({ port } = JSON.parse(line));
  assert(Number.isInteger(port) && port > 0);
  lines.on("line", (text) => {
    const entry = JSON.parse(text);
    const { seen, booked, at } = entry;
    if (at) noted.push(entry);
    if (seen) seenLegs.add(seen);
    if (booked !== undefined) bookings.push(booked);
  });
}
/** The legs that the daemon knows the owner has read in the app. */
const seenLegs = new Set();
/** What the daemon was asked and sent out while it had results to bring to the owner. */
const noted = [];
/** What came of the car that the phone asked for. */
const bookings = [];
async function stopDaemon() {
  if (!fixture) return;
  if (fixture.exitCode === null && fixture.signalCode === null) fixture.kill("SIGTERM");
  await Promise.race([exited, delay(5000, undefined, { ref: false })]);
  if (fixture.exitCode === null && fixture.signalCode === null) {
    fixture.kill("SIGKILL");
    await exited;
  }
}
const readConversation = async () => {
  const response = await fetch(`http://127.0.0.1:${port}/v1/conversation?limit=1`, {
    headers: { authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  return response.json();
};
/** What another device of the owner does in its settings. */
async function changeVoice() {
  const settingsUrl = `http://127.0.0.1:${port}/v1/settings/defaults`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const { settings, revision } = await (await fetch(settingsUrl, { headers })).json();
  const { realtime } = settings;
  realtime.voice = realtime.voice === "coral" ? "sage" : "coral";
  const body = JSON.stringify({ expectedRevision: revision, settings });
  const response = await fetch(settingsUrl, { method: "PATCH", headers, body });
  assert.equal(response.status, 200, await response.text());
}
const cursor = async () => (await readConversation()).leg.afterSequence;
let app;
async function closeApp() {
  if (!app) return;
  const child = app.process();
  const ended =
    child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, "exit");
  try {
    // Defer quit outside synchronous CDP evaluation so Wayland teardown does not deadlock,
    // then destroy any remaining hidden windows and exit if quit alone stalls.
    const quit = app
      .evaluate(({ app: application, BrowserWindow }) => {
        setTimeout(() => {
          application.quit();
          setTimeout(() => {
            for (const window of BrowserWindow.getAllWindows()) window.destroy();
            application.exit(0);
          }, 1000);
        }, 0);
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
/** Opens the app with the same profile each time. */
async function openApp() {
  const isMac = process.platform === "darwin";
  const linuxSessionEnv = isMac
    ? {}
    : Object.fromEntries(
        [
          "WAYLAND_DISPLAY",
          "XDG_RUNTIME_DIR",
          "XDG_SESSION_TYPE",
          "DISPLAY",
          "DBUS_SESSION_BUS_ADDRESS",
          "LIBVA_DRIVER_NAME",
          "EGL_PLATFORM",
          "WLR_RENDERER",
          "SKY_BOX",
          "SKY_BOX_RUN_ID",
        ]
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      );
  app = await _electron.launch({
    ...(interactive ||
    phoneInbox ||
    whatsapp ||
    camera ||
    lock ||
    (simulate && !process.argv.includes("--sim-video"))
      ? {}
      : { recordVideo: { dir: join(home, "video"), size: { width: 520, height: 720 } } }),
    executablePath: isMac
      ? join(build, "Electron.app/Contents/MacOS/Electron")
      : join(build, "electron/electron"),
    args: [
      resolve("apps/desktop"),
      ...(isMac
        ? ["-AppleShowScrollBars", "Always"]
        : [
            "--no-sandbox",
            ...(process.env.WAYLAND_DISPLAY
              ? ["--ozone-platform=wayland", "--enable-features=UseOzonePlatform"]
              : []),
          ]),
      `--user-data-dir=${join(home, "profile")}`,
      // The scripted-run switch: camera, analysis, and wayland-bubble checks supply synthetic stand-ins.
      ...(simulate
        ? ["--use-fake-device-for-media-stream", "--mute-audio"]
        : camera || analysis || waylandBubble || carryOn
          ? ["--synthetic-mic"]
          : []),
    ],
    env: {
      ...linuxSessionEnv,
      HOME: home,
      ...(simulate || process.argv.includes("--admin")
        ? {
            OVERSEER_IDENTITY_FACE_LANDMARKER_PATH: join(build, "face_landmarker.task"),
            OVERSEER_IDENTITY_FACE_EMBEDDER_PATH: join(
              build,
              "face_recognition_sface_2021dec.onnx",
            ),
          }
        : {}),
      PATH: "/usr/bin:/bin",
      // Another run would ask for permission to post notifications.
      ...(lock && { OVERSEER_DESKTOP_ALERTS: "1" }),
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
  return page;
}
const press = (region, name) => region.getByRole("button", { name, exact: true }).click();

async function assertExposed(target) {
  // A locator click can scroll or retry around an obstruction.
  const exposed = await target.evaluate((node) => {
    const { left, top, width, height } = node.getBoundingClientRect();
    for (const x of [0.1, 0.5, 0.9]) {
      for (const y of [0.1, 0.5, 0.9]) {
        if (!node.contains(document.elementFromPoint(left + width * x, top + height * y)))
          return false;
      }
    }
    return true;
  });
  assert(exposed, `${target} obstructed`);
}

// Real renderer, control socket and permission gate. Only the worker and delivery sink are local doubles.
async function proveApprovals(page) {
  const result = once(lines, "line");
  const review = (name) => page.getByRole("region", { name, exact: true });
  async function shot(region, label) {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      assert(await region.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      if (label.startsWith("coding-")) {
        assert(
          await region.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            return (
              rect.top >= 0 &&
              rect.bottom <= innerHeight &&
              node.scrollHeight <= node.clientHeight + 1
            );
          }),
          `${label} must keep the heading, target and both decisions in view`,
        );
      }
      await page.screenshot({ path: `test-results/${label}-${theme}.png` });
    }
  }
  const input = page.locator("#task-input");
  await input.fill("Review the synthetic changes.");
  await input.press("Enter");
  const start = review("Start coding job");
  await start.waitFor();
  assert.match(await start.innerText(), /synthetic-editor/);
  assert.match(await start.innerText(), /claude-haiku-5-5/);
  assert.match(await start.innerText(), /full access/);
  const instruction = "Fix the date formatter.\nKeep the existing timezone.";
  assert.equal(await start.locator("pre").textContent(), instruction);
  await shot(start, "coding-start");
  await press(start, "Allow once");
  const followup = review("Send coding follow-up");
  await press(followup, "Expand");
  const message = followup.locator("pre");
  await message.focus();
  await message.press("End");
  await message.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  assert((await message.innerText()).endsWith("End of follow-up."));
  await shot(followup, "coding-followup");
  await press(followup, "Deny");
  const cancel = review("Cancel coding job");
  await cancel.waitFor();
  assert.match(await cancel.innerText(), /Job ID/);
  await shot(cancel, "coding-cancel");
  await press(cancel, "Allow once");
  const draft = review("Review message");
  await draft.waitFor();
  assert.match(await draft.innerText(), /editor@example.invalid/);
  assert.equal(
    await draft.locator(".draft-card__body").textContent(),
    "First line.\n  Indented line.",
  );
  await shot(draft, "draft");
  await press(draft, "Edit");
  const body = "New body.\n  Second line.";
  await draft.getByLabel("Message", { exact: true }).fill(body);
  await shot(draft, "draft-edit");
  await press(draft, "Save edits");
  await draft.getByText("New body.", { exact: false }).waitFor();
  assert.equal(await draft.locator(".draft-card__body").textContent(), body);
  await press(draft, "Send");
  const [line] = await Promise.race([
    result,
    delay(5000, undefined, { ref: false }).then(() => {
      throw new Error("Missing local delivery receipt");
    }),
  ]);
  assert.deepEqual(JSON.parse(line).effects, [instruction, "stopped", body]);
  await writeFile("test-results/permissions.json", line);
}

// Exercise the real packaged preload and renderer with synthetic metadata. This fixture has no
// desktop grant, no screen capture and no provider. Record the one command at the IPC boundary.
async function proveWindowSelection() {
  const opened = app.waitForEvent("window");
  await app.evaluate(async ({ BrowserWindow }, root) => {
    const window = new BrowserWindow({
      width: 520,
      height: 720,
      webPreferences: {
        preload: root + "/dist/preload.cjs",
        additionalArguments: ["--overseer-local-commands"],
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const contents = window.webContents;
    contents.ipc.handle("desktop-eligible-windows", () => ({
      status: "ok",
      windows: [
        { pid: 24, id: 17, bundleId: "test.editor", ownerName: "Editor", title: "<b>Notes</b>" },
        { pid: 25, id: 18, bundleId: "test.viewer", ownerName: "Viewer", title: "Test card" },
      ],
    }));
    globalThis.lookSubmissions = [];
    contents.ipc.handle("control-send", (_event, command) => {
      if (command.type === "TaskSteer") globalThis.lookSubmissions.push(command);
      return { sent: true };
    });
    await window.loadFile(root + "/renderer.html");
  }, resolve("apps/desktop"));
  const page = await opened;
  await page.bringToFront();
  await openConversation(page);
  const submissions = () => app.evaluate(() => globalThis.lookSubmissions);
  const input = page.locator("#task-input");
  const confirm = page.locator("#look-confirm");
  const options = page.locator(".look-window-option");
  const open = async () => {
    await input.fill("/look");
    await input.press("Enter");
    await options.first().waitFor({ state: "visible", timeout: 10000 });
    assert(await confirm.isDisabled());
    assert.equal(await options.first().locator("b").count(), 0);
    assert.match(await options.first().innerText(), /<b>Notes<\/b>/);
    assert.match(await page.locator("#look-disclosure").innerText(), /Fireworks/);
  };
  await open();
  await options.first().click();
  await page.keyboard.press("Escape");
  await page.locator("#look-dialog").waitFor({ state: "hidden" });
  await open();
  await options.last().click();
  await page.locator("#look-refresh").click();
  await options.first().waitFor({ state: "visible" });
  assert(await confirm.isDisabled());
  assert.deepEqual(await submissions(), []);
  await options.last().click();
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await page.screenshot({ path: `test-results/look-${theme}.png` });
  }
  await confirm.click();
  await page.waitForFunction(() => !document.querySelector("#look-dialog").open);
  await page.waitForFunction(() => {
    const field = document.querySelector("#task-input");
    const sendButton = document.querySelector("#send-task");
    const thinking = document.querySelector(".chat-thinking .work-label");
    return (
      field instanceof HTMLTextAreaElement &&
      !field.disabled &&
      sendButton instanceof HTMLElement &&
      sendButton.hidden &&
      thinking?.textContent === "Thinking"
    );
  });
  let sent = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    sent = await submissions();
    if (sent.length > 0) break;
    await new Promise((done) => setTimeout(done, 25));
  }
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ingestionPolicy, "exclude");
  assert.deepEqual(sent[0].payload.windowLookup, {
    pid: 25,
    windowId: 18,
    bundleId: "test.viewer",
  });
  assert(!JSON.stringify(sent).includes("Test card"));
  await writeFile(
    "test-results/look.json",
    JSON.stringify({ marker, confirmed: sent.length, cancel: true, refresh: true }),
  );
}

// A first launch opens the same split workspace as the iPad app: call, conversation, Settings.
async function proveWideShell(page) {
  await mkdir("test-results", { recursive: true });
  const box = async (selector) => {
    const bounds = await page.locator(selector).boundingBox();
    assert(bounds, `${selector} is not on screen`);
    return bounds;
  };
  const width = await page.evaluate(() => innerWidth);
  assert(width >= 880, `The app opened ${width}px wide, too narrow for the split workspace`);
  assert.equal(await page.locator("html").getAttribute("data-shell"), "wide");
  const field = await box(".voice-stage");
  assert(Math.abs(field.width - width * 0.4) < 2);
  assert((await box("#chat-drawer")).x >= field.width - 1);

  // Playwright emulates light mode unless told otherwise, which hides the app's own choice.
  await page.emulateMedia({ colorScheme: null });
  assert(
    await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches),
    "The app did not open in rose",
  );
  const tab = (name) => page.getByRole("button", { name, exact: true });
  assert(await page.locator("#start-session").isVisible(), "The conversation covered the call");
  await tab("Settings").click();
  await page.locator(".settings-panel:visible").waitFor();
  assert.match(await page.locator("#app-version").innerText(), /^v\d+\.\d+\.\d+$/);
  for (const next of ["light", "dark"]) {
    await tab(`Switch to ${next} mode`).click();
    await page.waitForFunction(
      (dark) => matchMedia("(prefers-color-scheme: dark)").matches === dark,
      next === "dark",
    );
    await delay(300);
    await page.screenshot({ path: `test-results/wide-settings-${next}.png` });
  }
  await tab("Call").click();
  await delay(300);
  await page.screenshot({ path: "test-results/wide-call.png" });
  await page.emulateMedia({ colorScheme: "light" });
}

async function openSection(page, id) {
  const railItem = page.locator(`#settings-rail [data-section="${id}"]`);
  if (await railItem.isVisible()) await railItem.click();
  else {
    const name = (await railItem.textContent()).trim();
    await page.locator(".settings-picker-trigger").click();
    await page.getByRole("menuitem", { name, exact: true }).click();
  }
  await page.locator(`html[data-settings-page="${id}"]`).waitFor();
}

// The real page, preload, main process and settings store. Only the list of models is synthetic.
async function proveWorkerModels(page) {
  await mkdir("test-results", { recursive: true });
  const endpoint = `http://127.0.0.1:${port}/v1/settings/worker-profiles`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const stored = async () => (await fetch(endpoint, { headers })).json();
  const panel = page.locator(".worker-panel");
  const profile = (id) => panel.locator(`fieldset[data-profile="${id}"]`);
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      assert(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      await delay(300);
      await page.screenshot({ path: `test-results/${name}-${theme}.png` });
    }
  };
  const open = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await openSection(page, "workers");
    await profile("business-calls").waitFor();
  };

  await open();
  assert.match(await profile("business-calls").innerText(), /A change applies to the next call/);
  await shot("workers");
  await profile("business-calls").scrollIntoViewIfNeeded();
  await shot("workers-business-calls");

  assert.equal(await panel.getByRole("button", { name: "Save" }).count(), 0);
  await profile("everyday").getByLabel("Effort").selectOption("high");
  await profile("everyday").getByRole("status").getByText("Saved", { exact: true }).waitFor();
  assert.deepEqual((await stored()).profiles[0].effort, "high");
  // Typing saves itself once it pauses, and the words and the cursor stay.
  const purpose = profile("everyday").getByLabel("What it is for");
  await purpose.press("ControlOrMeta+End");
  await purpose.pressSequentially(" Also receipts.", { delay: 30 });
  await profile("everyday").getByRole("status").getByText("Saved", { exact: true }).waitFor();
  assert.equal(await purpose.evaluate((node) => document.activeElement === node), true);
  const saved = await stored();
  assert.equal(saved.revision, 2);
  assert.match(saved.profiles[0].description, / Also receipts\./);
  await shot("workers-saved");

  // Another device saves while this page is open.
  const { revision, profiles } = saved;
  const other = await fetch(endpoint, {
    method: "PUT",
    headers,
    body: JSON.stringify({ revision, profiles, monthlyLimitUsd: 25 }),
  });
  assert.equal(other.status, 200);
  await profile("everyday").getByLabel("Effort").selectOption("low");
  await panel.getByRole("alert").getByText("The settings changed since you opened them").waitFor();
  assert.equal(await panel.getByLabel(/Monthly limit/).inputValue(), "25");
  assert.equal(await profile("everyday").getByLabel("Effort").inputValue(), "high");
  await panel.getByRole("alert").scrollIntoViewIfNeeded();
  await shot("workers-changed-elsewhere");

  // The daemon loses access to a model that this page still offers.
  fixture.kill("SIGUSR2");
  const deadline = Date.now() + 5000;
  while ((await stored()).choices.length !== 3) {
    assert(Date.now() < deadline, "The fixture kept its Claude model");
    await delay(50);
  }
  const claude = await profile("everyday")
    .locator("option", { hasText: /Claude/ })
    .getAttribute("value");
  await profile("everyday").getByLabel("Model").selectOption(claude);
  await panel.getByRole("alert").getByText("has no access to claude-").waitFor();
  assert.match(
    await profile("everyday").locator("option:checked").first().innerText(),
    /not available/,
  );
  const after = await stored();
  assert.deepEqual([after.revision, after.profiles[0]], [3, profiles[0]]);
  await panel.getByRole("alert").scrollIntoViewIfNeeded();
  await shot("workers-refused");
  await writeFile("test-results/workers.json", JSON.stringify({ marker, saved, after }));
}

async function useTheme(page, theme) {
  await app.evaluate(({ nativeTheme }, source) => {
    nativeTheme.themeSource = source;
  }, theme);
  // Playwright pins the page's colour scheme, which would override nativeTheme.
  await page.emulateMedia({ colorScheme: theme });
  await page.waitForFunction(
    (dark) => matchMedia("(prefers-color-scheme: dark)").matches === dark,
    theme === "dark",
  );
}

function pick(filePaths) {
  return app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: selected });
  }, filePaths);
}

async function proveCompleteAttachmentSend(page) {
  const files = join(home, "attachments");
  await mkdir(files);
  const ready = ["まとめ.md", "plain.md", "🌤.txt"];
  for (const name of ready) await writeFile(join(files, name), `synthetic ${name}\n`);
  await writeFile(join(files, "binary.txt"), Buffer.from([0, 1, 2, 3]));
  const paths = (names) => names.map((name) => join(files, name));
  const dangerColour = { light: "rgb(174, 52, 82)", dark: "rgb(255, 132, 163)" };
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      const hint = page.locator(".attachment-hint");
      if (await hint.count())
        assert.equal(
          await hint.evaluate((element) => getComputedStyle(element).color),
          dangerColour[theme],
        );
      await delay(800);
      await page.screenshot({ path: `test-results/${name}-${theme}.png` });
    }
  };
  await mkdir("test-results", { recursive: true });
  const input = page.locator("#task-input");
  const send = page.locator("#send-task");
  const chips = page.locator(".attachment-chip");
  const chipStates = () =>
    chips.evaluateAll((items) =>
      items.map((item) => [
        item.querySelector(".attachment-chip__name").textContent,
        item.dataset.state,
      ]),
    );

  await input.fill("Synthetic attachment check");
  await pick(paths(ready.slice(0, 2)));
  await page.locator("#add-attachment").click();
  await page.waitForFunction(
    () => document.querySelectorAll('.attachment-chip[data-state="ready"]').length === 2,
    undefined,
    { timeout: 20000 },
  );
  // Another computer ends the connection that these were uploaded over. They stay, and go again.
  await otherComputer({ port, token, sessionId: marker });
  await page.getByText("Your other computer has the conversation now.").first().waitFor();
  await input.click();
  await openConversation(page);
  assert.deepEqual(await chipStates(), [
    ["まとめ.md", "ready"],
    ["plain.md", "ready"],
  ]);
  assert.equal(await input.inputValue(), "Synthetic attachment check");
  await shot("attachments-kept");

  await pick(paths([ready[2], "binary.txt"]));
  await page.locator("#add-attachment").click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".attachment-chip").length === 4 &&
      !document.querySelector('.attachment-chip[data-state="uploading"]'),
    undefined,
    { timeout: 20000 },
  );
  const states = await chipStates();
  assert.deepEqual(states, [
    ["まとめ.md", "ready"],
    ["plain.md", "ready"],
    ["🌤.txt", "ready"],
    ["binary.txt", "failed"],
  ]);
  assert(await send.isDisabled(), "Send must stay disabled while a file has failed");
  const hint = await page.locator(".attachment-hint").innerText();
  assert.match(hint, /Remove failed attachments/);
  await shot("attachments-blocked");

  const before = await cursor();
  await input.focus();
  await page.keyboard.press("Enter");
  await send.click({ force: true });
  await page.evaluate(() => document.querySelector("#task-form").requestSubmit());
  await delay(1500);
  assert.equal(await input.inputValue(), "Synthetic attachment check");
  assert.equal(await chips.count(), 4);
  assert.equal(await page.locator("#timeline .chat-attachment").count(), 0);
  assert.equal(await cursor(), before, "A blocked send must not reach the ledger");

  await page.getByRole("button", { name: "Remove binary.txt" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".attachment-chip").length === 3);
  assert.equal(await page.locator(".attachment-hint").count(), 0);
  assert(await send.isEnabled(), "Send must allow the remaining ready files");
  await shot("attachments-ready");

  await send.click();
  await page.waitForFunction(
    () => document.querySelectorAll("#timeline .chat-attachment").length === 3,
    undefined,
    { timeout: 20000 },
  );
  const sent = await page.locator("#timeline .chat-attachment").allInnerTexts();
  assert.deepEqual(
    sent.map((text) => ready.find((name) => text.includes(name))),
    ready,
    `Sent attachments were ${JSON.stringify(sent)}`,
  );
  assert.equal(await input.inputValue(), "");
  assert.equal(await chips.count(), 0);
  await shot("attachments-sent");
  await writeFile(
    "test-results/attachments.json",
    JSON.stringify({ marker, blocked: states, cursorWhileBlocked: before, sent }),
  );
}

// Audio and video on an approval card, then messages that wait while she works.
async function proveMedia(page) {
  const shot = async (name) => {
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await delay(400);
      await page.screenshot({ path: `test-results/${name}-${theme}.png` });
    }
  };
  const input = page.locator("#task-input");
  const send = page.locator("#send-task");
  const say = async (text) => {
    await input.fill(text);
    await input.press("Enter");
    await page.waitForFunction(() => document.querySelector("#task-input").value === "");
  };

  const answered = once(lines, "line");
  await say("Send these to Mara.");
  const card = page.locator(".action-approval-card");
  await card.waitFor();
  await shot("media-card");
  await card.getByRole("button", { name: "Play Audio file (MP3)" }).click();
  await card.getByRole("button", { name: /^Stop/ }).waitFor();
  await card.getByRole("button", { name: "Play Video (MP4)" }).click();
  await page.waitForFunction(() => {
    const video = document.querySelector(".action-approval-card video");
    return video?.videoWidth === 320 && video.currentTime > 0.2;
  });
  assert(await card.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
  await shot("media-playing");
  await press(card, "Send");
  assert.equal(JSON.parse((await answered)[0]).allowed, true);
  await card.waitFor({ state: "detached" });

  assert(await send.isHidden(), "An empty message has nothing to send while she works");
  await writeFile(join(home, "menu.txt"), "synthetic\n");
  await pick([join(home, "menu.txt")]);
  await page.locator("#add-attachment").click();
  await page.waitForFunction(() => document.querySelector('.attachment-chip[data-state="ready"]'));
  await input.fill("Send this to Ana");
  assert(await send.isEnabled());
  await say(
    "Send this to Ana, with a note that is far too long to fit on a single line of the list",
  );
  await say("What day is it?");
  const waiting = page.locator("#waiting-messages li");
  await waiting.nth(1).waitFor();
  assert.equal(await page.locator(".attachment-chip").count(), 0);
  await input.fill("Another");
  await shot("waiting");
  await waiting.first().getByRole("button").click();
  await page.waitForFunction(() => document.querySelectorAll("#waiting-messages li").length === 1);
  assert.match(await waiting.innerText(), /What day is it\?/);
  assert(await page.locator("#cancel-task").isEnabled(), "Stop still ends the running work");

  await page.reload();
  await waiting.first().waitFor();
  assert.equal(await waiting.count(), 1);
  assert.match(await waiting.innerText(), /What day is it\?/);
  await shot("waiting-after-relaunch");
}

async function proveBrainComposer(page) {
  await mkdir("test-results", { recursive: true });
  const input = page.locator("#task-input");
  await input.fill("Synthetic Brain check");
  const model = page.getByRole("button", { name: "Brain model and reasoning effort" });
  await model.waitFor({ state: "visible" });
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    assert(await page.locator("#add-attachment").isEnabled());
    await model.click();
    const info = page.locator(".brain-model-info");
    assert(await info.isVisible());
    const selected = info.locator('button[aria-pressed="true"]');
    assert.match(await info.innerText(), /deepseek.*high/i);
    assert.equal(await selected.innerText(), "High");
    for (const level of ["Low", "High"]) {
      await info.getByRole("button", { name: level, exact: true }).click();
      await info.getByRole("button", { name: level, pressed: true }).waitFor({ timeout: 5000 });
      assert.equal(await model.innerText(), level);
    }
    assert.equal(await page.locator(".operator-picker-dialog[open]").count(), 0);
    await page.screenshot({ path: `test-results/brain-composer-${theme}.png` });
    await page.keyboard.press("Escape");
    assert.equal(await input.inputValue(), "Synthetic Brain check");
  }
}

try {
  await startDaemon();
  // The app reads the scene as soon as it opens.
  const reads = [];
  if (apparition) lines.on("line", (entry) => reads.push(JSON.parse(entry).read));
  const page = await openApp();
  await openConversation(page);
  if (shell) {
    await page.getByText("Nothing has been said yet.").waitFor();
    await proveWideShell(page);
  }
  const resize = async (width, height) => {
    const window = await app.browserWindow(page);
    await window.evaluate((it, size) => it.setSize(...size), [width, height]);
    await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height]);
  };
  // The remaining steps and their recordings use the compact window.
  if (!interactive) await resize(520, 720);
  // Hold each verified state long enough to read in the recording.
  if (!interactive) await delay(800);
  if (shell) {
    await mkdir("test-results", { recursive: true });
    const voice = page.locator("#start-session");
    const orb = page.locator("#orb-host .voice-orb");
    await orb.waitFor();
    const closeSettings = page.locator(
      "#settings-rail [data-close-panel]:visible, #settings-switcher [data-close-panel]:visible",
    );
    const chooseSection = (id) => openSection(page, id);
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      await voice.hover();
      await delay(500);
      const bounds = await voice.boundingBox();
      assert(
        bounds && bounds.height >= 44 && bounds.height <= 60,
        "Unexpected voice control height",
      );
      await page.screenshot({ path: `test-results/voice-${colorScheme}.png` });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const panel = page.locator(".settings-panel");
      const scrollbar = page.locator(".panel-scrollbar");
      await panel.evaluate((node) => {
        node.scrollTop = 42;
      });
      await closeSettings.waitFor();
      assert(await voice.isHidden(), "Voice control is still accessible behind settings");
      await delay(400);
      const edge = await panel.boundingBox();
      const openingThumb = await scrollbar.boundingBox();
      assert(
        edge &&
          openingThumb &&
          Math.abs(edge.x + edge.width - openingThumb.x - openingThumb.width - 1) < 1,
        "Scrollbar missed the moving pane",
      );
      await panel.evaluate((node) => {
        node.scrollTop = 0;
      });
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector(".panel-scrollbar")).opacity === "0",
      );
      await page.screenshot({ path: `test-results/settings-${colorScheme}.png` });
      assert.equal(
        await panel.locator("#operator-driver-form").count(),
        0,
        "Operator driver form must be removed",
      );
      assert.equal(
        await panel.locator("#settings-status").textContent(),
        "",
        "Settings header must not expose internal revision status when idle",
      );
      const effortInfo = await panel.evaluate(() => {
        const select = document.querySelector("#settings-effort");
        const label = select?.closest("label")?.firstChild?.textContent?.trim();
        const options = [...(select?.querySelectorAll("option") ?? [])].map((item) => ({
          value: item.value,
          label: item.textContent,
        }));
        return { label, options, value: select?.value };
      });
      assert.equal(effortInfo.label, "Operator effort");
      assert.deepEqual(effortInfo.options, [
        { value: "none", label: "None" },
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
        { value: "max", label: "Max" },
      ]);
      const dimensions = await panel.evaluate((node) => ({
        gutter: node.offsetWidth - node.clientWidth,
        scrollable: node.scrollHeight > node.clientHeight,
        scrollbar: getComputedStyle(node).scrollbarWidth,
      }));
      assert.deepEqual(dimensions, { gutter: 0, scrollable: true, scrollbar: "none" });
      await panel.focus();
      await page.keyboard.press("End");
      await page.waitForFunction(() => document.querySelector(".settings-panel").scrollTop > 0);
      await page.keyboard.press("Home");
      await page.waitForFunction(() => document.querySelector(".settings-panel").scrollTop === 0);
      await panel.hover();
      await page.mouse.wheel(0, 80);
      await page.locator(".panel-scrollbar.visible").waitFor();
      await page.waitForFunction(() => document.querySelector(".settings-panel").scrollTop > 0);
      await delay(200);
      const thumb = await scrollbar.boundingBox();
      assert(thumb && thumb.height >= 28);
      await page.screenshot({ path: `test-results/scroll-${colorScheme}.png` });
      await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + 8);
      await page.mouse.down();
      await page.mouse.move(thumb.x, thumb.y - 180, { steps: 6 });
      await page.mouse.up();
      await page.waitForFunction(() => document.querySelector(".settings-panel").scrollTop === 0);
      await page.mouse.move(200, 190);
      await page.waitForFunction(
        () => getComputedStyle(document.querySelector(".panel-scrollbar")).opacity === "0",
      );
      if (colorScheme === "light") {
        await panel.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        await delay(150);
        await page.screenshot({ path: "test-results/settings-bottom-light.png" });
        await panel.evaluate((node) => {
          node.scrollTop = 0;
        });
      }
      assert.equal(await panel.locator("#save-defaults").count(), 0);
      const persona = panel.locator("#settings-persona-trigger");
      await persona.click();
      await page.locator('.ui-select-content[data-layout="sheet"]').waitFor();
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => document.activeElement?.id === "settings-persona-trigger");
      assert(await panel.isVisible(), "Escape should close the picker and keep settings open");
      const voices = panel.locator("#settings-voice-trigger");
      const selectedVoice = await voices.innerText();
      await voices.click();
      const picker = page.locator(".ui-voice-dialog");
      const choices = picker.locator(".ui-voice-choice");
      assert.equal(await picker.locator(".ui-voice-play").count(), await choices.count());
      await picker.getByRole("button", { name: /^Play Gleam/ }).click();
      await picker
        .locator('.ui-voice-row[data-playing="true"] .ui-voice-bars path')
        .first()
        .waitFor();
      await page.waitForFunction(() => {
        const track = document.querySelector(".ui-voice-panel");
        return parseFloat(track.style.getPropertyValue("--played")) > 0;
      });
      await page.keyboard.press("Escape");
      assert.equal(await voices.innerText(), selectedVoice);
      await chooseSection("usage");
      const rows = page.locator(".usage-bill .usage-row");
      await rows.first().waitFor();
      const surfaces = await rows.count();
      assert(surfaces >= 3);
      for (let selected = 0; selected < surfaces; selected++) {
        await rows.nth(selected).click();
        const borders = await rows.evaluateAll((items) =>
          items.map((button) => getComputedStyle(button.parentElement).borderBottomColor),
        );
        for (const [index, color] of borders.entries()) {
          assert.equal(color === "rgba(0, 0, 0, 0)", index === selected || index === selected - 1);
        }
      }
      await chooseSection("voice");
      const brainModel = panel.getByRole("combobox", { name: "Brain model" });
      const saveBrain = async (name) => {
        await brainModel.click();
        await page.getByRole("option", { name, exact: true }).click();
        await page.waitForFunction(() =>
          document.querySelector("#settings-status").textContent.startsWith("Saved"),
        );
        const response = await fetch(`http://127.0.0.1:${port}/v1/settings/defaults`, {
          headers: { authorization: `Bearer ${token}` },
        });
        const { settings } = await response.json();
        return Object.fromEntries(settings.operator.options.map(({ id, value }) => [id, value]));
      };
      await brainModel.click();
      await page.getByRole("option", { name: "DeepSeek V4.1 Flash", exact: true }).waitFor();
      await delay(200);
      await page.screenshot({ path: `test-results/brain-menu-${colorScheme}.png` });
      await page.keyboard.press("Escape");
      const deepseekSpeed =
        "brainSpeed:accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
      const half = await saveBrain("DeepSeek V4.1 Flash Priority");
      assert.equal(half[deepseekSpeed], "priority");
      await page.screenshot({ path: `test-results/brain-${colorScheme}.png` });
      const terra = await saveBrain("GPT-6.1 Terra");
      assert.equal(terra.brainModel, "gpt-6.1-terra");
      assert.equal(terra[deepseekSpeed], "priority");
      // Each model keeps its own effort: GLM starts at high and DeepSeek returns to low.
      assert.equal(half.reasoningEffort, "low");
      const glm = await saveBrain("GLM 5.3 Flash Ultrafast");
      assert.equal(glm.reasoningEffort, "high");
      await page.screenshot({ path: `test-results/brain-glm-${colorScheme}.png` });
      const full = await saveBrain("DeepSeek V4.1 Flash Ultrafast");
      assert.equal(full[deepseekSpeed], "ultrafast");
      assert.equal(full.reasoningEffort, "low");
      await chooseSection("standing");
      const rules = page.locator(".standing-panel");
      await press(rules, "Add instruction");
      await rules.getByRole("textbox").fill("Wait for explicit permission before sending a draft.");
      await press(rules, "Save");
      await press(rules, "Edit");
      await rules.getByRole("textbox").fill("When drafting together, wait for me to say send.");
      await press(rules, "Save");
      await rules.getByText("When drafting together, wait for me to say send.").waitFor();
      await chooseSection("voice");
      await chooseSection("standing");
      await rules.getByText("When drafting together, wait for me to say send.").waitFor();
      await panel.waitFor({ state: "hidden" });
      await page.screenshot({ path: `test-results/standing-${colorScheme}.png` });
      assert.equal(await rules.getByRole("button", { name: "Refresh instructions" }).count(), 0);
      await press(rules, "Edit");
      await rules.getByRole("textbox").fill("My unsaved edit");
      const endpoint = "http://127.0.0.1:" + port + "/v1/settings/standing-instructions";
      const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
      const {
        instructions: [{ id, revision }],
      } = await (await fetch(endpoint, { headers })).json();
      const text = "Wait for my explicit send request.";
      const saved = await fetch(endpoint, {
        method: "PUT",
        headers,
        body: JSON.stringify({ action: "update", id, revision, text }),
      });
      assert.equal(saved.status, 200);
      await rules.getByText(text).waitFor({ timeout: 8000 });
      assert.equal(await rules.getByRole("textbox").inputValue(), "My unsaved edit");
      assert(await rules.getByRole("button", { name: "Save", exact: true }).isDisabled());
      await press(rules, "Close editor");
      await press(rules, "Delete");
      await press(rules, "Confirm deletion");
      await rules.getByText("No standing instructions yet.").waitFor();
      await chooseSection("voice");
      await closeSettings.click();
      await delay(300);
    }
    for (const panel of ["phone-line", "devices", "connection"]) {
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await chooseSection(panel);
      const visiblePanel = page.locator(".devices-panel:visible");
      await visiblePanel.waitFor();
      await delay(400);
      assert.equal(
        await page.locator(".panel-scrollbar.visible").count(),
        0,
        "Previous pane left its thumb behind",
      );
      const closeBox = await closeSettings.boundingBox();
      assert(
        closeBox && closeBox.width >= 40 && closeBox.height >= 40,
        "Close settings lost its touch target",
      );
      if (panel === "phone-line") {
        assert.equal(
          await page.locator("#settings-phone-line-error-banner").isVisible(),
          false,
          "Phone Line error banner must stay hidden when daemon responds cleanly",
        );
        assert.equal(
          await page.locator("#save-phone-line-settings").isDisabled(),
          false,
          "Phone Line save button must be enabled when loaded",
        );
        assert.equal(
          await page.locator("#settings-phone-passphrase-clear").isVisible(),
          false,
          "Clear passphrase button must stay hidden when no passphrase is configured",
        );
        const fullLineTrigger = page.locator("#settings-phone-full-line-device-trigger");
        assert.equal(
          (await fullLineTrigger.textContent())?.trim(),
          "None (environment default)",
          "Empty-value full-line select must render its None option label",
        );
        await fullLineTrigger.click();
        await page.getByRole("option", { name: "None (environment default)" }).waitFor();
        await page.keyboard.press("Escape");
        await delay(200);
        for (const theme of ["light", "dark"]) {
          await useTheme(page, theme);
          assert(
            await visiblePanel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
            `Phone Line panel must not overflow horizontally in ${theme}`,
          );
          await page.screenshot({ path: `test-results/phone-line-${theme}.png` });
        }
        await visiblePanel.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
        });
        await delay(150);
        await page.screenshot({ path: "test-results/phone-line-bottom-dark.png" });
        const calendar = page.locator("#settings-phone-pa-calendar-name");
        const originalCalendar = await calendar.inputValue();
        await calendar.fill("Family calendar");
        const phoneNumber = page.locator("#settings-phone-owner-number-input");
        await phoneNumber.fill("bad");
        await phoneNumber.press("Enter");
        await page.locator("#settings-phone-number-problem").waitFor();
        assert.equal(await phoneNumber.getAttribute("aria-invalid"), "true");
        await phoneNumber.fill("");
        await chooseSection("voice");
        await chooseSection("phone-line");
        await calendar.waitFor();
        assert.equal(await calendar.inputValue(), "Family calendar");
        await page.locator("#discard-phone-line-settings").click();
        assert.equal(await calendar.inputValue(), originalCalendar);
        await visiblePanel.evaluate((node) => {
          node.scrollTop = 0;
        });
        await chooseSection("voice");
        await page.locator(".settings-panel:visible").waitFor();
        await closeSettings.click();
        await delay(300);
        continue;
      } else {
        await page.screenshot({ path: `test-results/${panel}.png` });
      }
      await closeSettings.click();
      await delay(300);
    }
    // A narrow window shows it with the chat folded away.
    await page.locator("#chat-drawer-toggle").click();
    await page.locator("#report-problem").click();
    await page.locator(".problem-report-dialog").waitFor();
    await page.screenshot({ path: "test-results/report.png" });
    await page.getByRole("button", { name: "Close report" }).click();
    await writeFile(
      "test-results/shell.json",
      JSON.stringify({
        persona: await page.locator(".voice-stage").getAttribute("data-persona"),
        halo: await orb.isVisible(),
      }),
    );
  }
  if (workers) {
    await proveWorkerModels(page);
    await page
      .locator(
        "#settings-rail [data-close-panel]:visible, #settings-switcher [data-close-panel]:visible",
      )
      .click();
    await delay(300);
  }
  if (apparition) {
    await mkdir("test-results", { recursive: true });
    const scene = page.getByRole("group", { name: "Apparition" });
    const second = scene.getByRole("button", { name: /After hours/ });
    const approval = page.getByRole("region", { name: "Confirm plugin action" });
    await second.waitFor({ timeout: 8000 });
    await delay(2300);
    assert.deepEqual(reads.slice(0, 2), ["full", 1]);
    assert(await scene.locator("img").evaluate((image) => image.naturalWidth > 0));
    assert(!(await page.locator("#timeline").innerText()).includes("data:image/"));
    assert.equal(await approval.count(), 0);
    await second.click();
    await press(approval, "Allow once");
    await scene.getByRole("button", { name: /Orbits/, pressed: true }).waitFor();
    assert.equal(reads.at(-1), "full");
    await second.click();
    await press(approval, "Allow once");
    await scene.getByText("A midnight adventure.").waitFor();
    const closeScene = scene.getByRole("button", { name: "Close scene" });
    const win = await app.browserWindow(page);
    const timeline = page.locator("#timeline");
    const settleDrawer = () =>
      page.locator("#chat-drawer").evaluate(async (drawer) => {
        await Promise.all(drawer.getAnimations().map((animation) => animation.finished));
      });
    for (const [width, height] of [
      [520, 720],
      [420, 600],
    ]) {
      await win.evaluate((window, size) => window.setSize(...size), [width, height]);
      await page.waitForFunction(
        ([w, h]) => innerWidth === w && innerHeight === h,
        [width, height],
      );
      await settleDrawer();
      await assertExposed(closeScene);
      await timeline.evaluate((node) => (node.scrollTop = 0));
      await page.screenshot({ path: `test-results/apparition-${width}.png` });
      for (const target of [
        page.getByText("Here are your picks for tonight.", { exact: true }),
        scene.getByText("Tonight", { exact: true }),
        closeScene,
        page.getByRole("button", { name: "Expand plan" }),
        page.locator(".phone-inbox-drawer__trigger"),
      ]) {
        await assertExposed(target);
      }
    }
    const inbox = page.locator(".phone-inbox-drawer__trigger");
    await inbox.locator(".phone-inbox-drawer__badge").waitFor();
    await inbox.locator(".phone-inbox-drawer__pending-dot").waitFor();
    await win.evaluate((window) => window.webContents.setZoomFactor(2));
    await page.waitForFunction(() => innerWidth === 210);
    await settleDrawer();
    await assertExposed(inbox);
    await assertExposed(page.getByRole("button", { name: "Expand plan" }));
    await assertExposed(page.locator("#task-input"));
    await assertExposed(page.locator("#start-session"));
    await writeFile(
      "test-results/apparition-zoom.png",
      await win.evaluate(async (window) => (await window.webContents.capturePage()).toPNG()),
    );
    await win.evaluate((window) => {
      window.webContents.setZoomFactor(1);
      window.setSize(900, 600);
    });
    await page.waitForFunction(() => innerWidth === 900 && innerHeight === 600);
    await timeline.evaluate((node) => (node.scrollTop = 0));
    await press(page, "Expand plan");
    await assertExposed(page.getByRole("button", { name: "Collapse plan" }));
    await assertExposed(page.getByText("Here are your picks for tonight.", { exact: true }));
    await assertExposed(closeScene);
    await page.locator(".plan-checklist__item").nth(9).waitFor({ state: "attached" });
    const draft = page.locator("#task-input");
    await draft.fill("One line\nAnother line");
    const plan = await page.locator(".plan-checklist").boundingBox();
    const composer = await page.locator(".composer").boundingBox();
    assert(plan.y + plan.height <= composer.y, "Expanded plan overlaps composer");
    const transcript = await timeline.boundingBox();
    assert(transcript.x + transcript.width <= plan.x, "Expanded plan overlaps the transcript");
    await page.locator("#send-task").click({ trial: true });
    await assertExposed(draft);
    await assertExposed(page.getByRole("textbox", { name: "New plan item" }));
    await page.screenshot({ path: "test-results/apparition-wide.png" });
    await draft.fill("");
    await press(page, "Collapse plan");
    await win.evaluate((window) => window.setSize(420, 600));
    await page.waitForFunction(() => innerWidth === 420 && innerHeight === 600);
    // Crossing the narrow breakpoint animates the drawer from 72vh to 78vh.
    await settleDrawer();
    await timeline.evaluate((node) => (node.scrollTop = node.scrollHeight));
    await assertExposed(scene.getByRole("button", { name: "Play" }));
    await assertExposed(closeScene);
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await delay(350);
      assert(await scene.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
      await page.screenshot({ path: `test-results/apparition-${theme}.png` });
    }
    await press(scene, "Play");
    await approval.waitFor();
    assert.match(await approval.innerText(), /"actionId":"play"/);
    await press(approval, "Deny");
    await scene.getByText(/Interaction unconfirmed/).waitFor();
    await page.locator("#chat-drawer-toggle").click();
    await delay(400);
    const paused = reads.length;
    await delay(2250);
    assert.equal(reads.length, paused);
    await page.locator("#chat-drawer-toggle").click();
    await scene.getByText("A midnight adventure.").waitFor();
    await press(scene, "Play");
    await approval.waitFor();
    await press(scene, "Close scene");
    await approval.waitFor({ state: "hidden", timeout: 5000 });
    await scene.waitFor({ state: "detached" });
    const closed = reads.length;
    await delay(2250);
    assert.equal(reads.length, closed);
    await writeFile("test-results/apparition.json", JSON.stringify({ reads, paused, closed }));
    await closeApp();
  } else if (permissions) {
    await mkdir("test-results", { recursive: true });
    await proveApprovals(page);
    await closeApp();
  } else if (media) {
    await mkdir("test-results", { recursive: true });
    await proveMedia(page);
    await closeApp();
  } else if (whatsapp) {
    await mkdir("test-results", { recursive: true });
    const chat = page.locator("#chat-drawer");
    await chat.locator(".phone-inbox-preview").waitFor({ timeout: 6000 });
    for (const [width, height] of [
      [1194, 834],
      [900, 700],
      [420, 640],
      [520, 720],
    ]) {
      await resize(width, height);
      const covered = await chat.evaluate((drawer) => {
        const cover = drawer.querySelector(".phone-inbox-preview").getBoundingClientRect();
        const isCovered = (element) => {
          const box = element.getBoundingClientRect();
          return box.height > 0 && box.bottom > cover.top && box.top < cover.bottom;
        };
        const under =
          ".chat-drawer__grip, .halo-conversation-heading, .plan-checklist, #search-chat";
        return Array.from(drawer.querySelectorAll(under)).filter(isCovered).length;
      });
      assert.equal(covered, 0, `The preview covers the head of the chat at ${width}`);
      if (width < 880)
        await page.waitForFunction(
          () =>
            document.querySelector("#start-session").getBoundingClientRect().bottom <=
            document.querySelector("#chat-drawer").getBoundingClientRect().top,
          null,
          { timeout: 5_000 },
        );
      await page.screenshot({ path: `test-results/whatsapp-preview-${width}.png` });
    }
    await page.locator("#chat-drawer-toggle").click();
    const arrival = page.locator(".phone-inbox-arrival");
    await arrival.waitFor({ timeout: 6000 });
    await arrival.click();
    const preview = page.locator(".phone-inbox-preview");
    await preview.waitFor({ timeout: 6000 });
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await page.screenshot({ path: `test-results/whatsapp-${theme}.png` });
    }
    await preview.getByRole("button", { name: "Reply" }).click();
    const draft = await page.locator("#task-input").inputValue();
    assert(
      draft.includes("Draft a reply") && !draft.includes("Nora") && !draft.includes("Thursday"),
    );
    await preview.locator(".phone-inbox-preview__detail").click();
    const voice = page.locator("article[data-item-id=qa-voice]");
    await voice
      .getByText("The survey moved to Thursday", { exact: false })
      .waitFor({ timeout: 15000 });
    await voice.scrollIntoViewIfNeeded();
    // A flat waveform means the recording never reached the decoder.
    await page.waitForFunction(() => {
      const path = document.querySelector("[data-item-id=qa-voice] .ui-voice-bars path");
      return new Set(path?.getAttribute("d")?.match(/v[\d.]+/g)).size > 5;
    });
    await voice.getByRole("button", { name: /^Play audio/ }).click();
    const player = voice.locator(".whatsapp-audio__player");
    await page.waitForFunction(
      () =>
        parseFloat(
          document
            .querySelector("[data-item-id=qa-voice] .whatsapp-audio__player")
            ?.style.getPropertyValue("--played"),
        ) > 15,
    );
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      await page.screenshot({ path: `test-results/whatsapp-voice-${theme}.png` });
    }
    await voice.getByRole("button", { name: /^Stop audio/ }).click();
    assert.equal(await player.getAttribute("data-playing"), "false");
    const reply = page.locator("article[data-item-id=qa-reply]");
    await reply.locator(".phone-inbox__review").click();
    await page
      .locator("article[data-item-id=qa-reply][data-unread=true]")
      .waitFor({ state: "hidden", timeout: 6000 });
    await closeApp();
  } else if (phoneInbox) {
    await mkdir("test-results", { recursive: true });
    await page.locator(".phone-inbox-drawer__trigger").click();
    const question = page.getByText("Is pickup at 18:30 okay?", { exact: true });
    await question.waitFor({ timeout: 6000 });
    const history = page.getByText("The shop quoted 52 euros.", { exact: true });
    assert(await history.isHidden());
    await page.locator(".phone-inbox-drawer__history-toggle").click();
    await history.waitFor({ timeout: 6000 });
    for (const theme of ["light", "dark"]) {
      await useTheme(page, theme);
      assert.equal(
        await page
          .locator("#phone-inbox-root")
          .evaluate(
            (root) =>
              [root, ...root.querySelectorAll("*")].filter(
                (el) =>
                  el.scrollHeight > el.clientHeight + 1 &&
                  getComputedStyle(el).overflowY === "auto",
              ).length,
          ),
        1,
      );
      await page.screenshot({ path: `test-results/phone-inbox-${theme}.png` });
    }
    await page.getByText("Linked records", { exact: true }).click();
    await page.getByText("[id:qa-repair-errand]", { exact: true }).waitFor({ timeout: 3000 });
    await page.getByText("fixture-calendar-event", { exact: true }).waitFor({ timeout: 3000 });
    const reply = page.locator(".phone-decision-card__free-text textarea");
    await page.getByRole("button", { name: "Call back for status" }).click();
    await page.waitForFunction(
      () =>
        document.querySelector(".phone-decision-card__free-text textarea")?.value ===
        "Call back to check status only.",
    );
    await page.getByRole("button", { name: "Correct live instructions" }).click();
    await page.waitForFunction(
      () => document.querySelector(".phone-decision-card__free-text textarea")?.value === "",
    );
    assert(await page.locator(".phone-decision-card__submit").isDisabled());
    await reply.fill("Ask about tomorrow.");
    await page.getByRole("button", { name: "Cancel errand" }).click();
    await page
      .locator('.phone-decision-card__option[data-kind="no"][data-selected="true"]')
      .waitFor({ timeout: 3000 });
    assert.equal(await reply.inputValue(), "");
    await page.locator(".phone-decision-card__submit").click();
    await question.waitFor({ state: "hidden", timeout: 6000 });
    await page.locator(".phone-inbox__review").click();
    await page.locator(".phone-inbox__review").waitFor({ state: "hidden", timeout: 6000 });
    await page.getByRole("button", { name: "Close phone inbox" }).click();
    await closeApp();
  } else if (cameraSim) {
    const video = page.video();
    await cameraSim.run({ app, page });
    await closeApp();
    if (video) await video.saveAs("test-results/camera-sim.webm");
  } else if (camera) {
    await proveCamera({ app, page, useTheme });
    await closeApp();
  } else if (analysis) {
    await proveAnalysisMode({ app, page, useTheme });
    await closeApp();
  } else if (waylandBubble) {
    await proveWaylandBubble({ app, page });
    await closeApp();
  } else if (carryOn) {
    await mkdir("test-results", { recursive: true });
    await proveCarryOn({
      open: async () => ({ page: await openApp(), app }),
      close: closeApp,
      home,
      daemon: { page: readConversation, start: startDaemon, stop: stopDaemon, changeVoice },
      useTheme,
      pick,
    });
    await closeApp();
  } else if (lock) {
    await mkdir("test-results", { recursive: true });
    await proveLock({
      page,
      noted,
      reopen: async () => {
        await closeApp();
        return openApp();
      },
      finishTyped: () => fixture.kill("SIGUSR2"),
    });
    await closeApp();
  } else if (look) {
    await mkdir("test-results", { recursive: true });
    await proveWindowSelection();
    await closeApp();
  } else if (attachments) {
    await mkdir("test-results", { recursive: true });
    await proveBrainComposer(page);
    await proveCompleteAttachmentSend(page);
    const video = page.video();
    assert(video, "Missing desktop recording");
    await closeApp();
    await video.saveAs("test-results/attachments.webm");
  } else if (interactive) {
    await writeFile(process.env.SKY_BOX_READY_FILE, marker);
    await Promise.race([once(process, "SIGTERM"), once(process, "SIGINT"), once(app, "close")]);
  } else if (conversation) {
    await mkdir("test-results", { recursive: true });
    await proveConversation({
      page,
      marker,
      useTheme,
      resize,
      daemon: {
        address: () => ({ port, token, sessionId: marker }),
        page: readConversation,
        start: startDaemon,
        stop: stopDaemon,
        toggleCall: () => fixture.kill("SIGUSR2"),
        seenLegs,
        bookings,
      },
    });
    const video = page.video();
    assert(video, "Missing desktop recording");
    await closeApp();
    await video.saveAs("test-results/conversation.webm");
  }
} catch (error) {
  await mkdir("test-results", { recursive: true });
  await writeFile("test-results/failure.txt", String(error?.stack ?? error));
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
  await stopDaemon();
  if (cameraSim) await cameraSim.dispose();
  else await rm(home, { recursive: true, force: true });
}
