// Opens the built mobile and desktop pages with stand-in bridges and checks that a phone, an iPad and
// the desktop app share one Halo workspace, including before the first call.
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, webkit } from "playwright-core";
import {
  DEFAULT_VOICE_SETTINGS,
  SETTINGS_CAPABILITIES_BASE,
  settingsCapabilitiesSchema,
} from "../packages/protocol/src/index.ts";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";
import { installCalls, proveAnalysisStart } from "./halo-analysis-start.mjs";
import { proveNothingIsLost } from "./halo-nothing-is-lost.mjs";
import {
  proveCallCards,
  proveCallsStayInTheirConversation,
  proveCallsWithOthers,
  proveChatSearch,
} from "./halo-call-cards.mjs";
import {
  installAndroid,
  OWN,
  proveOneConversation,
  sampleConversation,
  serveConversation,
} from "./halo-one-conversation.mjs";
import { proveCardsAnywhere } from "./halo-owner-cards.mjs";

const pages = {
  "mobile.invalid": resolve("apps/android/dist"),
  "desktop.invalid": resolve("apps/desktop"),
};
const output = resolve("dist/halo-qa");
const engine = process.argv.includes("--webkit") ? webkit : chromium;
const kate = { id: "sky", displayName: "Kate", revision: 1 };
const at = "2026-12-01T10:00:00Z";
const responses = {
  status: {
    enrolled: true,
    appVersion: "1.2.3",
    deviceId: "test",
    displayName: "iPad",
    origin: "https://test.invalid",
  },
  get: { status: 200, data: { ok: true } },
  previewVoice: {
    audioBase64: await readFile("packages/ui/src/media/voices/marin.mp3", "base64"),
    seconds: 4.5,
    levels: Array.from({ length: 320 }, (_, index) => index % 256),
  },
  getSessionCatalogPage: {
    sessions: [
      {
        sessionId: OWN,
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

/** Everything the page asks for beyond these records is unavailable, as when the service is offline. */
function installDesktop(data) {
  const available = {
    "settings.capabilities": data.getSettingsCapabilities,
    "settings.defaults": data.getDefaultSettings,
    "settings.phoneLine": data.getPhoneLineSettings,
    "history.page": data.getSessionCatalogPage,
    "history.status": data.getSessionCatalogStatus,
  };
  let receive;
  let dropped;
  let sequence = 10;
  let epoch = 0;
  const session = data.getSessionCatalogPage.sessions[0];
  const qa = (window.qaCall = {
    sessions: data.getSessionCatalogPage.sessions,
    history: [],
    sent: [],
    connects: [],
    hold: undefined,
    refuse: undefined,
    /** What the phone inbox has from now on. */
    setInbox(snapshot) {
      qa.inbox = snapshot;
      qa.receive({ type: "phone_inbox.changed" });
    },
    drop: () => dropped(JSON.stringify({ connected: false })),
    receive: (message) => receive(JSON.stringify(message)),
    event: (type, payload, extra) =>
      qa.receive({
        type: "event",
        event: {
          protocolVersion: 1,
          sessionId: session.sessionId,
          provider: session.provider,
          connectionEpoch: epoch,
          eventId: "qa-" + ++sequence,
          sequence,
          createdAt: new Date().toISOString(),
          source: "system",
          ingestionPolicy: "exclude",
          type,
          payload,
          ...extra,
        },
      }),
  });
  const control = {
    onMessage: (listener) => {
      receive = listener;
      return () => {};
    },
    onStatus: (listener) => {
      dropped = listener;
      return () => {};
    },
    async connect({ sessionId, provider, afterSequence }) {
      qa.connects.push({ sessionId, afterSequence });
      await qa.hold;
      if (qa.refuse) throw new Error(qa.refuse);
      qa.receive({
        type: "session",
        sessionId,
        provider,
        connectionEpoch: ++epoch,
        recipientId: "desktop",
        owner: "desktop",
        threadGeneration: 1,
        contextEpoch: 1,
        persona: session.persona,
        livePersona: { provider: "openai", voice: "marin" },
      });
      for (const item of qa.history) {
        if (item.call) qa.receive(item);
        else qa.event(...item);
      }
      qa.event("SessionReady", { owner: "desktop", resumed: true });
      return { available: true };
    },
    async send(message) {
      qa.sent.push(message);
      return { sent: true };
    },
  };
  const bridge = (path) =>
    new Proxy(() => {}, {
      get: (_target, key) =>
        typeof key === "symbol" || key === "then" ? undefined : bridge([...path, key]),
      apply: (_target, _self, [value]) => {
        const name = path.join(".");
        if (name === "app.version") return Promise.resolve("1.2.3");
        if (name === "service.health") return Promise.resolve({ online: true });
        if (name === "appearance.set") return void (window.chosenAppearance = value);
        if (path[0] === "control" && control[path[1]]) return control[path[1]](value);
        if (/^on[A-Z]/.test(path.at(-1))) return () => {};
        const body = name === "phoneInbox.getSnapshot" ? qa.inbox : available[name];
        return Promise.resolve(
          body
            ? { available: true, body: structuredClone(body) }
            : { available: false, reason: "Unavailable in this check" },
        );
      },
    });
  window.overseer = bridge([]);
}

const theme = (target) => (name) =>
  target.evaluate((value) => (document.documentElement.dataset.appearance = value), name);

/** Visible header buttons, in reading order. */
const headerControls = (target) =>
  target
    .locator(".halo-header button:visible:enabled")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent.trim()),
    );

await mkdir(output, { recursive: true });
const browser = await engine.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
try {
  const errors = [];
  const previews = [];
  const openMobile = async (viewport) => {
    const mobile = await browser.newPage({
      viewport,
      colorScheme: "light",
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    mobile.setDefaultTimeout(7500);
    await mobile.exposeFunction("recordPreview", (request) => previews.push(request));
    mobile.on("pageerror", (e) => errors.push(e.message));
    await mobile.route("**/*", (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "blob:") return route.continue();
      const files = pages[url.host];
      return files ? route.fulfill({ path: join(files, url.pathname) }) : route.abort();
    });
    await mobile.addInitScript(installBridge, responses);
    await mobile.addInitScript(installCalls, responses.getSessionCatalogPage.sessions[0]);
    return mobile;
  };
  const provePlace = async (prove, name, viewport, install) => {
    const place = await openMobile(viewport);
    if (install) await place.addInitScript(install);
    const served = await serveConversation(place, sampleConversation());
    await place.goto("https://mobile.invalid/index.html");
    const picture = (what) =>
      place.screenshot({ path: join(output, `${engine.name()}-one-${what}.png`) });
    await prove(place, { served, theme: theme(place), picture, name }).catch(async (error) => {
      // Another failure can have closed the browser.
      await picture(`${name}-failed`).catch(() => {});
      throw error;
    });
    await place.close();
  };
  await Promise.all(
    [proveOneConversation, proveNothingIsLost, proveCardsAnywhere].flatMap((prove) => [
      provePlace(prove, "phone", { width: 393, height: 852 }, installAndroid),
      provePlace(prove, "ipad", { width: 1194, height: 834 }),
    ]),
  );

  const page = await openMobile({ width: 1194, height: 834 });
  const served = await serveConversation(page, sampleConversation());
  await page.goto("https://mobile.invalid/index.html");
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

  await page.locator("#task-form textarea").waitFor();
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
  const ipadHeader = await headerControls(page);
  assert(ipadHeader.includes("Analysis"), "Analysis can start a call");
  assert(await page.locator("#call-meter").isHidden());
  assert((await box("#task-form textarea")).x > field.width);
  assert((await box("#voice-toggle")).x < field.width);
  await shot("home");
  await button("Settings").tap();
  const summary = await box(".settings-summary");
  assert.equal(summary.x + summary.width, 1194);
  assert.equal(await page.locator(".settings-summary h3").innerText(), "Kate");
  assert.equal(await page.locator("#settings-version").innerText(), "v1.2.3");
  const version = await box("#settings-version");
  assert(version.y + version.height < 834, "The app version is on screen in Settings");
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
  await page.setViewportSize({ width: 1194, height: 834 });
  await proveAnalysisStart(page, { shot });
  await page.reload();
  await page.setViewportSize({ width: 393, height: 852 });
  await page.waitForFunction(() => document.documentElement.dataset.shell === "phone");
  assert.equal(await page.locator("#conversation-panel").getAttribute("data-mode"), "sheet");
  assert.deepEqual(await headerControls(page), ["Settings"]);
  assert((await box("#task-form textarea")).y > 700, "A phone opens on the conversation");
  await button("Close conversation").tap();
  assert.equal(await background("#voice"), "rgb(0, 0, 0)");
  assert((await box("#android-orb-host")).width > 250, "The portrait fills a phone before a call");
  await shot("phone");
  await button("Open conversation").tap();
  assert((await box("#task-form textarea")).y > 700);
  await shot("phone-conversation");
  await button("Close conversation").tap();
  await button("Settings").tap();
  const picker = page.getByRole("button", { name: /^Settings section, / });
  await picker.waitFor();
  await page.locator("#feedback").evaluate((message) => {
    message.querySelector("#result").textContent = "Request failed";
    message.hidden = false;
  });
  assert(
    await picker.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }),
    "A message must not cover the section picker",
  );
  await page.evaluate(() => localStorage.clear());
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const phone = { press: (item) => item.tap(), theme: theme(page), picture: shot };
  await proveCallCards(page, {
    async open(history) {
      const daemon = createFakeConversation({ leg: { sessionId: OWN } });
      for (const item of history) {
        if (item.call) daemon.call(OWN, item.call);
        else daemon.add(OWN, ...item);
      }
      served.serve(daemon);
      await page.reload();
    },
    ...phone,
  });
  await proveChatSearch(page, phone);
  await proveCallsWithOthers(page, { ...phone, endAccess: true, isOneConversation: true });

  const desktop = await browser.newPage({
    viewport: { width: 1194, height: 834 },
    colorScheme: "dark",
    reducedMotion: "reduce",
  });
  desktop.setDefaultTimeout(7500);
  desktop.on("pageerror", (e) => errors.push(e.message));
  await desktop.route("https://**/*", (route) => {
    const url = new URL(route.request().url());
    const files = pages[url.host];
    return files ? route.fulfill({ path: join(files, url.pathname) }) : route.abort();
  });
  await desktop.addInitScript(installDesktop, responses);
  await desktop.goto("https://desktop.invalid/renderer.html");
  const press = (name) => desktop.getByRole("button", { name, exact: true }).click();
  const place = (selector) => desktop.locator(selector).boundingBox();
  const picture = (name) =>
    desktop.screenshot({ path: join(output, engine.name() + "-desktop-" + name + ".png") });
  await desktop.locator("#resume-last-thread").waitFor();
  assert.deepEqual(await headerControls(desktop), ipadHeader, "Desktop and iPad share one header");
  const stage = await place(".voice-stage");
  assert(Math.abs(stage.width - 1194 * 0.4) < 1);
  assert((await place("#resume-last-thread")).x > stage.width);
  assert((await place("#start-session")).x < stage.width);
  await picture("home");
  await press("Sessions");
  assert((await place("#sessions-panel")).x >= stage.width - 1);
  assert(await desktop.locator("#start-session").isVisible());
  await desktop.locator(".session-row").first().click();
  assert(!(await desktop.locator("#sessions-panel").isVisible()));
  assert(await desktop.locator("#chat-drawer").isVisible(), "A session opens its conversation");
  await press("Sessions");
  assert.deepEqual(
    await desktop
      .locator(".session-item")
      .first()
      .locator(".session-actions button")
      .allInnerTexts(),
    ["Check results", "Reset", "Delete"],
  );
  await desktop.keyboard.press("Escape");
  assert(!(await desktop.locator("#sessions-panel").isVisible()));
  await press("Settings");
  assert.equal(await desktop.locator(".settings-summary h3").innerText(), "Kate");
  assert.equal(await desktop.locator("#app-version").innerText(), "v1.2.3");
  await picture("settings");
  await press("Switch to light mode");
  assert.equal(await desktop.evaluate(() => window.chosenAppearance), "light");
  await press("Call");
  await desktop.setViewportSize({ width: 420, height: 600 });
  await desktop.locator('html[data-shell="phone"]').waitFor();
  assert.deepEqual(await headerControls(desktop), ["Settings", "Sessions"]);
  await picture("narrow");
  await desktop.setViewportSize({ width: 800, height: 640 });
  assert(!(await headerControls(desktop)).some((name) => name.startsWith("Switch to")));
  await press("Settings");
  assert(await desktop.getByRole("button", { name: /^Switch to (light|dark) mode$/ }).isVisible());
  await picture("compact-settings");

  await desktop.reload();
  await desktop.setViewportSize({ width: 1194, height: 834 });
  await desktop.emulateMedia({ reducedMotion: "no-preference" });
  const window = { press: (item) => item.click(), theme: theme(desktop), picture };
  await proveCallCards(desktop, {
    async open(history) {
      await desktop.evaluate((items) => (window.qaCall.history = items), history);
      await desktop.locator("#resume-last-thread").click();
    },
    ...window,
  });
  await proveChatSearch(desktop, window);
  await proveCallsWithOthers(desktop, window);
  await proveCallsStayInTheirConversation(desktop);
  assert.deepEqual(errors, []);
  console.log(engine.name(), "phone, iPad and desktop passed. Screenshots in", output);
} finally {
  await browser.close();
}
