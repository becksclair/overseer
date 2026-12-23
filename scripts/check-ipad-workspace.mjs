import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright-core";
import {
  DEFAULT_VOICE_SETTINGS,
  SETTINGS_CAPABILITIES_BASE,
  settingsCapabilitiesSchema,
} from "../packages/protocol/src/index.ts";

const dist = resolve("apps/android/dist");
const output = resolve("dist/ipad-qa");
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const kate = { id: "sky", displayName: "Kate", revision: 1 };
const at = "2026-12-01T10:00:00Z";
const responses = {
  status: { enrolled: true, deviceId: "test", displayName: "iPad", origin: "https://test.invalid" },
  get: { status: 200, data: { ok: true } },
  previewVoice: {
    audioBase64: await readFile("packages/ui/src/media/voices/marin.mp3", "base64"),
    seconds: 4.5,
    levels: Array.from({ length: 320 }, (_, index) => index % 256),
  },
  getSessionCatalogPage: {
    sessions: [
      {
        sessionId: "sample",
        provider: "openai",
        persona: kate,
        createdAt: at,
        updatedAt: at,
        threadGeneration: 1,
        contextEpoch: 1,
        contextStartSequence: 0,
        lastSequence: 4,
        hasOutstandingWork: false,
        library: { title: "Check my calendar", state: "ready" },
      },
    ],
    hasMore: false,
    nextCursor: null,
  },
  getSessionCatalogStatus: {
    hasSessions: true,
    hasOutstandingWork: false,
    hasNonFinalizedDeletions: false,
    deleteAllEligible: true,
    deleteAllBlockers: [],
  },
  getSettingsCapabilities: settingsCapabilitiesSchema.parse({
    ...SETTINGS_CAPABILITIES_BASE,
    personas: [
      {
        ...kate,
        description: "Test persona",
        voices: [
          { id: "marin", label: "Marin" },
          { id: "gleam", label: "Gleam" },
        ],
      },
    ],
    operator: {
      available: false,
      providers: [],
      runtime_modes: ["full-access", "auto-accept-edits"],
    },
  }),
  getDefaultSettings: { revision: 1, settings: DEFAULT_VOICE_SETTINGS },
  getPhoneLineSettings: { revision: 1, hasOwnerPassphrase: false, ownerPhoneNumbers: [] },
  getReminders: { items: [], paused: [] },
  callLocation: { enabled: false, permission: "off" },
  callCalendar: { enabled: false, permission: "off" },
  setStyle: {},
};

function installBridge(data) {
  window.webkit = { messageHandlers: { bridge: {} } };
  const methods = Object.keys(data).map((name) => ({ name, rtype: "promise" }));
  methods.push({ name: "addListener", rtype: "callback" });
  window.Capacitor = {
    PluginHeaders: ["SecureCredential", "SystemBars", "CapacitorHttp"].map((name) => ({
      name,
      methods,
    })),
    nativeCallback: () => "1",
    nativePromise: async (plugin, method, options) => {
      if (plugin === "SystemBars" && method === "setStyle") window.lastBarStyle = options.style;
      if (method === "previewVoice") {
        await window.recordPreview(options);
        return { ...data.previewVoice, ...options };
      }
      return structuredClone(data[method]);
    },
  };
}

