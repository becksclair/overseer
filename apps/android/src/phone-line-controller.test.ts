import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { PluginListenerHandle } from "@capacitor/core";
import type { PhoneLineCallCommandAck, PhoneLineCallStateEvent } from "@overseer/protocol";
import {
  PhoneLineController,
  type DialerRoleStatus,
  type NativePhoneLineCommandOutcome,
  type NativePhoneLineControlPlugin,
  type PhoneLineBridgeStatus,
} from "./phone-line-controller.ts";
import { callState as callStateEvent, until } from "@overseer/test-support";

ownClock();

const TIMESTAMP = "2026-12-18T10:00:00.000Z";
const PHONE_NUMBER = "+34669910242";

const HELD_DIALER_ROLE: DialerRoleStatus = {
  available: true,
  held: true,
  inCallServiceBound: true,
};

type Listener = (event: unknown) => void;

type MockPluginOptions = {
  initialCallState?: PhoneLineCallStateEvent;
  dialerRole?: DialerRoleStatus;
  connectResult?: { started: boolean; nativeManaged?: boolean };
  postCallStateFailures?: number;
  outcomes?: Partial<
    Record<
      "answer" | "endCall" | "placeCall" | "sendDtmf" | "routeAudio",
      NativePhoneLineCommandOutcome
    >
  >;
};

