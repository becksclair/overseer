import { expect, test } from "bun:test";
import { AnalysisScratchpad } from "./analysis-scratchpad.ts";

const camera = {
  label: "Camera",
  summary: "Not active",
  certainty: "confirmed" as const,
  turnId: "turn:a:3",
};
const latency = { label: "Latency", summary: "Possibly network delay" };
const exchange = { question: "Duration?", answer: "One minute." };

test("the companion and tools share immutable pin views; summaries separate evidence and recent Q&A", () => {
  const changes: string[] = [];
  const pad = new AnalysisScratchpad((id) => changes.push(id));
  pad.resetEpoch("a", 7);
  pad.resetEpoch("b", 8);
  pad.recordExchange("a", exchange, []);
  expect(pad.summarize("a").status).toBe("Nothing pinned.");
  expect(pad.takeaway("a")).toBe("Q: Duration? | A: One minute.");
  expect(pad.pin("a", camera)).toMatchObject({
    ok: true,
    pin: { ...camera, findingId: "pin:7:1", pinnedAtMs: expect.any(Number) },
  });
  pad.pin("a", latency);
  expect(pad.pin("b", camera).ok).toBe(false);
  expect(pad.listPins("b")).toEqual([]);
  pad.listPins("a")[0]!.summary = "mutated";
  expect(pad.summarize("a")).toMatchObject({
    confirmed: [camera],
    uncertain: [{ ...latency, certainty: "uncertain" }],
    recentExchanges: [],
  });
  expect(pad.takeaway("a")).toBe(
    "[confirmed turn:a:3] Camera: Not active\n[uncertain] Latency: Possibly network delay",
  );
  expect(pad.discard("a", { findingId: "pin:7:2", discardAll: true }).ok).toBe(false);
  expect(pad.discard("a", { findingId: "pin:7:2" }).ok).toBe(true);
  expect(pad.discard("a", { findingId: "pin:7:2" }).ok).toBe(false);
  expect(pad.summarize("a").uncertain).toEqual([]);
  expect(pad.discard("a", { discardUnpinned: true }).ok).toBe(true);
  expect(pad.takeaway("a")).toBe("[confirmed turn:a:3] Camera: Not active");
  expect(changes).toEqual(["a", "a", "a", "a"]);
  pad.close();
  expect(changes).toHaveLength(5);
});

test("removing a pin never resurrects its source exchange", () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch("a", 1);
  for (const label of ["Blue Lantern", "Red Fox"]) {
    pad.recordExchange("a", { question: label, answer: label + " fact" }, []);
  }
  pad.pin("a", { label: "Blue Lantern", summary: "Blue Lantern fact" });
  expect(pad.takeaway("a")).not.toContain("Red Fox");
  pad.pin("a", { label: "Red Fox", summary: "Red Fox fact" });
  pad.discard("a", { findingId: "pin:1:1" });
  expect(pad.takeaway("a")).not.toContain("Blue Lantern");
  pad.discard("a", { findingId: "pin:1:2" });
  expect(pad.takeaway("a")).toBeUndefined();
  pad.close();
});

test("pin only replaces prior pins atomically; discard all suppresses acknowledgments until a new epoch", () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch("a", 1);
  pad.pin("a", latency);
  pad.recordExchange("a", exchange, []);
  pad.pin("a", { ...camera, discardRest: true });
  expect(pad.takeaway("a")).toBe("[confirmed turn:a:3] Camera: Not active");
  pad.discard("a", { discardAll: true });
  pad.recordExchange("a", exchange, []);
  expect(pad.takeaway("a")).toBeUndefined();
  pad.pin("a", latency);
  expect(pad.takeaway("a")).toBe("[uncertain] Latency: Possibly network delay");
  pad.resetEpoch("a", 2);
  expect(pad.summarize("a")).toMatchObject({
    pinsOnly: false,
    confirmed: [],
    uncertain: [],
    recentExchanges: [],
  });
  pad.recordExchange("a", exchange, []);
  pad.pin("a", camera);
  expect(pad.discard("a", { findingId: "pin:1:1" }).ok).toBe(false);
  pad.clearSession("a");
  expect(pad.takeaway("a")).toBeUndefined();
  expect(pad.pin("a", camera).ok).toBe(false);
  pad.resetEpoch("a", 3);
  pad.pin("a", camera);
  pad.recordExchange("a", exchange, []);
  pad.close();
  pad.resetEpoch("a", 4);
  expect(pad.takeaway("a")).toBeUndefined();
  expect(pad.pin("a", camera).ok).toBe(false);
});

test("scrubs before clipping and protects both old and future observations", () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch("a", 1);
  const input = {
    label: "late-value",
    summary: "<<<token=very-private >>> early-value late-value",
  };
  pad.pin("a", input, ["early-value"]);
  pad.recordExchange("a", { question: "late-value", answer: "early-value" }, ["early-value"]);
  pad.protect("late-value");
  pad.pin("a", input, ["early-value"]);
  for (const output of [pad.listPins("a"), pad.summarize("a"), pad.takeaway("a")]) {
    expect(JSON.stringify(output)).not.toMatch(/late-value|early-value|very-private|<<<|>>>/u);
    expect(JSON.stringify(output)).toContain("[redacted]");
  }
});

test("short pins leave the full remaining budget to longer findings", () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch("a", 1);
  pad.pin("a", { label: "Long", summary: "detail ".repeat(45) + "end" });
  for (let i = 0; i < 4; i++) pad.pin("a", camera);
  expect(pad.takeaway("a")).toContain("end");
});

test("capacity refuses rather than evicts; every pinned finding takes priority over exchanges", () => {
  const pad = new AnalysisScratchpad();
  pad.resetEpoch("a", 1);
  pad.recordExchange("a", exchange, []);
  for (let i = 0; i < 12; i++) {
    expect(
      pad.pin("a", {
        label: `name-${i} ${"word ".repeat(100)}`,
        summary: `fact-${i} ${"long ".repeat(200)}`,
      }).ok,
    ).toBe(true);
  }
  expect(pad.pin("a", latency).ok).toBe(false);
  expect(pad.listPins("a")).toHaveLength(12);
  const text = pad.takeaway("a")!;
  expect(text.length).toBeLessThanOrEqual(1100);
  expect(text).not.toContain("Duration?");
  for (const [i, pin] of pad.listPins("a").entries()) {
    expect(pin.label.length).toBeLessThanOrEqual(80);
    expect(pin.summary.length).toBeLessThanOrEqual(360);
    expect(text).toContain(`fact-${i} `);
  }
});
