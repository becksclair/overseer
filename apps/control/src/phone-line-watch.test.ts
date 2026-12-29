import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { startSession, WITHOUT_VOICE } from "./main-conversation-fixture.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { PhoneLineWatch, STAYS_DOWN_MS } from "./phone-line-watch.ts";
import { createControlService } from "./service.ts";

const LINE = "line";
/** Time goes by at once. Everything here that waits for it does so on a timer. */
const pass = (ms: number) => jest.advanceTimersByTime(ms);
const cleanups: Array<() => unknown> = [];
let clock: ReturnType<typeof stoppedClock>;
beforeEach(() => {
  clock = stoppedClock();
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  clock[Symbol.dispose]();
});

/** What the phone says of itself each time it connects. */
const state = (hasDialerRole = true) => ({
  callId: null,
  state: "idle",
  direction: null,
  callerNumber: null,
  hasDialerRole,
  usbHeadsetConnected: false,
  timestamp: new Date().toISOString(),
});

function start(ledger = new Ledger(":memory:")) {
  const bridge = new PhoneLineControlBridge({ authorizedDeviceId: LINE, keepaliveIntervalMs: 0 });
  const watch = new PhoneLineWatch(ledger, bridge);
  cleanups.push(() => (watch.close(), bridge.close()));
  /** Connects the phone. What it returns takes it away again. */
  const connect = (hasDialerRole = true) => {
    const phone = new AbortController();
    bridge.openCommandStream(LINE, phone.signal);
    bridge.recordCallState(state(hasDialerRole), LINE);
    return () => phone.abort();
  };
  const items = () => ledger.phoneErrands.getInboxSnapshot().items;
  const titles = () => items().map(({ title }) => title);
  return { ledger, bridge, watch, connect, items, titles };
}

/** The line with a real service, where the phone listens and says only what a test sends. */
async function connectOverHttp() {
  const ledger = new Ledger(":memory:");
  const bridge = new PhoneLineControlBridge({ authorizedDeviceId: LINE });
  const service = createControlService({
    ledger,
    phoneLineControl: bridge,
    authenticate: (request) =>
      request.headers.get("authorization") === "admin" || { kind: "device", deviceId: LINE },
    revokeAndroidDevice: () => ({}),
  });
  cleanups.push(async () => (await service.close(), bridge.close(), ledger.close()));
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`http://127.0.0.1:${service.port}${path}`, init);
    expect(response.status).toBe(200);
    return response;
  };
  const phone = await call("/v1/phone-line/commands/stream");
  cleanups.push(() => phone.body?.cancel().catch(() => {}));
  const post = (path: string, body: object) =>
    call(path, { method: "POST", body: JSON.stringify(body) });
  await post("/v1/phone-line/call-state", state());
  const isConnected = () => bridge.snapshot().connected;
  const titles = () => ledger.phoneErrands.getInboxSnapshot().items.map(({ title }) => title);
  return { call, post, isConnected, titles };
}