function createMockPlugin(options: MockPluginOptions = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const outcomes = {
    answer: { ok: true, callId: "call-1" } as NativePhoneLineCommandOutcome,
    endCall: { ok: true } as NativePhoneLineCommandOutcome,
    placeCall: { ok: true, callId: "companion-1" } as NativePhoneLineCommandOutcome,
    sendDtmf: {
      ok: true,
      dtmfDigitsSent: "123#",
      dtmfSentAs: "network_key",
    } as NativePhoneLineCommandOutcome,
    routeAudio: { ok: true } as NativePhoneLineCommandOutcome,
    ...options.outcomes,
  };
  let dialerRole = options.dialerRole ?? HELD_DIALER_ROLE;
  const connectResult = options.connectResult ?? { started: true };
  let postCallStateFailures = options.postCallStateFailures ?? 0;
  const initialCallState = options.initialCallState ?? callStateEvent();
  const postCallStateCalls: PhoneLineCallStateEvent[] = [];
  const postAckCalls: PhoneLineCallCommandAck[] = [];
  const configureAutoAnswerCalls: Array<{ enabled: boolean; answerRingDelay: number }> = [];

  const record = (name: string, ...args: unknown[]) => {
    calls.push({ name, args });
  };

  const addListener = async (
    eventName: string,
    listener: Listener,
  ): Promise<PluginListenerHandle> => {
    record("addListener", eventName);
    const set = listeners.get(eventName) ?? new Set<Listener>();
    set.add(listener);
    listeners.set(eventName, set);
    return {
      remove: async () => {
        record("removeListener", eventName);
        set.delete(listener);
      },
    };
  };

  const plugin: NativePhoneLineControlPlugin = {
    async getDialerRoleStatus() {
      record("getDialerRoleStatus");
      return dialerRole;
    },
    async requestDialerRole() {
      record("requestDialerRole");
      return dialerRole;
    },
    async openDefaultAppsSettings() {
      record("openDefaultAppsSettings");
      return dialerRole;
    },
    async getPhonePermissionsStatus() {
      record("getPhonePermissionsStatus");
      return { readPhoneState: true, callPhone: true, answerPhoneCalls: true, readCallLog: true };
    },
    async requestPhonePermissions() {
      record("requestPhonePermissions");
      return { readPhoneState: true, callPhone: true, answerPhoneCalls: true, readCallLog: true };
    },
    async openShizuku() {
      record("openShizuku");
    },
    async openAirplaneModeSettings() {
      record("openAirplaneModeSettings");
    },
    async getDeviceHealth() {
      record("getDeviceHealth");
      return {};
    },
    async followDeviceRole({ role }) {
      record("followDeviceRole", role);
      return {
        companionModeEnabled: role === "outbound_companion",
        deviceRole: role,
        allowBluetoothListenIn: false,
        activeCompanionCall: false,
        activeCompanionCallId: null,
      };
    },
    async getCallState() {
      record("getCallState");
      return initialCallState;
    },
    async configureAutoAnswer(autoAnswer) {
      record("configureAutoAnswer", autoAnswer);
      configureAutoAnswerCalls.push(autoAnswer);
      return {
        enabled: autoAnswer.enabled,
        answerRingDelay: autoAnswer.answerRingDelay,
        delayMs: autoAnswer.answerRingDelay * 3_500,
      };
    },
    async answer(answerOptions) {
      record("answer", answerOptions);
      return outcomes.answer;
    },
    async endCall(endOptions) {
      record("endCall", endOptions);
      return outcomes.endCall;
    },
    async placeCall(placeOptions) {
      record("placeCall", placeOptions);
      return outcomes.placeCall;
    },
    async sendDtmf(dtmfOptions) {
      record("sendDtmf", dtmfOptions);
      return outcomes.sendDtmf;
    },
    async routeAudioToUsbHeadset(routeOptions) {
      record("routeAudioToUsbHeadset", routeOptions);
      return outcomes.routeAudio;
    },
    async postCallStateToDaemon(state) {
      record("postCallStateToDaemon", state);
      if (postCallStateFailures > 0) {
        postCallStateFailures -= 1;
        throw new Error("Socket timeout");
      }
      postCallStateCalls.push(state);
      return undefined;
    },
    async postCommandAckToDaemon(ack) {
      record("postCommandAckToDaemon", ack);
      postAckCalls.push(ack);
      return undefined;
    },
    async connectCommandStream() {
      record("connectCommandStream");
      return connectResult;
    },
    async disconnectCommandStream() {
      record("disconnectCommandStream");
      return { stopped: true };
    },
    addListener: addListener as NativePhoneLineControlPlugin["addListener"],
  };

  return {
    plugin,
    outcomes,
    postCallStateCalls,
    postAckCalls,
    configureAutoAnswerCalls,
    setDialerRole(role: DialerRoleStatus) {
      dialerRole = role;
    },
    failNextPostCallState(count = 1) {
      postCallStateFailures += count;
    },
    emit(
      eventName: "callStateChanged" | "daemonCommand" | "commandStreamStatus" | "dialerRoleChanged",
      event: unknown,
    ) {
      for (const listener of Array.from(listeners.get(eventName) ?? [])) listener(event);
    },
    listenerCount(eventName: string) {
      return listeners.get(eventName)?.size ?? 0;
    },
    callsFor(name: string) {
      return calls.filter((call) => call.name === name).map((call) => call.args);
    },
    callCount(name: string) {
      return calls.filter((call) => call.name === name).length;
    },
  };
}

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function startController(
  options: {
    pluginOptions?: MockPluginOptions;
    initialReconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
  } = {},
) {
  const mock = createMockPlugin(options.pluginOptions);
  const statuses: PhoneLineBridgeStatus[] = [];
  const errors: unknown[] = [];
  const controller = new PhoneLineController({
    plugin: mock.plugin,
    now: () => new Date(TIMESTAMP),
    onStatusChange: (status) => statuses.push(status),
    onError: (error) => errors.push(error),
    ...(options.initialReconnectDelayMs !== undefined
      ? { initialReconnectDelayMs: options.initialReconnectDelayMs }
      : {}),
    ...(options.maxReconnectDelayMs !== undefined
      ? { maxReconnectDelayMs: options.maxReconnectDelayMs }
      : {}),
  });
  await controller.start();
  await flushAsync();
  return { mock, controller, statuses, errors };
}

