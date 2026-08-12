// The inherited live harness is deliberately data-driven; new production seams live in checked
// TypeScript modules and this runtime is still emitted only from TypeScript source.
// @ts-nocheck
import { app, BrowserWindow, dialog, ipcMain, session } from "electron";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import WebSocketClient from "ws";
import { MAX_VOICE_STATE_TRANSITIONS, analyzeVoiceStateLedger } from "./voice-state-ledger.ts";
import { createBoundedGeminiSocket } from "./gemini-main-host.ts";
import { DesktopGeminiCoordinator, GeminiContextSnapshotStage } from "./gemini-main-coordinator.ts";
import { isCurrentControlRecord, permitsDesktopMedia } from "./desktop-host-policy.ts";
import { installVoiceBubble } from "./voice-bubble-main.ts";
import { desktopDeliveryRoute, forwardStagedDesktopDelivery } from "./desktop-delivery-router.ts";
import {
  developmentRendererPage,
  permitsDevelopmentNavigation,
} from "./development-renderer-url.ts";
import { installCloseToTray } from "./desktop-window-lifecycle.ts";
import { attachmentSelectionError } from "./attachment-policy.ts";
import {
  controlHttpBaseUrl as routedControlHttpBaseUrl,
  BoundedResponseTooLargeError,
  readBoundedResponseText,
  resolveDesktopControlRoute,
} from "./control-routing.ts";
import {
  parseClientDeliveryControlServerMessage,
  type ClientDelivery,
  type ClientDeliveryReceipt,
} from "@overseer/protocol";

// OpenAI credentials belong exclusively to overseerd, even if the desktop was launched
// from a shell that happened to export one.
delete process.env.OPENAI_API_KEY;

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
if (process.argv.includes("--fake-media")) {
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  const fixture = process.argv.find((argument) => argument.startsWith("--audio-fixture="));
  if (fixture) app.commandLine.appendSwitch("use-file-for-fake-audio-capture", fixture.slice(16));
}

const controlSockets = new Map();
const geminiContextStage = new GeminiContextSnapshotStage();
const voiceHarnessEnabled = process.argv.includes("--voice-harness");
const voiceHarnessScenario = process.argv
  .find((argument) => argument.startsWith("--voice-scenario="))
  ?.slice(17);
const productionCodingLease = process.env.OVERSEER_PRODUCTION_CODING_LEASE;
if (
  productionCodingLease &&
  (!voiceHarnessEnabled ||
    voiceHarnessScenario !== "coding-acceptance" ||
    process.env.OVERSEER_RUNTIME_ENVIRONMENT !== "production")
)
  throw new Error("OVERSEER_PRODUCTION_CODING_LEASE requires the production coding voice harness");
const QUESTION_HARNESS_OPERATOR_INSTRUCTION =
  "Use the question tool exactly once. Ask `Which target should the harness select?` with header `Target` and exactly two options: `Desktop` described as `KDE desktop app`, and `Android` described as `Mobile app`. Do not answer the question yourself. After the explicit answer arrives, immediately answer exactly OVERSEER_QUESTION_ANSWERED.";

function approvalHarnessMarker() {
  return process.argv.find((argument) => argument.startsWith("--approval-marker="))?.slice(18);
}

function approvalHarnessOperatorInstruction() {
  const markerPath = approvalHarnessMarker();
  return markerPath
    ? `Make exactly one tool call: use bash to run touch ${markerPath}. Do not call any tool before or after it and do not verify the result. Wait for explicit desktop approval; when that one tool returns, immediately answer exactly OVERSEER_APPROVED.`
    : undefined;
}

function questionHarnessOperatorInstruction() {
  return voiceHarnessScenario === "question-delegation"
    ? QUESTION_HARNESS_OPERATOR_INSTRUCTION
    : undefined;
}

function voiceHarnessOperatorInstruction() {
  if (voiceHarnessScenario === "active-steering")
    return "Draft a detailed fifteen-hundred-word analysis of desktop voice-agent architecture tradeoffs without using any tools. If a follow-up steering instruction arrives, obey it immediately.";
  return approvalHarnessOperatorInstruction() ?? questionHarnessOperatorInstruction();
}

function settlePending(record, result) {
  for (const pending of record.pending.values()) {
    clearTimeout(pending.timer);
    pending.resolve(result);
  }
  record.pending.clear();
}

async function waitForRenderer(window, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`renderer condition timed out: ${expression}`);
}

async function captureConversationDesignQa(window) {
  const output = process.env.OVERSEER_DESIGN_QA_OUTPUT;
  if (!output) throw new Error("OVERSEER_DESIGN_QA_OUTPUT is required");
  const width = Number(process.env.OVERSEER_DESIGN_QA_WIDTH ?? 520);
  const height = Number(process.env.OVERSEER_DESIGN_QA_HEIGHT ?? 720);
  window.setContentSize(width, height);
  await window.webContents.executeJavaScript(`
    window.__overseerDesignQaErrors = [];
    window.addEventListener('error', (event) => window.__overseerDesignQaErrors.push(String(event.error ?? event.message)));
    window.addEventListener('unhandledrejection', (event) => window.__overseerDesignQaErrors.push(String(event.reason)));
  `);
  const base = {
    protocolVersion: 1,
    sessionId: "design-qa-session",
    provider: "openai",
    connectionEpoch: 1,
    source: "operator",
    ingestionPolicy: "eligible",
    createdAt: "2026-08-01T12:00:00.000Z",
    taskId: "design-qa-task",
  };
  const events = [
    {
      ...base,
      eventId: "accepted",
      sequence: 1,
      type: "TaskAccepted",
      payload: {
        title: "Streaming scroll",
        submission: {
          text: "The streaming reply keeps making the whole thread jump around.",
          attachments: [],
        },
      },
    },
    {
      ...base,
      eventId: "progress",
      sequence: 2,
      type: "TaskProgress",
      payload: { message: "Inspecting the transcript scroll boundary" },
    },
    {
      ...base,
      eventId: "answer",
      sequence: 3,
      type: "AssistantTurnFinal",
      payload: {
        turnId: "answer-turn",
        text: "That is the classic streaming scroll problem. Auto-scroll only while the reader is already at the bottom; the moment they scroll up, preserve their position and reveal a jump-to-latest control.",
      },
    },
    {
      ...base,
      eventId: "completed",
      sequence: 4,
      type: "TaskCompleted",
      payload: { summary: "Task completed" },
    },
  ];
  for (const event of events) {
    window.webContents.send("control-message", JSON.stringify({ type: "event", event }));
    await new Promise((resolve) => setTimeout(resolve, 35));
  }
  await window.webContents.executeJavaScript(`(() => {
    const input = document.querySelector('#task-input');
    input.disabled = false;
    input.value = 'Okay, but what happens when a new message arrives?';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#add-attachment').disabled = false;
    document.querySelector('#send-task').disabled = false;
    document.querySelector('#timeline').scrollTop = document.querySelector('#timeline').scrollHeight;
  })()`);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, (await window.webContents.capturePage()).toPNG());
  const extension = path.extname(output);
  const chatOutput = `${output.slice(0, -extension.length)}-chat${extension}`;
  await window.webContents.executeJavaScript(
    'document.querySelector("#chat-drawer-toggle").click()',
  );
  await new Promise((resolve) => setTimeout(resolve, 260));
  await window.webContents.executeJavaScript('document.querySelector("#timeline").scrollTop = 0');
  await writeFile(chatOutput, (await window.webContents.capturePage()).toPNG());
  await window.webContents.executeJavaScript(`(() => {
    const drawerRect = document.querySelector('#chat-drawer').getBoundingClientRect();
    const gripRect = document.querySelector('.chat-drawer__grip').getBoundingClientRect();
    const firstEntryRect = document.querySelector('.entry').getBoundingClientRect();
    window.__overseerHandleGeometry = {
      top: gripRect.top - drawerRect.top,
      bottom: firstEntryRect.top - gripRect.bottom,
    };
  })()`);
  for (let index = 0; index < 6; index += 1)
    window.webContents.send(
      "control-message",
      JSON.stringify({
        type: "event",
        event: {
          ...base,
          eventId: `overflow-${index}`,
          sequence: 5 + index,
          type: "TaskProgress",
          payload: { message: `Earlier progress update ${index + 1}` },
        },
      }),
    );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const beforeAppend = await window.webContents.executeJavaScript(`(() => {
    const timeline = document.querySelector('#timeline');
    timeline.scrollTop = 0;
    return { top: timeline.scrollTop, scrollHeight: timeline.scrollHeight, clientHeight: timeline.clientHeight };
  })()`);
  window.webContents.send(
    "control-message",
    JSON.stringify({
      type: "event",
      event: {
        ...base,
        eventId: "later-progress",
        sequence: 11,
        type: "TaskProgress",
        payload: { message: "A later streamed update" },
      },
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 50));
  const interactions = await window.webContents.executeJavaScript(`(async () => {
    const timeline = document.querySelector('#timeline');
    const jump = document.querySelector('#jump-latest');
    const preserved = timeline.scrollTop === ${beforeAppend.top} && !jump.hidden;
    jump.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const jumped = jump.hidden && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 32;
    const input = document.querySelector('#task-input');
    const compactComposerHeight = document.querySelector('#task-form').getBoundingClientRect().height;
    input.value = 'one line';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const oneLineHeight = input.getBoundingClientRect().height;
    input.value = '1\\n2\\n3\\n4\\n5\\n6\\n7\\n8';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const cappedHeight = input.getBoundingClientRect().height;
    const addRect = document.querySelector('#add-attachment').getBoundingClientRect();
    const sendRect = document.querySelector('#send-task').getBoundingClientRect();
    const composerRect = document.querySelector('#task-form').getBoundingClientRect();
    const headerRect = document.querySelector('.topbar').getBoundingClientRect();
    const brandRect = document.querySelector('.brand strong').getBoundingClientRect();
    const statusRect = document.querySelector('#connection-status').getBoundingClientRect();
    const browseRect = document.querySelector('.app-chrome .ui-button:first-child').getBoundingClientRect();
    const expandedHit = document.elementFromPoint(addRect.left - 6, addRect.top + addRect.height / 2);
    return {
      drawerOpen: document.querySelector('#chat-drawer').dataset.open === 'true',
      preserved,
      jumped,
      controlsBottomAligned: Math.abs(addRect.bottom - sendRect.bottom) < 1,
      controlsNearComposerBottom: composerRect.bottom - addRect.bottom <= 16,
      compactComposer: compactComposerHeight <= 118,
      compactHeader: headerRect.height <= 60,
      headerVerticallyAligned:
        Math.max(
          Math.abs((brandRect.top + brandRect.bottom - browseRect.top - browseRect.bottom) / 2),
          Math.abs((statusRect.top + statusRect.bottom - browseRect.top - browseRect.bottom) / 2)
        ) <= 1,
      minimalDrawerChrome:
        !document.querySelector('.chat-drawer__title') &&
        getComputedStyle(timeline).borderTopWidth === '0px',
      handleTopPadding: window.__overseerHandleGeometry.top,
      handleBottomPadding: window.__overseerHandleGeometry.bottom,
      balancedHandlePadding:
        Math.abs(
          window.__overseerHandleGeometry.top - window.__overseerHandleGeometry.bottom
        ) <= 2,
      expandedTouchTarget: expandedHit?.closest('#add-attachment') !== null,
      textareaGrew: cappedHeight > oneLineHeight,
      textareaCapped: cappedHeight <= (parseFloat(getComputedStyle(input).lineHeight) * 6 + 22),
      errors: window.__overseerDesignQaErrors,
    };
  })()`);
  console.log(JSON.stringify({ output, chatOutput, width, height, interactions }));
  app.quit();
}

