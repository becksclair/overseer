import { afterEach, describe, expect, test } from "bun:test";
import { CallPhones } from "./call-phones.ts";
import { Ledger } from "./ledger.ts";
import { enrollPhone } from "./main-conversation-fixture.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { isPaired } from "./phone-pairing.ts";
import { createControlService } from "./service.ts";

const LINE = "line-phone";
const OWN = "own-phone";
const AT = "2026-12-19T18:00:00.000Z";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

type Alert = { code: string; severity: string; summary: string; remediation: string };
const problem = (code: string, summary = "Something is missing"): Alert => ({
  code,
  severity: "error",
  summary,
  remediation: "Repair it.",
});

/** As the installed app writes it. */
const health = (actionableAlerts: Alert[] = [], role = "outbound_companion") => ({
  deviceId: "what-the-app-calls-itself",
  role,
  ready: actionableAlerts.length === 0,
  daemonConnected: true,
  shizukuStatus: "ready",
  nativeAudioStatus: "ready",
  vocalisStatus: "not_configured",
  roleConflict: false,
  actionableAlerts,
  updatedAt: AT,
  autoAnswerReady: false,
  outboundDialReady: actionableAlerts.length === 0,
  selectedAudioPath: "native",
  manualFallbackActive: false,
  manualFallbackReason: null,
});
const alert = (eventType: string, over: object = {}) => ({
  eventType,
  deviceId: "what-the-app-calls-itself",
  role: "outbound_companion",
  callId: "call-1",
  failureReasons: [],
  actionableAlerts: [],
  timestamp: AT,
  ...over,
});

function start({ canWake = true, ledger = new Ledger(":memory:") } = {}) {
  const bridge = new PhoneLineControlBridge({ keepaliveIntervalMs: 0 });
  bridge.configureDevices({
    fullLineDeviceId: LINE,
    outboundCompanionDeviceId: OWN,
    defaultOutboundDeviceRole: "outbound_companion",
  });
  cleanups.push(() => bridge.close());
  for (const phone of [LINE, OWN]) if (!isPaired(ledger, phone)) enrollPhone(ledger, phone);
  const phones = new CallPhones(ledger, bridge, () => canWake);
  const connect = (deviceId: string) => {
    const stream = new AbortController();
    bridge.openCommandStream(deviceId, stream.signal);
    return () => stream.abort();
  };
  const own = () => phones.list().find((one) => one.targetDeviceRole === "outbound_companion")!;
  const inbox = () => ledger.phoneErrands.getInboxSnapshot().items;
  return { bridge, phones, connect, own, inbox, ledger };
}

describe("the phones that place calls", () => {
  test("are told apart by whose they are, and which one is the usual one", () => {
    const { phones } = start();
    expect(phones.list()).toMatchObject([
      { targetDeviceRole: "full_line", isUsual: false },
      { targetDeviceRole: "outbound_companion", isUsual: true },
    ]);
    const [line, own] = phones.list();
    expect(line!.whose).toContain("assistant's phone line");
    expect(own!.whose).toContain("The owner's own phone");
  });

  test("are ready, asleep or not known, and never said to be ready unseen", () => {
    const { phones, connect, own } = start();
    expect(own().readiness).toBe("asleep");
    const leave = connect(OWN);
    expect(own().readiness).toBe("not_known");
    phones.reported(OWN, { ...health(), simCountryIso: "es" });
    expect(own()).toMatchObject({ readiness: "ready", simCountry: "es" });
    expect(own().missing).toBeUndefined();
    leave();
    expect(own().readiness).toBe("asleep");
  });

  test("say what is missing by its cause, and what the owner does about it", () => {
    const { phones, connect, own } = start();
    connect(OWN);
    phones.reported(
      OWN,
      health([
        // It was sent over the connection that this complains about.
        problem("daemon_stale"),
        problem("precise_call_observer_unavailable"),
        problem("shizuku_not_running"),
        problem("native_audio_unavailable"),
        problem("no_viable_audio_path"),
      ]),
    );
    expect(own()).toMatchObject({
      readiness: "not_ready",
      missing: [expect.stringContaining("Open Shizuku on that phone and start it.")],
    });

    phones.reported(OWN, health([problem("brand_new_reason", "The aerial fell off")]));
    expect(own().missing).toEqual(["The aerial fell off"]);
    phones.reported(OWN, health([], "disabled"));
    expect(own().missing).toEqual([expect.stringContaining("switched off on it")]);
  });

  test("name the headset only where the sound of calls comes from it", async () => {
    const samples = await Bun.file(
      new URL("../../../packages/protocol/src/phone-line-health-samples.json", import.meta.url),
    ).json();
    const { phones, connect } = start();
    connect(LINE);
    const missing = (sample: string) => {
      phones.reported(LINE, samples[sample]);
      return phones.missing(LINE);
    };
    expect(missing("line")).toEqual([]);
    expect(missing("line without its headset")).toEqual([
      "The headset for the sound of calls is not connected to it.",
      "The service for the sound of its headset is not running.",
    ]);
    expect(missing("line whose headset has no service")).toEqual([
      "The service for the sound of its headset is not running.",
    ]);
    expect(missing("line without Shizuku")).toEqual([
      expect.stringContaining("Open Shizuku on that phone and start it."),
    ]);
  });

  test("are taken for landed once nobody hears from them in airplane mode", () => {
    const { phones, connect, own } = start();
    const leave = connect(OWN);
    phones.reported(OWN, health([problem("airplane_mode")]));
    expect(own()).toMatchObject({ readiness: "not_ready", missing: ["It is in airplane mode."] });
    leave();
    expect(own().readiness).toBe("asleep");
    phones.reported(OWN, health([problem("no_sim")]));
    expect(own().readiness).toBe("not_ready");
  });

  test("that no push can wake need Overseer opened on them", () => {
    const { own, connect } = start({ canWake: false });
    expect(own()).toMatchObject({
      readiness: "not_ready",
      missing: [expect.stringContaining("Open Overseer on that phone.")],
    });
    connect(OWN);
    expect(own().missing).toBeUndefined();
  });

  test("keep what they said over a restart, until the owner removes them", () => {
    const { phones, ledger } = start();
    phones.reported(OWN, health([problem("shizuku_not_running")]));
    const after = start({ ledger });
    expect(after.own().readiness).toBe("not_ready");
    after.phones.forget(OWN);
    expect(after.own().readiness).toBe("asleep");
  });
});

