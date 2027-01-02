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
import {
  installDesktop,
  proveCallElsewhere,
  proveDictationClose,
  proveDictationUpdate,
  proveFollowing,
  proveJobOpensInChat,
  proveLegs,
  provePatience,
  proveSeen,
  proveTakeover,
  proveUnsent,
} from "./halo-desktop-conversation.mjs";
import { cardTexts } from "../packages/ui/src/card-texts.ts";
import { createFakeConversation } from "../packages/ui/src/chat/conversation-fixture.ts";
import { installCalls, proveAnalysisStart } from "./halo-analysis-start.mjs";
import { proveMedia } from "./halo-media.mjs";
import { proveNothingIsLost, provePhotoUploads } from "./halo-nothing-is-lost.mjs";
import {
  proveCallCards,
  proveChatHead,
  proveCallsWithOthers,
  proveChatSearch,
  proveDesktopKeysAndBriefs,
} from "./halo-call-cards.mjs";
import {
  installAndroid,
  MAC,
  OWN,
  PHONE,
  proveOneConversation,
  proveRemoval,
  sampleConversation,
  serveConversation,
} from "./halo-one-conversation.mjs";
import {
  proveCardAlert,
  proveCardsAnywhere,
  proveCardsInView,
  proveRefusedAnswer,
} from "./halo-owner-cards.mjs";
import { proveMessageMenu } from "./halo-message-menu.mjs";
import { proveObjectives } from "./halo-objectives.mjs";
import { HANGS_MS, resizeTo } from "./halo-page.mjs";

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
      {
        id: "marta",
        displayName: "Marta",
        language: "es-ES",
        revision: 1,
        description: "Test persona",
      },
      {
        id: "renata",
        displayName: "Renata",
        revision: 1,
        description: "Test persona",
      },
    ],
    translated_reading: true,
    operator: {
      available: false,
      providers: [],
      runtime_modes: ["full-access", "auto-accept-edits"],
    },
  }),
  getDefaultSettings: { revision: 1, settings: DEFAULT_VOICE_SETTINGS },
  getOwnWriting: { revision: 1, enabled: true },
  memoryCheck: { state: "none" },
  getLearnedSkills: {
    countedSince: at,
    skills: [
      {
        name: "italian-trains",
        version: "one",
        title: "Train times in Italy",
        description: "Look up when a train in Italy leaves and from which platform.",
        procedure:
          "1. Get the code of each station from the planner.\n2. Ask for the day with `date=YYYY-MM-DD`.\n\n**Skip** the timetable page: it only loads with a browser.",
        changedAt: at,
        uses: 3,
        lastUsedAt: at,
        isSetAside: false,
      },
      {
        name: "old-timetable",
        version: "two",
        title: "Old timetable",
        description: "How the old timetable worked.",
        procedure: "Open the page.",
        changedAt: at,
        uses: 0,
        isSetAside: true,
      },
    ],
  },
  getPhoneLineSettings: { revision: 1, hasOwnerPassphrase: false, ownerPhoneNumbers: [] },
  objectives: { enabled: false, objectives: [] },
  takeBack: {},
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
      if (method === "objectives" && window.qaObjectives) return window.qaObjectives(options);
      if (method === "takeBack") window.takesBack = options.open;
      if (method === "previewVoice") {
        await window.recordPreview(options);
        return { ...data.previewVoice, ...options };
      }
      return structuredClone(data[method]);
    },
  };
}

const theme = (target) => (name) =>
  target.evaluate((value) => (document.documentElement.dataset.appearance = value), name);

/** The built pages, and nothing from the network. */
function serveBuilt(route) {
  const url = new URL(route.request().url());
  if (url.protocol === "blob:") return route.continue();
  const files = pages[url.host];
  return files ? route.fulfill({ path: join(files, url.pathname) }) : route.abort();
}

/** Visible header buttons, in reading order. */
const headerControls = (target) =>
  target
    .locator(".halo-header button:visible:enabled")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent.trim()),
    );

/** The way back to the chat, which a narrow window has beside the section. */
const closeSettings = (target) =>
  target
    .locator("button:visible")
    .and(target.getByRole("button", { name: /^(Call|Close settings)$/ }))
    .first()
    .click();

