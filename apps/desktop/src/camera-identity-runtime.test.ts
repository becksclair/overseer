import { describe, expect, test } from "bun:test";
import type { OwnerEmbedding } from "@overseer/camera-vision";
import {
  createCameraIdentityRuntime,
  type CameraIdentityHintPayload,
} from "./camera-identity-runtime.ts";
import { createFaceDetector, type FaceLandmark } from "./face-detection.ts";

function makeFaceLandmarks(centerX: number, halfWidth = 0.12): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({
    x: centerX,
    y: 0.5,
  }));
  landmarks[10] = { x: centerX - halfWidth, y: 0.25 };
  landmarks[152] = { x: centerX + halfWidth, y: 0.75 };
  landmarks[468] = { x: centerX - halfWidth * 0.45, y: 0.42 };
  landmarks[473] = { x: centerX + halfWidth * 0.45, y: 0.42 };
  landmarks[1] = { x: centerX, y: 0.54 };
  landmarks[61] = { x: centerX - halfWidth * 0.35, y: 0.68 };
  landmarks[291] = { x: centerX + halfWidth * 0.35, y: 0.68 };
  return landmarks;
}

const OWNER_PROFILE: OwnerEmbedding = {
  version: 1,
  model: "face_recognition_sface_2021dec.onnx",
  dims: 4,
  vector: [1, 0, 0, 0],
  enrolledAt: "2026-12-19T00:00:00.000Z",
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe("createCameraIdentityRuntime", () => {
  test("stays completely idle (zero RGBA readback, zero embedder, zero IPC) for 0 or 1 faces", async () => {
    let facesToReturn: FaceLandmark[][] = [];
    let rgbaReads = 0;
    let embedCalls = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        landmarkerBytes: new Uint8Array([1, 2, 3]),
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => OWNER_PROFILE,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        createFaceDetector({
          backend: {
            detectForVideo: () => ({ faceLandmarks: facesToReturn }),
          },
          maxFaces: 3,
        }),
      createEmbedder: async () => ({
        model: OWNER_PROFILE.model,
        embed: async () => {
          embedCalls += 1;
          return [1, 0, 0, 0];
        },
      }),
      captureFrame: () => ({
        source: {},
        width: 160,
        height: 120,
        readRgba: () => {
          rgbaReads += 1;
          return new Uint8ClampedArray(160 * 120 * 4);
        },
      }),
      setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    });

    runtime.start({ cameraId: "cam-11111111", video: {} as HTMLVideoElement });
    await flushMicrotasks();

    // 0 faces -> completely idle
    facesToReturn = [];
    expect(await runtime.step(100)).toBeNull();
    expect(rgbaReads).toBe(0);
    expect(embedCalls).toBe(0);
    expect(sent).toHaveLength(0);

    // 1 face -> completely idle
    facesToReturn = [makeFaceLandmarks(0.5)];
    expect(await runtime.step(600)).toBeNull();
    expect(rgbaReads).toBe(0);
    expect(embedCalls).toBe(0);
    expect(sent).toHaveLength(0);

    runtime.stop();
  });

  test("invokes local owner gate and emits coarse position hint ONLY when faceCount >= 2", async () => {
    let clockMs = 1_000;
    let rgbaReads = 0;
    let embedCalls = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    // Face 0 is larger (right side x=0.78), face 1 is smaller (left side x=0.22).
    // Embedder matches face 1 (index 1, left side) as Bex.
    const facesToReturn = [makeFaceLandmarks(0.78, 0.14), makeFaceLandmarks(0.22, 0.1)];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        landmarkerBytes: new Uint8Array([1, 2, 3]),
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => OWNER_PROFILE,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        createFaceDetector({
          backend: {
            detectForVideo: () => ({ faceLandmarks: facesToReturn }),
          },
          maxFaces: 3,
        }),
      createEmbedder: async () => ({
        model: OWNER_PROFILE.model,
        embed: async () => {
          const callIndex = embedCalls++;
          // First face (index 0, right) is non-owner; second face (index 1, left) matches owner.
          return callIndex % 2 === 0 ? [0, 1, 0, 0] : [1, 0, 0, 0];
        },
      }),
      captureFrame: () => ({
        source: {},
        width: 160,
        height: 120,
        readRgba: () => {
          rgbaReads += 1;
          return new Uint8ClampedArray(160 * 120 * 4);
        },
      }),
      now: () => clockMs,
      hintCooldownMs: 5_000,
      setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    });

    runtime.start({ cameraId: "cam-22222222", video: {} as HTMLVideoElement });
    await flushMicrotasks();

    const hint = await runtime.step(500);
    expect(rgbaReads).toBe(1);
    expect(embedCalls).toBe(2);
    expect(hint).not.toBeNull();
    expect(hint?.faceCount).toBe(2);
    expect(hint?.ownerFaceIndex).toBe(1);
    expect(hint?.ownerBox).toBeDefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.cameraId).toBe("cam-22222222");

    // Repeated identical hint within cooldown is deduplicated (no IPC spam).
    clockMs += 1_000;
    expect(await runtime.step(1_500)).toBeNull();
    expect(sent).toHaveLength(1);

    // After cooldown expires, hint can emit again.
    clockMs += 6_000;
    expect(await runtime.step(7_500)).not.toBeNull();
    expect(sent).toHaveLength(2);

    runtime.stop();
  });

  test("emits count-only hint for 2+ faces without calling embedder when owner is unenrolled", async () => {
    let rgbaReads = 0;
    let embedderCreated = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        landmarkerBytes: new Uint8Array([1, 2, 3]),
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => null,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        createFaceDetector({
          backend: {
            detectForVideo: () => ({
              faceLandmarks: [makeFaceLandmarks(0.25), makeFaceLandmarks(0.75)],
            }),
          },
          maxFaces: 3,
        }),
      createEmbedder: async () => {
        embedderCreated += 1;
        return { model: OWNER_PROFILE.model, embed: async () => [1, 0, 0, 0] };
      },
      captureFrame: () => ({
        source: {},
        width: 160,
        height: 120,
        readRgba: () => {
          rgbaReads += 1;
          return new Uint8ClampedArray(160 * 120 * 4);
        },
      }),
      setInterval: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearInterval: () => {},
    });

    runtime.start({ cameraId: "cam-33333333", video: {} as HTMLVideoElement });
    await flushMicrotasks();

    const hint = await runtime.step(200);
    expect(embedderCreated).toBe(0);
    expect(rgbaReads).toBe(0);
    expect(hint).toEqual({ faceCount: 2, atMs: 200 });
    expect(sent).toHaveLength(1);

    runtime.stop();
  });
});