describe("PhoneLineController.start", () => {
  test("loads initial state, subscribes, posts validated states, and connects the stream", async () => {
    const initial = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const { mock, controller, statuses, errors } = await startController({
      pluginOptions: { initialCallState: initial },
    });

    expect(mock.listenerCount("callStateChanged")).toBe(1);
    expect(mock.listenerCount("daemonCommand")).toBe(1);
    expect(mock.listenerCount("commandStreamStatus")).toBe(1);
    expect(mock.listenerCount("dialerRoleChanged")).toBe(1);
    expect(
      mock
        .callsFor("addListener")
        .map((args) => args[0])
        .toSorted(),
    ).toEqual(["callStateChanged", "commandStreamStatus", "daemonCommand", "dialerRoleChanged"]);
    expect(mock.callCount("getCallState")).toBe(1);
    expect(mock.callCount("connectCommandStream")).toBe(1);
    expect(mock.postCallStateCalls).toEqual([initial]);
    expect(controller.status()).toMatchObject({
      connectionState: "connecting",
      lastError: null,
      callState: initial,
      reconnectAttempt: 0,
    });
    expect(statuses.length).toBeGreaterThan(0);
    expect(errors).toEqual([]);

    const updated = callStateEvent({ state: "ringing", callId: "call-2", direction: "inbound" });
    mock.emit("callStateChanged", updated);
    await flushAsync();
    expect(controller.status().callState).toEqual(updated);
    expect(mock.postCallStateCalls).toEqual([initial, updated]);

    const invalid = { ...updated, callerNumber: "34669910242" };
    mock.emit("callStateChanged", invalid);
    await flushAsync();
    expect(errors).toHaveLength(1);
    expect(controller.status().callState).toEqual(updated);
    expect(mock.postCallStateCalls).toEqual([initial, updated]);
  });
});