describe("what goes wrong on a phone", () => {
  test("reaches the owner once for each call", () => {
    const { phones, inbox } = start();
    const lost: unknown[] = [];
    phones.onCallNews((news) => lost.push(news));

    phones.alerted(OWN, alert("companion_native_audio_attach_failed"));
    phones.alerted(OWN, alert("companion_native_audio_attach_failed"));
    expect(inbox().map(({ summary }) => summary)).toEqual([
      expect.stringContaining("they heard nothing"),
    ]);
    phones.alerted(OWN, alert("duplex_manual_fallback", { callId: "call-2" }));
    expect(inbox()).toHaveLength(2);
    expect(lost).toEqual([
      { deviceId: OWN, callId: "call-1", soundLost: "from_the_start" },
      { deviceId: OWN, callId: "call-1", soundLost: "from_the_start" },
      { deviceId: OWN, callId: "call-2", soundLost: "on_the_way" },
    ]);
  });

  test("reaches them however long the name of the call is", () => {
    const { phones, inbox } = start();
    for (const end of ["1", "2"])
      phones.alerted(
        "p".repeat(36),
        alert("companion_native_audio_attach_failed", { callId: "c".repeat(127) + end }),
      );
    expect(inbox()).toHaveLength(2);
  });

  test("says why a call that came in was not taken", () => {
    const { phones, inbox } = start();
    phones.alerted(
      LINE,
      alert("auto_answer_skipped_not_ready", {
        role: "full_line",
        actionableAlerts: [problem("shizuku_not_running")],
      }),
    );
    expect(inbox()[0]!.summary).toContain("could not take the call. Shizuku is not running");
  });

  test("is not told twice if the call was refused before it went out", () => {
    const { phones, inbox } = start();
    phones.alerted(OWN, alert("companion_dial_blocked_not_ready", { callId: null }));
    expect(inbox()).toEqual([]);
  });
});

test("a phone reports over HTTP, for itself only", async () => {
  const ledger = new Ledger(":memory:");
  enrollPhone(ledger, OWN);
  const bridge = new PhoneLineControlBridge({ keepaliveIntervalMs: 0 });
  bridge.configureDevices({ outboundCompanionDeviceId: OWN });
  const service = createControlService({
    ledger,
    phoneLineControl: bridge,
    authenticate: (request) => {
      const deviceId = request.headers.get("authorization") ?? "";
      return deviceId === "admin" || { kind: "device", deviceId };
    },
  });
  cleanups.push(async () => (await service.close(), bridge.close(), ledger.close()));
  const post = async (path: string, body: object, authorization = OWN) => {
    const response = await fetch(`http://127.0.0.1:${service.port}/v1/phone-line/${path}`, {
      method: "POST",
      headers: { authorization },
      body: JSON.stringify(body),
    });
    return response.status;
  };

  expect(await post("device-health", health([problem("shizuku_not_running")]))).toBe(200);
  expect(service.callPhones!.list()[0]!.missing).toContainEqual(
    expect.stringContaining("Shizuku is not running"),
  );
  expect(await post("alerts", alert("duplex_manual_fallback"))).toBe(200);
  expect(ledger.phoneErrands.getInboxSnapshot().items).toHaveLength(1);

  const measures = { turnLatencyMs: [], bargeInLatencyMs: [], duplexFallbackTriggered: false };
  const news: unknown[] = [];
  service.callPhones!.onCallNews((one) => news.push(one));
  expect(await post("call-metrics", { ...measures, activeToFirstGreetingMs: 640 })).toBe(200);
  expect(news).toEqual([{ deviceId: OWN, firstSoundMs: 640 }]);

  expect(await post("device-health", { ...health(), location: "somewhere" })).toBe(400);
  expect(await post("device-health", health(), "a-stranger")).toBe(403);
  expect(await post("alerts", alert("duplex_manual_fallback"), "admin")).toBe(403);
});
