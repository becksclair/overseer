import { describe, expect, test } from "bun:test";
import type {
  AcousticSample,
  AffectDiagnosticEvent,
  VisualSample,
} from "../../../packages/camera-affect/src/index.ts";
import { createOwnerFaceGate, type FaceEmbedder } from "./camera-affect-owner-gate.ts";
import { createLocalAffectPipeline } from "./camera-affect-pipeline.ts";
import {
  createVisualAffectExtractor,
  type FaceLandmark,
  type FaceLandmarkerBackend,
  type LandmarkerFrame,
  type VisualFrameInput,
} from "./camera-affect-visual.ts";

function neutralLandmarks(): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const set = (index: number, x: number, y: number) => {
    landmarks[index] = { x, y };
  };
  set(10, 0.42, 0.25);
  set(152, 0.58, 0.75);
  set(33, 0.45, 0.42);
  set(133, 0.49, 0.42);
  set(362, 0.51, 0.42);
  set(263, 0.55, 0.42);
  set(468, 0.47, 0.42);
  set(473, 0.53, 0.42);
  set(1, 0.5, 0.52);
  set(61, 0.46, 0.62);
  set(291, 0.54, 0.62);
  set(13, 0.5, 0.61);
  set(14, 0.5, 0.615);
  return landmarks;
}

function multiplyMatrices(a: number[][], b: number[][]): number[][] {
  return a.map((row) =>
    row.map((_, col) => row.reduce((sum, value, k) => sum + value * (b[k]?.[col] ?? 0), 0)),
  );
}

function poseMatrix(pitchDeg: number, yawDeg: number, rollDeg: number): number[] {
  const pitch = (pitchDeg * Math.PI) / 180;
  const yaw = (-yawDeg * Math.PI) / 180;
  const roll = (rollDeg * Math.PI) / 180;
  const rx = [
    [1, 0, 0],
    [0, Math.cos(pitch), -Math.sin(pitch)],
    [0, Math.sin(pitch), Math.cos(pitch)],
  ];
  const ry = [
    [Math.cos(yaw), 0, Math.sin(yaw)],
    [0, 1, 0],
    [-Math.sin(yaw), 0, Math.cos(yaw)],
  ];
  const rz = [
    [Math.cos(roll), -Math.sin(roll), 0],
    [Math.sin(roll), Math.cos(roll), 0],
    [0, 0, 1],
  ];
  const rotation = multiplyMatrices(multiplyMatrices(rz, ry), rx);
  const data = Array.from({ length: 16 }, () => 0);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) data[col * 4 + row] = rotation[row]![col]!;
  }
  data[15] = 1;
  return data;
}

function rgbaFrame(): Uint8ClampedArray {
  const data = new Uint8ClampedArray(64 * 64 * 4);
  for (let index = 0; index < 64 * 64; index += 1) {
    data[index * 4] = 100;
    data[index * 4 + 1] = 120;
    data[index * 4 + 2] = 140;
    data[index * 4 + 3] = 255;
  }
  return data;
}

function staticBackend(overrides?: Partial<LandmarkerFrame>): FaceLandmarkerBackend {
  const frame: LandmarkerFrame = {
    faceLandmarks: [neutralLandmarks()],
    faceBlendshapes: [{ categories: [{ categoryName: "jawOpen", score: 0.5 }] }],
    facialTransformationMatrixes: [poseMatrix(12, 0, 0)],
    ...overrides,
  };
  return { detectForVideo: () => frame };
}

function staticFrameProvider(atMs: number): VisualFrameInput {
  return { source: {}, width: 64, height: 64, rgba: rgbaFrame(), atMs };
}

function makeClock(start = 1_000) {
  let clock = start;
  let visualTick: (() => void) | undefined;
  let acousticTick: (() => void) | undefined;
  let visualPeriod = 0;
  let acousticPeriod = 0;
  let visualCancelled = 0;
  let acousticCancelled = 0;
  return {
    now: () => clock,
    advance(ms: number) {
      clock += ms;
    },
    visualEvery: (periodMs: number, tick: () => void) => {
      visualPeriod = periodMs;
      visualTick = tick;
      return () => {
        visualCancelled += 1;
      };
    },
    acousticEvery: (periodMs: number, tick: () => void) => {
      acousticPeriod = periodMs;
      acousticTick = tick;
      return () => {
        acousticCancelled += 1;
      };
    },
    runVisual() {
      visualTick?.();
    },
    runAcoustic() {
      acousticTick?.();
    },
    visualPeriod: () => visualPeriod,
    acousticPeriod: () => acousticPeriod,
    visualCancelled: () => visualCancelled,
    acousticCancelled: () => acousticCancelled,
  };
}

