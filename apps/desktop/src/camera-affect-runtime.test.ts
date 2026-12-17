import { describe, expect, test } from "bun:test";
import {
  makeAcousticSample,
  makeVisualSample,
  type AcousticSample,
  type AffectTriggerSnapshot,
  type VisualSample,
} from "@overseer/camera-affect";
import { createCameraAffectRuntime } from "./camera-affect-runtime.ts";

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
});