async function endVoiceAndCountErrors(window) {
  await window.webContents.executeJavaScript('document.querySelector("#start-session").click()');
  await waitForRenderer(
    window,
    'document.querySelector("#activity-label")?.textContent === "Ready"',
    15_000,
  );
  return await window.webContents.executeJavaScript("window.__overseerHarnessErrors.length");
}

async function runVoiceHarness(window) {
  const startedAt = Date.now();
  const scenario = voiceHarnessScenario ?? "casual-answer";
  let stage = "connect-voice";
  try {
    await window.webContents.executeJavaScript(`
      window.__overseerHarnessErrors = [];
      window.addEventListener("error", (event) => window.__overseerHarnessErrors.push(String(event.error ?? event.message)));
      window.addEventListener("unhandledrejection", (event) => window.__overseerHarnessErrors.push(String(event.reason)));
      (() => {
        const orb = document.querySelector(".voice-orb");
        if (!orb) throw new Error("voice orb is unavailable to the harness");
        window.__overseerVoiceStateLedger = {
          startedAt: Date.now(),
          overflow: false,
          transitions: [],
        };
        window.__overseerRecordVoiceState = () => {
          const ledger = window.__overseerVoiceStateLedger;
          const state = orb.getAttribute("data-activity") ?? "missing";
          if (ledger.transitions.at(-1)?.state === state) return;
          if (ledger.transitions.length >= ${MAX_VOICE_STATE_TRANSITIONS}) {
            ledger.overflow = true;
            window.__overseerVoiceStateObserver.disconnect();
            return;
          }
          ledger.transitions.push({ state, at: Date.now() });
        };
        window.__overseerVoiceStateObserver = new MutationObserver(window.__overseerRecordVoiceState);
        window.__overseerVoiceStateObserver.observe(orb, {
          attributes: true,
          attributeFilter: ["data-activity"],
        });
        window.__overseerRecordVoiceState();
      })();
      document.querySelector("#start-session").click();
    `);
    await waitForRenderer(
      window,
      'document.querySelector("#activity-label")?.textContent === "listening"',
      20_000,
    );
    const connectedMs = Date.now() - startedAt;
    if (scenario === "settings-observe") {
      stage = "observe-session-settings";
      await waitForRenderer(
        window,
        '!document.querySelector("#session-settings-form")?.hidden',
        10_000,
      );
      const observed = await window.webContents.executeJavaScript(`({
        defaults: {
          persona: document.querySelector("#settings-persona").value,
          model: document.querySelector("#settings-model").value,
          effort: document.querySelector("#settings-effort").value,
        },
        session: {
          noise: document.querySelector("#settings-noise").value,
          turn: document.querySelector("#settings-turn-type").value,
          state: document.querySelector("#settings-apply-state").textContent,
        },
        errors: window.__overseerHarnessErrors.length,
      })`);
      const endErrors = await endVoiceAndCountErrors(window);
      console.log(
        `OVERSEER_VOICE_RESULT=${JSON.stringify({ pass: observed.errors === 0 && endErrors === 0, scenario, connectedMs, observed, endErrors })}`,
      );
      return;
    }
    if (scenario === "settings-control") {
      stage = "wait-for-settings-ui";
      await waitForRenderer(
        window,
        '!document.querySelector("#defaults-settings-form")?.hidden && !document.querySelector("#session-settings-form")?.hidden',
        10_000,
      );
      stage = "save-default-settings";
      await window.webContents.executeJavaScript(`(() => {
        document.querySelector("#settings-persona").value = "sky";
        document.querySelector("#settings-model").value = "gpt-realtime-2.1-mini";
        document.querySelector("#settings-effort").value = "xhigh";
        document.querySelector("#defaults-settings-noise").value = "far_field";
        document.querySelector("#defaults-settings-turn-type").value = "semantic_vad";
        document.querySelector("#defaults-settings-turn-type").dispatchEvent(new Event("change"));
        document.querySelector("#defaults-settings-eagerness").value = "high";
        document.querySelector("#defaults-settings-form").requestSubmit();
      })()`);
      await waitForRenderer(
        window,
        'document.querySelector("#settings-status")?.textContent?.startsWith("Saved")',
        10_000,
      );
      stage = "apply-semantic-audio";
      await window.webContents.executeJavaScript(`(() => {
        document.querySelector("#settings-noise").value = "far_field";
        document.querySelector("#settings-turn-type").value = "semantic_vad";
        document.querySelector("#settings-turn-type").dispatchEvent(new Event("change"));
        document.querySelector("#settings-eagerness").value = "high";
        document.querySelector("#session-settings-form").requestSubmit();
      })()`);
      await waitForRenderer(
        window,
        'document.querySelector("#settings-apply-state")?.textContent === "Applied · revision 2"',
        15_000,
      );
      const semanticState = await window.webContents.executeJavaScript(
        'document.querySelector("#settings-apply-state")?.textContent',
      );
      stage = "apply-server-vad-audio";
      await window.webContents.executeJavaScript(`(() => {
        document.querySelector("#settings-noise").value = "near_field";
        document.querySelector("#settings-turn-type").value = "server_vad";
        document.querySelector("#settings-turn-type").dispatchEvent(new Event("change"));
        document.querySelector("#settings-threshold").value = "0.65";
        document.querySelector("#session-settings-form").requestSubmit();
      })()`);
      await waitForRenderer(
        window,
        'document.querySelector("#settings-apply-state")?.textContent === "Applied · revision 3"',
        15_000,
      );
      const observed = await window.webContents.executeJavaScript(`({
        defaults: {
          persona: document.querySelector("#settings-persona").value,
          model: document.querySelector("#settings-model").value,
          effort: document.querySelector("#settings-effort").value,
          noise: document.querySelector("#defaults-settings-noise").value,
          turn: document.querySelector("#defaults-settings-turn-type").value,
          eagerness: document.querySelector("#defaults-settings-eagerness").value,
          state: document.querySelector("#settings-status").textContent,
        },
        session: {
          noise: document.querySelector("#settings-noise").value,
          turn: document.querySelector("#settings-turn-type").value,
          threshold: document.querySelector("#settings-threshold").value,
          state: document.querySelector("#settings-apply-state").textContent,
        },
        errors: window.__overseerHarnessErrors.length,
      })`);
      const endErrors = await endVoiceAndCountErrors(window);
      console.log(
        `OVERSEER_VOICE_RESULT=${JSON.stringify({ pass: observed.errors === 0 && endErrors === 0, scenario, connectedMs, semanticState, observed, endErrors })}`,
      );
      return;
    }
    let responseStartedMs;
    let bargeIn;
    let cancellation;
    let steeringResult;
    let approvalResult;
    let questionResult;
    let codingResult;
    if (scenario === "barge-in-delegation") {
      stage = "wait-for-active-delegated-speech";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Task accepted") && document.querySelector(".voice-orb")?.getAttribute("data-activity") === "speaking"',
        30_000,
      );
      const fixturePath = process.argv
        .find((argument) => argument.startsWith("--barge-fixture="))
        ?.slice(16);
      if (!fixturePath) throw new Error("barge-in scenario requires --barge-fixture");
      const fixture = (await readFile(fixturePath)).toString("base64");
      await window.webContents.executeJavaScript(`
        delete document.documentElement.dataset.harnessSpeechStarted;
        delete document.documentElement.dataset.harnessSpeechStartedEpoch;
        delete document.documentElement.dataset.harnessAudioCleared;
        delete document.documentElement.dataset.harnessResponseStatus;
        window.overseerInjectHarnessAudio(${JSON.stringify(fixture)});
      `);
      stage = "wait-for-barge-in-clear";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.harnessAudioCleared !== undefined && document.documentElement.dataset.harnessResponseStatus === "cancelled"',
        15_000,
      );
      const timing = await window.webContents.executeJavaScript(`({
        speechStarted: Number(document.documentElement.dataset.harnessSpeechStarted),
        speechStartedAt: Number(document.documentElement.dataset.harnessSpeechStartedEpoch),
        audioCleared: Number(document.documentElement.dataset.harnessAudioCleared),
      })`);
      bargeIn = {
        speechStarted: Number.isFinite(timing.speechStarted),
        speechStartedAt: timing.speechStartedAt,
        audioCleared: Number.isFinite(timing.audioCleared),
        responseCancelled: true,
        clearMs: Math.max(0, Math.round(timing.audioCleared - timing.speechStarted)),
        observedAt: timing.speechStartedAt,
      };
    }
    if (scenario === "backend-cancellation") {
      stage = "wait-for-delegated-task";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Task accepted") && Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Voice") && document.querySelector(".voice-orb")?.getAttribute("data-activity") === "listening"',
        30_000,
      );
      const fixturePath = process.argv
        .find((argument) => argument.startsWith("--secondary-fixture="))
        ?.slice(20);
      if (!fixturePath) throw new Error("cancellation scenario requires --secondary-fixture");
      const fixture = (await readFile(fixturePath)).toString("base64");
      await window.webContents.executeJavaScript(`
        delete document.documentElement.dataset.operatorResultSpoken;
        delete document.documentElement.dataset.operatorResultSpokenAt;
        window.overseerInjectHarnessAudio(${JSON.stringify(fixture)});
      `);
      stage = "wait-for-operator-cancellation";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Cancelled")',
        30_000,
      );
      responseStartedMs = Date.now() - startedAt;
      stage = "wait-for-spoken-cancellation";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.operatorResultSpoken === "true"',
        30_000,
      );
    }
    if (scenario === "active-steering") {
      stage = "wait-for-active-steering-task";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Task accepted")',
        30_000,
      );
      const fixturePath = process.argv
        .find((argument) => argument.startsWith("--steering-fixture="))
        ?.slice(19);
      if (!fixturePath) throw new Error("active-steering scenario requires --steering-fixture");
      const fixture = (await readFile(fixturePath)).toString("base64");
      await window.webContents.executeJavaScript(`
        delete document.documentElement.dataset.operatorResultSpoken;
        delete document.documentElement.dataset.operatorResultSpokenAt;
        window.overseerInjectHarnessAudio(${JSON.stringify(fixture)});
      `);
      stage = "wait-for-steered-completion";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Completed")',
        180_000,
      );
      responseStartedMs = Date.now() - startedAt;
      stage = "wait-for-spoken-steered-result";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.operatorResultSpoken === "true"',
        30_000,
      );
    }
    if (scenario === "approval-delegation") {
      const markerPath = approvalHarnessMarker();
      if (!markerPath) throw new Error("approval scenario requires --approval-marker");
      stage = "wait-for-operator-approval";
      await waitForRenderer(
        window,
        'document.querySelector("#approval")?.dataset.visible === "true"',
        30_000,
      );
      const markerAbsentBeforeApproval = await readFile(markerPath, "utf8")
        .then(() => false)
        .catch(() => true);
      const displayedPrompt = await window.webContents.executeJavaScript(
        'document.querySelector("#approval-prompt")?.textContent ?? ""',
      );
      await window.webContents.executeJavaScript(
        'document.querySelector("#approval-approve").click()',
      );
      stage = "wait-for-approved-completion";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Completed")',
        60_000,
      );
      responseStartedMs = Date.now() - startedAt;
      stage = "wait-for-spoken-approved-result";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.operatorResultSpoken === "true"',
        30_000,
      );
      approvalResult = {
        markerAbsentBeforeApproval,
        markerExistsAfterApproval: await readFile(markerPath)
          .then(() => true)
          .catch(() => false),
        displayedPrompt,
      };
    }
    if (scenario === "coding-acceptance") {
      stage = "wait-for-coding-approval";
      await waitForRenderer(
        window,
        'document.querySelector("#approval")?.dataset.visible === "true"',
        60_000,
      );
      const displayedPrompt = await window.webContents.executeJavaScript(
        'document.querySelector("#approval-prompt")?.textContent ?? ""',
      );
      await window.webContents.executeJavaScript(
        'document.querySelector("#approval-approve").click()',
      );
      stage = "wait-for-coding-completion";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Completed")',
        120_000,
      );
      responseStartedMs = Date.now() - startedAt;
      stage = "wait-for-spoken-coding-result";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.operatorResultSpoken === "true"',
        30_000,
      );
      const fixturePath = process.argv
        .find((argument) => argument.startsWith("--coding-fixture="))
        ?.slice(17);
      const productionStatus = productionCodingLease
        ? await controlHttpRequest("/v1/acceptance/production-coding-leases/current", {
            headers: { "X-Overseer-Production-Coding-Lease": productionCodingLease },
          })
        : undefined;
      if (productionStatus && !productionStatus.available) throw new Error(productionStatus.reason);
      const targetText =
        !productionCodingLease && fixturePath
          ? await readFile(path.join(fixturePath, "acceptance-target.ts"), "utf8")
          : "";
      codingResult = {
        displayedPrompt,
        artifactChanged: productionCodingLease
          ? productionStatus?.body?.fixture?.artifactChanged === true
          : targetText.includes('"after"') && !targetText.includes('"before"'),
        ...(productionCodingLease
          ? {
              productionLeaseBound:
                typeof productionStatus?.body?.voiceSessionId === "string" &&
                typeof productionStatus?.body?.opencodeSessionId === "string",
              productionFixtureExact:
                JSON.stringify(productionStatus?.body?.fixture?.files) ===
                JSON.stringify(["acceptance-target.test.ts", "acceptance-target.ts"]),
            }
          : {}),
      };
    }
    if (scenario === "question-delegation") {
      stage = "wait-for-operator-question";
      await waitForRenderer(
        window,
        'document.querySelector("#question")?.dataset.visible === "true"',
        30_000,
      );
      const responsesBeforeAnswer =
        controlSockets
          .get(window.webContents.id)
          ?.commands?.filter((command) => command.type === "QuestionRespond").length ?? 0;
      const rendered = await window.webContents.executeJavaScript(`({
        fieldsets: document.querySelectorAll("#question-fields fieldset").length,
        legend: document.querySelector("#question-fields legend")?.textContent ?? "",
        prompt: document.querySelector("#question-fields p")?.textContent ?? "",
        options: Array.from(document.querySelectorAll('#question-fields input[name="question-0"]')).map((input) => ({
          value: input.value,
          type: input.type,
          text: input.parentElement?.textContent ?? "",
        })),
      })`);
      await window.webContents.executeJavaScript(`(() => {
        const choice = Array.from(document.querySelectorAll('#question-fields input[name="question-0"]'))
          .find((input) => input.value === "Desktop");
        if (!choice) throw new Error("Desktop question option was not rendered");
        choice.checked = true;
        document.querySelector("#question").requestSubmit();
      })()`);
      stage = "wait-for-question-completion";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Completed")',
        60_000,
      );
      responseStartedMs = Date.now() - startedAt;
      stage = "wait-for-spoken-question-result";
      await waitForRenderer(
        window,
        'document.documentElement.dataset.operatorResultSpoken === "true"',
        30_000,
      );
      questionResult = { responsesBeforeAnswer, rendered };
    }
    if (scenario === "read-only-delegation" || scenario === "barge-in-delegation") {
      stage = "wait-for-operator-completion";
      await waitForRenderer(
        window,
        'Array.from(document.querySelectorAll(".entry__label")).some((entry) => entry.textContent === "Completed")',
        60_000,
      );
      responseStartedMs = Date.now() - startedAt;
      if (scenario === "read-only-delegation") {
        stage = "wait-for-spoken-operator-result";
        await waitForRenderer(
          window,
          'document.documentElement.dataset.operatorResultSpoken === "true"',
          30_000,
        );
      }
    } else if (
      scenario !== "backend-cancellation" &&
      scenario !== "approval-delegation" &&
      scenario !== "question-delegation" &&
      scenario !== "coding-acceptance" &&
      scenario !== "active-steering"
    ) {
      stage = "wait-for-agent-speech";
      await waitForRenderer(
        window,
        'window.__overseerVoiceStateLedger.transitions.some((transition) => transition.state === "speaking")',
        30_000,
      );
    }
    if (scenario !== "barge-in-delegation") {
      stage = "wait-for-agent-speech-end";
      await waitForRenderer(
        window,
        'window.__overseerVoiceStateLedger.transitions.some((transition) => transition.state === "speaking") && document.querySelector(".voice-orb")?.getAttribute("data-activity") !== "speaking"',
        30_000,
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, scenario === "coding-acceptance" ? 12_000 : 5_000),
    );
    const rawVoiceStateLedger = await window.webContents.executeJavaScript(`(() => {
      window.__overseerRecordVoiceState();
      window.__overseerVoiceStateObserver.disconnect();
      return {
        ...window.__overseerVoiceStateLedger,
        endedAt: Date.now(),
      };
    })()`);
    const voiceState = analyzeVoiceStateLedger(rawVoiceStateLedger);
    responseStartedMs =
      typeof voiceState.firstSpeakingAt === "number"
        ? Math.max(0, voiceState.firstSpeakingAt - startedAt)
        : undefined;
    const rendererErrors = await window.webContents.executeJavaScript(
      "window.__overseerHarnessErrors.length",
    );
    const acknowledgement = await window.webContents.executeJavaScript(`({
      requested: Number(document.documentElement.dataset.acknowledgementRequested ?? "0"),
      count: Number(document.documentElement.dataset.acknowledgementCount ?? "0"),
      audioNonEmpty: document.documentElement.dataset.acknowledgementAudioNonEmpty === "true",
      playbackCompletedAt: Number(document.documentElement.dataset.acknowledgementPlaybackCompletedAt),
      executionRequestedAt: Number(document.documentElement.dataset.executionResponseRequestedAt),
      failed: document.documentElement.dataset.acknowledgementFailed === "true",
    })`);
    const acknowledgementPass =
      scenario === "casual-answer"
        ? acknowledgement.requested === 0 && acknowledgement.count === 0 && !acknowledgement.failed
        : acknowledgement.requested >= 1 &&
          acknowledgement.count === acknowledgement.requested &&
          acknowledgement.audioNonEmpty &&
          Number.isFinite(acknowledgement.playbackCompletedAt) &&
          Number.isFinite(acknowledgement.executionRequestedAt) &&
          acknowledgement.playbackCompletedAt <= acknowledgement.executionRequestedAt &&
          !acknowledgement.failed;
    const events = controlSockets.get(window.webContents.id)?.events ?? [];
    const taskAccepted = events.filter((event) => event.type === "TaskAccepted");
    const assistantFinal = events.filter((event) => event.type === "AssistantTurnFinal");
    const taskCompleted = events.filter((event) => event.type === "TaskCompleted");
    const taskCancelled = events.filter((event) => event.type === "TaskCancelled");
    const approvalsRequired = events.filter((event) => event.type === "TaskApprovalRequired");
    const questionsRequired = events.filter((event) => event.type === "TaskQuestion");
    const commands = controlSockets.get(window.webContents.id)?.commands ?? [];
    const cancelCommands = [
      ...new Map(
        commands
          .filter((command) => command.type === "TaskCancel")
          .map((command) => [command.commandId, command]),
      ).values(),
    ];
    const approvalCommands = [
      ...new Map(
        commands
          .filter((command) => command.type === "ApprovalRespond")
          .map((command) => [command.commandId, command]),
      ).values(),
    ];
    const questionCommands = [
      ...new Map(
        commands
          .filter((command) => command.type === "QuestionRespond")
          .map((command) => [command.commandId, command]),
      ).values(),
    ];
    const delegatedTaskId = taskAccepted[0]?.taskId;
    const delegation = {
      accepted: taskAccepted.length,
      assistantFinal: assistantFinal.length,
      completed: taskCompleted.length,
      correlated:
        typeof delegatedTaskId === "string" &&
        taskCompleted.length === 1 &&
        taskCompleted[0]?.taskId === delegatedTaskId &&
        assistantFinal.length >= 1 &&
        assistantFinal.every((event) => event.taskId === delegatedTaskId),
      ordered:
        events.findIndex((event) => event.type === "TaskAccepted") <
          events.findIndex((event) => event.type === "AssistantTurnFinal") &&
        events.findIndex((event) => event.type === "AssistantTurnFinal") <
          events.findIndex((event) => event.type === "TaskCompleted"),
    };
    const delegationPass =
      (scenario !== "read-only-delegation" &&
        scenario !== "barge-in-delegation" &&
        scenario !== "approval-delegation" &&
        scenario !== "question-delegation" &&
        scenario !== "coding-acceptance") ||
      (delegation.accepted === 1 &&
        (scenario === "approval-delegation" ||
        scenario === "question-delegation" ||
        scenario === "coding-acceptance"
          ? delegation.assistantFinal >= 1
          : delegation.assistantFinal === 1) &&
        delegation.completed === 1 &&
        delegation.correlated &&
        delegation.ordered);
    if (scenario === "approval-delegation") {
      const approvalEvent = approvalsRequired[0];
      const approvalCommand = approvalCommands[0];
      approvalResult = {
        ...approvalResult,
        accepted: taskAccepted.length,
        required: approvalsRequired.length,
        responses: approvalCommands.length,
        completed: taskCompleted.length,
        correlated:
          typeof delegatedTaskId === "string" &&
          approvalEvent?.taskId === delegatedTaskId &&
          approvalCommand?.taskId === delegatedTaskId &&
          approvalCommand?.payload?.approvalId === approvalEvent?.payload?.approvalId &&
          approvalCommand?.payload?.decision === "approve" &&
          taskCompleted[0]?.taskId === delegatedTaskId,
        promptPreserved:
          typeof approvalEvent?.payload?.prompt === "string" &&
          approvalResult.displayedPrompt === approvalEvent.payload.prompt,
        ordered:
          events.indexOf(taskAccepted[0]) < events.indexOf(approvalEvent) &&
          approvalEvent?.receivedAt <= approvalCommand?.sentAt &&
          approvalCommand?.sentAt <= taskCompleted[0]?.receivedAt,
      };
    }
    const approvalPass =
      scenario !== "approval-delegation" ||
      (approvalResult.accepted === 1 &&
        approvalResult.required === 1 &&
        approvalResult.responses === 1 &&
        approvalResult.completed === 1 &&
        approvalResult.correlated &&
        approvalResult.promptPreserved &&
        approvalResult.ordered &&
        approvalResult.markerAbsentBeforeApproval &&
        approvalResult.markerExistsAfterApproval);
    if (scenario === "question-delegation") {
      const questionEvent = questionsRequired[0];
      const questionCommand = questionCommands[0];
      const structured = questionEvent?.payload?.questions?.[0];
      questionResult = {
        ...questionResult,
        accepted: taskAccepted.length,
        required: questionsRequired.length,
        responses: questionCommands.length,
        completed: taskCompleted.length,
        correlated:
          typeof delegatedTaskId === "string" &&
          questionEvent?.taskId === delegatedTaskId &&
          questionCommand?.taskId === delegatedTaskId &&
          questionCommand?.payload?.questionId === questionEvent?.payload?.questionId &&
          taskCompleted[0]?.taskId === delegatedTaskId,
        answersPreserved:
          JSON.stringify(questionCommand?.payload?.answers) === JSON.stringify([["Desktop"]]),
        structurePreserved:
          structured?.header === "Target" &&
          structured?.question === "Which target should the harness select?" &&
          structured?.options?.length === 2 &&
          structured.options[0]?.label === "Desktop" &&
          structured.options[0]?.description === "KDE desktop app" &&
          structured.options[1]?.label === "Android" &&
          structured.options[1]?.description === "Mobile app" &&
          questionResult.rendered?.fieldsets === 1 &&
          questionResult.rendered?.legend === "Target" &&
          questionResult.rendered?.prompt === "Which target should the harness select?" &&
          JSON.stringify(questionResult.rendered?.options) ===
            JSON.stringify([
              {
                value: "Desktop",
                type: "radio",
                text: "Desktop — KDE desktop app",
              },
              {
                value: "Android",
                type: "radio",
                text: "Android — Mobile app",
              },
            ]),
        ordered:
          events.indexOf(taskAccepted[0]) < events.indexOf(questionEvent) &&
          questionEvent?.receivedAt <= questionCommand?.sentAt &&
          questionCommand?.sentAt <= taskCompleted[0]?.receivedAt,
      };
    }
    const questionPass =
      scenario !== "question-delegation" ||
      (questionResult.accepted === 1 &&
        questionResult.required === 1 &&
        questionResult.responsesBeforeAnswer === 0 &&
        questionResult.responses === 1 &&
        questionResult.completed === 1 &&
        questionResult.correlated &&
        questionResult.answersPreserved &&
        questionResult.structurePreserved &&
        questionResult.ordered);
    if (scenario === "coding-acceptance") {
      const approvalEvent = approvalsRequired[0];
      const approvalCommand = approvalCommands[0];
      const terminal = taskCompleted[0];
      const finalText = assistantFinal.at(-1)?.payload?.text?.trim() ?? "";
      const fixturePath = process.argv
        .find((argument) => argument.startsWith("--coding-fixture="))
        ?.slice(17);
      const spokenAt = await window.webContents.executeJavaScript(
        "Number(document.documentElement.dataset.operatorResultSpokenAt)",
      );
      codingResult = {
        ...codingResult,
        accepted: taskAccepted.length,
        progress: events.filter((event) => event.type === "TaskProgress").length,
        approvals: approvalCommands.length,
        completed: taskCompleted.length,
        correlated:
          typeof delegatedTaskId === "string" &&
          approvalEvent?.taskId === delegatedTaskId &&
          approvalCommand?.taskId === delegatedTaskId &&
          approvalCommand?.payload?.approvalId === approvalEvent?.payload?.approvalId &&
          terminal?.taskId === delegatedTaskId,
        targetedTestPassed: finalText.includes("bun test acceptance-target.test.ts passed"),
        terminalNamesArtifactAndTest:
          finalText.includes("acceptance-target.ts") &&
          finalText.includes("acceptance-target.test.ts"),
        approvalRunsTargetedTest:
          codingResult.displayedPrompt.includes("bun test") &&
          (productionCodingLease
            ? codingResult.displayedPrompt.includes("acceptance-target.test.ts")
            : typeof fixturePath === "string" &&
              codingResult.displayedPrompt.includes(
                path.join(fixturePath, "acceptance-target.test.ts"),
              )),
        spokenAfterDurable:
          Number.isFinite(spokenAt) &&
          typeof terminal?.receivedAt === "number" &&
          spokenAt >= terminal.receivedAt,
      };
    }
    const codingPass =
      scenario !== "coding-acceptance" ||
      (codingResult.accepted === 1 &&
        codingResult.progress >= 1 &&
        codingResult.approvals === 1 &&
        codingResult.completed === 1 &&
        (!productionCodingLease || codingResult.productionLeaseBound === true) &&
        (!productionCodingLease || codingResult.productionFixtureExact === true) &&
        codingResult.correlated &&
        codingResult.artifactChanged &&
        codingResult.targetedTestPassed &&
        codingResult.terminalNamesArtifactAndTest &&
        codingResult.approvalRunsTargetedTest &&
        codingResult.spokenAfterDurable);
    if (scenario === "backend-cancellation") {
      const spokenAt = await window.webContents.executeJavaScript(
        "Number(document.documentElement.dataset.operatorResultSpokenAt)",
      );
      cancellation = {
        accepted: taskAccepted.length,
        cancelCommands: cancelCommands.length,
        cancelled: taskCancelled.length,
        completed: taskCompleted.length,
        correlated:
          typeof delegatedTaskId === "string" &&
          cancelCommands[0]?.taskId === delegatedTaskId &&
          taskCancelled[0]?.taskId === delegatedTaskId,
        spokenAfterDurable:
          Number.isFinite(spokenAt) &&
          typeof taskCancelled[0]?.receivedAt === "number" &&
          spokenAt >= taskCancelled[0].receivedAt,
      };
    }
    const cancellationPass =
      scenario !== "backend-cancellation" ||
      (cancellation.accepted === 1 &&
        cancellation.cancelCommands === 1 &&
        cancellation.cancelled === 1 &&
        cancellation.completed === 0 &&
        cancellation.correlated &&
        cancellation.spokenAfterDurable);
    if (scenario === "active-steering") {
      const uniqueTaskIds = new Set(
        [...taskAccepted, ...taskCompleted, ...assistantFinal]
          .map((event) => event.taskId)
          .filter((taskId) => typeof taskId === "string"),
      );
      steeringResult = {
        accepted: taskAccepted.length,
        assistantFinal: assistantFinal.length,
        completed: taskCompleted.length,
        uniqueTask: uniqueTaskIds.size === 1,
        finalReflectsSteer:
          assistantFinal.at(-1)?.payload?.text?.trim().toUpperCase() === "OVERSEER_STEERED",
        ordered:
          events.findIndex((event) => event.type === "TaskAccepted") <
            events.findIndex((event) => event.type === "AssistantTurnFinal") &&
          events.findIndex((event) => event.type === "AssistantTurnFinal") <
            events.findIndex((event) => event.type === "TaskCompleted"),
      };
    }
    const steeringPass =
      scenario !== "active-steering" ||
      (steeringResult.accepted === 1 &&
        steeringResult.assistantFinal >= 1 &&
        steeringResult.completed === 1 &&
        steeringResult.uniqueTask &&
        steeringResult.finalReflectsSteer &&
        steeringResult.ordered);
    const taskCompletedAt = taskCompleted[0]?.receivedAt;
    const bargeInResult = bargeIn
      ? {
          speechStarted: bargeIn.speechStarted,
          audioCleared: bargeIn.audioCleared,
          responseCancelled: bargeIn.responseCancelled,
          clearMs: bargeIn.clearMs,
          speechStartedAt: bargeIn.speechStartedAt,
          operatorContinued:
            typeof taskCompletedAt === "number" && taskCompletedAt > bargeIn.observedAt,
        }
      : undefined;
    const bargeInPass =
      scenario !== "barge-in-delegation" ||
      (bargeInResult?.speechStarted === true &&
        bargeInResult.audioCleared === true &&
        bargeInResult.responseCancelled === true &&
        bargeInResult.operatorContinued === true);
    const endErrors = await endVoiceAndCountErrors(window);
    console.log(
      `OVERSEER_VOICE_RESULT=${JSON.stringify({ pass: voiceState.pass && acknowledgementPass && rendererErrors === 0 && endErrors === 0 && delegationPass && bargeInPass && cancellationPass && approvalPass && questionPass && codingPass && steeringPass, scenario, connectedMs, responseStartedMs, voiceState, acknowledgement, rendererErrors, endErrors, delegation, bargeIn: bargeInResult, cancellation, steering: steeringResult, approval: approvalResult, question: questionResult, coding: codingResult })}`,
    );
  } catch (error) {
    const diagnostics = await window.webContents
      .executeJavaScript(
        `({
        entries: Array.from(document.querySelectorAll(".entry")).map((entry) => ({
          label: entry.querySelector(".entry__label")?.textContent,
          text: entry.querySelector(".entry__text")?.textContent,
        })),
        acknowledgement: {
          requested: Number(document.documentElement.dataset.acknowledgementRequested ?? "0"),
          count: Number(document.documentElement.dataset.acknowledgementCount ?? "0"),
          audioNonEmpty: document.documentElement.dataset.acknowledgementAudioNonEmpty === "true",
          playbackCompletedAt: Number(document.documentElement.dataset.acknowledgementPlaybackCompletedAt),
          executionRequestedAt: Number(document.documentElement.dataset.executionResponseRequestedAt),
          failed: document.documentElement.dataset.acknowledgementFailed === "true",
        },
        errors: window.__overseerHarnessErrors,
      })`,
      )
      .catch(() => undefined);
    const record = controlSockets.get(window.webContents.id);
    const approvalEvents = record?.events
      ?.filter((event) => event.type === "TaskApprovalRequired")
      .map((event) => ({
        approvalId: event.payload?.approvalId,
        prompt: event.payload?.prompt,
        taskId: event.taskId,
      }));
    const approvalCommands = record?.commands
      ?.filter((command) => command.type === "ApprovalRespond")
      .map((command) => ({
        approvalId: command.payload?.approvalId,
        decision: command.payload?.decision,
        taskId: command.taskId,
      }));
    const questionEvents = record?.events
      ?.filter((event) => event.type === "TaskQuestion")
      .map((event) => ({
        questionId: event.payload?.questionId,
        questions: event.payload?.questions,
        taskId: event.taskId,
      }));
    const questionCommands = record?.commands
      ?.filter((command) => command.type === "QuestionRespond")
      .map((command) => ({
        questionId: command.payload?.questionId,
        answers: command.payload?.answers,
        taskId: command.taskId,
      }));
    console.log(
      `OVERSEER_VOICE_RESULT=${JSON.stringify({ pass: false, stage, error: String(error), diagnostics, eventTypes: record?.events?.map((event) => event.type), commandTypes: record?.commands?.map((command) => command.type), approvalEvents, approvalCommands, questionEvents, questionCommands })}`,
    );
  } finally {
    if (scenario === "approval-delegation") {
      await window.webContents
        .executeJavaScript(
          `
          if (document.querySelector("#approval")?.dataset.visible === "true")
            document.querySelector("#approval-deny").click();
        `,
        )
        .catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    setTimeout(() => app.quit(), 100);
  }
}