describe("the owner and the phone line", () => {
  test("hear nothing of a short gap, and once each that the line is down and back", () => {
    const { connect, items, titles } = start();

    let leave = connect();
    for (let gap = 0; gap < 3; gap++) {
      leave();
      pass(STAYS_DOWN_MS - 1_000);
      leave = connect();
      pass(2_000);
    }
    expect(titles()).toEqual([]);

    leave();
    pass(STAYS_DOWN_MS + 1_000);
    expect(items()).toMatchObject([
      { kind: "device_health", priority: "high", state: "unread", title: "Phone line down" },
    ]);
    const [down] = items();
    pass(2 * STAYS_DOWN_MS);
    expect(items()).toEqual([down!]);

    leave = connect();
    expect(titles()).toEqual(["Phone line back"]);
    const [back] = items();
    // Reconnecting is not news, and neither is the next short gap.
    leave();
    leave = connect();
    expect(items()).toEqual([back!]);

    leave();
    pass(STAYS_DOWN_MS + 1_000);
    expect(titles()).toEqual(["Phone line down"]);
  });

  test("hear of one outage once, also after a restart and after removing the message", () => {
    const before = start();
    before.connect()();
    pass(STAYS_DOWN_MS + 1_000);
    expect(before.titles()).toEqual(["Phone line down"]);
    before.ledger.phoneErrands.removeInboxItem(before.items()[0]!.itemId);
    before.watch.close();

    const after = start(before.ledger);
    pass(STAYS_DOWN_MS + 1_000);
    expect(after.titles()).toEqual([]);
    after.connect();
    expect(after.titles()).toEqual(["Phone line back"]);
  });

  test("hear nothing more of a line that is switched off or moved to another phone", () => {
    for (const next of [null, "other"]) {
      for (const title of ["Phone line down", "Phone line back"]) {
        const { bridge, connect, titles } = start();
        bridge.configureDevices({ fullLineDeviceId: LINE });
        bridge.setAuthorizedDeviceId(null);
        connect()();
        pass(STAYS_DOWN_MS + 1_000);
        if (title === "Phone line back") connect();
        expect(titles()).toEqual([title]);
        bridge.configureDevices({ fullLineDeviceId: next });
        expect(titles()).toEqual([]);
        pass(STAYS_DOWN_MS + 1_000);
        expect(titles()).toEqual([]);
      }
    }
  });

  test("hear nothing of a phone that is not the line", () => {
    const { bridge, titles } = start();
    bridge.setAuthorizedDeviceId(null);
    bridge.configureDevices({ outboundCompanionDeviceId: "companion" });
    bridge.recordCallState(state(), "companion");
    bridge.openCommandStream("companion").body?.cancel();
    pass(STAYS_DOWN_MS + 1_000);
    expect(titles()).toEqual([]);
  });

  test("hear nothing of a line without the phone app, also after a restart", () => {
    const before = start();
    before.connect(false)();
    pass(STAYS_DOWN_MS + 1_000);
    expect(before.titles()).toEqual([]);
    before.watch.close();

    // The phone does not come back by itself, so this daemon has heard nothing of it.
    const after = start(before.ledger);
    pass(STAYS_DOWN_MS + 1_000);
    expect(after.titles()).toEqual([]);

    // The owner has made Overseer the phone app since.
    after.connect()();
    after.watch.close();
    const last = start(before.ledger);
    pass(STAYS_DOWN_MS + 1_000);
    expect(last.titles()).toEqual(["Phone line down"]);
  });

  test("hear only of the phone that is away while another one places the calls", async () => {
    const { bridge, connect, items } = start();
    bridge.configureDevices({ outboundCompanionDeviceId: "companion" });
    connect()();
    pass(STAYS_DOWN_MS + 1_000);

    bridge.openCommandStream("companion");
    let isSent = false;
    const call = bridge.placeCall("+34900111222", { onSent: () => (isSent = true) });
    expect(isSent).toBe(true);
    bridge.disconnectDevice("companion");
    await expect(call).rejects.toThrow();
    expect(items()).toMatchObject([
      {
        title: "Phone line down",
        summary: expect.stringContaining("can neither take nor place calls on it."),
      },
    ]);
  });

  test("read of it in their own language", () => {
    const { ledger, connect, items } = start();
    startSession(ledger, "chat", { persona: "marta" });
    connect()();
    pass(STAYS_DOWN_MS + 1_000);
    expect(items()).toMatchObject([
      {
        title: "La línea de teléfono no funciona",
        summary: expect.stringContaining("no puede recibir ni hacer llamadas con él."),
        lockScreenSummary: "Un dispositivo necesita tu atención.",
      },
    ]);
    connect();
    expect(items()).toMatchObject([
      {
        title: "La línea de teléfono vuelve a funcionar",
        lockScreenSummary: "La línea de teléfono vuelve a funcionar.",
      },
    ]);
  });

  test.each(WITHOUT_VOICE)("hear of it in English with %s, also at a start", (_, without) => {
    const { ledger, bridge, watch, connect, titles } = start();
    ledger.database.run(without);
    connect()();
    pass(STAYS_DOWN_MS + 1_000);
    expect(titles()).toEqual(["Phone line down"]);

    // The phone is there again before the next watch looks.
    watch.close();
    connect();
    const next = new PhoneLineWatch(ledger, bridge);
    cleanups.push(() => next.close());
    expect(titles()).toEqual(["Phone line back"]);
  });

  test("notice a phone that keeps its connection open and says nothing", async () => {
    const { isConnected, titles } = await connectOverHttp();
    pass(119_000);
    expect(isConnected()).toBe(true);
    pass(2_000);
    expect(isConnected()).toBe(false);
    pass(STAYS_DOWN_MS + 1_000);
    expect(titles()).toEqual(["Phone line down"]);
  });

  test("count anything the phone sends as a sign of life", async () => {
    const { call, post, isConnected } = await connectOverHttp();
    // Apps from before the ping refuse it, as any command they do not know.
    const refusal = { commandId: "ping", ok: false, error: "Unsupported command type: ping" };
    for (const send of [
      () => post("/v1/phone-line/commands/ack", { ...refusal, timestamp: state().timestamp }),
      () => post("/v1/phone-line/call-state", { ...state(), state: "ringing" }),
      () => call("/v1/phone-line/call-state"),
    ]) {
      await send();
      pass(90_000);
      expect(isConnected()).toBe(true);
    }
  });

  test("hear nothing more of a phone that they removed", async () => {
    const remove = { method: "DELETE", headers: { authorization: "admin" } };
    const early = await connectOverHttp();
    await early.call(`/v1/android/devices/${LINE}`, remove);
    pass(STAYS_DOWN_MS + 1_000);
    expect(early.titles()).toEqual([]);

    const late = await connectOverHttp();
    pass(120_000 + STAYS_DOWN_MS + 1_000);
    expect(late.titles()).toEqual(["Phone line down"]);
    await late.call(`/v1/android/devices/${LINE}`, remove);
    pass(STAYS_DOWN_MS + 1_000);
    expect(late.titles()).toEqual([]);
  });
});
