import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  PhoneLineControlBridge,
  PhoneLineControlError,
  handlePhoneLineControlRoute,
  type PhoneLineControlBridgeOptions,
  type PhoneLineLiveSettingsPayload,
  type PhoneLinePrincipal,
} from "./phone-line-control.ts";
import {
  bindPhoneCallTools,
  endPhoneCallToolName,
  sendDtmfToolName,
  type PhoneCallToolEvent,
} from "./phone-call-tools.ts";
import { callState } from "@overseer/test-support";

ownClock();

const TIMESTAMP = "2026-12-18T10:00:00.000Z";
const DEVICE_ID = "device-redmi-1";
const OTHER_DEVICE_ID = "device-redmi-2";
const PHONE_NUMBER = "+34669910242";
const SESSION_ID = "session-1";

let activeBridges: PhoneLineControlBridge[] = [];

afterEach(() => {
  for (const bridge of activeBridges) bridge.close();
  activeBridges = [];
});

function makeBridge(options: PhoneLineControlBridgeOptions = {}) {
  let now = new Date(TIMESTAMP);
  const bridge = new PhoneLineControlBridge({
    keepaliveIntervalMs: 0,
    commandTimeoutMs: 500,
    authorizedDeviceId: DEVICE_ID,
    now: () => now,
    ...options,
  });
  activeBridges.push(bridge);
  return {
    bridge,
    setNow: (iso: string) => {
      now = new Date(iso);
    },
  };
}

function ackBody(commandId: string, overrides: Record<string, unknown> = {}) {
  return { commandId, ok: true, timestamp: TIMESTAMP, ...overrides };
}

type RouteOptions = {
  method?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  principal?: PhoneLinePrincipal;
  signal?: AbortSignal;
  disableRequestTimeout?: () => void;
};

async function callRoute(
  bridge: PhoneLineControlBridge | undefined,
  path: string,
  options: RouteOptions = {},
): Promise<Response> {
  const url = new URL(path, "http://localhost");
  const body =
    options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
  const method = options.method ?? (body !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
    ...options.headers,
  };
  const request = new Request(url, {
    method,
    ...(body !== undefined ? { body } : {}),
    headers,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const response = await handlePhoneLineControlRoute(request, url, bridge, {
    principal: options.principal ?? { kind: "device", deviceId: DEVICE_ID },
    ...(options.disableRequestTimeout
      ? { disableRequestTimeout: options.disableRequestTimeout }
      : {}),
  });
  if (!response) throw new Error(`Phone-line route did not handle ${path}`);
  return response;
}

function readWithTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

type SseEvent = { event: string; data: unknown; id?: string };

function sseReader(response: Response) {
  if (!response.body) throw new Error("SSE response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;

  return {
    async nextEvent(timeoutMs?: number): Promise<SseEvent | null> {
      for (;;) {
        const separator = buffer.indexOf("\n\n");
        if (separator !== -1) {
          const raw = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          const event: SseEvent = { event: "", data: undefined };
          for (const line of raw.split("\n")) {
            if (line.startsWith("event: ")) event.event = line.slice("event: ".length);
            else if (line.startsWith("data: "))
              event.data = JSON.parse(line.slice("data: ".length));
            else if (line.startsWith("id: ")) event.id = line.slice("id: ".length);
          }
          return event;
        }
        if (done) return null;
        const chunk = await readWithTimeout(reader.read(), "SSE event", timeoutMs);
        if (chunk.done) {
          done = true;
          if (buffer.trim().length > 0) {
            throw new Error(`SSE stream ended with incomplete event: ${buffer}`);
          }
          return null;
        }
        if (chunk.value) buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  };
}

async function openStream(bridge: PhoneLineControlBridge, deviceId = DEVICE_ID) {
  const url = new URL("/v1/phone-line/commands/stream", "http://localhost");
  let timeoutDisabled = 0;
  const response = await handlePhoneLineControlRoute(
    new Request(url, { method: "GET" }),
    url,
    bridge,
    {
      principal: { kind: "device", deviceId },
      disableRequestTimeout: () => {
        timeoutDisabled += 1;
      },
    },
  );
  if (!response) throw new Error("Stream route did not handle the request");
  return { response, sse: sseReader(response), timeoutDisabled };
}

async function readCommandEvent(sse: ReturnType<typeof sseReader>) {
  const event = await sse.nextEvent();
  expect(event?.event).toBe("command");
  expect(event?.id).toBeString();
  const data = event!.data as Record<string, unknown>;
  expect(data.commandId).toBe(event!.id);
  return data;
}

async function nextCommand(sse: ReturnType<typeof sseReader>) {
  for (;;) {
    const event = await sse.nextEvent();
    if (!event) throw new Error("The stream ended");
    if (event.event === "command") return event.data as { type: string; commandId: string };
  }
}

async function nextCall(sse: ReturnType<typeof sseReader>) {
  for (let pings = 0; pings < 5; pings++) {
    const command = await nextCommand(sse);
    if (command.type === "place_call") return command;
  }
  throw new Error("The call did not go out over this stream");
}

async function setupBoundTools(
  options: {
    state?: Record<string, unknown> | null;
    createCommandId?: () => string;
    commandTimeoutMs?: number;
  } = {},
) {
  const { bridge } = makeBridge({
    ...(options.createCommandId ? { createCommandId: options.createCommandId } : {}),
    ...(options.commandTimeoutMs !== undefined
      ? { commandTimeoutMs: options.commandTimeoutMs }
      : {}),
  });
  if (options.state) bridge.recordCallState(options.state, DEVICE_ID);
  const { response, sse } = await openStream(bridge);
  const connected = await sse.nextEvent();
  expect(connected).toEqual({
    event: "connected",
    data: { deviceId: DEVICE_ID, timestamp: TIMESTAMP },
  });
  const events: PhoneCallToolEvent[] = [];
  const adapter = bridge.asPhoneCallControlAdapter();
  const tools = bindPhoneCallTools({
    sessionId: SESSION_ID,
    isPhoneCallSession: true,
    isCallActive: true,
    adapter,
    onEvent: (event) => events.push(event),
    now: () => new Date(TIMESTAMP),
  });
  const invoke = (name: string, args: unknown) =>
    tools.invoke(name, args, { toolCallId: `call-${name}` });
  return { bridge, response, sse, events, adapter, tools, invoke };
}

describe("PhoneLineControlBridge call state", () => {
  test("POST /v1/phone-line/call-state records state, updates GET snapshot, and fires listeners", async () => {
    const { bridge, setNow } = makeBridge();
    const updates: Array<{ next: unknown; previous: unknown }> = [];
    bridge.onCallStateChange((next, previous) => {
      updates.push({ next, previous });
    });

    const initialResponse = await callRoute(bridge, "/v1/phone-line/call-state");
    expect(initialResponse.status).toBe(200);
    expect(await initialResponse.json()).toEqual({
      connected: false,
      deviceId: null,
      callState: null,
      updatedAt: null,
    });

    const idle = callState({
      state: "idle",
      callId: null,
      direction: null,
      callerNumber: null,
    });
    const idleResponse = await callRoute(bridge, "/v1/phone-line/call-state", { body: idle });
    expect(idleResponse.status).toBe(200);
    expect(await idleResponse.json()).toEqual({
      ok: true,
      callState: idle,
      snapshot: {
        connected: false,
        deviceId: DEVICE_ID,
        callState: idle,
        updatedAt: TIMESTAMP,
      },
    });
    expect(updates).toEqual([{ next: idle, previous: null }]);

    setNow("2026-12-18T10:00:05.000Z");
    const active = callState({ state: "active", callId: "call-2" });
    const activeResponse = await callRoute(bridge, "/v1/phone-line/call-state", { body: active });
    expect(activeResponse.status).toBe(200);
    expect(updates).toEqual([
      { next: idle, previous: null },
      { next: active, previous: idle },
    ]);

    const snapshotResponse = await callRoute(bridge, "/v1/phone-line/call-state");
    expect(await snapshotResponse.json()).toEqual({
      connected: false,
      deviceId: DEVICE_ID,
      callState: active,
      updatedAt: "2026-12-18T10:00:05.000Z",
    });
    expect(bridge.currentCallState()).toEqual(active);
    expect(bridge.isCellularCallActive()).toBe(true);
    expect(bridge.isCellularCallInProgress()).toBe(true);
  });

  test("discards stale out-of-order snapshots by sequence", async () => {
    const { bridge } = makeBridge();
    const updates: unknown[] = [];
    bridge.onCallStateChange((next) => {
      updates.push(next);
    });

    const newest = callState({ state: "active", sequence: 5 });
    const stale = callState({ state: "ringing", sequence: 4 });

    const first = await callRoute(bridge, "/v1/phone-line/call-state", { body: newest });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, callState: newest });

    const second = await callRoute(bridge, "/v1/phone-line/call-state", { body: stale });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, callState: newest });

    expect(bridge.currentCallState()).toEqual(newest);
    expect(updates).toEqual([newest]);
  });

  test("discards stale snapshots by timestamp when sequence is absent", async () => {
    const { bridge } = makeBridge();
    const updates: unknown[] = [];
    bridge.onCallStateChange((next) => {
      updates.push(next);
    });

    const newer = callState({
      state: "active",
      callId: "call-newer",
      timestamp: "2026-12-18T10:00:05.000Z",
    });
    const older = callState({
      state: "ringing",
      callId: "call-older",
      timestamp: "2026-12-18T10:00:00.000Z",
    });

    const first = await callRoute(bridge, "/v1/phone-line/call-state", { body: newer });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ ok: true, callState: newer });

    const second = await callRoute(bridge, "/v1/phone-line/call-state", { body: older });
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ ok: true, callState: newer });

    expect(bridge.currentCallState()).toEqual(newer);
    expect(updates).toEqual([newer]);
  });

  test("isolates a throwing call-state listener and supports unsubscribing", () => {
    const errors: unknown[] = [];
    const { bridge } = makeBridge({ onError: (error) => errors.push(error) });
    const received: Array<[unknown, unknown]> = [];
    const boom = new Error("listener failure");
    bridge.onCallStateChange(() => {
      throw boom;
    });
    const unsubscribe = bridge.onCallStateChange((next, previous) => {
      received.push([next, previous]);
    });

    const first = callState({ state: "ringing" });
    expect(() => bridge.recordCallState(first, DEVICE_ID)).not.toThrow();
    expect(received).toEqual([[first, null]]);
    expect(errors).toEqual([boom]);

    unsubscribe();
    bridge.recordCallState(callState({ state: "active" }), DEVICE_ID);
    expect(received).toHaveLength(1);
  });
});