describe("PhoneLineController inbound daemon commands", () => {
  test("executes each command variant on the native plugin and posts a validated ack", async () => {
    const { mock, errors } = await startController();

    mock.emit("daemonCommand", {
      commandId: "cmd-answer",
      issuedAt: TIMESTAMP,
      type: "answer",
      callId: "call-1",
    });
    await flushAsync();
    expect(mock.callsFor("answer")).toEqual([[{ callId: "call-1" }]]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-answer",
      ok: true,
      timestamp: TIMESTAMP,
    });

    mock.emit("daemonCommand", {
      commandId: "cmd-end",
      issuedAt: TIMESTAMP,
      type: "end_call",
      callId: "call-1",
      reason: "Caller said goodbye",
    });
    await flushAsync();
    expect(mock.callsFor("endCall")).toEqual([
      [{ callId: "call-1", reason: "Caller said goodbye" }],
    ]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-end",
      ok: true,
      timestamp: TIMESTAMP,
    });

    mock.emit("daemonCommand", {
      commandId: "cmd-place",
      issuedAt: TIMESTAMP,
      type: "place_call",
      phoneNumber: PHONE_NUMBER,
    });
    await flushAsync();
    expect(mock.callsFor("placeCall")).toEqual([[{ phoneNumber: PHONE_NUMBER }]]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-place",
      callId: "companion-1",
      ok: true,
      timestamp: TIMESTAMP,
    });

    mock.emit("daemonCommand", {
      commandId: "cmd-dtmf",
      issuedAt: TIMESTAMP,
      type: "send_dtmf",
      callId: "call-1",
      digits: "123#",
      pauseMs: 300,
      sendAs: "audio_tone",
    });
    await flushAsync();
    expect(mock.callsFor("sendDtmf")).toEqual([
      [{ callId: "call-1", digits: "123#", pauseMs: 300, sendAs: "audio_tone" }],
    ]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-dtmf",
      ok: true,
      dtmfDigitsSent: "123#",
      dtmfSentAs: "network_key",
      timestamp: TIMESTAMP,
    });

    mock.emit("daemonCommand", {
      commandId: "cmd-route",
      issuedAt: TIMESTAMP,
      type: "route_audio",
      route: "speaker",
    });
    await flushAsync();
    expect(mock.callsFor("routeAudioToUsbHeadset")).toEqual([[{ route: "speaker" }]]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-route",
      ok: true,
      timestamp: TIMESTAMP,
    });

    mock.emit("daemonCommand", {
      commandId: "cmd-route-default",
      issuedAt: TIMESTAMP,
      type: "route_audio",
    });
    await flushAsync();
    expect(mock.callsFor("routeAudioToUsbHeadset").at(-1)).toEqual([{ route: "usb_headset" }]);
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-route-default",
      ok: true,
      timestamp: TIMESTAMP,
    });
    expect(errors).toEqual([]);
  });

  test("posts failure acks when native commands return ok:false or throw", async () => {
    const { mock, errors } = await startController();

    mock.outcomes.endCall = { ok: false, error: "No active call" };
    mock.emit("daemonCommand", {
      commandId: "cmd-end-fail",
      issuedAt: TIMESTAMP,
      type: "end_call",
    });
    await flushAsync();
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-end-fail",
      ok: false,
      error: "No active call",
      timestamp: TIMESTAMP,
    });

    mock.plugin.answer = async () => {
      throw new Error("Native answer failed");
    };
    mock.emit("daemonCommand", {
      commandId: "cmd-answer-throw",
      issuedAt: TIMESTAMP,
      type: "answer",
    });
    await flushAsync();
    expect(mock.postAckCalls.at(-1)).toEqual({
      commandId: "cmd-answer-throw",
      ok: false,
      error: "Native answer failed",
      timestamp: TIMESTAMP,
    });
    expect(errors).toEqual([]);
  });

  test("posts ok:false ack for a malformed inbound command without invoking native methods", async () => {
    const { mock, errors } = await startController();

    mock.emit("daemonCommand", {
      commandId: "  cmd-bad  ",
      issuedAt: TIMESTAMP,
      type: "place_call",
      phoneNumber: "34669910242",
    });
    await flushAsync();

    expect(mock.postAckCalls).toEqual([
      {
        commandId: "cmd-bad",
        ok: false,
        error: "Invalid phone-line command payload.",
        timestamp: TIMESTAMP,
      },
    ]);
    for (const nativeMethod of [
      "answer",
      "endCall",
      "placeCall",
      "sendDtmf",
      "routeAudioToUsbHeadset",
    ]) {
      expect(mock.callCount(nativeMethod), nativeMethod).toBe(0);
    }

    mock.emit("daemonCommand", { type: "answer" });
    await flushAsync();
    expect(mock.postAckCalls).toHaveLength(1);
    expect(errors).toEqual([]);
  });
});

