import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  coordinateStartupAssistantLaunch,
  coordinateWarmAssistantResume,
  waitForDocumentVisible,
  type AssistantLaunchConsumption,
  type VoicePhase,
} from "./assistant-launch.ts";

ownClock();

function fakeDocument(initialHidden: boolean) {
  const target = new EventTarget();
  let hidden = initialHidden;
  return {
    get hidden() {
      return hidden;
    },
    setHidden(value: boolean) {
      hidden = value;
      target.dispatchEvent(new Event("visibilitychange"));
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
  };
}

test("waitForDocumentVisible waits for visibilitychange and aborts on signal or suspend", async () => {
  const doc = fakeDocument(true);
  const pending = waitForDocumentVisible(doc, () => false, 500);
  doc.setHidden(false);
  expect(await pending).toBe(true);

  const abortedDoc = fakeDocument(true);
  const controller = new AbortController();
  const aborted = waitForDocumentVisible(abortedDoc, () => false, 500, controller.signal);
  controller.abort();
  expect(await aborted).toBe(false);
});

test("warm assistant resume waits for visibility before consuming the one-shot token", async () => {
  const doc = fakeDocument(true);
  const events: string[] = [];
  const run = coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    resuming: false,
    voicePhase: () => "idle",
    async consume() {
      events.push(`consume:hidden=${doc.hidden}`);
      return { invoked: true, launch: true };
    },
    startAssistantVoice() {
      events.push("startAssistantVoice");
      return true;
    },
    async awaitEnding() {
      events.push("awaitEnding");
    },
    async reconnectThread() {
      events.push("reconnectThread");
    },
    visibilityTimeoutMs: 500,
  });

  await Promise.resolve();
  expect(events).toEqual([]);
  doc.setHidden(false);
  await run;
  expect(events).toEqual(["consume:hidden=false", "startAssistantVoice"]);
});

test("warm assistant resume recovers control reconnection if visibility times out while foregrounded", async () => {
  const doc = fakeDocument(true);
  const events: string[] = [];
  await coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    resuming: true,
    voicePhase: () => "idle",
    async consume() {
      events.push("consume");
      return { invoked: true, launch: true };
    },
    startAssistantVoice() {
      events.push("startAssistantVoice");
      return true;
    },
    async awaitEnding() {
      events.push("awaitEnding");
    },
    async reconnectThread() {
      events.push("reconnectThread");
    },
    visibilityTimeoutMs: 10,
  });

  // Token was consumed and discarded without auto-starting voice, and control reconnected.
  expect(events).toEqual(["consume", "awaitEnding", "reconnectThread"]);
});

test("warm assistant resume recovers control reconnection if consume rejects", async () => {
  const doc = fakeDocument(false);
  const events: string[] = [];
  await coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    resuming: true,
    voicePhase: () => "idle",
    async consume() {
      events.push("consume:reject");
      throw new Error("bridge unavailable");
    },
    startAssistantVoice() {
      events.push("startAssistantVoice");
      return true;
    },
    async awaitEnding() {
      events.push("awaitEnding");
    },
    async reconnectThread() {
      events.push("reconnectThread");
    },
  });
  expect(events).toEqual(["consume:reject", "awaitEnding", "reconnectThread"]);
});

test("superseded warm assistant resume aborts immediately and cannot steal the next resume token", async () => {
  const doc = fakeDocument(true);
  const events: string[] = [];
  const firstEpoch = new AbortController();
  const first = coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    signal: firstEpoch.signal,
    resuming: false,
    voicePhase: () => "idle",
    async consume() {
      events.push("first:consume");
      return { invoked: true, launch: true };
    },
    startAssistantVoice() {
      events.push("first:start");
      return true;
    },
    async awaitEnding() {},
    async reconnectThread() {
      events.push("first:reconnect");
    },
    visibilityTimeoutMs: 500,
  });

  firstEpoch.abort();
  const secondEpoch = new AbortController();
  const second = coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    signal: secondEpoch.signal,
    resuming: false,
    voicePhase: () => "idle",
    async consume() {
      events.push("second:consume");
      return { invoked: true, launch: true };
    },
    startAssistantVoice() {
      events.push("second:start");
      return true;
    },
    async awaitEnding() {},
    async reconnectThread() {
      events.push("second:reconnect");
    },
    visibilityTimeoutMs: 500,
  });

  doc.setHidden(false);
  await Promise.all([first, second]);
  expect(events).toEqual(["second:consume", "second:start"]);
});