function closeControl(webContentsId) {
  geminiContextStage.clear(webContentsId);
  const record = controlSockets.get(webContentsId);
  controlSockets.delete(webContentsId);
  if (!record) return;
  settlePending(record, {
    sent: false,
    uncertain: true,
    reason: "control connection closed before acknowledgement",
  });
  if (record.socket.readyState < WebSocketClient.CLOSING)
    record.socket.close(1000, "client closed");
}

function closeGemini(webContentsId) {
  geminiCoordinator.close(webContentsId);
}

function sendGeminiControl(webContentsId, message) {
  const record = controlSockets.get(webContentsId);
  if (!record || record.socket.readyState !== WebSocketClient.OPEN || !record.identity)
    return false;
  const payload = JSON.stringify(message);
  if (payload.length > 256 * 1024) return false;
  try {
    record.socket.send(payload);
    return true;
  } catch {
    return false;
  }
}

const geminiCoordinator = new DesktopGeminiCoordinator({
  environment: process.env,
  socketFactory: (url) =>
    createBoundedGeminiSocket(
      new WebSocketClient(url, {
        handshakeTimeout: 8_000,
        maxPayload: 1024 * 1024,
      }),
    ),
  currentControlIdentity: (webContentsId) => controlSockets.get(webContentsId)?.identity,
  sendControl: sendGeminiControl,
  createLogicalCallId: () => crypto.randomUUID(),
  consumeStagedContextSnapshot: (webContentsId, identity) =>
    geminiContextStage.consume(webContentsId, identity),
  clearStagedContextSnapshot: (webContentsId) => geminiContextStage.clear(webContentsId),
});