describe("PhoneLineControlBridge command stream", () => {
  test("opens an SSE stream with connected, streams commands, and resolves pending commands via ack", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-fixed-1" });
    const { response, sse, timeoutDisabled } = await openStream(bridge);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-store");
    expect(timeoutDisabled).toBe(1);

    expect(await sse.nextEvent()).toEqual({
      event: "connected",
      data: { deviceId: DEVICE_ID, timestamp: TIMESTAMP },
    });

    const pending = bridge.dispatchCommand(
      { type: "route_audio", route: "speaker" },
      { timeoutMs: 1_000 },
    );
    const command = await readCommandEvent(sse);
    expect(command).toEqual({
      commandId: "cmd-fixed-1",
      issuedAt: TIMESTAMP,
      type: "route_audio",
      route: "speaker",
    });

    const ack = ackBody("cmd-fixed-1");
    const ackResponse = await callRoute(bridge, "/v1/phone-line/commands/ack", { body: ack });
    expect(ackResponse.status).toBe(200);
    expect(await ackResponse.json()).toEqual({ ok: true, ack });
    expect(await pending).toEqual(ack);

    expect(bridge.snapshot().connected).toBe(true);
    expect(bridge.snapshot().deviceId).toBe(DEVICE_ID);
  });

  test("admin POST /v1/phone-line/commands dispatches commands and reflects ack status", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-admin-1" });
    const { sse } = await openStream(bridge);
    await sse.nextEvent();

    const responsePromise = callRoute(bridge, "/v1/phone-line/commands", {
      body: { type: "send_dtmf", digits: "123#", pauseMs: 120 },
      principal: { kind: "admin" },
    });
    const command = await readCommandEvent(sse);
    expect(command).toEqual({
      commandId: "cmd-admin-1",
      issuedAt: TIMESTAMP,
      type: "send_dtmf",
      digits: "123#",
      pauseMs: 120,
    });

    const ack = ackBody("cmd-admin-1", { dtmfDigitsSent: "123#" });
    const ackResponse = await callRoute(bridge, "/v1/phone-line/commands/ack", { body: ack });
    expect(ackResponse.status).toBe(200);
    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(ack);

    const failedPromise = callRoute(bridge, "/v1/phone-line/commands", {
      body: { type: "place_call", phoneNumber: PHONE_NUMBER },
      principal: { kind: "admin" },
    });
    const second = await readCommandEvent(sse);
    expect(second).toEqual({
      commandId: "cmd-admin-1",
      issuedAt: TIMESTAMP,
      type: "place_call",
      phoneNumber: PHONE_NUMBER,
    });
    const failedAck = ackBody("cmd-admin-1", { ok: false, error: "Call rejected" });
    await callRoute(bridge, "/v1/phone-line/commands/ack", { body: failedAck });
    const failedResponse = await failedPromise;
    expect(failedResponse.status).toBe(409);
    expect(await failedResponse.json()).toEqual(failedAck);
  });

  test("a quiet standby line gets six signals in two minutes and answers only three", async () => {
    const bridge = new PhoneLineControlBridge({ authorizedDeviceId: DEVICE_ID });
    activeBridges.push(bridge);
    const { sse } = await openStream(bridge);
    expect((await sse.nextEvent())?.event).toBe("connected");
    const start = Date.now();
    for (let i = 1; i <= 6; i++) {
      const event = await sse.nextEvent(21_000);
      expect(Date.now() - start).toBe(i * 20_000);
      if (i % 2) {
        expect(event?.event).toBe("");
      } else {
        expect(event?.data).toMatchObject({ type: "ping", commandId: event?.id });
        bridge.recordCommandAck(ackBody(event!.id!), { kind: "device", deviceId: DEVICE_ID });
      }
    }
    expect(bridge.snapshot().connected).toBe(true);
    await sse.cancel();
  });

  test("counts a phone as gone after a while without a word, and keeps its stream", async () => {
    const COMPANION_ID = "companion";
    const { bridge } = makeBridge({ keepaliveIntervalMs: 100, wakeWaitMs: 50 });
    const { sse } = await openStream(bridge);
    expect((await sse.nextEvent())?.event).toBe("connected");
    let changes = 0;
    bridge.onReachChange(() => changes++);
    const connected = () => bridge.snapshot().connected;

    // It is asked while it is quiet, and one that is slow to answer stays.
    const { type, commandId } = await nextCommand(sse);
    expect({ type, commandId }).toEqual({ type: "ping", commandId: expect.any(String) });
    await nextCommand(sse);
    await Bun.sleep(150);
    expect(connected()).toBe(true);
    bridge.heardFrom(DEVICE_ID);
    await Bun.sleep(450);
    expect({ connected: connected(), changes }).toEqual({ connected: true, changes: 0 });

    await Bun.sleep(150);
    expect({ connected: connected(), changes }).toEqual({ connected: false, changes: 1 });
    expect(bridge.lineAwaySince()).toBeString();
    let isSent = false;
    const onSent = () => (isSent = true);
    await expect(bridge.placeCall(PHONE_NUMBER, { onSent })).rejects.toMatchObject({
      code: "device_offline",
      message: "The phone that carries the calls cannot be reached.",
      sent: false,
    });
    expect(isSent).toBe(false);

    // Another phone that may place calls is still there.
    bridge.configureDevices({ outboundCompanionDeviceId: COMPANION_ID });
    const companion = await openStream(bridge, COMPANION_ID);
    const call = bridge.placeCall(PHONE_NUMBER, { onSent });
    expect(isSent).toBe(true);
    bridge.disconnectDevice(COMPANION_ID);
    await expect(call).rejects.toThrow();
    await companion.sse.cancel();

    // A late answer is enough. Nothing has to reconnect.
    changes = 0;
    bridge.recordCommandAck(ackBody(commandId), { kind: "device", deviceId: DEVICE_ID });
    expect({ connected: connected(), changes }).toEqual({ connected: true, changes: 1 });
    await sse.cancel();
  });

  test("a call that waits for its phone goes out over the stream the phone comes back with", async () => {
    const { bridge, setNow } = makeBridge({ keepaliveIntervalMs: 100, wakeWaitMs: 400 });
    const before = await openStream(bridge);
    await Bun.sleep(650);
    expect(bridge.lineAwaySince()).toBe(TIMESTAMP);
    const call = bridge.placeCall(PHONE_NUMBER);

    // It reports its state first, while the old stream still looks open here.
    bridge.heardFrom(DEVICE_ID);
    bridge.recordCallState(callState({ callId: null, state: "idle", direction: null }), DEVICE_ID);
    await Bun.sleep(50);
    expect(bridge.snapshot().connected).toBe(false);
    const after = await openStream(bridge);
    const command = await nextCommand(after.sse);
    expect(command.type).toBe("place_call");
    bridge.recordCommandAck(ackBody(command.commandId), { kind: "device", deviceId: DEVICE_ID });
    expect(await call).toMatchObject({ ok: true });

    // The end of a stream that was gone already says nothing new about when the phone left.
    await Bun.sleep(650);
    setNow("2026-12-18T10:20:00.000Z");
    await before.sse.cancel();
    await after.sse.cancel();
    expect(bridge.lineAwaySince()).toBe(TIMESTAMP);
  });

  describe("a call for which a phone that was gone is woken", () => {
    const phone = { kind: "device", deviceId: DEVICE_ID } as const;

    /** The call waits, and the phone's last answer over its old stream arrives late. */
    async function placeWhileGone(options: { wakeDevice?: () => boolean } = {}) {
      const { bridge } = makeBridge({
        keepaliveIntervalMs: 100,
        wakeWaitMs: 400,
        commandTimeoutMs: 200,
        ...options,
      });
      const old = await openStream(bridge);
      const { commandId } = await nextCommand(old.sse);
      await Bun.sleep(650);
      expect(bridge.snapshot().connected).toBe(false);
      let sends = 0;
      const call = bridge.placeCall(PHONE_NUMBER, { onSent: () => sends++ });
      call.catch(() => {});
      const answerLate = async () => {
        bridge.recordCommandAck(ackBody(commandId), phone);
        await Bun.sleep(10);
      };
      const answerCall = async (stream: typeof old) => {
        const command = await nextCall(stream.sse);
        bridge.recordCommandAck(ackBody(command.commandId), phone);
        expect(await call).toMatchObject({ ok: true, commandId: command.commandId });
        return command.commandId;
      };
      return { bridge, old, call, answerLate, answerCall, sends: () => sends };
    }

    test("goes to the new stream at once if the old one had answered before", async () => {
      const { bridge, old, answerLate, answerCall, sends } = await placeWhileGone();
      await answerLate();
      const first = await nextCall(old.sse);
      // The phone wakes up in two steps and replaces its stream each time.
      await Bun.sleep(150);
      await openStream(bridge);
      await Bun.sleep(150);
      const last = await openStream(bridge);
      const movedAt = Date.now();
      expect(await answerCall(last)).toBe(first.commandId);
      expect(Date.now() - movedAt).toBeLessThan(200);
      expect(sends()).toBe(3);
      await last.sse.cancel();
    });

    test("goes out once if the old stream answers after the new one opened", async () => {
      const { bridge, answerLate, answerCall, sends } = await placeWhileGone();
      const next = await openStream(bridge);
      await answerLate();
      await answerCall(next);
      expect(sends()).toBe(1);
      await next.sse.cancel();
    });

    test("goes out at once over an old stream that lives after all", async () => {
      const { old, answerLate, answerCall, sends } = await placeWhileGone();
      await answerLate();
      await answerCall(old);
      expect(sends()).toBe(1);
      await old.sse.cancel();
    });

    test("goes to a new stream that opens only after the wait for the old one", async () => {
      for (const wakeDevice of [undefined, () => true]) {
        const { bridge, answerLate, answerCall } = await placeWhileGone({ wakeDevice });
        await answerLate();
        await Bun.sleep(350);
        const next = await openStream(bridge);
        await answerCall(next);
        await next.sse.cancel();
      }
    });

    test("is not sent again to a phone that is in a call, or once it is withdrawn", async () => {
      const { bridge, old, call, answerLate } = await placeWhileGone();
      await answerLate();
      const { commandId } = await nextCall(old.sse);
      const dialing = callState({ callId: "call-1", state: "dialing", direction: "outbound" });
      bridge.recordCallState(dialing, DEVICE_ID);
      const next = await openStream(bridge);
      bridge.recordCommandAck(ackBody(commandId), phone);
      expect(await call).toMatchObject({ ok: true });
      expect((await nextCommand(next.sse)).type).toBe("ping");
      await next.sse.cancel();

      const other = makeBridge({ keepaliveIntervalMs: 100, commandTimeoutMs: 200 });
      await openStream(other.bridge);
      let isWanted = true;
      const withdrawn = other.bridge.placeCall(PHONE_NUMBER, { beforeSend: () => isWanted });
      withdrawn.catch(() => {});
      isWanted = false;
      const fresh = await openStream(other.bridge);
      expect((await nextCommand(fresh.sse)).type).toBe("ping");
      await expect(withdrawn).rejects.toMatchObject({ code: "command_timeout", sent: true });
      await fresh.sse.cancel();
    });
  });

  test("a stream that breaks just as its phone counts as gone is told once", async () => {
    const { bridge } = makeBridge({ keepaliveIntervalMs: 100 });
    const enqueue = spyOn(ReadableStreamDefaultController.prototype, "enqueue");
    try {
      await openStream(bridge);
      let changes = 0;
      bridge.onReachChange(() => changes++);
      await Bun.sleep(550);
      enqueue.mockImplementation(() => {
        throw new TypeError("closed");
      });
      await Bun.sleep(100);
      expect({ changes, awaySince: bridge.lineAwaySince() }).toEqual({
        changes: 1,
        awaySince: TIMESTAMP,
      });
    } finally {
      enqueue.mockRestore();
    }
  });

  test("a call under way can be handled however long its phone is silent", async () => {
    const { bridge } = makeBridge({ keepaliveIntervalMs: 100 });
    const { sse } = await openStream(bridge);
    bridge.recordCallState(callState({ callId: "call-1", state: "active" }), DEVICE_ID);
    await Bun.sleep(1_000);
    expect(bridge.snapshot().connected).toBe(false);

    for (const send of [
      () => bridge.sendDtmfCommand("1", { callId: "call-1" }),
      () => bridge.takeOverCall({ callId: "call-1" }),
      () => bridge.endCallCommand({ callId: "call-1" }),
    ]) {
      const done = send();
      done.catch(() => {});
      let command = await nextCommand(sse);
      while (command.type === "ping") command = await nextCommand(sse);
      bridge.recordCommandAck(ackBody(command.commandId), {
        kind: "device",
        deviceId: DEVICE_ID,
      });
      expect(await done).toMatchObject({ ok: true });
    }
    await sse.cancel();
  });

  test("a phone that connects again was never gone", async () => {
    const { bridge } = makeBridge();
    const before = await openStream(bridge);
    const seen: boolean[] = [];
    bridge.onReachChange(() => seen.push(bridge.snapshot().connected));
    const after = await openStream(bridge);
    await before.sse.cancel();
    expect(seen).toEqual([true]);
    await after.sse.cancel();
  });

  test("keeps the owner's own stream, which nobody answers", async () => {
    const { bridge } = makeBridge({ keepaliveIntervalMs: 100 });
    const principal: PhoneLinePrincipal = { kind: "admin" };
    const response = await callRoute(bridge, "/v1/phone-line/commands/stream", { principal });
    await Bun.sleep(1_000);
    expect(bridge.snapshot().connected).toBe(true);
    await response.body?.cancel();
  });

  test("rejects non-admin command dispatch with 403", async () => {
    const { bridge } = makeBridge();
    const response = await callRoute(bridge, "/v1/phone-line/commands", {
      body: { type: "answer" },
      principal: { kind: "device", deviceId: DEVICE_ID },
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: {
        code: "forbidden",
        message: "Dispatching phone-line call commands requires admin authorization.",
      },
    });
  });

  test("rejects an ack from an unauthorized device with 403 without resolving the command", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-sec-1" });
    const { sse } = await openStream(bridge);
    await sse.nextEvent();

    const pending = bridge.endCallCommand({ reason: "cleanup", timeoutMs: 1_000 });
    let resolved = false;
    pending.then(
      () => {
        resolved = true;
      },
      () => {
        resolved = true;
      },
    );
    const command = await readCommandEvent(sse);
    expect(command.commandId).toBe("cmd-sec-1");

    const wrongDeviceAck = ackBody("cmd-sec-1");
    const forbidden = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: wrongDeviceAck,
      principal: { kind: "device", deviceId: OTHER_DEVICE_ID },
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: {
        code: "forbidden",
        message: "This Android device is not authorized for phone-line control.",
      },
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    const allowed = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: wrongDeviceAck,
      principal: { kind: "device", deviceId: DEVICE_ID },
    });
    expect(allowed.status).toBe(200);
    expect(await pending).toEqual(wrongDeviceAck);
  });

  test("rejects an ack from the pinned device when the pending command targeted admin", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-sec-admin" });
    const adminStream = await callRoute(bridge, "/v1/phone-line/commands/stream", {
      principal: { kind: "admin" },
    });
    expect(adminStream.status).toBe(200);
    const sse = sseReader(adminStream);
    expect(await sse.nextEvent()).toEqual({
      event: "connected",
      data: { deviceId: "admin", timestamp: TIMESTAMP },
    });

    const pending = bridge.endCallCommand({ reason: "cleanup", timeoutMs: 1_000 });
    const command = await readCommandEvent(sse);
    expect(command.commandId).toBe("cmd-sec-admin");

    const ack = ackBody("cmd-sec-admin");
    const forbidden = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: ack,
      principal: { kind: "device", deviceId: DEVICE_ID },
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toEqual({
      error: {
        code: "forbidden",
        message: "Command acknowledgement does not match the target phone-line device.",
      },
    });

    const allowed = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: ack,
      principal: { kind: "admin" },
    });
    expect(allowed.status).toBe(200);
    expect(await pending).toEqual(ack);
  });

  test("rejects an oversized request body with 413", async () => {
    const { bridge } = makeBridge();
    const huge = JSON.stringify({
      ...callState(),
      padding: "x".repeat(20_000),
    });
    expect(huge.length).toBeGreaterThan(16_384);
    const response = await callRoute(bridge, "/v1/phone-line/call-state", {
      rawBody: huge,
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: { code: "payload_too_large", message: "Request body is too large." },
    });
    expect(bridge.currentCallState()).toBeNull();
  });

  test("rejects timed out command acknowledgements with command_timeout 504", async () => {
    const { bridge } = makeBridge({ commandTimeoutMs: 20 });
    const { sse } = await openStream(bridge);
    await sse.nextEvent();

    let caught: unknown;
    try {
      await bridge.dispatchCommand({ type: "answer" }, { timeoutMs: 25 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PhoneLineControlError);
    expect(caught).toMatchObject({
      name: "PhoneLineControlError",
      code: "command_timeout",
      status: 504,
    });
    expect((caught as PhoneLineControlError).message).toContain("answer");
  });

  test("rejects commands immediately with device_offline 503 when no device is connected", async () => {
    const { bridge } = makeBridge();
    let caught: unknown;
    try {
      await bridge.routeAudio("speaker");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PhoneLineControlError);
    expect(caught).toMatchObject({
      name: "PhoneLineControlError",
      code: "device_offline",
      status: 503,
    });
  });

  test("rejects invalid call-state payloads and malformed acks with 400", async () => {
    const { bridge } = makeBridge();
    const badState = await callRoute(bridge, "/v1/phone-line/call-state", {
      body: callState({ callerNumber: "34669910242" }),
    });
    expect(badState.status).toBe(400);
    expect((await badState.json()).error.code).toBe("invalid_request");

    const badAck = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: { commandId: "cmd-1", ok: true, timestamp: TIMESTAMP, extra: true },
    });
    expect(badAck.status).toBe(400);
    expect((await badAck.json()).error.code).toBe("invalid_request");
  });

  test("returns 503 when the bridge is unavailable and undefined for unknown routes", async () => {
    const url = new URL("/v1/phone-line/call-state", "http://localhost");
    const unavailable = await handlePhoneLineControlRoute(
      new Request(url, { method: "GET" }),
      url,
      undefined,
      { principal: { kind: "admin" } },
    );
    expect(unavailable?.status).toBe(503);
    expect(await unavailable?.json()).toEqual({
      error: { code: "unavailable", message: "Phone-line call control is unavailable." },
    });

    const { bridge } = makeBridge();
    const unknownUrl = new URL("/v1/phone-line/unknown", "http://localhost");
    expect(
      await handlePhoneLineControlRoute(new Request(unknownUrl), unknownUrl, bridge, {
        principal: { kind: "admin" },
      }),
    ).toBeUndefined();
  });

  test("close terminates SSE streams and rejects pending commands cleanly", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-close-1" });
    const { sse } = await openStream(bridge);
    await sse.nextEvent();

    const pending = bridge.answerCall({ callId: "call-1", timeoutMs: 5_000 });
    const pendingResult = pending.then(
      () => undefined,
      (error: unknown) => error,
    );
    await readCommandEvent(sse);

    bridge.close();

    const error = await pendingResult;
    expect(error).toBeInstanceOf(PhoneLineControlError);
    expect(error).toMatchObject({
      name: "PhoneLineControlError",
      code: "unavailable",
      status: 503,
    });
    expect((error as PhoneLineControlError).message).toBe("Phone-line control bridge closed.");
    expect(await sse.nextEvent()).toBeNull();

    await expect(bridge.dispatchCommand({ type: "answer" })).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
    });
    expect(() => bridge.openCommandStream(DEVICE_ID)).toThrow(PhoneLineControlError);
  });
});