/** The choice for every device has its own heading on the page of choices for this one. */
async function proveOwnWriting(target, { open, theme: setTheme, picture }) {
  await open();
  const section = target.locator("#chat-preferences");
  const choice = section.getByRole("switch", { name: "Your assistant may write to you first" });
  await choice.waitFor();
  assert(await choice.isChecked());
  assert.deepEqual(await section.locator("legend:visible").allInnerTexts(), [
    "Messages without being asked",
  ]);
  for (const appearance of ["light", "dark"]) {
    await setTheme(appearance);
    await choice.scrollIntoViewIfNeeded();
    await picture(`own-writing-${appearance}`);
  }
}

/** What she taught herself can be read and edited, in both themes. */
async function proveLearnedSkills(target, { open, theme: setTheme, picture }) {
  await open();
  const section = target.locator(".learned-skills");
  const skill = section.locator("details").first();
  await skill.locator("summary").click();
  await skill.getByText("Get the code of each station").waitFor();
  for (const appearance of ["light", "dark"]) {
    await setTheme(appearance);
    await section.scrollIntoViewIfNeeded();
    await picture(`learned-skills-${appearance}`);
  }
  await skill.getByRole("button", { name: "Edit" }).click();
  const title = skill.getByLabel("Title");
  assert.equal(await title.inputValue(), "Train times in Italy");
  for (const area of await skill.locator("textarea").all()) {
    const box = await area.boundingBox();
    const around = await section.boundingBox();
    assert(box.x >= around.x && box.x + box.width <= around.x + around.width + 1);
  }
  await picture("learned-skills-edit");
  await skill.getByRole("button", { name: "Cancel" }).click();
  await skill.locator("summary").click();
}

/** Opens the app again on a conversation that has only this. */
async function openWith(target, served, history) {
  const daemon = createFakeConversation({ leg: { sessionId: OWN } });
  for (const item of history) {
    if (item.call) daemon.call(OWN, item.call);
    else daemon.add(OWN, ...item);
  }
  served.serve(daemon);
  await target.reload();
}

async function proveAttachmentMenu(page, { theme: setTheme, picture }) {
  await page.waitForFunction(() => window.qaCall.connects.length > 0);
  await page.locator("#pick-attachments").click();
  const menu = page.locator("#attachment-menu");
  for (const language of ["en", "es-ES", "it-IT"]) {
    const { camera, photos, files } = cardTexts(language).composer;
    for (const size of ["normal", "large", "wrapped"]) {
      const starts = await menu.evaluate(
        (node, { labels, scale }) => {
          node.style.maxWidth = scale === "wrapped" ? "12rem" : "";
          const buttons = Array.from(node.querySelectorAll("button"));
          buttons.forEach((button, index) => {
            button.style.fontSize = scale === "normal" ? "" : "1.3rem";
            button.querySelector("span").textContent = labels[index];
          });
          return buttons.flatMap((button) => {
            const words = document.createRange();
            words.selectNodeContents(button.querySelector("span"));
            return Array.from(words.getClientRects(), ({ x }) => Math.round(x));
          });
        },
        { labels: [camera, photos, files], scale: size },
      );
      if (size === "wrapped") assert(starts.length > 3);
      else assert.equal(starts.length, 3, language + " " + size);
      assert.equal(new Set(starts).size, 1, language + " " + size);
      for (const mode of ["light", "dark"]) {
        await setTheme(mode);
        await picture(`attachments-${language}-${size}-${mode}`);
      }
    }
  }
}

