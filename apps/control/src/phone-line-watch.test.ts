import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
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
  const watch = new PhoneLineWatch(ledger.database, bridge, ledger.phoneErrands);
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

  test("hear that it is back also after a restart and after removing the message", () => {
    const before = start();
    before.connect()();
    pass(STAYS_DOWN_MS + 1_000);
    expect(before.titles()).toEqual(["Phone line down"]);
    before.watch.close();

    const after = start(before.ledger);
    after.connect()();
    expect(after.titles()).toEqual(["Phone line back"]);

    pass(STAYS_DOWN_MS + 1_000);
    after.ledger.phoneErrands.removeInboxItem(after.items()[0]!.itemId);
    after.connect();
    expect(after.titles()).toEqual(["Phone line back"]);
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

  test("notice a phone that keeps its connection open and says nothing", async () => {
    const ledger = new Ledger(":memory:");
    const bridge = new PhoneLineControlBridge({ authorizedDeviceId: LINE });
    const service = createControlService({
      ledger,
      phoneLineControl: bridge,
      authenticate: () => ({ kind: "device", deviceId: LINE }),
    });
    cleanups.push(async () => (await service.close(), bridge.close(), ledger.close()));
    const phone = await fetch(`http://127.0.0.1:${service.port}/v1/phone-line/commands/stream`);
    cleanups.push(() => phone.body?.cancel().catch(() => {}));
    bridge.recordCallState(state(), LINE);
    const connected = async () => {
      const response = await fetch(`http://127.0.0.1:${service.port}/v1/phone-line/call-state`);
      return ((await response.json()) as { connected: boolean }).connected;
    };

    pass(39_000);
    expect(await connected()).toBe(true);
    pass(2_000);
    expect(await connected()).toBe(false);

    pass(STAYS_DOWN_MS + 1_000);
    expect(ledger.phoneErrands.getInboxSnapshot().items).toMatchObject([
      { title: "Phone line down" },
    ]);
  });
});