describe("PhoneLineControlBridge asPhoneCallControlAdapter", () => {
  test("send_dtmf forwards digits, pauseMs and sendAs over SSE and resolves after ack", async () => {
    const { bridge, sse, events, invoke } = await setupBoundTools({
      state: callState({ state: "active", callId: "call-active" }),
      createCommandId: () => "cmd-dtmf-1",
    });

    let resolved = false;
    const resultPromise = invoke(sendDtmfToolName, {
      digits: "123#",
      purpose: "number",
      pauseMs: 400,
      sendAs: "audio_tone",
    }).then((result) => {
      resolved = true;
      return result;
    });
    const command = await readCommandEvent(sse);
    expect(command).toEqual({
      commandId: "cmd-dtmf-1",
      issuedAt: TIMESTAMP,
      type: "send_dtmf",
      callId: "call-active",
      digits: "123#",
      pauseMs: 400,
      sendAs: "audio_tone",
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    const ackResponse = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: ackBody("cmd-dtmf-1", { dtmfDigitsSent: "123#", dtmfSentAs: "audio_tone" }),
    });
    expect(ackResponse.status).toBe(200);
    expect(await resultPromise).toEqual({
      ok: true,
      sent: true,
      sentAs: "audio_tone",
      digits: "123#",
      pauseMs: 400,
    });
    expect(events).toEqual([
      {
        name: sendDtmfToolName,
        sessionId: SESSION_ID,
        at: TIMESTAMP,
        outcome: "completed",
        digits: "123#",
        enteredNumber: "123#",
        purpose: "number",
        sentAs: "audio_tone",
        pauseMs: 400,
      },
    ]);
  });

  test("end_phone_call forwards end_call with reason and resolves after ack", async () => {
    const { bridge, sse, events, invoke } = await setupBoundTools({
      state: callState({ state: "active", callId: "call-active" }),
      createCommandId: () => "cmd-end-1",
    });

    let resolved = false;
    const resultPromise = invoke(endPhoneCallToolName, { reason: "Caller said goodbye" }).then(
      (result) => {
        resolved = true;
        return result;
      },
    );
    const command = await readCommandEvent(sse);
    expect(command).toEqual({
      commandId: "cmd-end-1",
      issuedAt: TIMESTAMP,
      type: "end_call",
      callId: "call-active",
      reason: "Caller said goodbye",
    });

    await Promise.resolve();
    expect(resolved).toBe(false);

    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      body: ackBody("cmd-end-1"),
    });
    expect(await resultPromise).toEqual({
      ok: true,
      ended: true,
      reason: "Caller said goodbye",
    });
    expect(events).toEqual([
      {
        name: endPhoneCallToolName,
        sessionId: SESSION_ID,
        at: TIMESTAMP,
        outcome: "completed",
        reason: "Caller said goodbye",
      },
    ]);
  });

  test("failed ok:false acks deny send_dtmf and end_phone_call tool calls", async () => {
    const dtmfSetup = await setupBoundTools({
      state: callState({ state: "active", callId: "call-active" }),
      createCommandId: () => "cmd-dtmf-fail",
    });
    const dtmfPromise = dtmfSetup.invoke(sendDtmfToolName, { digits: "1", pauseMs: 100 });
    await readCommandEvent(dtmfSetup.sse);
    await callRoute(dtmfSetup.bridge, "/v1/phone-line/commands/ack", {
      body: ackBody("cmd-dtmf-fail", { ok: false, error: "DTMF rejected" }),
    });
    expect(await dtmfPromise).toEqual({
      kind: "denied",
      reason: "Could not send DTMF digits.",
    });
    expect(dtmfSetup.events.at(-1)).toMatchObject({
      name: sendDtmfToolName,
      outcome: "denied",
      detail: "Could not send DTMF digits.",
    });

    const endSetup = await setupBoundTools({
      state: callState({ state: "active", callId: "call-active" }),
      createCommandId: () => "cmd-end-fail",
    });
    const endPromise = endSetup.invoke(endPhoneCallToolName, { reason: "Done" });
    await readCommandEvent(endSetup.sse);
    await callRoute(endSetup.bridge, "/v1/phone-line/commands/ack", {
      body: ackBody("cmd-end-fail", { ok: false, error: "Cannot end call" }),
    });
    expect(await endPromise).toEqual({
      kind: "denied",
      reason: "Could not end the phone call.",
    });
    expect(endSetup.events.at(-1)).toMatchObject({
      name: endPhoneCallToolName,
      outcome: "denied",
      detail: "Could not end the phone call.",
    });
  });

  test("sendDtmf refuses while cellular call state is idle or ringing", async () => {
    for (const state of ["idle", "ringing"] as const) {
      const { bridge } = makeBridge();
      bridge.recordCallState(callState({ state }), DEVICE_ID);
      const adapter = bridge.asPhoneCallControlAdapter();
      await expect(
        adapter.sendDtmf({ sessionId: SESSION_ID, digits: "1", pauseMs: 250 }),
      ).rejects.toThrow(`Cannot send DTMF while cellular call state is ${state}.`);

      const tools = bindPhoneCallTools({
        sessionId: SESSION_ID,
        isPhoneCallSession: true,
        isCallActive: true,
        adapter,
      });
      expect(
        await tools.invoke(sendDtmfToolName, { digits: "1", pauseMs: 250 }, { toolCallId: "dtmf" }),
      ).toEqual({ kind: "denied", reason: "Could not send DTMF digits." });
    }

    const { bridge } = makeBridge();
    const adapter = bridge.asPhoneCallControlAdapter();
    await expect(
      adapter.sendDtmf({ sessionId: SESSION_ID, digits: "abc", pauseMs: 250 }),
    ).rejects.toThrow("Invalid DTMF digit sequence.");
  });

  test("knows that a call is over from what the phone says last", () => {
    const { bridge } = makeBridge();
    const adapter = bridge.asPhoneCallControlAdapter();
    const isOver = () => adapter.isOver!(SESSION_ID);
    expect(isOver()).toBe(false);
    for (const [state, over] of [
      ["dialing", false],
      ["active", false],
      ["ended", true],
      ["active", false],
      ["idle", true],
    ] as const) {
      bridge.recordCallState(callState({ state, callId: "theirs" }), DEVICE_ID);
      expect(isOver()).toBe(over);
    }
  });

  test.each([
    ["is another call", "theirs", "next", { ended: true }, []],
    ["is not known any more", "theirs", undefined, { ended: true }, ["theirs"]],
    ["is a call that nobody can tell from theirs", undefined, "next", { kind: "denied" }, []],
    ["was never known", undefined, undefined, { ended: true }, [undefined]],
  ])(
    "a hang-up that waited ends only the call it is for, if the line %s",
    async (_, theirs, onLine, result, ended) => {
      const { bridge } = makeBridge();
      const active = (callId: string) =>
        bridge.recordCallState(callState({ state: "active", callId }), DEVICE_ID);
      if (theirs) active(theirs);
      const sent = spyOn(bridge, "dispatchCommand").mockResolvedValue({
        commandId: "end",
        ok: true,
        timestamp: TIMESTAMP,
      });
      const adapter = bridge.asPhoneCallControlAdapter();
      const tools = bindPhoneCallTools({
        sessionId: SESSION_ID,
        isPhoneCallSession: true,
        isCallActive: true,
        adapter,
        callId: () => adapter.callId?.(SESSION_ID),
        async finishSpeech() {
          // The phone has lost its connection.
          bridge.disconnectDevice(DEVICE_ID);
          if (onLine) active(onLine);
          return undefined;
        },
      });
      const end = { toolCallId: "end" };
      expect(await tools.invoke(endPhoneCallToolName, { reason: "Goodbye" }, end)).toMatchObject(
        result,
      );
      expect(
        sent.mock.calls.map(([command]) => ("callId" in command ? command.callId : undefined)),
      ).toEqual(ended);
    },
  );

  test("endCall tolerates already idle or ended cellular call state idempotently", async () => {
    for (const state of ["idle", "ended"] as const) {
      const { bridge } = makeBridge();
      bridge.recordCallState(callState({ state }), DEVICE_ID);
      const adapter = bridge.asPhoneCallControlAdapter();
      await expect(
        adapter.endCall({ sessionId: SESSION_ID, reason: "cleanup" }),
      ).resolves.toBeUndefined();

      const tools = bindPhoneCallTools({
        sessionId: SESSION_ID,
        isPhoneCallSession: true,
        isCallActive: true,
        adapter,
      });
      expect(
        await tools.invoke(endPhoneCallToolName, { reason: "cleanup" }, { toolCallId: "end" }),
      ).toEqual({ ok: true, ended: true, reason: "cleanup" });
    }
  });
});