describe("PhoneLineController stream recovery", () => {
  test("falls back to local_failsafe, reconnects with backoff, and re-flushes state on connected", async () => {
    const initial = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const { mock, controller, statuses, errors } = await startController({
      pluginOptions: { initialCallState: initial },
      initialReconnectDelayMs: 100,
      maxReconnectDelayMs: 1_000,
    });
    expect(mock.callCount("connectCommandStream")).toBe(1);
    expect(mock.postCallStateCalls).toEqual([initial]);

    const latest = callStateEvent({ state: "active", callId: "call-2" });
    mock.emit("callStateChanged", latest);
    await flushAsync();
    expect(mock.postCallStateCalls).toEqual([initial, latest]);
    expect(controller.status().callState).toEqual(latest);

    mock.emit("commandStreamStatus", { state: "error", reason: "network lost" });
    await flushAsync();
    expect(controller.status()).toMatchObject({
      connectionState: "local_failsafe",
      lastError: "network lost",
      reconnectAttempt: 1,
    });

    await until(() => mock.callCount("connectCommandStream") === 2);
    expect(controller.status()).toMatchObject({
      connectionState: "connecting",
      lastError: "network lost",
      reconnectAttempt: 1,
    });

    // Second consecutive failure waits 100ms * 2^1 = 200ms instead of 100ms.
    mock.emit("commandStreamStatus", { state: "error", reason: "still down" });
    await flushAsync();
    expect(controller.status()).toMatchObject({
      connectionState: "local_failsafe",
      lastError: "still down",
      reconnectAttempt: 2,
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(mock.callCount("connectCommandStream")).toBe(2);
    await until(() => mock.callCount("connectCommandStream") === 3);

    mock.emit("commandStreamStatus", { state: "connected" });
    await flushAsync();
    expect(controller.status()).toMatchObject({
      connectionState: "connected",
      lastError: null,
      reconnectAttempt: 0,
      callState: latest,
    });
    expect(mock.postCallStateCalls).toEqual([initial, latest, latest]);
    expect(errors).toEqual([]);
    expect(statuses.some((status) => status.connectionState === "local_failsafe")).toBe(true);
    expect(statuses.at(-1)?.connectionState).toBe("connected");
  });

  test("treats stream close as local_failsafe with a default reason", async () => {
    const { mock, controller } = await startController({
      initialReconnectDelayMs: 10_000,
    });
    mock.emit("commandStreamStatus", { state: "closed" });
    await flushAsync();
    expect(controller.status()).toMatchObject({
      connectionState: "local_failsafe",
      lastError: "Daemon command stream disconnected; local manual controls remain active",
      reconnectAttempt: 1,
    });
    await controller.stop();
  });
});

describe("PhoneLineController.syncSettings", () => {
  test("enables auto-answer when ROLE_DIALER is held and ring delay is positive", async () => {
    const mock = createMockPlugin({ dialerRole: HELD_DIALER_ROLE });
    const controller = new PhoneLineController({
      plugin: mock.plugin,
      now: () => new Date(TIMESTAMP),
    });
    const status = await controller.syncSettings({ answerRingDelay: 2 });
    expect(mock.configureAutoAnswerCalls).toEqual([{ enabled: true, answerRingDelay: 2 }]);
    expect(status).toEqual({ enabled: true, answerRingDelay: 2, delayMs: 7000 });
    expect(mock.callCount("getDialerRoleStatus")).toBe(1);
  });

  test("disables auto-answer when answerRingDelay is zero, even with an explicit enabled override", async () => {
    const mock = createMockPlugin({ dialerRole: HELD_DIALER_ROLE });
    const controller = new PhoneLineController({ plugin: mock.plugin });
    await controller.syncSettings({ answerRingDelay: 0 });
    expect(mock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: false,
      answerRingDelay: 0,
    });
    await controller.syncSettings({ answerRingDelay: 0 }, { enabled: true });
    expect(mock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: false,
      answerRingDelay: 0,
    });
  });

  test("disables auto-answer without ROLE_DIALER unless explicitly enabled", async () => {
    const mock = createMockPlugin({
      dialerRole: { available: true, held: false, inCallServiceBound: false },
    });
    const controller = new PhoneLineController({ plugin: mock.plugin });

    await controller.syncSettings({ answerRingDelay: 2 });
    expect(mock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: false,
      answerRingDelay: 2,
    });

    await controller.syncSettings({ answerRingDelay: 2 }, { enabled: true });
    expect(mock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: true,
      answerRingDelay: 2,
    });
  });

  test("respects explicit enabled:false and falls back when the role check fails", async () => {
    const heldMock = createMockPlugin({ dialerRole: HELD_DIALER_ROLE });
    const heldController = new PhoneLineController({ plugin: heldMock.plugin });
    await heldController.syncSettings({ answerRingDelay: 3 }, { enabled: false });
    expect(heldMock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: false,
      answerRingDelay: 3,
    });

    const failedMock = createMockPlugin({ dialerRole: HELD_DIALER_ROLE });
    failedMock.plugin.getDialerRoleStatus = async () => {
      throw new Error("role unavailable");
    };
    const failedController = new PhoneLineController({ plugin: failedMock.plugin });
    await failedController.syncSettings({ answerRingDelay: 2 });
    expect(failedMock.configureAutoAnswerCalls.at(-1)).toEqual({
      enabled: false,
      answerRingDelay: 2,
    });
  });

  test("re-syncs auto-answer when requestDialerRole grants ROLE_DIALER", async () => {
    const UNHELD: DialerRoleStatus = { available: true, held: false, inCallServiceBound: false };
    const mock = createMockPlugin({ dialerRole: UNHELD });
    const controller = new PhoneLineController({
      plugin: mock.plugin,
      now: () => new Date(TIMESTAMP),
    });

    await controller.syncSettings({ answerRingDelay: 2 });
    expect(mock.configureAutoAnswerCalls).toEqual([{ enabled: false, answerRingDelay: 2 }]);

    mock.setDialerRole(HELD_DIALER_ROLE);
    expect(await controller.requestDialerRole()).toEqual(HELD_DIALER_ROLE);
    expect(mock.configureAutoAnswerCalls).toEqual([
      { enabled: false, answerRingDelay: 2 },
      { enabled: true, answerRingDelay: 2 },
    ]);
    await controller.stop();
  });

  test("re-syncs auto-answer when dialerRoleChanged grants ROLE_DIALER", async () => {
    const UNHELD: DialerRoleStatus = { available: true, held: false, inCallServiceBound: false };
    const mock = createMockPlugin({ dialerRole: UNHELD });
    const controller = new PhoneLineController({
      plugin: mock.plugin,
      now: () => new Date(TIMESTAMP),
    });
    await controller.start();
    await flushAsync();

    await controller.syncSettings({ answerRingDelay: 2 });
    expect(mock.configureAutoAnswerCalls).toEqual([{ enabled: false, answerRingDelay: 2 }]);

    mock.setDialerRole(HELD_DIALER_ROLE);
    mock.emit("dialerRoleChanged", HELD_DIALER_ROLE);
    await until(() => mock.configureAutoAnswerCalls.length === 2);
    expect(mock.configureAutoAnswerCalls).toEqual([
      { enabled: false, answerRingDelay: 2 },
      { enabled: true, answerRingDelay: 2 },
    ]);
    await controller.stop();
  });

  test("re-syncs auto-answer when refreshRoleAndSync observes ROLE_DIALER", async () => {
    const UNHELD: DialerRoleStatus = { available: true, held: false, inCallServiceBound: false };
    const mock = createMockPlugin({ dialerRole: UNHELD });
    const controller = new PhoneLineController({
      plugin: mock.plugin,
      now: () => new Date(TIMESTAMP),
    });

    await controller.syncSettings({ answerRingDelay: 2 });
    expect(mock.configureAutoAnswerCalls).toEqual([{ enabled: false, answerRingDelay: 2 }]);

    mock.setDialerRole(HELD_DIALER_ROLE);
    expect(await controller.refreshRoleAndSync()).toEqual(HELD_DIALER_ROLE);
    expect(mock.configureAutoAnswerCalls).toEqual([
      { enabled: false, answerRingDelay: 2 },
      { enabled: true, answerRingDelay: 2 },
    ]);
    await controller.stop();
  });
});