async function proveWithRemoval(place, check) {
  await proveOneConversation(place, check);
  await proveRemoval(place, check);
}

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
    mobile.setDefaultTimeout(HANGS_MS);
    await mobile.exposeFunction("recordPreview", (request) => previews.push(request));
    mobile.on("pageerror", (e) => errors.push(e.message));
    await mobile.route("**/*", serveBuilt);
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
  const openDesktop = async (viewport, daemon, options) => {
    const desktop = await browser.newPage({
      ...options,
      viewport,
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
    desktop.setDefaultTimeout(HANGS_MS);
    desktop.on("pageerror", (e) => errors.push(e.message));
    await desktop.route("**/*", serveBuilt);
    await desktop.addInitScript(installDesktop, responses);
    const its = await serveConversation(desktop, daemon);
    await desktop.goto("https://desktop.invalid/renderer.html");
    return [desktop, its];
  };
  const proveDesktopPlace = async (name, viewport) => {
    const [place, its] = await openDesktop(viewport, sampleConversation(MAC, PHONE));
    const picture = (what) =>
      place.screenshot({ path: join(output, `${engine.name()}-one-${what}.png`) });
    const connection = "#connection-status";
    const check = {
      served: its,
      theme: theme(place),
      own: MAC,
      elsewhere: PHONE,
      connection,
      name,
    };
    await proveOneConversation(place, { ...check, picture });
    const own = { ...check, picture: (what) => picture(`${name}-${what}`) };
    await closeSettings(place);
    await proveTakeover(place, own);
    its.serve(sampleConversation(MAC, PHONE));
    await proveJobOpensInChat(place, own);
    await proveCallElsewhere(place, own);
    await place.close();
  };
  const proveOnDesktop = async (prove, name, viewport) => {
    // The stand-in hands the audio code over in another way than the app does.
    const options = { bypassCSP: true };
    const [place, served] = await openDesktop(viewport, sampleConversation(MAC, PHONE), options);
    await prove(place, {
      name,
      served,
      theme: theme(place),
      picture: (what) =>
        place.screenshot({ path: join(output, `${engine.name()}-one-${name}-${what}.png`) }),
      closeSettings: () => closeSettings(place),
      elsewhere: { ...PHONE, sessionId: "phone" },
    });
    await place.close();
  };
  // WebKit is only the iPad, which reads nothing aloud, and has no way to hold a finger here.
  const proveMenus = () => [
    proveOnDesktop(proveMessageMenu, "desktop", { width: 1194, height: 834 }),
    provePlace(proveMessageMenu, "phone", { width: 393, height: 852 }, installAndroid),
    provePlace((page, check) => proveMessageMenu(page, { ...check, reads: false }), "ipad", {
      width: 834,
      height: 1112,
    }),
  ];
  await Promise.all([
    ...(engine === chromium
      ? [
          ...proveMenus(),
          proveOnDesktop(proveDictationUpdate, "updates", { width: 1080, height: 760 }),
          proveOnDesktop(proveDictationClose, "close", { width: 1080, height: 760 }),
        ]
      : []),
    proveOnDesktop(proveObjectives, "desktop", { width: 1280, height: 800 }),
    provePlace(proveObjectives, "ipad", { width: 834, height: 1112 }),
    provePlace(proveAttachmentMenu, "phone", { width: 393, height: 852 }, installAndroid),
    provePlace(proveObjectives, "phone", { width: 360, height: 780 }, installAndroid),
    proveOnDesktop(proveMedia("Copy image", "Saved to Downloads"), "desktop", {
      width: 1194,
      height: 834,
    }),
    provePlace(
      proveMedia("Share", "Saved to the gallery"),
      "phone",
      { width: 393, height: 852 },
      installAndroid,
    ),
    proveOnDesktop(proveLegs, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveLegs, "desktop-narrow", { width: 420, height: 640 }),
    proveOnDesktop(proveUnsent, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveFollowing, "desktop", { width: 1194, height: 760 }),
    proveOnDesktop(provePatience, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveSeen, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveCardsAnywhere, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveCardAlert, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveCardsInView, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveCardsAnywhere, "desktop-narrow", { width: 420, height: 640 }),
    proveOnDesktop(proveRefusedAnswer, "desktop", { width: 1194, height: 834 }),
    proveOnDesktop(proveChatHead([1194, 834], [880, 700], [420, 640]), "desktop", {
      width: 1194,
      height: 834,
    }),
    provePlace(proveChatHead([393, 852], [360, 740]), "phone", { width: 393, height: 852 }),
    provePlace(proveChatHead([1194, 834], [834, 1194]), "ipad", { width: 1194, height: 834 }),
    proveDesktopPlace("desktop", { width: 1194, height: 834 }),
    proveDesktopPlace("desktop-narrow", { width: 420, height: 640 }),
    ...[
      proveWithRemoval,
      proveNothingIsLost,
      provePhotoUploads,
      proveCardsAnywhere,
      proveRefusedAnswer,
    ].flatMap((prove) => [
      provePlace(prove, "phone", { width: 393, height: 852 }, installAndroid),
      provePlace(prove, "ipad", { width: 1194, height: 834 }),
    ]),
  ]);

  const headerOfIpad = Promise.withResolvers();
  const walkMobile = async () => {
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
    headerOfIpad.resolve(ipadHeader);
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
        parseFloat(document.querySelector(".ui-voice-panel").style.getPropertyValue("--played")) >
        0,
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
    await resizeTo(page, { width: 1000, height: 653 });
    await page.locator("#settings-panel").evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await box(".settings-portrait");
    await resizeTo(page, { width: 834, height: 1194 });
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
    await resizeTo(page, { width: 1194, height: 834 });
    await proveAnalysisStart(page, { shot });
    await page.reload();
    await resizeTo(page, { width: 393, height: 852 });
    await page.waitForFunction(() => document.documentElement.dataset.shell === "phone");
    assert.equal(await page.locator("#conversation-panel").getAttribute("data-mode"), "sheet");
    assert.deepEqual(await headerControls(page), ["Settings"]);
    assert((await box("#task-form textarea")).y > 700, "A phone opens on the conversation");
    await button("Close conversation").tap();
    assert.equal(await background("#voice"), "rgb(0, 0, 0)");
    assert(
      (await box("#android-orb-host")).width > 250,
      "The portrait fills a phone before a call",
    );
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
    await page.locator("#feedback").evaluate((message) => (message.hidden = true));
    await proveOwnWriting(page, {
      async open() {
        await picker.tap();
        await page.getByRole("menuitem", { name: "Chat appearance" }).tap();
      },
      theme: theme(page),
      picture: shot,
    });
    await proveLearnedSkills(page, {
      async open() {
        await picker.tap();
        await page.getByRole("menuitem", { name: "Memory and skills" }).tap();
      },
      theme: theme(page),
      picture: shot,
    });
    await page.evaluate(() => localStorage.clear());
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const phone = { press: (item) => item.tap(), theme: theme(page), picture: shot };
    await proveCallCards(page, {
      open: (history) => openWith(page, served, history),
      ...phone,
    });
    await proveChatSearch(page, phone);
    await proveCallsWithOthers(page, { ...phone, endAccess: true, isOneConversation: true });
  };
  const walkDesktop = async () => {
    const [desktop, its] = await openDesktop(
      { width: 1194, height: 834 },
      sampleConversation(MAC, PHONE),
    );
    const press = (name) => desktop.getByRole("button", { name, exact: true }).click();
    const place = (selector) => desktop.locator(selector).boundingBox();
    const picture = (name) =>
      desktop.screenshot({ path: join(output, engine.name() + "-desktop-" + name + ".png") });
    await desktop.getByText("Nine o'clock from Kennacraig").waitFor();
    assert.deepEqual(
      await headerControls(desktop),
      await headerOfIpad.promise,
      "Desktop and iPad share one header",
    );
    const stage = await place(".voice-stage");
    assert(Math.abs(stage.width - 1194 * 0.4) < 1);
    assert((await place("#task-form textarea")).x > stage.width);
    assert((await place("#start-session")).x < stage.width);
    await picture("home");
    await press("Settings");
    assert.equal(await desktop.locator(".settings-summary h3").innerText(), "Kate");
    assert.equal(await desktop.locator("#app-version").innerText(), "v1.2.3");
    await picture("settings");
    await proveOwnWriting(desktop, {
      open: () => press("Chat appearance"),
      theme: theme(desktop),
      picture,
    });
    await proveLearnedSkills(desktop, {
      open: () => press("Memory and skills"),
      theme: theme(desktop),
      picture,
    });
    await press("Switch to light mode");
    assert.equal(await desktop.evaluate(() => window.chosenAppearance), "light");
    await press("Call");
    await resizeTo(desktop, { width: 420, height: 600 });
    await desktop.locator('html[data-shell="phone"]').waitFor();
    assert.deepEqual(await headerControls(desktop), ["Settings"]);
    await picture("narrow");
    await resizeTo(desktop, { width: 800, height: 640 });
    assert(!(await headerControls(desktop)).some((name) => name.startsWith("Switch to")));
    await press("Settings");
    assert(
      await desktop.getByRole("button", { name: /^Switch to (light|dark) mode$/ }).isVisible(),
    );
    await picture("compact-settings");

    await resizeTo(desktop, { width: 1194, height: 834 });
    await desktop.emulateMedia({ reducedMotion: "no-preference" });
    const window = { press: (item) => item.click(), theme: theme(desktop), picture };
    await proveCallCards(desktop, {
      open: (history) => openWith(desktop, its, history),
      ...window,
    });
    await proveChatSearch(desktop, window);
    await proveCallsWithOthers(desktop, { ...window, isOneConversation: true });
    await proveDesktopKeysAndBriefs(desktop);
  };
  await Promise.all([walkMobile(), walkDesktop()]);
  assert.deepEqual(errors, []);
  console.log(engine.name(), "phone, iPad and desktop passed. Screenshots in", output);
} finally {
  await browser.close();
}