describe("PhoneLineControlBridge security & revocation hardening", () => {
  test("pins phone-line routes to authorizedDeviceId and rejects other devices with 403", async () => {
    const { bridge } = makeBridge({ authorizedDeviceId: DEVICE_ID });
    const otherPrincipal: PhoneLinePrincipal = { kind: "device", deviceId: OTHER_DEVICE_ID };

    const postRes = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: otherPrincipal,
      body: callState(),
    });
    expect(postRes.status).toBe(403);

    const getRes = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: otherPrincipal,
    });
    expect(getRes.status).toBe(403);

    const streamRes = await callRoute(bridge, "/v1/phone-line/commands/stream", {
      principal: otherPrincipal,
    });
    expect(streamRes.status).toBe(403);
  });

  test("unpinned daemon strictly fails closed with 403 on every device phone-line route", async () => {
    const { bridge } = makeBridge({ authorizedDeviceId: undefined });
    expect(bridge.authorizedDeviceId()).toBeNull();
    const principal: PhoneLinePrincipal = { kind: "device", deviceId: DEVICE_ID };

    const postState = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal,
      body: callState({ state: "active", hasDialerRole: true }),
    });
    expect(postState.status).toBe(403);
    expect(await postState.json()).toMatchObject({ error: { code: "forbidden" } });

    const openStreamRes = await callRoute(bridge, "/v1/phone-line/commands/stream", { principal });
    expect(openStreamRes.status).toBe(403);
    expect(await openStreamRes.json()).toMatchObject({ error: { code: "forbidden" } });

    const getState = await callRoute(bridge, "/v1/phone-line/call-state", { principal });
    expect(getState.status).toBe(403);
    expect(await getState.json()).toMatchObject({ error: { code: "forbidden" } });

    const ack = await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal,
      body: ackBody("cmd-1"),
    });
    expect(ack.status).toBe(403);
    expect(await ack.json()).toMatchObject({ error: { code: "forbidden" } });

    expect(bridge.currentCallState()).toBeNull();
    const adminSnapshot = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: { kind: "admin" },
    });
    expect(adminSnapshot.status).toBe(200);
    expect(await adminSnapshot.json()).toEqual({
      connected: false,
      deviceId: null,
      callState: null,
      updatedAt: null,
    });
  });

  test("an unpinned second device cannot hijack the active ROLE_DIALER slot or read its caller ID", async () => {
    const { bridge } = makeBridge();
    const redmiPrincipal: PhoneLinePrincipal = { kind: "device", deviceId: DEVICE_ID };
    const personalPrincipal: PhoneLinePrincipal = { kind: "device", deviceId: OTHER_DEVICE_ID };

    const redmiPost = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: redmiPrincipal,
      body: callState({ callId: "redmi-1", state: "active", hasDialerRole: true }),
    });
    expect(redmiPost.status).toBe(200);

    const personalPost = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: personalPrincipal,
      body: callState({
        callId: "personal-1",
        state: "ringing",
        callerNumber: "+15551234567",
        hasDialerRole: false,
      }),
    });
    expect(personalPost.status).toBe(403);

    expect(bridge.currentCallState()?.callId).toBe("redmi-1");
    const personalSnap = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: personalPrincipal,
    });
    expect(personalSnap.status).toBe(403);
    const adminSnap = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: { kind: "admin" },
    });
    expect(adminSnap.status).toBe(200);
    expect((await adminSnap.json()).callState).toMatchObject({
      callId: "redmi-1",
      callerNumber: PHONE_NUMBER,
    });
  });

  test("disconnectDevice closes SSE stream, clears state, and rejects pending commands", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-revoked" });
    const { sse } = await openStream(bridge);
    await sse.nextEvent();

    bridge.recordCallState(callState({ state: "active" }), DEVICE_ID);
    const pending = bridge.endCallCommand({ reason: "cleanup", timeoutMs: 2_000 });
    await readCommandEvent(sse);

    bridge.disconnectDevice(DEVICE_ID);
    await expect(pending).rejects.toMatchObject({ code: "device_offline", status: 503 });
    expect(bridge.currentCallState()).toBeNull();
    expect(await sse.nextEvent()).toBeNull();
  });

  test("returns 400 invalid_request on malformed UTF-8 body instead of 500", async () => {
    const { bridge } = makeBridge();
    const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    const request = new Request("https://overseer.test/v1/phone-line/call-state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: invalidUtf8,
    });
    const response = await handlePhoneLineControlRoute(request, new URL(request.url), bridge, {
      principal: { kind: "device", deviceId: DEVICE_ID },
    });
    expect(response?.status).toBe(400);
  });

  test("pushes settings_updated SSE events on connect and notifySettingsUpdated", async () => {
    const { bridge } = makeBridge({
      getLiveSettings: () => ({ revision: 3, answerRingDelay: 5, audioBackend: "native" }),
    });
    const { sse } = await openStream(bridge);

    const connected = await sse.nextEvent();
    expect(connected?.event).toBe("connected");

    const initial = await sse.nextEvent();
    expect(initial?.event).toBe("settings_updated");
    expect(initial?.data).toMatchObject({
      revision: 3,
      answerRingDelay: 5,
      audioBackend: "native",
    });

    bridge.notifySettingsUpdated({ revision: 4, answerRingDelay: 1, audioBackend: "vocalis" });
    const updated = await sse.nextEvent();
    expect(updated?.event).toBe("settings_updated");
    expect(updated?.data).toMatchObject({
      revision: 4,
      answerRingDelay: 1,
      audioBackend: "vocalis",
    });

    await sse.cancel();
  });

  test("forwards vocalisGatewayHealthy in settings_updated and emits vocalis_health SSE on health transitions", async () => {
    const { bridge } = makeBridge({
      getLiveSettings: () => ({ revision: 7, answerRingDelay: 2, audioBackend: "vocalis" }),
    });
    const { sse } = await openStream(bridge);

    expect((await sse.nextEvent())?.event).toBe("connected");
    const initialSettings = await sse.nextEvent();
    expect(initialSettings?.event).toBe("settings_updated");
    expect(initialSettings?.data).toMatchObject({
      revision: 7,
      audioBackend: "vocalis",
      vocalisGatewayHealthy: false,
    });

    // Transition disconnected -> connected emits vocalis_health with healthy: true.
    bridge.updateVocalisHealth({ status: "connected", usbAudioState: "idle" });
    const becameHealthy = await sse.nextEvent();
    expect(becameHealthy?.event).toBe("vocalis_health");
    expect(becameHealthy?.data).toMatchObject({
      status: "connected",
      healthy: true,
    });

    // Subsequent settings_updated carries vocalisGatewayHealthy: true.
    bridge.notifySettingsUpdated({ revision: 8, answerRingDelay: 2, audioBackend: "auto" });
    const settingsHealthy = await sse.nextEvent();
    expect(settingsHealthy?.event).toBe("settings_updated");
    expect(settingsHealthy?.data).toMatchObject({
      revision: 8,
      audioBackend: "auto",
      vocalisGatewayHealthy: true,
    });

    // Transition connected -> disconnected emits vocalis_health with healthy: false.
    bridge.updateVocalisHealth({ status: "disconnected", lastError: "socket closed" });
    const becameUnhealthy = await sse.nextEvent();
    expect(becameUnhealthy?.event).toBe("vocalis_health");
    expect(becameUnhealthy?.data).toMatchObject({
      status: "disconnected",
      healthy: false,
    });

    await sse.cancel();
  });

  test("routes multi-device full_line and outbound_companion concurrently with role boundaries", async () => {
    const COMPANION_ID = "galaxy-s26-ultra";
    const UNASSIGNED_ID = "random-phone";
    let settings: PhoneLineLiveSettingsPayload = {
      revision: 7,
      answerRingDelay: 2,
      audioBackend: "native",
      allowBluetoothListenIn: true,
      fullLineDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: COMPANION_ID,
      defaultOutboundDeviceRole: "outbound_companion",
    };
    const { bridge } = makeBridge({
      authorizedDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: COMPANION_ID,
      defaultOutboundDeviceRole: "outbound_companion",
      createCommandId: (() => {
        let i = 0;
        return () => `cmd-multi-${++i}`;
      })(),
      getLiveSettings: () => settings,
    });

    // Unassigned device remains strictly fail-closed (403).
    const denied = await callRoute(bridge, "/v1/phone-line/commands/stream", {
      principal: { kind: "device", deviceId: UNASSIGNED_ID },
    });
    expect(denied.status).toBe(403);

    // Connect both full_line and outbound_companion concurrently.
    const fullStream = await openStream(bridge, DEVICE_ID);
    const compStream = await openStream(bridge, COMPANION_ID);

    expect((await fullStream.sse.nextEvent())?.data).toMatchObject({
      deviceId: DEVICE_ID,
    });
    expect((await fullStream.sse.nextEvent())?.data).toMatchObject({
      deviceRole: "full_line",
      allowBluetoothListenIn: true,
    });
    expect((await compStream.sse.nextEvent())?.data).toMatchObject({
      deviceId: COMPANION_ID,
    });
    expect((await compStream.sse.nextEvent())?.data).toMatchObject({
      deviceRole: "outbound_companion",
      allowBluetoothListenIn: true,
    });

    // Default outbound role is outbound_companion -> place_call goes to companion!
    const placePending = bridge.placeCall("+34912345678");
    const compPlaceCmd = await readCommandEvent(compStream.sse);
    expect(compPlaceCmd).toMatchObject({
      type: "place_call",
      phoneNumber: "+34912345678",
    });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody(String(compPlaceCmd.commandId)),
    });
    expect((await placePending).ok).toBe(true);

    // Companion reports active call -> send_dtmf & take_over route to companion automatically!
    bridge.recordCallState(
      callState({
        callId: "companion-1",
        state: "active",
        direction: "outbound",
        callerNumber: "+34912345678",
        hasDialerRole: false,
      }),
      COMPANION_ID,
      { kind: "device", deviceId: COMPANION_ID },
    );
    expect(bridge.currentCallState()?.callId).toBe("companion-1");

    const takeOverPending = bridge.takeOverCall({ reason: "Owner picked up" });
    const takeOverCmd = await readCommandEvent(compStream.sse);
    expect(takeOverCmd).toMatchObject({
      type: "take_over",
      reason: "Owner picked up",
    });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody(String(takeOverCmd.commandId)),
    });
    expect((await takeOverPending).ok).toBe(true);

    // answer NEVER routes to outbound_companion; goes strictly to full_line!
    const answerPending = bridge.answerCall({ callId: "inbound-1" });
    const fullAnswerCmd = await readCommandEvent(fullStream.sse);
    expect(fullAnswerCmd).toMatchObject({ type: "answer", callId: "inbound-1" });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: DEVICE_ID },
      body: ackBody(String(fullAnswerCmd.commandId)),
    });
    expect((await answerPending).ok).toBe(true);

    // The owner takes the companion out while its call goes on. The call keeps its line until its end.
    settings = {
      revision: 8,
      answerRingDelay: 2,
      audioBackend: "native",
      allowBluetoothListenIn: false,
      fullLineDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: null,
      defaultOutboundDeviceRole: "full_line",
    };
    bridge.notifySettingsUpdated(settings);
    expect(bridge.deviceRole(COMPANION_ID)).toBe("disabled");
    expect((await compStream.sse.nextEvent())?.data).toMatchObject({
      deviceRole: "outbound_companion",
      allowBluetoothListenIn: false,
    });
    const reports = (state: "ended" | "idle") =>
      callRoute(bridge, "/v1/phone-line/call-state", {
        principal: { kind: "device", deviceId: COMPANION_ID },
        body: callState({
          callId: "companion-1",
          state,
          direction: "outbound",
          hasDialerRole: false,
        }),
      });
    const keysPending = bridge.sendDtmfCommand("1", { targetDeviceId: COMPANION_ID });
    const keysCmd = await readCommandEvent(compStream.sse);
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody(String(keysCmd.commandId)),
    });
    expect((await keysPending).ok).toBe(true);
    // A new call already goes by the new choice.
    await expect(
      bridge.placeCall("+34912345678", { targetDeviceId: COMPANION_ID }),
    ).rejects.toMatchObject({ code: "device_offline" });

    const ends: unknown[] = [];
    bridge.onCallStateChange((event) => ends.push(event.state));
    expect((await reports("ended")).status).toBe(200);
    expect((await reports("idle")).status).toBe(200);
    expect(ends).toEqual(["ended", "idle"]);
    expect((await compStream.sse.nextEvent())?.data).toMatchObject({ deviceRole: "disabled" });
    expect(await compStream.sse.nextEvent()).toBeNull();
    expect((await reports("idle")).status).toBe(403);

    await fullStream.sse.cancel();
  });

  test("wakes an offline sleeping device via FCM before dispatching place_call and times out if unreachable", async () => {
    const COMPANION_ID = "sleeping-s26";
    const wokenDevices: string[] = [];
    const streamReady = Promise.withResolvers<Awaited<ReturnType<typeof openStream>>>();

    const { bridge } = makeBridge({
      authorizedDeviceId: undefined,
      outboundCompanionDeviceId: COMPANION_ID,
      defaultOutboundDeviceRole: "outbound_companion",
      wakeWaitMs: 400,
      createCommandId: () => "cmd-wake-1",
      wakeDevice: async (deviceId) => {
        wokenDevices.push(deviceId);
        // Simulate phone waking from Doze and reconnecting SSE 25ms later.
        setTimeout(() => {
          void openStream(bridge, COMPANION_ID).then((handle) => {
            streamReady.resolve(handle);
          });
        }, 25);
        return true;
      },
    });

    const placePromise = bridge.placeCall("+34912345678");
    const streamHandle = await streamReady.promise;
    expect(wokenDevices).toEqual([COMPANION_ID]);
    const connected = await streamHandle.sse.nextEvent();
    expect(connected?.event).toBe("connected");
    const cmd = await readCommandEvent(streamHandle.sse);
    expect(cmd).toMatchObject({ type: "place_call", phoneNumber: "+34912345678" });

    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody("cmd-wake-1"),
    });
    expect((await placePromise).ok).toBe(true);
    await streamHandle.sse.cancel();

    // Unreachable sleeping phone times out cleanly with device_offline.
    const { bridge: offlineBridge } = makeBridge({
      authorizedDeviceId: undefined,
      outboundCompanionDeviceId: COMPANION_ID,
      defaultOutboundDeviceRole: "outbound_companion",
      wakeWaitMs: 60,
      wakeDevice: async () => true,
    });
    await expect(offlineBridge.placeCall("+34912345678")).rejects.toMatchObject({
      code: "device_offline",
      status: 503,
    });
  });

  test("rejects inbound or ringing call-state reports from outbound_companion devices with 403", async () => {
    const COMPANION_ID = "s26-companion";
    const { bridge } = makeBridge({
      authorizedDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: COMPANION_ID,
    });
    const companionPrincipal: PhoneLinePrincipal = { kind: "device", deviceId: COMPANION_ID };

    const inboundRes = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: companionPrincipal,
      body: callState({
        callId: "comp-inbound",
        state: "active",
        direction: "inbound",
        hasDialerRole: false,
      }),
    });
    expect(inboundRes.status).toBe(403);
    expect(await inboundRes.json()).toMatchObject({ error: { code: "forbidden" } });

    const ringingRes = await callRoute(bridge, "/v1/phone-line/call-state", {
      principal: companionPrincipal,
      body: callState({
        callId: "comp-ringing",
        state: "ringing",
        direction: "outbound",
        hasDialerRole: false,
      }),
    });
    expect(ringingRes.status).toBe(403);
    expect(await ringingRes.json()).toMatchObject({ error: { code: "forbidden" } });

    // Outbound dialing/active/ended/idle remain allowed for outbound_companion.
    for (const state of ["dialing", "active", "ended", "idle"] as const) {
      const okRes = await callRoute(bridge, "/v1/phone-line/call-state", {
        principal: companionPrincipal,
        body: callState({
          callId: "comp-out-1",
          state,
          direction: "outbound",
          hasDialerRole: false,
        }),
      });
      expect(okRes.status, state).toBe(200);
    }
  });

  test("isolates end_phone_call and send_dtmf strictly to each session's owning device across multi-device calls", async () => {
    const COMPANION_ID = "s26-companion";
    let seq = 0;
    const { bridge } = makeBridge({
      authorizedDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: COMPANION_ID,
      createCommandId: () => `cmd-iso-${++seq}`,
    });

    const redmiStream = await openStream(bridge, DEVICE_ID);
    const compStream = await openStream(bridge, COMPANION_ID);
    await redmiStream.sse.nextEvent();
    await compStream.sse.nextEvent();

    // Both devices have active calls simultaneously.
    bridge.recordCallState(
      callState({ callId: "redmi-call", state: "active", direction: "inbound" }),
      DEVICE_ID,
      { kind: "device", deviceId: DEVICE_ID },
    );
    bridge.recordCallState(
      callState({
        callId: "comp-call",
        state: "active",
        direction: "outbound",
        hasDialerRole: false,
      }),
      COMPANION_ID,
      { kind: "device", deviceId: COMPANION_ID },
    );

    bridge.bindSessionDevice("sess-redmi", DEVICE_ID);
    bridge.bindSessionDevice("sess-comp", COMPANION_ID);
    const adapter = bridge.asPhoneCallControlAdapter();

    // sess-redmi sendDtmf MUST hit Redmi (NOT companion even though companion posted last!).
    const redmiDtmf = adapter.sendDtmf({ sessionId: "sess-redmi", digits: "1#", pauseMs: 250 });
    const redmiDtmfCmd = await readCommandEvent(redmiStream.sse);
    expect(redmiDtmfCmd).toMatchObject({
      type: "send_dtmf",
      callId: "redmi-call",
      digits: "1#",
    });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: DEVICE_ID },
      body: ackBody(String(redmiDtmfCmd.commandId), { dtmfDigitsSent: "1#" }),
    });
    await expect(redmiDtmf).resolves.toBeUndefined();

    // sess-comp endCall MUST hit companion ONLY (NOT Redmi!).
    const compEnd = adapter.endCall({ sessionId: "sess-comp", reason: "Errand done" });
    const compEndCmd = await readCommandEvent(compStream.sse);
    expect(compEndCmd).toMatchObject({
      type: "end_call",
      callId: "comp-call",
      reason: "Errand done",
    });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody(String(compEndCmd.commandId)),
    });
    await expect(compEnd).resolves.toBeUndefined();

    // Even when Redmi becomes idle while companion is active, sess-redmi MUST NOT touch companion!
    bridge.recordCallState(callState({ callId: null, state: "idle", direction: null }), DEVICE_ID, {
      kind: "device",
      deviceId: DEVICE_ID,
    });
    await expect(
      adapter.sendDtmf({ sessionId: "sess-redmi", digits: "9", pauseMs: 250 }),
    ).rejects.toThrow("Cannot send DTMF while cellular call state is idle.");
    await expect(
      adapter.endCall({ sessionId: "sess-redmi", reason: "Hangup attempt" }),
    ).resolves.toBeUndefined();

    // Disconnecting Redmi fails closed for sess-redmi instead of falling back to companion.
    bridge.disconnectDevice(DEVICE_ID);
    await expect(
      adapter.sendDtmf({ sessionId: "sess-redmi", digits: "5", pauseMs: 250 }),
    ).rejects.toMatchObject({ code: "device_offline", status: 503 });

    await compStream.sse.cancel();
  });

  test("per-device previous and #activeDeviceId isolation prevents Redmi idle from corrupting S26 Ultra dialing", () => {
    const COMPANION_ID = "s26-companion";
    const { bridge } = makeBridge({
      authorizedDeviceId: DEVICE_ID,
      outboundCompanionDeviceId: COMPANION_ID,
    });

    const observed: Array<{
      state: string;
      callId: string | null;
      previousState: string | null;
      previousDirection: string | null;
    }> = [];
    bridge.onCallStateChange((event, previous) => {
      observed.push({
        state: event.state,
        callId: event.callId,
        previousState: previous?.state ?? null,
        previousDirection: previous?.direction ?? null,
      });
    });

    // S26 Ultra starts dialing an outbound errand.
    bridge.recordCallState(
      callState({
        callId: "comp-errand-1",
        state: "dialing",
        direction: "outbound",
        callerNumber: "+34912345678",
        hasDialerRole: false,
        sequence: 1,
      }),
      COMPANION_ID,
      { kind: "device", deviceId: COMPANION_ID },
    );
    expect(bridge.currentCallState()?.callId).toBe("comp-errand-1");
    expect(bridge.currentCallState()?.state).toBe("dialing");

    // Redmi posts an idle heartbeat: MUST NOT overwrite #activeDeviceId or pass S26's dialing as previous!
    bridge.recordCallState(
      callState({
        callId: null,
        state: "idle",
        direction: null,
        callerNumber: null,
        hasDialerRole: true,
        sequence: 1,
      }),
      DEVICE_ID,
      { kind: "device", deviceId: DEVICE_ID },
    );

    expect(bridge.currentCallState()?.callId).toBe("comp-errand-1");
    expect(bridge.currentCallState()?.state).toBe("dialing");
    expect(bridge.isCellularCallInProgress()).toBe(true);
    expect(observed).toEqual([
      {
        state: "dialing",
        callId: "comp-errand-1",
        previousState: null,
        previousDirection: null,
      },
      {
        state: "idle",
        callId: null,
        previousState: null,
        previousDirection: null,
      },
    ]);
  });

  test("stale SSE subscriber timeout on place_call drops zombie stream, triggers FCM wake, and retries once with the same commandId", async () => {
    const COMPANION_ID = "doze-s26";
    const wokenDevices: string[] = [];
    const freshStreamReady = Promise.withResolvers<Awaited<ReturnType<typeof openStream>>>();

    const { bridge } = makeBridge({
      authorizedDeviceId: undefined,
      outboundCompanionDeviceId: COMPANION_ID,
      defaultOutboundDeviceRole: "outbound_companion",
      commandTimeoutMs: 60,
      wakeWaitMs: 400,
      createCommandId: () => "cmd-stale-idempotent-1",
      wakeDevice: async (deviceId) => {
        wokenDevices.push(deviceId);
        setTimeout(() => {
          void openStream(bridge, COMPANION_ID).then((handle) => {
            freshStreamReady.resolve(handle);
          });
        }, 15);
        return true;
      },
    });

    // Existing zombie Doze SSE subscriber that never acks.
    const zombieStream = await openStream(bridge, COMPANION_ID);
    expect((await zombieStream.sse.nextEvent())?.event).toBe("connected");

    const placePromise = bridge.placeCall("+34912345678");
    const firstAttempt = await readCommandEvent(zombieStream.sse);
    expect(firstAttempt).toMatchObject({
      commandId: "cmd-stale-idempotent-1",
      type: "place_call",
      phoneNumber: "+34912345678",
    });

    // Zombie ignores the command -> timeout drops zombie stream, fires FCM wake, opens fresh stream.
    const freshStream = await freshStreamReady.promise;
    expect(wokenDevices).toEqual([COMPANION_ID]);
    expect(await zombieStream.sse.nextEvent()).toBeNull();

    expect((await freshStream.sse.nextEvent())?.event).toBe("connected");
    const retryAttempt = await readCommandEvent(freshStream.sse);
    expect(retryAttempt).toMatchObject({
      commandId: "cmd-stale-idempotent-1",
      type: "place_call",
      phoneNumber: "+34912345678",
    });

    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: COMPANION_ID },
      body: ackBody("cmd-stale-idempotent-1"),
    });
    expect((await placePromise).ok).toBe(true);
    await freshStream.sse.cancel();
  });
});