await mkdir(output, { recursive: true });
const browser = await engine.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({
    viewport: { width: 1194, height: 834 },
    colorScheme: "light",
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(7500);
  const errors = [];
  const previews = [];
  await page.exposeFunction("recordPreview", (request) => previews.push(request));
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.protocol === "blob:") return route.continue();
    if (url.origin !== "https://ipad.invalid") return route.abort();
    return route.fulfill({ path: join(dist, url.pathname) });
  });
  await page.addInitScript(installBridge, responses);
  await page.goto("https://ipad.invalid/index.html");
  const shot = (name) =>
    page.screenshot({ path: join(output, engine.name() + "-" + name + ".png") });
  const button = (name) => page.getByRole("button", { name, exact: true });
  const box = async (selector) => {
    const element = page.locator(selector);
    await element.waitFor();
    return element.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      if (!el.contains(document.elementFromPoint(x + width / 2, y + height / 2)))
        throw new Error("Unreachable element " + (el.id || el.className));
      return { x, y, width, height };
    });
  };

  await page.locator("#resume-last-thread").waitFor();
  await page.locator('#voice[data-persona="sky"]').waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const field = await box("#voice");
  const conversation = await box("#conversation-panel");
  assert.equal(field.x, 0);
  assert(Math.abs(field.width - 1194 * 0.4) < 1);
  assert.equal(field.width, conversation.x);
  assert.equal(conversation.x + conversation.width, 1194);
  assert.equal(field.y, 55);
  assert.equal(field.y + field.height, 834);
  assert.equal(await page.locator("html").getAttribute("data-appearance"), "dark");
  assert.equal(await page.evaluate(() => window.lastBarStyle), "DARK");
  const background = (selector) =>
    page.locator(selector).evaluate((element) => getComputedStyle(element).backgroundColor);
  assert.equal(await background(".page-header"), "rgb(18, 17, 26)");
  assert.equal(await background("#voice-toggle"), "rgb(246, 182, 210)");
  assert(await button("Analysis").isDisabled());
  assert(await page.locator("#call-meter").isHidden());
  assert((await box("#task-form textarea")).x > field.width);
  assert((await box("#resume-last-thread")).x > field.width);
  assert((await box("#voice-toggle")).x < field.width);
  await shot("home");
  await button("Sessions").tap();
  assert((await box("#sessions-panel")).x >= field.width);
  await button("Settings").tap();
  const summary = await box(".settings-summary");
  assert.equal(summary.x + summary.width, 1194);
  assert.equal(await page.locator(".settings-summary h3").innerText(), "Kate");
  await shot("settings");
  await button("Play Marin sample").tap();
  await button("Stop Marin sample").waitFor();
  assert.equal(await page.locator(".ui-voice-dialog").count(), 0);
  await button("Stop Marin sample").tap();
  const voices = page.locator("#settings-voice-trigger");
  const gleam = page.locator(".ui-voice-row").filter({ hasText: "Gleam" });
  const waveform = gleam.locator(".ui-voice-bars path").first();
  await voices.tap();
  assert.equal(await waveform.count(), 0);
  assert.deepEqual(previews, []);
  await page.evaluate(
    () =>
      new Promise((done, reject) => {
        const reset = indexedDB.deleteDatabase("overseer-voice-previews");
        reset.addEventListener("blocked", () =>
          reject(new Error("Picker held the preview cache open")),
        );
        reset.addEventListener("error", () => reject(reset.error));
        reset.addEventListener("success", () => done());
      }),
  );
  await button("Play Gleam sample").tap();
  await page.waitForFunction(
    () =>
      parseFloat(document.querySelector(".ui-voice-panel").style.getPropertyValue("--played")) > 0,
  );
  const shape = await waveform.getAttribute("d");
  assert(shape);
  assert.deepEqual(previews, [{ provider: "openai", personaId: "sky", voice: "gleam" }]);
  assert.equal(await button("Select Marin").getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Escape");
  await button("Switch to light mode").tap();
  assert.equal(await page.evaluate(() => window.lastBarStyle), "LIGHT");
  assert.equal(
    await page.locator("#settings-panel").evaluate((el) => getComputedStyle(el).colorScheme),
    "light",
  );
  await shot("light");
  await page.reload();
  await button("Switch to dark mode").waitFor();
  assert.equal(await page.locator("html").getAttribute("data-appearance"), "light");
  assert.equal(await background(".page-header"), "rgb(251, 246, 240)");
  await button("Switch to dark mode").tap();
  await button("Settings").tap();
  await voices.tap();
  assert.equal(await waveform.getAttribute("d"), shape);
  await button("Play Gleam sample").tap();
  await button("Stop Gleam sample").waitFor();
  assert.equal(previews.length, 1, "The cached recording should play after reload");
  await page.keyboard.press("Escape");
  await page.setViewportSize({ width: 1000, height: 653 });
  await page.locator("#settings-panel").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await box(".settings-portrait");
  await page.setViewportSize({ width: 834, height: 1194 });
  await button("Call").tap();
  assert((await box("#conversation-panel")).y >= (await box("#voice")).height);
  await shot("portrait");

  await page.evaluate(() => {
    const moves = (window.moves = []);
    function watch() {
      for (const effect of document.getAnimations()) {
        if (effect.id !== "workspace-motion" || effect.playState !== "running") continue;
        const element = effect.effect.target;
        if (element?.id && !moves.includes(element.id)) moves.push(element.id);
      }
      requestAnimationFrame(watch);
    }
    watch();
  });
  await button("Settings").tap();
  await box(".settings-portrait");
  await button("Call").tap();
  await box("#voice-toggle");
  assert.deepEqual(await page.evaluate(() => window.moves), []);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await button("Settings").tap();
  await page.waitForFunction(() => window.moves.includes("settings-rail"));
  await button("Call").tap();
  await page.waitForFunction(
    () => window.moves.includes("voice") && window.moves.includes("conversation-panel"),
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(
    () => !document.getAnimations().some((a) => a.id === "workspace-motion"),
  );
  await page.setViewportSize({ width: 393, height: 852 });
  await button("Open Overseer menu").waitFor();
  assert.equal(await page.locator("#conversation-panel").getAttribute("data-mode"), "sheet");
  assert(await page.locator("#voice #resume-last-thread").isVisible());
  assert.deepEqual(errors, []);
  console.log(engine.name(), "iPad workspace passed. Screenshots in", output);
} finally {
  await browser.close();
}
