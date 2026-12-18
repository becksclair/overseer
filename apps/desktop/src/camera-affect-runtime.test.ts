import { describe, expect, test } from "bun:test";
import {
  makeAcousticSample,
  makeVisualSample,
  type AcousticSample,
  type AffectTriggerSnapshot,
  type VisualSample,
} from "@overseer/camera-affect";
import { createCameraAffectRuntime, defaultCreateEmbedder } from "./camera-affect-runtime.ts";

describe("createCameraAffectRuntime", () => {
  test("stays inactive when affectAvailable is false", async () => {
    const triggers: AffectTriggerSnapshot[] = [];
    const runtime = createCameraAffectRuntime({
      checkAvailable: async () => false,
      loadOwnerProfile: async () => null,
      sendTrigger: async (_id, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
    });
    runtime.start({
      cameraId: "11111111-1111-1111-1111-111111111111",
      video: {} as HTMLVideoElement,
      synthetic: true,
    });
    await Bun.sleep(10);
    expect(runtime.active()).toBe(false);
    expect(triggers).toHaveLength(0);
  });

  test("forwards Layer 3 triggers from a scripted synthetic source and stops cleanly", async () => {
    const triggers: AffectTriggerSnapshot[] = [];
    const statuses: Array<{ active: boolean; baselineReady: boolean }> = [];
    let emitVisual: ((sample: VisualSample) => void) | undefined;
    let emitAcoustic: ((sample: AcousticSample) => void) | undefined;
    let stopped = false;

    const runtime = createCameraAffectRuntime({
      checkAvailable: async () => true,
      loadOwnerProfile: async () => null,
      sendTrigger: async (_id, snapshot) => {
        triggers.push(snapshot);
        return { accepted: true };
      },
      sendStatus: async (_id, status) => {
        statuses.push({ active: status.active, baselineReady: status.baselineReady });
        return { accepted: true };
      },
      syntheticSource: () => ({
        start({ onVisual, onAcoustic }) {
          emitVisual = onVisual;
          emitAcoustic = onAcoustic;
          return () => {
            stopped = true;
          };
        },
      }),
    });

    runtime.start({
      cameraId: "11111111-1111-1111-1111-111111111111",
      video: {} as HTMLVideoElement,
      synthetic: true,
    });
    await Bun.sleep(10);
    expect(runtime.active()).toBe(true);
    expect(emitVisual).toBeDefined();

    // Warm up 10 s of neutral baseline, then hold 7 s of sustained frustration.
    for (let atMs = 0; atMs <= 10_000; atMs += 100) {
      emitAcoustic?.(makeAcousticSample({ atMs, speechActive: false }));
      emitVisual?.(
        makeVisualSample({ atMs, blendshapes: { browDownLeft: 0.05, browDownRight: 0.05 } }),
      );
    }
    expect(triggers).toHaveLength(0);
    expect(statuses).toContainEqual({ active: true, baselineReady: false });
    expect(statuses).toContainEqual({ active: true, baselineReady: true });

    for (let atMs = 10_100; atMs <= 18_000; atMs += 100) {
      emitAcoustic?.(makeAcousticSample({ atMs, speechActive: false }));
      emitVisual?.(
        makeVisualSample({ atMs, blendshapes: { browDownLeft: 0.55, browDownRight: 0.55 } }),
      );
    }
    expect(triggers.length).toBeGreaterThanOrEqual(1);
    expect(triggers[0]!.reason).toBe("sustained_delta");

    runtime.stop();
    expect(stopped).toBe(true);
    expect(runtime.active()).toBe(false);
  });

  test("non-synthetic startup passes resolved model assets, supports enrolled owner gate, and closes extractor + embedder on stop", async () => {
    const landmarkerBytes = new Uint8Array([1, 2, 3]);
    const embedderBytes = new Uint8Array([4, 5, 6]);
    let seenLandmarkerBytes: Uint8Array | undefined;
    let seenEmbedderBytes: Uint8Array | undefined;
    let backendClosed = false;
    let embedderClosed = false;

    const runtime = createCameraAffectRuntime({
      checkAvailable: async () => true,
      loadModels: async () => ({ landmarkerBytes, embedderBytes }),
      loadOwnerProfile: async () => ({
        version: 1,
        model: "sface",
        dims: 4,
        vector: [0.5, 0.5, 0.5, 0.5],
        enrolledAt: "2026-12-17T00:00:00Z",
      }),
      createBackend: async (models) => {
        seenLandmarkerBytes = models.landmarkerBytes;
        return {
          detectForVideo: () => ({ faceLandmarks: [] }),
          close: () => {
            backendClosed = true;
          },
        };
      },
      createEmbedder: (models) => {
        seenEmbedderBytes = models.embedderBytes;
        return {
          model: "sface",
          embed: () => [0.5, 0.5, 0.5, 0.5],
          close: () => {
            embedderClosed = true;
          },
        };
      },
      sendTrigger: async () => ({ accepted: true }),
    });

    // In Bun without DOM canvas, pipeline.start() throws and triggers cleanup via stop().
    runtime.start({
      cameraId: "11111111-1111-1111-1111-111111111111",
      video: {} as HTMLVideoElement,
      synthetic: false,
    });
    await Bun.sleep(20);
    expect(seenLandmarkerBytes).toBe(landmarkerBytes);
    expect(seenEmbedderBytes).toBe(embedderBytes);
    expect(backendClosed).toBe(true);
    expect(embedderClosed).toBe(true);
  });

  test("fails closed when an owner profile is enrolled but no local embedder model is available", async () => {
    let backendClosed = false;
    const runtime = createCameraAffectRuntime({
      checkAvailable: async () => true,
      loadModels: async () => ({ landmarkerBytes: new Uint8Array([1, 2, 3]) }),
      loadOwnerProfile: async () => ({
        version: 1,
        model: "sface",
        dims: 4,
        vector: [0.5, 0.5, 0.5, 0.5],
        enrolledAt: "2026-12-17T00:00:00Z",
      }),
      createBackend: async () => ({
        detectForVideo: () => ({ faceLandmarks: [] }),
        close: () => {
          backendClosed = true;
        },
      }),
      sendTrigger: async () => ({ accepted: true }),
    });

    runtime.start({
      cameraId: "11111111-1111-1111-1111-111111111111",
      video: {} as HTMLVideoElement,
      synthetic: false,
    });
    await Bun.sleep(20);
    expect(backendClosed).toBe(true);
    expect(runtime.active()).toBe(false);
  });

  test("defaultCreateEmbedder forwards embedderModelName and selects SFace raw vs minusOneToOne normalization", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const defaultSface = defaultCreateEmbedder({ embedderBytes: bytes });
    expect(defaultSface?.model).toBe("face_recognition_sface_2021dec.onnx");
    expect(defaultSface?.normalize).toBe("raw");

    const customArcface = defaultCreateEmbedder({
      embedderBytes: bytes,
      embedderModelName: "arcface_w600k_r50.onnx",
    });
    expect(customArcface?.model).toBe("arcface_w600k_r50.onnx");
    expect(customArcface?.normalize).toBe("minusOneToOne");

    const urlSface = defaultCreateEmbedder({
      embedderUrl: "/models/face_recognition_sface_2021dec.onnx",
    });
    expect(urlSface?.normalize).toBe("raw");

    expect(defaultCreateEmbedder({})).toBeNull();
  });

  test("retries rejected startup affect status reports after backoff until accepted", async () => {
    let now = 0;
    let allowAccept = false;
    const attempts: Array<{ baselineReady: boolean; accepted: boolean }> = [];
    let emitVisual: ((sample: VisualSample) => void) | undefined;

    const runtime = createCameraAffectRuntime({
      nowMs: () => now,
      checkAvailable: async () => true,
      loadOwnerProfile: async () => null,
      sendTrigger: async () => ({ accepted: true }),
      sendStatus: async (_id, status) => {
        const accepted = allowAccept;
        attempts.push({ baselineReady: status.baselineReady, accepted });
        return { accepted };
      },
      syntheticSource: () => ({
        start({ onVisual }) {
          emitVisual = onVisual;
          return () => {};
        },
      }),
    });

    runtime.start({
      cameraId: "11111111-1111-1111-1111-111111111111",
      video: {} as HTMLVideoElement,
      synthetic: true,
    });
    await Bun.sleep(10);
    expect(attempts).toEqual([{ baselineReady: false, accepted: false }]);

    allowAccept = true;
    now = 1_600;
    emitVisual?.(makeVisualSample({ atMs: 1_600 }));
    await Bun.sleep(10);
    expect(attempts).toEqual([
      { baselineReady: false, accepted: false },
      { baselineReady: false, accepted: true },
    ]);
    runtime.stop();
  });
});