test("a phone that is just placing a call keeps its role until it refuses or the call is over", async () => {
  const { bridge } = makeBridge({
    authorizedDeviceId: OTHER_DEVICE_ID,
    outboundCompanionDeviceId: DEVICE_ID,
    defaultOutboundDeviceRole: "outbound_companion",
  });
  const leave = () => bridge.configureDevices({ outboundCompanionDeviceId: null });
  const device = { kind: "device", deviceId: DEVICE_ID } as const;
  const { sse } = await openStream(bridge);

  // It took the command, and its call has not shown up yet.
  const placed = bridge.placeCall(PHONE_NUMBER);
  const { commandId } = await nextCall(sse);
  leave();
  bridge.recordCommandAck(ackBody(commandId), device);
  expect((await placed).ok).toBe(true);
  const says = (state: "dialing" | "idle") =>
    bridge.recordCallState(callState({ state, direction: "outbound" }), DEVICE_ID, device);
  says("dialing");
  expect(bridge.roleOnCall(DEVICE_ID)).toBe("outbound_companion");
  says("idle");
  await Promise.resolve();
  expect(bridge.roleOnCall(DEVICE_ID)).toBe("disabled");

  bridge.configureDevices({ outboundCompanionDeviceId: DEVICE_ID });
  const again = await openStream(bridge);
  const refused = bridge.placeCall(PHONE_NUMBER);
  const second = await nextCall(again.sse);
  leave();
  bridge.recordCommandAck(ackBody(second.commandId, { ok: false, error: "No" }), device);
  expect((await refused).ok).toBe(false);
  expect(bridge.roleOnCall(DEVICE_ID)).toBe("disabled");
});

