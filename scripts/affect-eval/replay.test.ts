import { describe, expect, test } from "bun:test";
import {
  createFakeAffectJudge,
  makeAcousticSample,
  makeVisualSample,
  type AffectTriggerSnapshot,
  type CameraFrame,
  type DialogueTurn,
  type VisualSample,
} from "../../packages/camera-affect/src/index.ts";
import {
  createFakeTemporalProcessor,
  mergeReplayTimeline,
  replayAffectSequence,
  type ReplaySequence,
  type ReplayTimelineEntry,
  type TemporalProcessor,
} from "./replay.ts";

function snapshot(atMs: number): AffectTriggerSnapshot {
  return {
    atMs,
    reason: "sustained_delta",
    persistenceMs: 4_000,
    baselineReady: true,
    baselineSampleCount: 40,
    deltas: {
      smileDelta: 0,
      frownDelta: 0.2,
      browFurrowDelta: 0.2,
      browInnerUpDelta: 0.1,
      squintDelta: 0,
      jawOpenDelta: 0,
      eyeClosureDelta: 0.1,
      headPitchDroopDeg: 4,
      gazeAwayRatio: 0,
    },
    fatigue: {
      perclos30s: 0.1,
      slowBlinkCount30s: 0,
      meanBlinkDurationMs: 180,
      yawnCount60s: 0,
      headDroopSustainedMs: 0,
    },
    microExpressions: [],
    contradictions: [],
    hypotheses: [{ state: "tired", score: 0.8, evidence: ["eyes look heavy"] }],
    uncertainty: 0.2,
    acousticSummary: {
      speechMaskedRatio: 0,
      longPauseMs: 0,
      pitchFlatness: 0.2,
      sniffleSobBurstCount: 0,
    },
    recentDialogue: [],
    acuteDistressStage1: false,
    observableCues: ["eyes look heavy"],
  };
}

function sequence(overrides: Partial<ReplaySequence> = {}): ReplaySequence {
  return {
    id: "seq-1",
    durationMs: 5_000,
    windows: [
      {
        category: "gradual_fatigue",
        fromMs: 0,
        toMs: 5_000,
        perceivedState: "tired",
        allowedActions: ["attune", "soft_inquire"],
      },
    ],
    ...overrides,
  };
}

function frame(id: string, atMs: number): CameraFrame {
  return {
    id,
    atMs,
    mime: "image/jpeg",
    bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    width: 640,
    height: 360,
  };
}

function timelineEntry(atMs: number, visualOverride?: Partial<VisualSample>): ReplayTimelineEntry {
  const visual = makeVisualSample({ atMs, ...visualOverride });
  const acoustic = makeAcousticSample({ atMs, speechActive: false });
  return { atMs, visual, acoustic };
}

