import { expect, test, spyOn } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { RestaurantRehearsal } from "./restaurant-rehearsal.ts";
import type { OutboundErrandOrchestrator } from "./outbound-errand.ts";

ownClock();

const owner = "+34960000001";
const destination = "+34960000002";
const request = { sessionId: "origin", expectedRevision: 1, destination };

function fixture() {
  const bridge = new PhoneLineControlBridge({
    fullLineDeviceId: "in",
    outboundCompanionDeviceId: "out",
  });
  let sequence = 0;
  function report(device: string, callId: string | null, callerNumber: string | null) {
    const incoming = device === "in";
    bridge.recordCallState(
      {
        callId,
        callerNumber,
        sequence: ++sequence,
        timestamp: new Date().toISOString(),
        direction: callId ? (incoming ? "inbound" : "outbound") : null,
        state: callId ? (incoming ? "ringing" : "dialing") : "idle",
        hasDialerRole: incoming,
        usbHeadsetConnected: false,
        nativeAudio: { mode: "shizuku", available: true, active: false },
      },
      device,
    );
  }
  for (const id of ["in", "out"]) {
    bridge.openCommandStream(id);
    report(id, null, null);
  }
  const settings = { revision: 1, ownerPhoneNumbers: [owner], ownerNumberTestBypass: false };
  const rehearsal = new RestaurantRehearsal();
  const start = (status = "dialing", ack?: Promise<void>, callId = "b") =>
    rehearsal.start(request, bridge, () => settings, {
      async executeOutboundErrand(
        _session: unknown,
        _args: unknown,
        _signal: unknown,
        options: { rehearsal: { onDispatch(): void } },
      ) {
        options.rehearsal.onDispatch();
        await ack;
        return { status, errandId: "errand", callId };
      },
    } as unknown as OutboundErrandOrchestrator);
  return {
    start,
    report,
    settings,
    rehearsal,
    close() {
      rehearsal.close();
      bridge.close();
    },
  };
}

test("media can precede both reports and only one concurrent claim wins", async () => {
  const f = fixture();
  try {
    await f.start();
    const claims = [f.rehearsal.claim("in", "a", owner), f.rehearsal.claim("in", "a", owner)];
    f.report("in", "telephony-1", null);
    f.report("out", "b", destination);
    f.report("in", "a", owner);
    expect(await Promise.all(claims)).toEqual([true, false]);
  } finally {
    f.close();
  }
});

test("expiry, changed settings, failed dialing and interrupted calls leave verification intact", async () => {
  for (const scenario of [
    "timeout",
    "revision",
    "dial failed",
    "ended",
    "other destination",
    "other caller",
    "different call",
  ]) {
    const f = fixture();
    const clock = spyOn(performance, "now").mockReturnValue(100);
    try {
      if (scenario === "dial failed") await expect(f.start("aborted")).rejects.toThrow();
      else await f.start();
      f.report("out", "b", scenario === "other destination" ? "+34960000003" : destination);
      f.report("in", "a", scenario === "other caller" ? "+34960000004" : owner);
      if (scenario === "timeout") clock.mockReturnValue(90_100);
      if (scenario === "revision") f.settings.revision++;
      if (scenario === "ended") f.report("out", null, null);
      if (scenario === "different call") f.report("in", "c", owner);
      expect(await f.rehearsal.claim("in", "a", owner)).toBe(false);
      expect(await f.rehearsal.claim("in", "c", owner)).toBe(false);
    } finally {
      clock.mockRestore();
      f.close();
    }
  }
});

test("media waits for a successful dial ack with the reported companion ID", async () => {
  for (const result of ["aborted", "different", "matching"]) {
    const f = fixture();
    try {
      const ack = Promise.withResolvers<void>();
      const start = f.start(
        result === "aborted" ? "aborted" : "dialing",
        ack.promise,
        result === "different" ? "other" : "b",
      );
      f.report("out", "b", destination);
      f.report("in", "a", owner);
      const claim = f.rehearsal.claim("in", "a", owner);
      await Bun.sleep(1);
      ack.resolve();
      if (result !== "matching") await expect(start).rejects.toThrow();
      else await start;
      expect(await claim).toBe(result === "matching");
    } finally {
      f.close();
    }
  }
});

test("an incomplete native ring waits for the same call to identify itself", async () => {
  for (const id of ["a", "other"]) {
    const f = fixture();
    try {
      await f.start();
      f.report("out", "b", destination);
      f.report("in", "a", null);
      f.report("in", id, owner);
      expect(await f.rehearsal.claim("out", id, null)).toBe(false);
      expect(await f.rehearsal.claim("in", id, destination)).toBe(false);
      expect(await f.rehearsal.claim("in", id, null)).toBe(id === "a");
    } finally {
      f.close();
    }
  }
});

test("a successful ack after cancellation warns that the phone may already be dialing", async () => {
  const f = fixture();
  try {
    const ack = Promise.withResolvers<void>();
    const start = f.start("dialing", ack.promise);
    f.report("out", "b", destination);
    f.report("out", null, null);
    ack.resolve();
    await expect(start).rejects.toThrow("Do not redial");
  } finally {
    f.close();
  }
});