describe("PhoneLineController native-managed uploads", () => {
  test("does not duplicate call-state uploads when connectCommandStream reports nativeManaged", async () => {
    const initial = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const { mock, controller, errors } = await startController({
      pluginOptions: {
        initialCallState: initial,
        connectResult: { started: true, nativeManaged: true },
      },
    });

    expect(mock.callCount("postCallStateToDaemon")).toBe(0);
    expect(mock.postCallStateCalls).toEqual([]);
    expect(controller.status().callState).toEqual(initial);

    const updated = callStateEvent({ state: "active", callId: "call-2", direction: "inbound" });
    mock.emit("callStateChanged", updated);
    await flushAsync();
    expect(controller.status().callState).toEqual(updated);
    expect(mock.callCount("postCallStateToDaemon")).toBe(0);
    expect(mock.postCallStateCalls).toEqual([]);
    expect(errors).toEqual([]);
    await controller.stop();
  });
});

describe("PhoneLineController call-state upload retries", () => {
  test("retains a failed snapshot, retries after backoff, and restores connected status", async () => {
    const initial = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const { mock, controller, errors } = await startController({
      pluginOptions: { initialCallState: initial },
      initialReconnectDelayMs: 20,
      maxReconnectDelayMs: 100,
    });

    mock.emit("commandStreamStatus", { state: "connected" });
    await flushAsync();
    expect(controller.status().connectionState).toBe("connected");

    mock.failNextPostCallState(1);
    const active = callStateEvent({ state: "active", callId: "call-2", direction: "inbound" });
    mock.emit("callStateChanged", active);
    await until(() => controller.status().connectionState === "local_failsafe");
    expect(controller.status()).toMatchObject({
      connectionState: "local_failsafe",
      lastError: "Socket timeout",
      callState: active,
    });
    expect(mock.postCallStateCalls.at(-1)).toEqual(initial);

    await until(() => mock.postCallStateCalls.at(-1)?.callId === "call-2");
    expect(controller.status()).toMatchObject({
      connectionState: "connected",
      lastError: null,
      callState: active,
    });
    expect(mock.postCallStateCalls).toEqual([initial, initial, active]);
    expect(mock.callCount("postCallStateToDaemon")).toBe(4);
    expect(
      errors.some((error) => error instanceof Error && error.message === "Socket timeout"),
    ).toBe(true);
    await controller.stop();
  });

  test("uploads the newer idle snapshot instead of stale active when it arrives before retry", async () => {
    const initial = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const { mock, controller, errors } = await startController({
      pluginOptions: { initialCallState: initial },
      initialReconnectDelayMs: 100,
      maxReconnectDelayMs: 1_000,
    });

    mock.emit("commandStreamStatus", { state: "connected" });
    await flushAsync();
    expect(controller.status().connectionState).toBe("connected");

    mock.failNextPostCallState(1);
    const active = callStateEvent({ state: "active", callId: "call-2", direction: "inbound" });
    mock.emit("callStateChanged", active);
    await until(() => controller.status().connectionState === "local_failsafe");
    const attemptsAfterFailure = mock.callCount("postCallStateToDaemon");

    const newerIdle = callStateEvent({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
      timestamp: "2026-12-18T10:00:05.000Z",
    });
    mock.emit("callStateChanged", newerIdle);
    await until(() => controller.status().connectionState === "connected");

    expect(controller.status().callState).toEqual(newerIdle);
    expect(mock.postCallStateCalls).toEqual([initial, initial, newerIdle]);
    expect(mock.postCallStateCalls.some((state) => state.state === "active")).toBe(false);
    expect(mock.callCount("postCallStateToDaemon")).toBe(attemptsAfterFailure + 1);

    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(mock.postCallStateCalls).toEqual([initial, initial, newerIdle]);
    expect(mock.callCount("postCallStateToDaemon")).toBe(attemptsAfterFailure + 1);
    expect(
      errors.filter((error) => error instanceof Error && error.message === "Socket timeout"),
    ).toHaveLength(1);
    await controller.stop();
  });
});