describe("simulated-clock affect replay", () => {
  test("only shows samples and frames at or before t, and makes actions effective at t + latency", async () => {
    const seenVisual: number[] = [];
    const seenAcoustic: number[] = [];
    const seenDialogue: number[] = [];
    const tickTimes: number[] = [];

    const processor: TemporalProcessor = {
      pushVisual(sample) {
        seenVisual.push(sample.atMs);
      },
      pushAcoustic(sample) {
        seenAcoustic.push(sample.atMs);
      },
      pushDialogue(turn) {
        seenDialogue.push(turn.atMs);
      },
      tick(atMs) {
        tickTimes.push(atMs);
        return atMs === 1_000 ? snapshot(atMs) : undefined;
      },
    };

    const frameLoadTimes: number[] = [];
    const judge = createFakeAffectJudge({
      mode: "decisions-image",
      latencyMs: 350,
      decide: () => ({
        perceivedState: "tired",
        socialAction: "attune",
        effectiveAction: "attune",
      }),
    });
    const dialogue: DialogueTurn[] = [
      { role: "user", text: "later", atMs: 1_500 },
      { role: "user", text: "earlier", atMs: 500 },
    ];

    const trace = await replayAffectSequence({
      sequence: sequence({ dialogue }),
      timeline: [timelineEntry(0), timelineEntry(1_000), timelineEntry(2_000)],
      processor,
      judge,
      frameLoader: (atMs) => {
        frameLoadTimes.push(atMs);
        return [frame("f-0", 0), frame("f-1000", 1_000)];
      },
    });

    expect(tickTimes).toEqual([0, 500, 1_000, 1_500, 2_000]);
    expect(seenVisual).toEqual([0, 1_000, 2_000]);
    expect(seenAcoustic).toEqual([0, 1_000, 2_000]);
    expect(seenDialogue).toEqual([500, 1_500]);
    expect(frameLoadTimes).toEqual([1_000]);
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0]!.frames?.map((entry) => entry.id)).toEqual(["f-0", "f-1000"]);
    expect(trace.framesOffered).toBe(2);
    expect(trace.triggers).toHaveLength(1);
    expect(trace.triggers[0]!.atMs).toBe(1_000);
    expect(trace.decisions).toHaveLength(1);
    expect(trace.decisions[0]!.triggerAtMs).toBe(1_000);
    expect(trace.decisions[0]!.latencyMs).toBe(350);
    expect(trace.decisions[0]!.effectiveAtMs).toBe(1_350);
    expect(trace.effectiveActions).toHaveLength(1);
    expect(trace.effectiveActions[0]).toMatchObject({
      triggerAtMs: 1_000,
      effectiveAtMs: 1_350,
      action: "attune",
      perceivedState: "tired",
      latencyMs: 350,
    });
    expect(trace.usage.costUsd).toBeCloseTo(0.00004);
    expect(trace.samplesOffered).toEqual({ visual: 3, acoustic: 3, dialogue: 2 });
  });

  test("rejects a frame loader returning a future frame at the decision tick", async () => {
    const processor: TemporalProcessor = {
      pushVisual() {},
      pushAcoustic() {},
      pushDialogue() {},
      tick: (atMs) => (atMs === 1_000 ? snapshot(atMs) : undefined),
    };
    await expect(
      replayAffectSequence({
        sequence: sequence(),
        timeline: [timelineEntry(0), timelineEntry(1_000)],
        processor,
        judge: createFakeAffectJudge({ mode: "decisions-image" }),
        frameLoader: () => frame("future", 1_001),
      }),
    ).rejects.toThrow("Replay honesty violation");
  });

  test("decisions-text and local-only never load or pass frames", async () => {
    for (const mode of ["local-only", "decisions-text"] as const) {
      let called = 0;
      const processor: TemporalProcessor = {
        pushVisual() {},
        pushAcoustic() {},
        pushDialogue() {},
        tick: (atMs) => (atMs === 0 ? snapshot(atMs) : undefined),
      };
      const judge = createFakeAffectJudge({ mode });
      await replayAffectSequence({
        sequence: sequence(),
        timeline: [timelineEntry(0)],
        processor,
        judge,
        frameLoader: () => {
          called += 1;
          return frame("f", 0);
        },
      });
      expect(called).toBe(0);
      expect(judge.calls[0]!.frames).toBeUndefined();
      expect(judge.calls[0]!.snapshot.atMs).toBe(0);
    }
  });

  test("decisions-image passes at most the two newest frames at or before t", async () => {
    const processor: TemporalProcessor = {
      pushVisual() {},
      pushAcoustic() {},
      pushDialogue() {},
      tick: (atMs) => (atMs === 2_000 ? snapshot(atMs) : undefined),
    };
    const judge = createFakeAffectJudge({ mode: "decisions-image" });
    const trace = await replayAffectSequence({
      sequence: sequence(),
      timeline: [timelineEntry(2_000)],
      processor,
      judge,
      frameLoader: () => [frame("f-old", 0), frame("f-mid", 1_000), frame("f-new", 2_000)],
    });
    expect(judge.calls[0]!.frames?.map((entry) => entry.id)).toEqual(["f-mid", "f-new"]);
    expect(trace.framesOffered).toBe(2);
  });

  test("rejects out-of-order timelines and timestamps that disagree with the entry", async () => {
    const processor = createFakeTemporalProcessor();
    await expect(
      replayAffectSequence({
        sequence: sequence(),
        timeline: [timelineEntry(1_000), timelineEntry(0)],
        processor,
        judge: createFakeAffectJudge(),
      }),
    ).rejects.toThrow("time order");

    const badEntry: ReplayTimelineEntry = {
      atMs: 1_000,
      visual: makeVisualSample({ atMs: 900 }),
    };
    await expect(
      replayAffectSequence({
        sequence: sequence(),
        timeline: [badEntry],
        processor: createFakeTemporalProcessor(),
        judge: createFakeAffectJudge(),
      }),
    ).rejects.toThrow("does not match timeline entry");
  });

  test("merges visual and acoustic streams in time order and fake processor respects owner gate", async () => {
    const visuals = [
      makeVisualSample({ atMs: 1_000 }),
      makeVisualSample({ atMs: 0, ownerGate: { status: "non_owner", faceCount: 1 } }),
    ];
    const acoustics = [makeAcousticSample({ atMs: 500 })];
    const merged = mergeReplayTimeline(visuals, acoustics);
    expect(merged.map((entry) => entry.atMs)).toEqual([0, 500, 1_000]);

    const processor = createFakeTemporalProcessor({ triggerIntervalMs: 1_000 });
    processor.pushVisual(visuals[1]!);
    expect(processor.tick(0)).toBeUndefined();
    processor.pushVisual(visuals[0]!);
    const fired = processor.tick(1_000);
    expect(fired?.atMs).toBe(1_000);
    expect(processor.tick(1_500)).toBeUndefined();
  });

  test("records a failed judge result without emitting an effective action", async () => {
    const processor: TemporalProcessor = {
      pushVisual() {},
      pushAcoustic() {},
      pushDialogue() {},
      tick: (atMs) => (atMs === 0 ? snapshot(atMs) : undefined),
    };
    const failingJudge = {
      mode: "decisions-text" as const,
      async judge() {
        return { ok: false as const, reason: "timeout" as const, message: "late", latencyMs: 750 };
      },
    };
    const trace = await replayAffectSequence({
      sequence: sequence(),
      timeline: [timelineEntry(0)],
      processor,
      judge: failingJudge,
    });
    expect(trace.decisions).toHaveLength(1);
    expect(trace.decisions[0]!.result.ok).toBe(false);
    expect(trace.decisions[0]!.latencyMs).toBe(750);
    expect(trace.effectiveActions).toEqual([]);
    expect(trace.usage.costUsd).toBe(0);
  });
});
