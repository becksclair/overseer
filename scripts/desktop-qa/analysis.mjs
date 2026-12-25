/**
 * Desktop QA proof for Kate's Analysis Mode indicator badge/pill, header toggle,
 * keyboard shortcut (Cmd+Shift+A), and Exit / Exit & forget actions in light and dark themes.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { openConversation } from "./conversation.mjs";

export function installPageStandIns() {
  class Channel extends EventTarget {
    readyState = "connecting";
    send() {}
    open() {
      this.readyState = "open";
      this.dispatchEvent(new Event("open"));
    }
    close() {
      this.readyState = "closed";
    }
  }
  class Peer extends EventTarget {
    localDescription = { type: "offer", sdp: "v=0\r\n" };
    createDataChannel() {
      return (window.qaVoiceChannel = this.channel = new Channel());
    }
    addTrack(track) {
      if (track.kind === "audio") window.qaVoiceTrack = track;
    }
    addTransceiver() {
      return { currentDirection: "inactive", sender: { track: null, async replaceTrack() {} } };
    }
    async createOffer() {
      return { type: "offer", sdp: "v=0\r\n" };
    }
    async setLocalDescription() {}
    async setRemoteDescription() {
      if (!window.qaHoldChannel) this.channel.open();
    }
    close() {}
  }
  window.RTCPeerConnection = Peer;
}

function installMainStandIns({ ipcMain }, fixtures) {
  const requests = (globalThis.analysisRequests = []);
  ipcMain.removeHandler("openai-create-call");
  globalThis.swapAttempts = 0;
  ipcMain.handle("openai-create-call", async () => {
    await globalThis.callGate;
    return ++globalThis.swapAttempts === 1
      ? { available: true, answerSdp: "v=0\r\n" }
      : {
          available: false,
          reason: "Voice rate limit reached. Try again later.",
          rateLimited: true,
        };
  });
  ipcMain.removeHandler("openai-end-call");
  ipcMain.handle("openai-end-call", () => ({ available: true, body: { closed: true } }));
  ipcMain.removeHandler("openai-set-analysis-mode");
  let epoch = 0;
  let revision = 0;
  const selections = (globalThis.analysisSelections = []);
  const actions = (globalThis.analysisActions = []);
  ipcMain.handle("openai-set-analysis-mode", ({ sender }, request) => {
    requests.push(request);
    if (globalThis.refuseAnalysis)
      return { available: false, reason: "Private analysis needs recording off." };
    globalThis.taskEvent = (type, payload, sequence) =>
      sender.send(
        "control-message",
        JSON.stringify({
          type: "event",
          event: {
            sessionId: request.sessionId,
            connectionEpoch: request.connectionEpoch,
            taskId: "caption-test",
            eventId: "caption-" + sequence,
            // After everything that the daemon sent itself.
            sequence: 1_000 + sequence,
            createdAt: new Date().toISOString(),
            source: "operator",
            type,
            payload,
          },
        }),
      );
    globalThis.throttleSwap = () =>
      sender.send(
        "control-message",
        JSON.stringify({
          type: "event",
          event: {
            sessionId: request.sessionId,
            connectionEpoch: request.connectionEpoch,
            sequence: 1,
            type: "VoiceAnalysisModeChanged",
            payload: { active: true, swap: "enter", swapGeneration: 1 },
          },
        }),
      );
    if (request.active) {
      epoch++;
      const show = (id, view, source) => {
        const turn = fixtures.find((item) => item.selectedTurnId === id);
        sender.send(
          "control-message",
          JSON.stringify({
            ...turn,
            sessionId: request.sessionId,
            connectionEpoch: request.connectionEpoch,
            analysisEpoch: epoch,
            revision: ++revision,
            selectedView: view,
            selectionSource: source,
          }),
        );
      };
      globalThis.highlightTurn = (id) => show(id, "inspector", "assistant");
      sender.ipc.handle("control-send", (_event, command) => {
        if (command.type === "analysis-mode.select") {
          selections.push(command);
          show(command.turnId, command.view, "user");
        } else if (command.type === "analysis-mode.action") {
          actions.push(command);
          sender.send(
            "control-message",
            JSON.stringify({
              type: "analysis-mode.action.result",
              requestId: command.requestId,
              ok: true,
            }),
          );
          show(command.turnId, "inspector", "user");
        }
        return { sent: true };
      });
      show("turn-4", "live", "auto");
    } else {
      sender.ipc.removeHandler("control-send");
    }
    return { available: true, body: { active: Boolean(request?.active) } };
  });
}

export async function proveAnalysisMode({ app, page, useTheme }) {
  await mkdir("test-results", { recursive: true });
  const fixtures = JSON.parse(await readFile("dist/desktop-qa/analysis-fixtures.json", "utf8"));
  await app.evaluate(installMainStandIns, fixtures);
  await page.addInitScript(installPageStandIns);
  await page.reload();
  await openConversation(page);
  // The caption checks need the full stage.
  await page.locator("#chat-drawer-toggle").click();
  await page.locator('.voice-stage[data-halo-layout="full"]').waitFor();

  // A narrow window keeps its header clear until a call runs.
  assert.equal(await page.locator("#analysis-mode-toggle").isVisible(), false);
  assert.equal(await page.locator("#analysis-mode-banner").isVisible(), false);

  // Start synthetic voice session.
  await page.locator("#start-session").click();
  await page.waitForFunction(
    () => document.querySelector("#analysis-mode-toggle")?.disabled === false,
    null,
    {
      timeout: 10_000,
    },
  );
  assert.equal(await page.locator("#analysis-mode-banner").isVisible(), false);

  // Enter Analysis Mode via keyboard shortcut (Cmd+Shift+A on macOS, Ctrl+Shift+A on Linux).
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.keyboard.press(
    process.platform === "darwin" ? "Meta+Shift+KeyA" : "Control+Shift+KeyA",
  );
  const panel = page.locator("#analysis-companion-root");
  const collapse = panel.getByRole("button", { name: "Collapse diagnostic console" });
  const banner = page.locator("#analysis-mode-banner");
  await collapse.waitFor({ timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.analysisMode), "true");
  assert.equal(await page.locator('.voice-orb[data-analysis-mode="true"]').count(), 1);
  assert.equal(
    await banner.isVisible(),
    false,
    "The collapsed controls must stay out of the flight",
  );
  for (const selector of ["main", "#settings-rail", "#settings-switcher"])
    assert(await page.locator(selector).evaluate((node) => node.inert));
  await panel.getByRole("button", { name: "Mute microphone" }).click();
  assert.equal(await page.locator("#mute-microphone").getAttribute("aria-pressed"), "true");
  await panel.getByRole("button", { name: "Mute microphone", pressed: true }).click();
  assert.equal(await page.locator("#mute-microphone").getAttribute("aria-pressed"), "false");
  await collapse.click();
  assert(!(await page.locator("main").evaluate((node) => node.inert)));
  const ghost = page.locator(".ac-ghost");
  const flight = await ghost.evaluate((node) => {
    const mute = document.querySelector("#mute-microphone");
    const portrait = document.querySelector("#orb-host");
    const animations = [
      ...node.getAnimations({ subtree: true }),
      ...mute.getAnimations(),
      ...portrait.getAnimations(),
    ];
    const hit = (element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return node.ownerDocument.elementFromPoint(x + width / 2, y + height / 2);
    };
    for (const animation of animations) animation.currentTime = 100;
    const covered = node.contains(hit(mute));
    for (const animation of animations) animation.currentTime = 760;
    return {
      empty: !node.textContent,
      covered,
      muteReady: mute.contains(hit(mute)),
      portraitReady: portrait.contains(hit(portrait)),
    };
  });
  assert.deepEqual(flight, { empty: true, covered: true, muteReady: true, portraitReady: false });
  await banner.waitFor({ state: "visible", timeout: 5_000 });
  assert.match(await banner.innerText(), /ANALYSIS MODE/);
  await ghost.waitFor({ state: "detached" });
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(220);
    const box = await page.locator("#analysis-mode-banner").boundingBox();
    const orbBox = await page.locator("#orb-host").boundingBox();
    const toggleBox = await page.locator("#analysis-mode-toggle").boundingBox();
    const chromeBox = await page.locator("#app-chrome-root").boundingBox();
    assert(box && box.width > 120 && box.height >= 28, `Badge layout broken in ${theme}`);
    assert(
      orbBox && box.y + box.height <= orbBox.y + 8,
      `Banner should sit above the portrait in ${theme}`,
    );
    assert(
      toggleBox && chromeBox && Math.abs(toggleBox.y - chromeBox.y) < 12,
      `Topbar toggle and settings chrome wrapped onto separate rows in ${theme}`,
    );
    await page.screenshot({ path: `test-results/analysis-mode-${theme}.png` });
  }

  const send = (type, payload, sequence) =>
    app.evaluate((_, params) => globalThis.taskEvent(...params), [type, payload, sequence]);
  const status = page.locator("#work-status");
  const captionTop = () => page.locator("#start-session").evaluate((el) => el.offsetTop);
  const idleTop = await captionTop();
  assert.equal(await page.locator("#activity-label").isVisible(), true);
  await page.evaluate(() =>
    window.qaVoiceChannel.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "session.started" }) }),
    ),
  );
  assert.equal(await captionTop(), idleTop, "Going live must not move the controls");
  // The orb alone shows listening and speaking.
  assert.equal(await page.locator("#activity-label").textContent(), "listening");
  assert.equal(await page.locator("#activity-label").isVisible(), false);
  await page.screenshot({ path: "test-results/listening.png" });
  await send("TaskAccepted", { title: "Check the ferry" }, 2);
  await status.getByText("Thinking").waitFor({ timeout: 5000 });
  const activity = "Checking ferry times to Cádiz";
  const progress = { message: "lookup", itemId: "a" };
  await send("TaskProgress", { ...progress, activity }, 3);
  await status.getByText(activity).waitFor({ timeout: 5000 });
  await page.waitForFunction(
    (text) => document.querySelector("#work-status")?.textContent === text,
    activity,
  );
  assert.equal(
    await page.locator(".chat-thinking:visible").count(),
    0,
    "Work appears only on the call stage",
  );
  await status.locator(".halo-wave canvas").waitFor();
  await delay(650);
  assert.equal(await captionTop(), idleTop, "A caption must not move the controls");
  const offset = await page.evaluate(() => {
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("#work-status .work-label"));
    const words = range.getBoundingClientRect();
    const orb = document.querySelector("#orb-host").getBoundingClientRect();
    return words.x + words.width / 2 - (orb.x + orb.width / 2);
  });
  assert(Math.abs(offset) < 1, `Caption is ${offset}px off the orb's center`);
  assert.equal(await page.locator("#activity-label").isVisible(), false);
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(250);
    assert(
      await status.evaluate(
        (el) =>
          el.querySelectorAll(".halo-wave canvas").length === 1 &&
          el.querySelector(".halo-wave").getBoundingClientRect().bottom <=
            el.querySelector(".work-label").getBoundingClientRect().top + 2 &&
          el.querySelector(".halo-wave canvas").width > 0 &&
          getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)" &&
          el.scrollWidth <= el.clientWidth,
      ),
    );
    await page.screenshot({ path: `test-results/work-${theme}.png` });
  }
  const bubble = app.windows().find((window) => window.url().endsWith("/bubble.html"));
  assert(bubble);
  const main = await app.browserWindow(page);
  await main.evaluate((win) => win.hide());
  try {
    await bubble.waitForFunction(
      (text) =>
        document.visibilityState === "visible" &&
        document.querySelector("#bubble-text.work-wave")?.textContent === text,
      activity,
      { timeout: 5000, polling: 100 },
    );
    assert.equal(
      await bubble.locator(".presentation-pill").getAttribute("data-bubble-hit-region"),
      "false",
    );
    assert.equal(
      await bubble.locator(".bubble-actions").getAttribute("data-bubble-hit-region"),
      "true",
    );
  } finally {
    await main.evaluate((win) => {
      win.show();
      win.focus();
    });
  }
  await page.evaluate(() => {
    const el = document.querySelector("#work-status");
    globalThis.workLabels = [];
    globalThis.workFades = [];
    new MutationObserver((changes) => {
      for (const { addedNodes } of changes)
        for (const caption of addedNodes) {
          globalThis.workLabels.push(caption.textContent);
          globalThis.workFades.push(
            [...el.querySelectorAll(".work-caption .work-label")].map((item) => [
              item.textContent,
              Number(getComputedStyle(item).opacity),
              item.getAnimations().some((animation) => animation.effect?.getTiming().duration > 0),
            ]),
          );
        }
    }).observe(el, { childList: true });
  });
  const review = "Reviewing the ferry times";
  await send("TaskProgress", { ...progress, activity: null }, 4);
  await send("TaskProgress", { ...progress, review }, 5);
  await status.getByText(review).waitFor({ timeout: 5000 });
  await send("TaskProgress", { message: "lookup", itemId: "b", activity: "Checking fares" }, 6);
  await send("TaskProgress", { message: "lookup", itemId: "b", activity: null }, 7);
  await send(
    "TaskProgress",
    { message: "lookup", itemId: "c", activity: "Reading the timetable" },
    8,
  );
  await status.getByText("Reading the timetable").waitFor({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => globalThis.workLabels), [
    review,
    "Reading the timetable",
  ]);
  const [leaving, entering] = await page.evaluate(() => globalThis.workFades[0]);
  assert.equal(leaving[0], activity);
  assert.equal(entering[0], review);
  assert(
    leaving[1] > entering[1] && leaving[2] && entering[2],
    "Captions should trade places during the fade",
  );
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => {
    const wave = document.querySelector("#work-status .halo-wave canvas");
    return (
      wave &&
      getComputedStyle(document.querySelector("#work-status .work-label")).animationName === "none"
    );
  });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await send("TaskProgress", { message: "lookup", itemId: "c", activity: null }, 9);
  await send("TaskCompleted", { summary: "Done" }, 10);
  await status.waitFor({ state: "hidden", timeout: 5000 });

  await page.locator("#analysis-mode-inspect").click();
  await panel.getByRole("tab", { name: /Live/ }).click();
  await panel.getByRole("tabpanel", { name: "Live telemetry" }).waitFor({ timeout: 5000 });
  await panel.getByRole("tab", { name: /Timeline/ }).click();
  await panel.getByRole("option", { name: /iPad split layout/ }).click();
  const transcript = panel.locator('[aria-label="Heard transcript"]');
  await transcript.filter({ hasText: "iPad split layout" }).waitFor({ state: "visible" });
  const selection = await app.evaluate(() => globalThis.analysisSelections.at(-1));
  assert.equal(selection.turnId, "turn-1");
  assert.equal(selection.analysisEpoch, 1);
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(250);
    assert.ok(
      await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      "Panel overflow",
    );
    const cost = panel.locator('[data-metric="call"] .ac-metric__note');
    assert.ok(
      await cost.evaluate((node) => node.scrollWidth <= node.clientWidth),
      "The call cost or state is cut off",
    );
    await page.screenshot({ path: `test-results/analysis-companion-${theme}.png` });
  }
  const grip = panel.locator(".ac-grip");
  await grip.focus();
  await page.keyboard.press("End");
  await page.waitForFunction(
    () => document.querySelector(".ac-grip")?.getAttribute("aria-expanded") === "true",
  );
  await panel.getByText("Pin a finding", { exact: true }).click();
  await panel.getByLabel("Label", { exact: true }).fill("Layout");
  await panel.getByLabel("Finding", { exact: true }).fill("Wide screens split");
  await panel.getByRole("button", { name: "Pin to this call" }).click();
  await panel.getByText("Compare decisions", { exact: true }).click();
  await panel.getByLabel("Hypothetical threshold (%)").fill("90");
  await panel.getByRole("button", { name: "Simulate with recorded score" }).click();
  await panel.getByLabel("Alternative wording").fill("Define layout.");
  await page.screenshot({ path: "test-results/analysis-actions.png" });
  await panel.getByRole("button", { name: "Get a fresh classifier estimate" }).click();
  await panel.getByRole("button", { name: /pinned/ }).click();
  await panel
    .getByRole("button", { name: /Discard finding/ })
    .first()
    .click();
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector(".ac-actions button:not(:disabled)"));
  const actions = await app.evaluate(() => globalThis.analysisActions);
  assert.deepEqual(
    actions.map((a) => a.action.kind),
    ["pin", "simulate_policy", "replay_decision", "discard"],
  );
  assert.equal(actions[1].action.threshold, 0.9);
  assert.equal(actions[2].action.wording, "Define layout.");
  assert.ok(actions.every((a) => a.turnId === "turn-1" && a.analysisEpoch === 1));
  await collapse.click();
  await app.evaluate(() => globalThis.highlightTurn("turn-2"));
  await transcript.filter({ hasText: "failing CI check" }).waitFor({ state: "visible" });
  await collapse.click();

  // Exit via inline Exit button -> clears badge, root attribute, and restores normal orb.
  await page.locator("#analysis-mode-exit").click();
  await page.locator("#analysis-mode-banner").waitFor({ state: "hidden", timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.documentElement.dataset.analysisMode), undefined);
  assert.equal(await page.locator('.voice-orb[data-analysis-mode="true"]').count(), 0);
  await delay(950);
  await page.screenshot({ path: "test-results/analysis-mode-exited.png" });

  // Re-enter via header toggle and exit via Exit & forget.
  await page.locator("#analysis-mode-toggle").click();
  await collapse.waitFor({ timeout: 5_000 });
  assert.equal(await banner.isVisible(), false);
  await panel.getByRole("button", { name: "Review & exit" }).click();
  await panel.getByRole("button", { name: "Exit & forget" }).click();
  await panel.waitFor({ state: "hidden", timeout: 5_000 });
  await page
    .locator("#analysis-mode-banner[hidden]")
    .waitFor({ state: "attached", timeout: 5_000 });

  assert.equal(await panel.isVisible(), false);
  assert.equal(await panel.textContent(), "");
  const recorded = await app.evaluate(() => globalThis.analysisRequests.slice());
  assert.equal(recorded.length, 4);
  assert.equal(recorded[0].active, true);
  assert.equal(recorded[1].active, false);
  assert.equal(recorded[1].forget, false);
  assert.equal(recorded[2].active, true);
  assert.equal(recorded[3].active, false);
  assert.equal(recorded[3].forget, true);

  assert.equal(await page.evaluate(() => window.qaVoiceTrack?.readyState), "live");
  await app.evaluate(() => globalThis.throttleSwap());
  await page
    .getByText("Voice rate limit reached. Try again later.", { exact: true })
    .first()
    .waitFor({ state: "attached", timeout: 5000 });
  await page.waitForFunction(() => window.qaVoiceTrack?.readyState === "ended", null, {
    timeout: 5000,
  });
  assert.equal(await app.evaluate(() => globalThis.swapAttempts), 2);

  // The window goes on after the captions, which the daemon never had. A new one forgets them.
  await page.reload();
  await openConversation(page);
  await proveAnalysisStart({ app, page, useTheme });
  await writeFile(
    "test-results/analysis-mode.json",
    JSON.stringify({ ok: true, requests: recorded }, null, 2),
  );
}

/** Between calls, the wide header's Analysis button starts a call that opens in Analysis. */
async function proveAnalysisStart({ app, page, useTheme }) {
  const toggle = page.locator("#analysis-mode-toggle");
  const voice = page.locator("#start-session");
  const companion = page.locator("#analysis-companion-root");
  const set = (values) => app.evaluate((_, next) => Object.assign(globalThis, next), values);
  const sent = () => app.evaluate(() => globalThis.analysisRequests.length);
  const active = () => page.evaluate(() => document.documentElement.dataset.analysisMode);
  const holdCall = () =>
    app.evaluate(() => {
      globalThis.callGate = new Promise((resolve) => {
        globalThis.openCallGate = resolve;
      });
    });
  const connect = () => app.evaluate(() => globalThis.openCallGate());
  const idle = async () => {
    await voice.filter({ hasText: "Start voice" }).waitFor();
    await page.locator("#analysis-mode-toggle[data-idle]:enabled").waitFor({ timeout: 5_000 });
  };
  const inCall = () =>
    page.locator("#analysis-mode-toggle:not([data-idle]):enabled").waitFor({ timeout: 5_000 });
  const ordinaryCall = async () => {
    const before = await sent();
    await set({ swapAttempts: 0 });
    await voice.click();
    await inCall();
    await delay(300);
    assert.equal(await active(), undefined, "An old tap opened Analysis in a later call");
    assert.equal(await sent(), before);
    await voice.click();
    await idle();
  };

  await (await app.browserWindow(page)).evaluate((window) => window.setSize(1194, 834));
  await page.locator('html[data-shell="wide"]').waitFor();
  await idle();
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(250);
    await page.screenshot({ path: `test-results/analysis-idle-${theme}.png` });
  }

  await holdCall();
  const attempts = () => app.evaluate(() => globalThis.swapAttempts);
  const tried = await attempts();
  await toggle.click();
  await page.locator("#analysis-mode-toggle[aria-busy]:disabled").waitFor({ timeout: 5_000 });
  await connect();
  await idle();
  assert.equal(await attempts(), tried + 1, "The idle Analysis button did not place a call");
  await page
    .getByText("Voice rate limit reached. Try again later.", { exact: true })
    .last()
    .waitFor({ timeout: 5_000 });
  await ordinaryCall();

  await holdCall();
  await set({ swapAttempts: 0 });
  await toggle.click();
  await page.locator("#analysis-mode-toggle[aria-busy]:disabled").waitFor();
  await voice.filter({ hasText: "End voice" }).click();
  await connect();
  await idle();
  await ordinaryCall();

  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await holdCall();
  await set({ swapAttempts: 0 });
  const before = await sent();
  await toggle.click();
  await page.locator("#analysis-mode-toggle[aria-busy]:disabled").waitFor();
  assert.equal(await page.locator("#settings-panel").isVisible(), false);
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(250);
    await page.screenshot({ path: `test-results/analysis-connecting-${theme}.png` });
  }
  // Analysis replaces the first connection, which must open first to release the microphone.
  await page.evaluate(() => (window.qaHoldChannel = true));
  await connect();
  await delay(500);
  assert.equal(await sent(), before, "Analysis replaced a connection that was still opening");
  await page.locator("#analysis-mode-toggle[aria-busy]:disabled").waitFor({ timeout: 1_000 });
  await page.evaluate(() => {
    window.qaHoldChannel = false;
    window.qaVoiceChannel.open();
  });
  const collapse = companion.getByRole("button", { name: "Collapse diagnostic console" });
  await collapse.waitFor({ timeout: 5_000 });
  assert.equal(await active(), "true");
  assert.equal(await sent(), before + 1);
  await collapse.click();
  await page.locator("#analysis-mode-banner").waitFor({ timeout: 5_000 });
  await delay(900);
  for (const theme of ["light", "dark"]) {
    await useTheme(page, theme);
    await delay(250);
    await page.screenshot({ path: `test-results/analysis-started-${theme}.png` });
  }
  await voice.click();
  await idle();
  await ordinaryCall();

  await set({ swapAttempts: 0, refuseAnalysis: true });
  await toggle.click();
  const refusal = page.getByText("Private analysis needs recording off.", { exact: true });
  await refusal.last().waitFor({ timeout: 5_000 });
  await inCall();
  assert.equal(await active(), undefined);
  assert.equal(await voice.innerText(), "End voice", "The call stays when Analysis is refused");
  await page.screenshot({ path: "test-results/analysis-refused.png" });
  await set({ refuseAnalysis: false });
  await voice.click();
  await idle();
}