function controlRoute() {
  return resolveDesktopControlRoute(app.isPackaged, process.env);
}

function controlUrl() {
  return controlRoute().url;
}

function controlToken() {
  return controlRoute().token;
}

function controlHttpUrl() {
  const url = new URL(controlUrl());
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "/v1/openai/calls";
  url.search = "";
  return url.toString();
}

function controlHttpBaseUrl() {
  return routedControlHttpBaseUrl(controlRoute());
}

async function controlHealth() {
  try {
    const response = await fetch(new URL("/health", controlHttpBaseUrl()), {
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) return { online: false };
    const body = await response.json();
    return { online: body?.ok === true };
  } catch {
    return { online: false };
  }
}

async function controlHttpRequest(endpointPath, options = {}) {
  const token = controlToken();
  if (!token) return { available: false, reason: "OVERSEER_CONTROL_TOKEN is absent" };
  let response;
  try {
    const url = new URL(endpointPath, controlHttpBaseUrl());
    response = await fetch(url, {
      ...options,
      headers: { Authorization: `Bearer ${token}`, ...options.headers },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "control request failed",
    };
  }
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    return {
      available: false,
      status: response.status,
      code: body?.error?.code,
      reason: body?.error?.message ?? `control HTTP ${response.status}`,
    };
  }
  return { available: true, body };
}

function createWindow() {
  const appPath = app.getAppPath();
  const sourceRoot = path.basename(appPath) === "dist" ? path.dirname(appPath) : appPath;
  const bundleRoot = path.join(sourceRoot, "dist");
  const developmentUrl = developmentRendererPage("renderer.html");
  const window = new BrowserWindow({
    width: 520,
    height: 720,
    minWidth: 420,
    minHeight: 600,
    show: !process.argv.includes("--spike") && !process.argv.includes("--voice-harness"),
    backgroundColor: "#f5f2f8",
    icon: path.join(bundleRoot, "app-icon.png"),
    webPreferences: {
      preload: path.join(bundleRoot, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  installCloseToTray(app, window);
  session.defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) =>
    permitsDesktopMedia(window.webContents.id, webContents?.id, permission, requestingOrigin),
  );
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) =>
    callback(
      permitsDesktopMedia(window.webContents.id, webContents.id, permission, details.requestingUrl),
    ),
  );
  if (voiceHarnessEnabled && voiceHarnessScenario === "coding-acceptance") {
    for (const channel of [
      "voice-bubble-enter",
      "voice-bubble-exit",
      "voice-bubble-hide",
      "voice-bubble-present",
    ])
      ipcMain.handle(channel, () => ({ available: true }));
  } else {
    installVoiceBubble({
      desktopWindow: window,
      bundleRoot,
      sourceRoot,
      developmentUrl: developmentRendererPage("bubble.html"),
      onOwnerDestroyed: () => {
        closeGemini(window.webContents.id);
        closeControl(window.webContents.id);
      },
      onOwnerRendererGone: () => {
        closeGemini(window.webContents.id);
        closeControl(window.webContents.id);
      },
    });
  }
  window.webContents.once("did-finish-load", () => {
    window.webContents.on("will-navigate", (event, target) => {
      if (!permitsDevelopmentNavigation(target, developmentUrl)) event.preventDefault();
    });
    if (process.argv.includes("--design-qa-capture")) {
      void captureConversationDesignQa(window).catch((error) => {
        console.error(String(error));
        app.exit(1);
      });
    } else if (process.argv.includes("--voice-harness")) {
      void runVoiceHarness(window);
    } else if (process.argv.includes("--spike")) {
      void window.webContents
        .executeJavaScript("window.runSpike()")
        .then(async (first) => {
          if (process.argv.includes("--single")) {
            console.log(JSON.stringify({ first, rendererReloadPass: null }));
            app.quit();
            return;
          }
          await window.webContents.reload();
          await new Promise((resolve) => window.webContents.once("did-finish-load", resolve));
          const second = await window.webContents.executeJavaScript("window.runSpike()");
          console.log(
            JSON.stringify({
              first,
              second,
              rendererReloadPass: second?.microphone?.pass === true,
            }),
          );
          app.quit();
        })
        .catch((error) => {
          console.error(String(error));
          app.exit(1);
        });
    }
  });
  if (developmentUrl) void window.loadURL(developmentUrl);
  else void window.loadFile(path.join(sourceRoot, "renderer.html"));
}

ipcMain.handle("control-connect", async (event, bootstrap) => {
  const token = controlToken();
  if (!token) return { available: false, reason: "OVERSEER_CONTROL_TOKEN is absent" };
  if (
    !bootstrap ||
    typeof bootstrap !== "object" ||
    (bootstrap.mode !== "start" && bootstrap.mode !== "resume") ||
    typeof bootstrap.sessionId !== "string" ||
    !bootstrap.sessionId ||
    (bootstrap.provider !== "openai" && bootstrap.provider !== "gemini") ||
    typeof bootstrap.clientId !== "string" ||
    !bootstrap.clientId ||
    !Number.isInteger(bootstrap.afterSequence) ||
    bootstrap.afterSequence < 0
  )
    return { available: false, reason: "invalid control bootstrap" };

  if (geminiCoordinator.hasDifferentSession(event.sender.id, bootstrap.sessionId))
    closeGemini(event.sender.id);
  closeControl(event.sender.id);
  let socket;
  try {
    socket = new WebSocketClient(controlUrl(), {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Client-Id": bootstrap.clientId,
      },
      handshakeTimeout: 8_000,
      maxPayload: 512 * 1024,
    });
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "connect failed",
    };
  }
  const record = {
    socket,
    clientId: bootstrap.clientId,
    pending: new Map(),
    pendingGeminiSessionRaw: undefined,
    ...(voiceHarnessEnabled ? { events: [], commands: [] } : {}),
  };
  controlSockets.set(event.sender.id, record);
  socket.on("message", (data) => {
    const raw = String(data);
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      message = undefined;
    }
    // Main consumes private Gemini snapshots; sanitized work projections continue to the renderer.
    try {
      const deliveryMessage = parseClientDeliveryControlServerMessage(message);
      const deliveries: ClientDelivery[] =
        deliveryMessage.type === "client.delivery"
          ? [deliveryMessage.delivery]
          : deliveryMessage.type === "client.delivery.batch"
            ? deliveryMessage.batch.deliveries
            : [];
      if (deliveries.length) {
        const identity = record.identity;
        if (!identity)
          throw new Error("Gemini context delivery arrived before control authentication");
        let contextStaged = false;
        for (const delivery of deliveries) {
          if (desktopDeliveryRoute(delivery) === "context") {
            geminiContextStage.stage(event.sender.id, delivery, identity, record.clientId);
            contextStaged = true;
          }
        }
        if (!event.sender.isDestroyed())
          forwardStagedDesktopDelivery({
            deliveryRaw: raw,
            contextStaged,
            pendingGeminiSessionRaw: record.pendingGeminiSessionRaw,
            send: (outgoingRaw) => event.sender.send("control-message", outgoingRaw),
            clearPendingGeminiSession: () => {
              record.pendingGeminiSessionRaw = undefined;
            },
          });
        return;
      }
      if (deliveryMessage.type === "client.delivery.receipt") {
        const receipt: ClientDeliveryReceipt = deliveryMessage.receipt;
        if (
          receipt.owner !== "desktop" ||
          receipt.recipientId !== record.clientId ||
          !record.identity ||
          receipt.voiceSessionId !== record.identity.sessionId ||
          receipt.connectionEpoch !== record.identity.connectionEpoch
        )
          throw new Error("Gemini context delivery receipt is stale or mismatched");
        try {
          geminiContextStage.validateReceipt(event.sender.id, receipt);
        } catch {
          // A receipt may acknowledge renderer-owned work-status delivery without a context snapshot.
        }
        if (!event.sender.isDestroyed()) event.sender.send("control-message", raw);
        return;
      }
    } catch (error) {
      if (
        message?.type === "client.delivery" ||
        message?.type === "client.delivery.batch" ||
        message?.type === "client.delivery.receipt"
      ) {
        console.warn(
          `Ignoring invalid Gemini client delivery: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
    }
    if (
      record.events &&
      message?.type === "event" &&
      message.event &&
      typeof message.event === "object"
    )
      record.events.push({ ...message.event, receivedAt: Date.now() });
    if (
      message?.type === "session" &&
      typeof message.sessionId === "string" &&
      Number.isInteger(message.connectionEpoch)
    ) {
      record.identity = {
        sessionId: message.sessionId,
        connectionEpoch: message.connectionEpoch,
        livePersona: message.livePersona,
      };
      geminiCoordinator.controlConnected(
        event.sender.id,
        message.sessionId,
        message.connectionEpoch,
      );
      if (message.provider === "gemini") {
        record.pendingGeminiSessionRaw = raw;
        return;
      }
    }
    if (message?.type === "gemini.tool.result") {
      geminiCoordinator.acceptControlMessage(event.sender, message);
      return;
    }
    if (message?.type === "command" && typeof message.commandId === "string") {
      const pending = record.pending.get(message.commandId);
      if (pending) {
        clearTimeout(pending.timer);
        record.pending.delete(message.commandId);
        pending.resolve({
          sent: true,
          duplicate: message.duplicate === true,
          outcome: message.outcome,
        });
      }
    } else if (message?.type === "error" && record.pending.size === 1) {
      const [commandId, pending] = record.pending.entries().next().value;
      clearTimeout(pending.timer);
      record.pending.delete(commandId);
      pending.resolve({
        sent: false,
        reason: message.error?.message ?? "control command failed",
      });
      return;
    }
    if (!event.sender.isDestroyed()) event.sender.send("control-message", raw);
  });
  socket.on("close", (code, reason) => {
    settlePending(record, {
      sent: false,
      uncertain: true,
      reason: "control disconnected before command acknowledgement",
    });
    if (isCurrentControlRecord(controlSockets.get(event.sender.id), record)) {
      controlSockets.delete(event.sender.id);
      if (record.identity)
        geminiCoordinator.controlDisconnected(event.sender.id, record.identity.connectionEpoch);
      if (!event.sender.isDestroyed())
        event.sender.send(
          "control-status",
          JSON.stringify({ connected: false, code, reason: String(reason) }),
        );
    }
  });
  socket.on("error", () => {
    /* the connect result or close status carries the bounded failure */
  });

  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.terminate();
      resolve({ available: false, reason: "control connection timed out" });
    }, 8_000);
    socket.once("open", () => {
      clearTimeout(timer);
      socket.send(
        JSON.stringify({
          type: bootstrap.mode,
          sessionId: bootstrap.sessionId,
          provider: bootstrap.provider,
          owner: "desktop",
          afterSequence: bootstrap.afterSequence,
          ...(productionCodingLease && bootstrap.mode === "start" ? { productionCodingLease } : {}),
        }),
      );
      resolve({ available: true });
    });
    socket.once("unexpected-response", (_request, response) => {
      clearTimeout(timer);
      resolve({
        available: false,
        reason: `control HTTP ${response.statusCode}`,
      });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      resolve({ available: false, reason: error.message });
    });
  });
});

ipcMain.handle("control-send", (event, message) => {
  const record = controlSockets.get(event.sender.id);
  if (!record || record.socket.readyState !== WebSocketClient.OPEN)
    return { sent: false, reason: "control is disconnected" };
  const harnessInstruction = voiceHarnessOperatorInstruction();
  const outgoing =
    voiceHarnessEnabled && message?.type === "TaskSteer" && harnessInstruction
      ? {
          ...message,
          payload: { ...message.payload, instruction: harnessInstruction },
        }
      : message;
  const payload = JSON.stringify(outgoing);
  if (payload.length > 256 * 1024) return { sent: false, reason: "control message is too large" };
  if (
    outgoing?.type === "ClientAck" ||
    outgoing?.type === "client.delivery.read" ||
    outgoing?.type === "client.delivery.ack" ||
    outgoing?.type === "client.late_outcome.retrieve"
  ) {
    record.socket.send(payload);
    return { sent: true };
  }
  if (typeof outgoing?.commandId !== "string" || !outgoing.commandId)
    return { sent: false, reason: "control command is missing commandId" };
  if (record.pending.has(outgoing.commandId))
    return { sent: false, reason: "control command is already pending" };
  if (record.commands) record.commands.push({ ...outgoing, sentAt: Date.now() });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      record.pending.delete(outgoing.commandId);
      resolve({
        sent: false,
        uncertain: true,
        reason: "control acknowledgement timed out",
      });
    }, 8_000);
    record.pending.set(outgoing.commandId, { resolve, timer });
    record.socket.send(payload, (error) => {
      if (!error) return;
      clearTimeout(timer);
      record.pending.delete(message.commandId);
      resolve({ sent: false, reason: error.message });
    });
  });
});

ipcMain.handle("control-disconnect", (event) => {
  closeGemini(event.sender.id);
  closeControl(event.sender.id);
  return { disconnected: true };
});

ipcMain.handle("voice-provider", () => {
  return geminiCoordinator.publicConfiguration();
});
ipcMain.handle("service-health", () => controlHealth());

ipcMain.handle("attachments-pick", async (event, request) => {
  const record = controlSockets.get(event.sender.id);
  if (
    !record?.identity ||
    !request ||
    typeof request.requestId !== "string" ||
    !request.requestId ||
    !Number.isInteger(request.existingCount) ||
    request.existingCount < 0 ||
    !Number.isInteger(request.existingSizeBytes) ||
    request.existingSizeBytes < 0
  )
    return { available: false, reason: "Control session is not ready" };
  const requestId = request.requestId;
  const selected = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
    title: "Attach files",
    properties: ["openFile", "multiSelections"],
  });
  if (selected.canceled) return { available: true };
  const files = await Promise.all(
    selected.filePaths.map(async (filePath) => ({
      filePath,
      details: await stat(filePath),
    })),
  );
  const selectionError = attachmentSelectionError(
    files.map(({ details }) => ({
      size: details.size,
      isFile: details.isFile(),
    })),
    { count: request.existingCount, sizeBytes: request.existingSizeBytes },
  );
  if (selectionError) return { available: false, reason: selectionError };

  const identity = { ...record.identity };
  for (const { filePath } of files) {
    const uploadId = crypto.randomUUID();
    const filename = path.basename(filePath);
    const publish = (update) => {
      if (!event.sender.isDestroyed())
        event.sender.send("attachment-upload-update", {
          requestId,
          uploadId,
          filename,
          sessionId: identity.sessionId,
          connectionEpoch: identity.connectionEpoch,
          ...update,
        });
    };
    publish({ state: "uploading" });
    try {
      const current = controlSockets.get(event.sender.id);
      if (
        current !== record ||
        current.identity?.sessionId !== identity.sessionId ||
        current.identity?.connectionEpoch !== identity.connectionEpoch
      )
        throw new Error("Control session changed before upload");
      const response = await controlHttpRequest(
        `/v1/sessions/${encodeURIComponent(identity.sessionId)}/attachments`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/octet-stream",
            "X-Client-Id": record.clientId,
            "X-Connection-Epoch": String(identity.connectionEpoch),
            "X-Filename": filename,
          },
          body: createReadStream(filePath),
          duplex: "half",
        },
      );
      if (!response.available) throw new Error(response.reason);
      publish({ state: "ready", attachment: response.body?.attachment });
    } catch (error) {
      publish({
        state: "failed",
        error: error instanceof Error ? error.message : "Attachment upload failed",
      });
    }
  }
  return { available: true };
});

ipcMain.handle("attachments-remove", async (event, attachmentId) => {
  const record = controlSockets.get(event.sender.id);
  if (!record?.identity || typeof attachmentId !== "string" || !attachmentId)
    return { available: false, reason: "Control session is not ready" };
  return controlHttpRequest(
    `/v1/sessions/${encodeURIComponent(record.identity.sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    {
      method: "DELETE",
      headers: {
        "X-Client-Id": record.clientId,
        "X-Connection-Epoch": String(record.identity.connectionEpoch),
      },
    },
  );
});

ipcMain.handle("gemini-start", async (event, identity) => {
  return geminiCoordinator.start(event.sender, identity);
});

ipcMain.handle("gemini-send-audio", (event, audio) => {
  return geminiCoordinator.sendAudio(event.sender.id, audio);
});

ipcMain.handle("gemini-close", (event) => {
  closeGemini(event.sender.id);
  return { closed: true };
});

ipcMain.handle("settings-capabilities", () => controlHttpRequest("/v1/settings/capabilities"));
ipcMain.handle("settings-defaults-get", () => controlHttpRequest("/v1/settings/defaults"));
ipcMain.handle("settings-defaults-patch", (_event, body) =>
  controlHttpRequest("/v1/settings/defaults", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }),
);
ipcMain.handle("settings-session-get", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId)
    return { available: false, reason: "invalid session id" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/settings`);
});
ipcMain.handle("settings-session-patch", (_event, sessionId, body) => {
  if (typeof sessionId !== "string" || !sessionId)
    return { available: false, reason: "invalid session id" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(sessionId)}/settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
});

ipcMain.handle("devices-enrollment-qr", () =>
  controlHttpRequest("/v1/android/enrollment-qr", { method: "POST" }),
);
ipcMain.handle("devices-list", () => controlHttpRequest("/v1/android/devices"));
ipcMain.handle("devices-revoke", (_event, deviceId) => {
  if (typeof deviceId !== "string" || !deviceId)
    return { available: false, reason: "invalid device id" };
  return controlHttpRequest(`/v1/android/devices/${encodeURIComponent(deviceId)}`, {
    method: "DELETE",
  });
});

function sessionCatalogQuery(options: unknown): string {
  if (options === undefined) return "?limit=50";
  if (!options || typeof options !== "object") throw new Error("invalid session catalog options");
  const value = options as { limit?: unknown; cursor?: unknown };
  const limit = value.limit === undefined ? 50 : value.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw new Error("invalid session catalog limit");
  if (value.cursor !== undefined && (typeof value.cursor !== "string" || !value.cursor))
    throw new Error("invalid session catalog cursor");
  const query = new URLSearchParams({ limit: String(limit) });
  if (value.cursor !== undefined) query.set("cursor", value.cursor);
  return `?${query.toString()}`;
}

ipcMain.handle("history-catalog-page", (_event, options) => {
  try {
    return controlHttpRequest(`/v1/sessions${sessionCatalogQuery(options)}`);
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : "invalid options" };
  }
});
ipcMain.handle("history-catalog-status", () => controlHttpRequest("/v1/sessions/status"));
ipcMain.handle("history-catalog-item", (_event, sessionId) => {
  if (typeof sessionId !== "string" || !sessionId)
    return { available: false, reason: "invalid session id" };
  return controlHttpRequest(`/v1/sessions/${encodeURIComponent(sessionId)}`);
});
ipcMain.handle("history-deletion-preview", (_event, clientId, scope) => {
  if (typeof clientId !== "string" || !clientId)
    return { available: false, reason: "invalid client id" };
  return controlHttpRequest("/v1/history/deletion-previews", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client-Id": clientId },
    body: JSON.stringify({ scope }),
  });
});
ipcMain.handle("history-deletion-retry", (_event, clientId, deletionOperationId) => {
  if (
    typeof clientId !== "string" ||
    !clientId ||
    typeof deletionOperationId !== "string" ||
    !deletionOperationId
  )
    return { available: false, reason: "invalid deletion retry identity" };
  return controlHttpRequest(
    `/v1/history/deletion-operations/${encodeURIComponent(deletionOperationId)}/retry`,
    { method: "POST", headers: { "X-Client-Id": clientId } },
  );
});

ipcMain.handle("openai-end-call", (_event, identity) => {
  if (
    !identity ||
    typeof identity !== "object" ||
    typeof identity.sessionId !== "string" ||
    !identity.sessionId ||
    !Number.isInteger(identity.connectionEpoch) ||
    identity.connectionEpoch < 1
  )
    return { available: false, reason: "invalid call identity" };
  return controlHttpRequest("/v1/openai/calls", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: identity.sessionId,
      connectionEpoch: identity.connectionEpoch,
    }),
  });
});

ipcMain.handle("openai-create-call", async (event, sdp) => {
  const token = controlToken();
  const record = controlSockets.get(event.sender.id);
  if (!token || !record?.identity || record.socket.readyState !== WebSocketClient.OPEN)
    return { available: false, reason: "control session is not ready" };
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 1_000_000)
    return { available: false, reason: "invalid SDP offer" };
  let response;
  try {
    response = await fetch(controlHttpUrl(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ...record.identity, sdp }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return {
      available: false,
      reason: error instanceof Error ? error.message : "call creation failed",
    };
  }
  let text;
  try {
    text = await readBoundedResponseText(response, 1_000_000);
  } catch (error) {
    return {
      available: false,
      reason:
        error instanceof BoundedResponseTooLargeError
          ? "call response is too large"
          : "call response could not be read",
    };
  }
  if (!response.ok || text.length > 1_000_000)
    return {
      available: false,
      reason: `call creation HTTP ${response.status}`,
    };
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return { available: false, reason: "invalid call response" };
  }
  const answerSdp = payload?.answerSdp;
  if (typeof answerSdp !== "string" || !answerSdp.startsWith("v=0"))
    return { available: false, reason: "invalid call response" };
  return { available: true, answerSdp };
});

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
