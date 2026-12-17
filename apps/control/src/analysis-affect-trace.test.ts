import { expect, test } from "bun:test";
import { AffectTraceRing, type AffectTraceInput } from "./analysis-affect-trace.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";

const base = (overrides: Partial<AffectTraceInput> = {}): AffectTraceInput => ({
  triggerReason: "frame_tick",
  baselineReady: true,
  baselineSamples: 30,
  smoothedDeltas: { fatigue: 0.12 },
  fatigue: { perclos30s: 0.18, blinkCount: 4, blinksPerMin: 15, yawnCount: 0 },
  contradictions: ["low_blink_rate"],
  perceivedState: { focused: 0.7, tired: 0.3 },
  topState: "focused",
  socialAction: "none",
  effectiveAction: "observe",
  suppressedReason: null,
  cueText: "Stay with the page.",
  ownerGateStatus: "open",
  cooldownRemainingMs: 0,
  analysisSuppressed: false,
  ...overrides,
});

test("the ring keeps the newest 40 entries in FIFO order with monotonic sequence numbers", () => {
  let now = 10_000;
  const ring = new AffectTraceRing({ now: () => now });
  for (let index = 0; index < 45; index++) {
    now = 10_000 + index * 250;
    const recorded = ring.record("session-a", base({ triggerReason: `tick-${index}` }));
    expect(recorded.seq).toBe(index + 1);
    expect(recorded.timestampMs).toBe(now);
    expect(recorded.at).toBe(new Date(now).toISOString());
  }

  expect(ring.size("session-a")).toBe(40);
  const all = ring.query("session-a", { limit: 40 });
  expect(all).toMatchObject({
    sessionId: "session-a",
    totalRecorded: 45,
    retained: 40,
    evicted: 5,
  });
  expect(all.entries.map((entry) => entry.seq)).toEqual(
    Array.from({ length: 40 }, (_, index) => index + 6),
  );

  const newestByDefault = ring.query("session-a");
  expect(newestByDefault.entries).toHaveLength(20);
  expect(newestByDefault.entries.map((entry) => entry.seq)).toEqual(
    Array.from({ length: 20 }, (_, index) => index + 26),
  );
  expect(newestByDefault.entries.at(-1)?.triggerReason).toBe("tick-44");
});

test("query filters by sinceSeconds and clamps limit, newest entries in chronological order", () => {
  let now = 80_000;
  const ring = new AffectTraceRing({ now: () => now });
  ring.record("session-a", base({ triggerReason: "old" }));
  now = 105_000;
  ring.record("session-a", base({ triggerReason: "recent-1" }));
  now = 109_000;
  ring.record("session-a", base({ triggerReason: "recent-2" }));
  now = 110_000;

  const recent = ring.query("session-a", { sinceSeconds: 10, limit: 5 });
  expect(recent.entries.map((entry) => entry.triggerReason)).toEqual(["recent-1", "recent-2"]);

  const limited = ring.query("session-a", { limit: 1 });
  expect(limited.entries.map((entry) => entry.triggerReason)).toEqual(["recent-2"]);

  const clamped = ring.query("session-a", { limit: 500 });
  expect(clamped.entries).toHaveLength(3);

  const missing = ring.query("missing", { sinceSeconds: 30 });
  expect(missing).toEqual({
    sessionId: "missing",
    totalRecorded: 0,
    retained: 0,
    evicted: 0,
    entries: [],
  });
});

test("maxSessions drops the oldest session without touching newer ones", () => {
  const ring = new AffectTraceRing({ maxSessions: 2, maxEntriesPerSession: 2 });
  ring.record("one", base());
  ring.record("two", base());
  expect(ring.size("one")).toBe(1);
  expect(ring.size("two")).toBe(1);
  ring.record("three", base());
  expect(ring.size("one")).toBe(0);
  expect(ring.size("two")).toBe(1);
  expect(ring.size("three")).toBe(1);
  expect(ring.query("one").totalRecorded).toBe(0);
});

test("clearSession immediately wipes a session and clearAll wipes every session", () => {
  const ring = new AffectTraceRing();
  ring.record("camera-stop", base());
  ring.record("camera-stop", base());
  expect(ring.size("camera-stop")).toBe(2);
  ring.clearSession("camera-stop");
  expect(ring.size("camera-stop")).toBe(0);
  expect(ring.query("camera-stop")).toEqual({
    sessionId: "camera-stop",
    totalRecorded: 0,
    retained: 0,
    evicted: 0,
    entries: [],
  });

  ring.record("a", base());
  ring.record("b", base());
  ring.clearAll();
  expect(ring.size("a")).toBe(0);
  expect(ring.size("b")).toBe(0);
});

test("entries are sanitized on the way into RAM and never hold data URIs, base64, or credentials", () => {
  const ring = new AffectTraceRing();
  const image = `data:image/png;base64,${"A".repeat(4096)}`;
  const recorded = ring.record("session-a", {
    ...base(),
    triggerReason: "Authorization: Bearer abcdefghijklmnop123456",
    cueText: image,
    contradictions: ["sk-12345678901234567890", `data:audio/wav;base64,${"B".repeat(2048)}`],
    fatigue: {
      perclos30s: 0.22,
      password: "hunter2",
      image,
    },
  });
  const stored = ring.query("session-a").entries[0]!;
  const serialized = JSON.stringify(stored);

  expect(recorded.fatigue?.perclos30s).toBe(0.22);
  expect(stored.smoothedDeltas).toEqual({ fatigue: 0.12 });
  expect(stored.perceivedState).toEqual({ focused: 0.7, tired: 0.3 });
  expect(serialized).not.toContain("data:image/png;base64");
  expect(serialized).not.toContain("data:audio/wav;base64");
  expect(serialized).not.toContain("A".repeat(2048));
  expect(serialized).not.toContain("B".repeat(2048));
  expect(serialized).not.toContain("abcdefghijklmnop123456");
  expect(serialized).not.toContain("sk-12345678901234567890");
  expect(serialized).not.toContain("hunter2");
  expect(serialized).toContain("Authorization: [redacted]");
  expect(serialized).toContain("[omitted data");
  expect(stored.fatigue?.password).toBe("[redacted]");
});

test("the ring records and clears without emitting any diagnostic sink event", () => {
  const events: string[] = [];
  const protectedTexts: string[] = [];
  const remove = addDiagnosticSink({
    record: (type) => events.push(type),
    protect: (text) => protectedTexts.push(text),
  });
  try {
    const ring = new AffectTraceRing();
    ring.record("session-a", base({ cueText: "secret cue", triggerReason: "tick" }));
    ring.query("session-a", { sinceSeconds: 10, limit: 5 });
    ring.clearSession("session-a");
    ring.record("session-b", base());
    ring.clearAll();
    expect(events).toEqual([]);
    expect(protectedTexts).toEqual([]);
  } finally {
    remove();
  }
});