describe("createLocalAffectPipeline", () => {
  test("requires a video or frameProvider", () => {
    const extractor = createVisualAffectExtractor({ backend: staticBackend() });
    const pipeline = createLocalAffectPipeline({ extractor });
    expect(() => pipeline.start()).toThrow("requires a video or frameProvider");
    expect(pipeline.running).toBe(false);
  });

  test("emits 15 fps visual samples when the owner gate is disabled", () => {
    const clock = makeClock();
    const extractor = createVisualAffectExtractor({ backend: staticBackend() });
    const samples: VisualSample[] = [];
    const diagnostics: AffectDiagnosticEvent[] = [];
    const frameProvider = staticFrameProvider;
    const pipeline = createLocalAffectPipeline({
      extractor,
      frameProvider,
      now: clock.now,
      every: clock.visualEvery,
      onVisualSample: (sample) => samples.push(sample),
      onDiagnostic: (event) => diagnostics.push(event),
    });
    pipeline.start();
    expect(pipeline.running).toBe(true);
    expect(clock.visualPeriod()).toBeCloseTo(1_000 / 15, 6);

    clock.runVisual();
    clock.advance(66);
    clock.runVisual();
    expect(samples).toHaveLength(2);
    expect(samples[0]!.atMs).toBe(0);
    expect(samples[1]!.atMs).toBe(66);
    expect(samples[0]!.ownerGate).toEqual({ status: "disabled", faceCount: 1 });
    expect(samples[0]!.facePresent).toBe(true);
    expect(samples[0]!.blendshapes?.jawOpen).toBe(0.5);
    expect(samples[0]!.headPose?.pitchDeg).toBeCloseTo(12, 1e-3);
    expect(samples[0]!.gaze).toBeDefined();
    expect(samples[0]!.handFace).toBeDefined();
    expect(samples[0]!.eyeOpenness).toBeDefined();

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toEqual({
      kind: "affect.gate",
      atMs: 0,
      ownerGateStatus: "disabled",
    });
    expect(pipeline.stats()).toEqual({
      visualSamples: 2,
      acousticSamples: 0,
      gateEvents: 1,
      errors: 0,
    });

    pipeline.stop();
    pipeline.stop();
    expect(pipeline.running).toBe(false);
    expect(clock.visualCancelled()).toBe(1);
    clock.runVisual();
    expect(samples).toHaveLength(2);
  });

  test("matches the owner face and strips features after a stranger verification", () => {
    const clock = makeClock();
    const vectors: readonly (readonly number[])[] = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    let calls = 0;
    const embedder: FaceEmbedder = {
      embed() {
        const vector = vectors[calls % vectors.length]!;
        calls += 1;
        return vector;
      },
    };
    const gate = createOwnerFaceGate({
      embedder,
      embedding: {
        version: 1,
        model: "test",
        dims: 3,
        vector: [1, 0, 0],
        enrolledAt: "2026-01-01T00:00:00.000Z",
      },
      reverifyIntervalMs: 500,
    });
    const extractor = createVisualAffectExtractor({ backend: staticBackend() });
    const samples: VisualSample[] = [];
    const diagnostics: AffectDiagnosticEvent[] = [];
    const pipeline = createLocalAffectPipeline({
      extractor,
      ownerGate: gate,
      frameProvider: (atMs) => ({
        source: {},
        width: 64,
        height: 64,
        rgba: rgbaFrame(),
        atMs,
      }),
      now: clock.now,
      every: clock.visualEvery,
      onVisualSample: (sample) => samples.push(sample),
      onDiagnostic: (event) => diagnostics.push(event),
    });
    pipeline.start();
    clock.runVisual();
    expect(calls).toBe(1);
    expect(samples[0]!.ownerGate.status).toBe("matched");
    expect(samples[0]!.ownerGate.ownerFaceIndex).toBe(0);
    expect(samples[0]!.facePresent).toBe(true);
    expect(samples[0]!.blendshapes?.jawOpen).toBe(0.5);

    // Between verifications the gate tracks by IoU without calling the embedder.
    clock.advance(66);
    clock.runVisual();
    expect(calls).toBe(1);
    expect(samples[1]!.ownerGate.status).toBe("matched");
    expect(samples[1]!.blendshapes?.jawOpen).toBe(0.5);

    // At 500 ms the embedder re-verifies and now reports a stranger.
    clock.advance(500);
    clock.runVisual();
    expect(calls).toBe(2);
    const stripped = samples[2]!;
    expect(stripped.ownerGate.status).toBe("non_owner");
    expect(stripped.facePresent).toBe(false);
    expect(stripped.confidence).toBe(0);
    expect(stripped.blendshapes).toBeUndefined();
    expect(stripped.headPose).toBeUndefined();
    expect(stripped.gaze).toBeUndefined();
    expect(stripped.handFace).toBeUndefined();
    expect(stripped.eyeOpenness).toBeUndefined();

    expect(diagnostics.map((event) => event.ownerGateStatus)).toEqual(["matched", "non_owner"]);
    expect(diagnostics.every((event) => "blendshapes" in event)).toBe(false);
    expect(diagnostics.every((event) => event.kind === "affect.gate")).toBe(true);
    pipeline.stop();
  });

  test("reports occluded/no_face gate states without facial features", () => {
    const clock = makeClock();
    const gate = createOwnerFaceGate({
      embedder: { embed: () => [1, 0, 0] },
      embedding: {
        version: 1,
        model: "test",
        dims: 3,
        vector: [1, 0, 0],
        enrolledAt: "2026-01-01T00:00:00.000Z",
      },
    });
    const emptyBackend: FaceLandmarkerBackend = {
      detectForVideo: () => ({ faceLandmarks: [] }),
    };
    const extractor = createVisualAffectExtractor({ backend: emptyBackend });
    const samples: VisualSample[] = [];
    const pipeline = createLocalAffectPipeline({
      extractor,
      ownerGate: gate,
      frameProvider: (atMs) => ({
        source: {},
        width: 64,
        height: 64,
        atMs,
      }),
      now: clock.now,
      every: clock.visualEvery,
      onVisualSample: (sample) => samples.push(sample),
    });
    pipeline.start();
    clock.runVisual();
    expect(samples[0]!.ownerGate).toEqual({ status: "no_face", faceCount: 0 });
    expect(samples[0]!.facePresent).toBe(false);
    expect(samples[0]!.blendshapes).toBeUndefined();
    pipeline.stop();
  });

  test("runs the acoustic WebAudio adapter and stops it cleanly", () => {
    const clock = makeClock();
    let sourceDisconnected = 0;
    let analyserDisconnected = 0;
    const fakeAnalyser = {
      fftSize: 0,
      smoothingTimeConstant: 1,
      connect() {},
      disconnect() {
        analyserDisconnected += 1;
      },
      getFloatTimeDomainData(target: Float32Array) {
        for (let index = 0; index < target.length; index += 1) {
          target[index] = 0.1 * Math.sin((2 * Math.PI * 200 * index) / 16_000);
        }
      },
    };
    const fakeContext = {
      sampleRate: 16_000,
      createMediaStreamSource() {
        return {
          connect() {},
          disconnect() {
            sourceDisconnected += 1;
          },
        };
      },
      createAnalyser() {
        return fakeAnalyser;
      },
      async close() {},
    } as unknown as AudioContext;
    const extractor = createVisualAffectExtractor({ backend: staticBackend() });
    const acousticSamples: AcousticSample[] = [];
    let frameProviderCalls = 0;
    const pipeline = createLocalAffectPipeline({
      extractor,
      frameProvider: () => {
        frameProviderCalls += 1;
        return null;
      },
      audioStream: {} as MediaStream,
      acousticOptions: {
        audioContext: fakeContext,
        now: clock.now,
        every: clock.acousticEvery,
      },
      now: clock.now,
      every: clock.visualEvery,
      onAcousticSample: (sample) => acousticSamples.push(sample),
    });
    pipeline.start();
    expect(clock.acousticPeriod()).toBeCloseTo(1_000 / 15, 6);
    clock.runVisual();
    expect(frameProviderCalls).toBe(1);
    expect(acousticSamples).toHaveLength(0);
    clock.runAcoustic();
    clock.advance(67);
    clock.runAcoustic();
    expect(acousticSamples).toHaveLength(2);
    expect(acousticSamples[0]!.atMs).toBe(0);
    expect(acousticSamples[1]!.atMs).toBe(67);
    expect(pipeline.stats().acousticSamples).toBe(2);
    expect(pipeline.stats().visualSamples).toBe(0);

    pipeline.stop();
    expect(clock.acousticCancelled()).toBe(1);
    expect(sourceDisconnected).toBe(1);
    expect(analyserDisconnected).toBe(1);
    clock.runAcoustic();
    expect(acousticSamples).toHaveLength(2);
  });

  test("reports frame extraction errors and keeps the loop alive", () => {
    const clock = makeClock();
    let shouldThrow = true;
    const extractor = createVisualAffectExtractor({ backend: staticBackend() });
    const errors: unknown[] = [];
    const samples: VisualSample[] = [];
    const pipeline = createLocalAffectPipeline({
      extractor,
      frameProvider: (atMs) => {
        if (shouldThrow) throw new Error("capture failed");
        return { source: {}, width: 640, height: 480, atMs };
      },
      now: clock.now,
      every: clock.visualEvery,
      onError: (error) => errors.push(error),
      onVisualSample: (sample) => samples.push(sample),
    });
    pipeline.start();
    clock.runVisual();
    expect(errors).toHaveLength(1);
    expect(pipeline.stats().errors).toBe(1);
    expect(samples).toHaveLength(0);
    shouldThrow = false;
    clock.advance(66);
    clock.runVisual();
    expect(samples).toHaveLength(1);
    expect(pipeline.stats().errors).toBe(1);
    pipeline.stop();
  });
});