describe("a call while the line is not connected", () => {
  test("waits for a phone that reconnects by itself when no push can wake it", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-no-push" });
    const placing = bridge.placeCall("+34912345678");
    // The longest pause between two tries of the phone.
    await Bun.sleep(15_000);
    const { sse } = await openStream(bridge);
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await readCommandEvent(sse)).toMatchObject({ type: "place_call" });

    await callRoute(bridge, "/v1/phone-line/commands/ack", { body: ackBody("cmd-no-push") });
    expect((await placing).ok).toBe(true);
    await sse.cancel();
  });

  test("wakes the phone that would place it, and only while that one is away", async () => {
    const woken: string[] = [];
    const { bridge } = makeBridge({ wakeDevice: (deviceId) => void woken.push(deviceId) });
    expect(await bridge.wakeLine()).toBe(false);
    expect(woken).toEqual([DEVICE_ID]);

    const waiting = bridge.wakeLine();
    const { sse } = await openStream(bridge);
    expect(await waiting).toBe(true);
    expect(await bridge.wakeLine()).toBe(true);
    expect(woken).toEqual([DEVICE_ID, DEVICE_ID]);
    await sse.cancel();
  });

  test("one wake serves everybody who waits for the same phone", async () => {
    const woken: string[] = [];
    const { bridge } = makeBridge({ wakeDevice: (deviceId) => void woken.push(deviceId) });
    const waiting = [bridge.wakeLine(), bridge.wakeLine()];
    const { sse } = await openStream(bridge);
    expect(await Promise.all(waiting)).toEqual([true, true]);
    expect(woken).toEqual([DEVICE_ID]);
    await sse.cancel();
  });

  test("a push that hangs does not make the wait longer", async () => {
    const { bridge } = makeBridge({ wakeDevice: () => new Promise(() => {}) });
    await expect(bridge.placeCall(PHONE_NUMBER)).rejects.toMatchObject({ code: "device_offline" });
  });

  test("goes to the phone that is the line when it goes out, not the one that was", async () => {
    const { bridge } = makeBridge({ createCommandId: () => "cmd-moved" });
    const placing = bridge.placeCall(PHONE_NUMBER, { targetDeviceRole: "full_line" });
    bridge.configureDevices({
      fullLineDeviceId: OTHER_DEVICE_ID,
      outboundCompanionDeviceId: DEVICE_ID,
    });
    const former = await openStream(bridge);
    const line = await openStream(bridge, OTHER_DEVICE_ID);
    expect((await line.sse.nextEvent())?.event).toBe("connected");
    expect(await readCommandEvent(line.sse)).toMatchObject({ type: "place_call" });
    await callRoute(bridge, "/v1/phone-line/commands/ack", {
      principal: { kind: "device", deviceId: OTHER_DEVICE_ID },
      body: ackBody("cmd-moved"),
    });
    expect((await placing).ok).toBe(true);

    bridge.close();
    expect((await former.sse.nextEvent())?.event).toBe("connected");
    expect(await former.sse.nextEvent()).toBeNull();
  });

  test("does not go out over the incoming call that brought the phone back", async () => {
    const { bridge } = makeBridge();
    const placing = bridge.placeCall(PHONE_NUMBER);
    const rejected = expect(placing).rejects.toMatchObject({ code: "line_busy", sent: false });
    bridge.recordCallState(callState({ state: "ringing", direction: "inbound" }), DEVICE_ID);
    const { sse } = await openStream(bridge);
    await rejected;
    bridge.close();
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await sse.nextEvent()).toBeNull();
  });

  test("a request that was given up while it waited is not sent", async () => {
    const waking = Promise.withResolvers<void>();
    const { bridge } = makeBridge({ wakeDevice: async () => waking.resolve() });
    const request = new AbortController();
    const placing = callRoute(bridge, "/v1/phone-line/commands", {
      principal: { kind: "admin" },
      body: { type: "place_call", phoneNumber: PHONE_NUMBER },
      signal: request.signal,
    });
    await waking.promise;
    request.abort();
    const { sse } = await openStream(bridge);
    expect((await placing).status).toBe(409);
    bridge.close();
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await sse.nextEvent()).toBeNull();
  });

  test("a phone that has just become the line is woken to learn it", async () => {
    const woken: string[] = [];
    const { bridge } = makeBridge({ wakeDevice: (deviceId) => void woken.push(deviceId) });
    const settings = { revision: 2, answerRingDelay: 2, audioBackend: "auto" as const };
    bridge.notifySettingsUpdated({ ...settings, fullLineDeviceId: "new-line" });
    bridge.notifySettingsUpdated({ ...settings, revision: 3, fullLineDeviceId: "new-line" });
    expect(woken).toEqual(["new-line"]);
  });
});