describe("PhoneLineController.stop", () => {
  test("removes listeners, cancels reconnect timers, disconnects, and resets status", async () => {
    const { mock, controller, statuses } = await startController({
      initialReconnectDelayMs: 40,
    });
    expect(mock.listenerCount("callStateChanged")).toBe(1);
    expect(mock.listenerCount("daemonCommand")).toBe(1);
    expect(mock.listenerCount("commandStreamStatus")).toBe(1);
    expect(mock.listenerCount("dialerRoleChanged")).toBe(1);
    expect(mock.callCount("connectCommandStream")).toBe(1);

    mock.emit("commandStreamStatus", { state: "closed", reason: "lost" });
    await flushAsync();
    expect(controller.status()).toMatchObject({
      connectionState: "local_failsafe",
      lastError: "lost",
      reconnectAttempt: 1,
    });

    await controller.stop();
    expect(mock.listenerCount("callStateChanged")).toBe(0);
    expect(mock.listenerCount("daemonCommand")).toBe(0);
    expect(mock.listenerCount("commandStreamStatus")).toBe(0);
    expect(mock.listenerCount("dialerRoleChanged")).toBe(0);
    expect(mock.callsFor("removeListener")).toHaveLength(4);
    expect(mock.callCount("disconnectCommandStream")).toBe(1);
    expect(controller.status()).toMatchObject({
      connectionState: "stopped",
      lastError: null,
      reconnectAttempt: 0,
    });

    const statusCountAfterStop = statuses.length;
    await new Promise<void>((resolve) => setTimeout(resolve, 90));
    expect(mock.callCount("connectCommandStream")).toBe(1);
    expect(statuses.length).toBe(statusCountAfterStop);

    await controller.stop();
    expect(mock.callCount("disconnectCommandStream")).toBe(1);
  });

  test("sanitizes multiline native errors, deduplicates commandId, and halts reconnect on HTTP_401", async () => {
    const { mock, controller } = await startController({ initialReconnectDelayMs: 20 });
    mock.outcomes.answer = {
      ok: false,
      error: "SecurityException:\nmissing ANSWER_PHONE_CALLS\r\nstack frame",
    };

    const cmd = {
      commandId: "cmd-dup-1",
      type: "answer",
      issuedAt: TIMESTAMP,
    };
    mock.emit("daemonCommand", cmd);
    await flushAsync();
    // Redelivered duplicate commandId must not invoke native answer a second time.
    mock.emit("daemonCommand", cmd);
    await flushAsync();

    expect(mock.callCount("answer")).toBe(1);
    const acks = mock
      .callsFor("postCommandAckToDaemon")
      .map((entry) => entry[0] as { error?: string; ok: boolean });
    expect(acks).toHaveLength(2);
    expect(acks[0]).toMatchObject({
      ok: false,
      error: "SecurityException: missing ANSWER_PHONE_CALLS stack frame",
    });

    // Terminal HTTP_401 halts automatic reconnect loop.
    const connectsBefore = mock.callCount("connectCommandStream");
    mock.emit("commandStreamStatus", { state: "error", reason: "HTTP_401" });
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
    expect(mock.callCount("connectCommandStream")).toBe(connectsBefore);
    expect(controller.status().connectionState).toBe("local_failsafe");
    await controller.stop();
  });

  test("syncs audioBackend and delegates native audio status and Shizuku permission methods", async () => {
    const mock = createMockPlugin();
    const configuredBackends: string[] = [];
    const nativeStatus = {
      mode: "shizuku" as const,
      available: true,
      active: false,
      reason: null,
      txStrategy: null,
      shizukuRunning: true,
      shizukuPermissionGranted: true,
      hasTelephonyDevices: true,
      audioBackend: "native" as const,
    };
    mock.plugin.getNativeAudioStatus = async () => nativeStatus;
    mock.plugin.requestShizukuPermission = async () => nativeStatus;
    mock.plugin.configureAudioBackend = async ({ backend }) => {
      configuredBackends.push(backend);
      return { ...nativeStatus, audioBackend: backend };
    };

    const controller = new PhoneLineController({
      plugin: mock.plugin,
      now: () => new Date(TIMESTAMP),
    });

    await controller.syncSettings({ answerRingDelay: 2, audioBackend: "native" });
    expect(configuredBackends).toEqual(["native"]);
    expect(await controller.getNativeAudioStatus()).toEqual(nativeStatus);
    expect(await controller.requestShizukuPermission()).toEqual(nativeStatus);
    expect(await controller.configureAudioBackend("vocalis")).toEqual({
      ...nativeStatus,
      audioBackend: "vocalis",
    });
    expect(configuredBackends).toEqual(["native", "vocalis"]);
    await controller.stop();
  });
});