test("warm assistant resume falls back cleanly when ending or when native resumed", async () => {
  const doc = fakeDocument(false);
  const events: string[] = [];
  let phase: VoicePhase = "ending";
  await coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    resuming: true,
    voicePhase: () => phase,
    async consume() {
      events.push("consume");
      return { invoked: true, launch: true };
    },
    startAssistantVoice() {
      events.push("startAssistantVoice:declined");
      return false;
    },
    async awaitEnding() {
      events.push("awaitEnding");
      phase = "idle";
    },
    async reconnectThread() {
      events.push("reconnectThread");
    },
  });
  expect(events).toEqual([
    "consume",
    "startAssistantVoice:declined",
    "awaitEnding",
    "reconnectThread",
  ]);

  const nativeResumedEvents: string[] = [];
  await coordinateWarmAssistantResume({
    document: doc,
    isSuspended: () => false,
    resuming: true,
    voicePhase: () => "idle",
    async consume() {
      nativeResumedEvents.push("consume");
      return { invoked: true, launch: false };
    },
    startAssistantVoice() {
      nativeResumedEvents.push("startAssistantVoice");
      return true;
    },
    async awaitEnding() {
      nativeResumedEvents.push("awaitEnding");
    },
    async reconnectThread() {
      nativeResumedEvents.push("reconnectThread");
    },
  });
  // Native consumeAssistantLaunch already armed scheduleResume(true) when !launch.
  expect(nativeResumedEvents).toEqual(["consume"]);
});

async function runStartupCase(
  enrolled: boolean,
  consumption: AssistantLaunchConsumption,
  phase: VoicePhase = "idle",
) {
  const events: string[] = [];
  await coordinateStartupAssistantLaunch({
    enrolled,
    voicePhase: () => phase,
    async consume() {
      events.push("consume");
      return consumption;
    },
    markAppReady: () => events.push("appReady"),
    onUnenrolled: () => events.push("unenrolled"),
    onEnrolledReady: () => events.push("enrolledReady"),
    async offerLocation() {
      events.push("offerLocation");
    },
    readLocation: () => events.push("readLocation"),
    openChat: () => events.push("openChat"),
    showFirstScreen: () => events.push("showFirstScreen"),
    async loadBackgroundReads() {
      events.push("loadBackgroundReads");
    },
    startBackgroundReads: () => events.push("startBackgroundReads"),
    async offerNotifications() {
      events.push("offerNotifications");
    },
    startAssistantVoice() {
      events.push("startAssistantVoice");
      return true;
    },
  });
  return events;
}

// The app stays covered until the chat is open, so its closed sheet never shows first.
test("cold startup suppresses prompts on both accepted and rejected assistant invocations", async () => {
  // Unenrolled rejected assistant launch: zero prompts.
  expect(await runStartupCase(false, { invoked: true, launch: false })).toEqual([
    "consume",
    "appReady",
    "showFirstScreen",
    "unenrolled",
  ]);

  // Enrolled rejected assistant launch (e.g., mic denied or role not held): quiet tap-to-start.
  expect(await runStartupCase(true, { invoked: true, launch: false })).toEqual([
    "consume",
    "appReady",
    "enrolledReady",
    "openChat",
    "showFirstScreen",
    "readLocation",
    "startBackgroundReads",
  ]);

  // Enrolled eligible assistant launch: voice first, quiet reads, no prompts.
  expect(await runStartupCase(true, { invoked: true, launch: true })).toEqual([
    "consume",
    "appReady",
    "enrolledReady",
    "startAssistantVoice",
    "showFirstScreen",
    "readLocation",
    "startBackgroundReads",
  ]);

  // Normal launcher open: offers location and notifications only while voice stays idle.
  expect(await runStartupCase(true, { invoked: false, launch: false }, "idle")).toEqual([
    "consume",
    "appReady",
    "enrolledReady",
    "openChat",
    "showFirstScreen",
    "offerLocation",
    "loadBackgroundReads",
    "offerNotifications",
  ]);
  expect(await runStartupCase(true, { invoked: false, launch: false }, "connecting")).toEqual([
    "consume",
    "appReady",
    "enrolledReady",
    "openChat",
    "showFirstScreen",
    "offerLocation",
    "loadBackgroundReads",
  ]);
});

test("warm resume rejects the consumed capture when the initiating foreground epoch changes", async () => {
  const controller = new AbortController();
  const discarded: string[] = [];
  let started = false;
  await coordinateWarmAssistantResume({
    document: fakeDocument(false),
    isSuspended: () => false,
    signal: controller.signal,
    resuming: true,
    voicePhase: () => "active",
    async consume() {
      controller.abort();
      return { invoked: true, launch: true, captureId: "aborted" };
    },
    startAssistantVoice() {
      started = true;
      return true;
    },
    discardCapture: (id) => discarded.push(id),
    async awaitEnding() {},
    async reconnectThread() {},
  });
  expect(started).toBe(false);
  expect(discarded).toEqual(["aborted"]);
});