test("single-attempt dialing never wakes and retries an unacknowledged companion", async () => {
  const companion = "companion";
  let wakes = 0;
  const { bridge } = makeBridge({
    authorizedDeviceId: undefined,
    outboundCompanionDeviceId: companion,
    commandTimeoutMs: 60,
    wakeDevice: async () => {
      wakes++;
      return false;
    },
  });
  const stream = await openStream(bridge, companion);
  try {
    await stream.sse.nextEvent();
    const dial = bridge.placeCall(PHONE_NUMBER, {
      singleAttempt: true,
      targetDeviceRole: "outbound_companion",
    });
    expect(await readCommandEvent(stream.sse)).toMatchObject({ type: "place_call" });
    await expect(dial).rejects.toMatchObject({ code: "command_timeout" });
    expect(wakes).toBe(0);
  } finally {
    await stream.sse.cancel();
    bridge.close();
  }
});

test.each([false, true])(
  "recheck authority after waking the phone, even after a previous send (%s)",
  async (sent) => {
    const awake = Promise.withResolvers<Awaited<ReturnType<typeof openStream>>>();
    let allowed = true;
    let checks = 0;
    const { bridge } = makeBridge({
      wakeDevice: async () => {
        allowed = false;
        awake.resolve(await openStream(bridge));
        return true;
      },
    });
    const first = sent ? await openStream(bridge) : undefined;
    if (first) await first.sse.nextEvent();
    const pending = bridge.placeCall("+12025550173", {
      beforeSend: () => {
        checks++;
        return allowed;
      },
    });
    const rejected = expect(pending).rejects.toMatchObject({
      sent,
      code: sent ? "device_offline" : "withdrawn",
    });
    if (first) {
      expect(await readCommandEvent(first.sse)).toMatchObject({ type: "place_call" });
      bridge.disconnectDevice(DEVICE_ID);
    }
    const stream = await awake.promise;
    await rejected;
    expect(checks).toBe(sent ? 2 : 1);
    bridge.close();
    expect((await stream.sse.nextEvent())?.event).toBe("connected");
    expect(await stream.sse.nextEvent()).toBeNull();
  },
);

test("a failed reconnect cannot erase the earlier send of a goal call", async () => {
  const awake = Promise.withResolvers<Awaited<ReturnType<typeof openStream>>>();
  const { bridge } = makeBridge({
    wakeDevice: async () => {
      awake.resolve(await openStream(bridge));
      return true;
    },
  });
  const first = await openStream(bridge);
  await first.sse.nextEvent();
  let checks = 0;
  const pending = bridge.placeCall("+12025550173", {
    beforeSend: () => {
      if (++checks === 2) bridge.disconnectDevice(DEVICE_ID);
      return true;
    },
  });
  const rejected = expect(pending).rejects.toMatchObject({ sent: true, code: "device_offline" });
  await readCommandEvent(first.sse);
  bridge.disconnectDevice(DEVICE_ID);
  const second = await awake.promise;
  await rejected;
  expect(checks).toBe(2);
  expect((await second.sse.nextEvent())?.event).toBe("connected");
  expect(await second.sse.nextEvent()).toBeNull();
});

async function unanswered(wakeDevice: PhoneLineControlBridgeOptions["wakeDevice"]) {
  const { bridge } = makeBridge({ createCommandId: () => "cmd-again", wakeDevice });
  const { sse } = await openStream(bridge);
  expect((await sse.nextEvent())?.event).toBe("connected");
  const placing = bridge.placeCall(PHONE_NUMBER);
  expect(await readCommandEvent(sse)).toMatchObject({ type: "place_call" });
  return { bridge, placing };
}

describe("a call the phone never answered", () => {
  test("is tried again on a stream that came back before the wait for the answer ended", async () => {
    const { bridge, placing } = await unanswered(() => new Promise(() => {}));
    const { sse } = await openStream(bridge);
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await readCommandEvent(sse)).toMatchObject({ commandId: "cmd-again" });
    await callRoute(bridge, "/v1/phone-line/commands/ack", { body: ackBody("cmd-again") });
    expect((await placing).ok).toBe(true);
  });

  test("may have gone out although the phone refuses the second try", async () => {
    const { bridge, placing } = await unanswered(() => new Promise(() => {}));
    const rejected = expect(placing).rejects.toMatchObject({ code: "command_timeout", sent: true });
    const { sse } = await openStream(bridge);
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await readCommandEvent(sse)).toMatchObject({ commandId: "cmd-again" });
    const refusal = { ...ackBody("cmd-again"), ok: false, code: "line_busy" };
    await callRoute(bridge, "/v1/phone-line/commands/ack", { body: refusal });
    await rejected;
  });

  test("is not tried again over a call that came in, and may have gone out", async () => {
    const back = Promise.withResolvers<Awaited<ReturnType<typeof openStream>>>();
    const { bridge, placing } = await unanswered(async () => {
      bridge.recordCallState(callState({ state: "active", direction: "inbound" }), DEVICE_ID);
      back.resolve(await openStream(bridge));
    });
    const rejected = expect(placing).rejects.toMatchObject({ code: "command_timeout", sent: true });
    const { sse } = await back.promise;
    await rejected;
    bridge.close();
    expect((await sse.nextEvent())?.event).toBe("connected");
    expect(await sse.nextEvent()).toBeNull();
  });
});
