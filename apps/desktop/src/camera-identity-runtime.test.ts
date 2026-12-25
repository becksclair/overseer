import { describe, expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import type { OwnerEmbedding } from "@overseer/camera-vision";
import {
  createCameraIdentityRuntime,
  type CameraIdentityHintPayload,
} from "./camera-identity-runtime.ts";
import { consumeOwnerFrames } from "./owner-track-source.ts";
import { createFaceDetector, type FaceLandmark } from "./face-detection.ts";

ownClock();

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

const detectorOf = (options: Parameters<typeof createFaceDetector>[0]) => ({
  ...createFaceDetector(options),
  follow: () => {},
});

describe("createCameraIdentityRuntime", () => {
  test("keeps empty frames idle, matches a solo owner and clears on loss", async () => {
    let facesToReturn: FaceLandmark[][] = [];
    let rgbaReads = 0;
    let embedCalls = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => OWNER_PROFILE,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        detectorOf({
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
    });

    runtime.start({ cameraId: "cam-11111111", video: {} as HTMLVideoElement });
    await flushMicrotasks();

    // 0 faces -> completely idle
    facesToReturn = [];
    expect(await runtime.step(100)).toBeNull();
    expect(rgbaReads).toBe(0);
    expect(embedCalls).toBe(0);
    expect(sent).toHaveLength(0);

    facesToReturn = [makeFaceLandmarks(0.5)];
    expect(await runtime.step(600)).toMatchObject({ faceCount: 1, ownerFaceIndex: 0 });
    expect(rgbaReads).toBe(1);
    expect(embedCalls).toBe(1);
    facesToReturn = [];
    await runtime.step(650);
    expect(sent[1]?.hint).toEqual({ kind: "lost", faceCount: 0, atMs: 650 });

    runtime.stop();
  });

  test("reports a faint face as a place to look at and never compares it", async () => {
    const faint = { xMin: 0.4, yMin: 0.4, xMax: 0.5, yMax: 0.55 };
    const looks: unknown[] = [];
    let embedCalls = 0;
    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({ embedderBytes: new Uint8Array([4, 5, 6]) }),
      loadOwnerProfile: async () => OWNER_PROFILE,
      sendIdentityHint: async () => ({ accepted: true }),
      looked: (look) => looks.push({ faces: look.faces, faint: look.faint }),
      createDetector: async () => ({
        detect: () => ({ faces: [], faint: [faint] }),
        follow: () => {},
        close: () => {},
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
        readRgba: () => new Uint8ClampedArray(160 * 120 * 4),
      }),
    });
    runtime.start({ cameraId: "cam-11111111", video: {} as HTMLVideoElement });
    await flushMicrotasks();
    for (const atMs of [100, 600, 1_100]) expect(await runtime.step(atMs)).toBeNull();
    expect(looks).toEqual(Array.from({ length: 3 }, () => ({ faces: [], faint: [faint] })));
    expect(embedCalls).toBe(0);
    runtime.stop();
  });

  test("invokes local owner gate and emits coarse position hint in a group", async () => {
    let clockMs = 1_000;
    let rgbaReads = 0;
    let embedCalls = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    // Face 0 is larger (right side x=0.78), face 1 is smaller (left side x=0.22).
    // Embedder matches face 1 (index 1, left side) as Bex.
    const facesToReturn = [makeFaceLandmarks(0.78, 0.14), makeFaceLandmarks(0.22, 0.1)];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => OWNER_PROFILE,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        detectorOf({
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
    });

    runtime.start({ cameraId: "cam-22222222", video: {} as HTMLVideoElement });
    await flushMicrotasks();

    expect(await runtime.step(400)).toBeNull();
    expect(rgbaReads).toBe(0);
    clockMs += 100;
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
    for (let i = 1; i <= 10; i++) {
      clockMs += 100;
      expect(await runtime.step(500 + i * 100)).toBeNull();
    }
    expect(sent).toHaveLength(1);

    // After cooldown expires, hint can emit again.
    for (let i = 1; i < 40; i++) {
      clockMs += 100;
      expect(await runtime.step(1500 + i * 100)).toBeNull();
    }
    clockMs += 100;
    expect(await runtime.step(5500)).not.toBeNull();
    expect(sent).toHaveLength(2);

    runtime.stop();
  });

  test("emits count-only hint for 2+ faces without calling embedder when owner is unenrolled", async () => {
    let rgbaReads = 0;
    let embedderCreated = 0;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({
        embedderBytes: new Uint8Array([4, 5, 6]),
      }),
      loadOwnerProfile: async () => null,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      createDetector: async () =>
        detectorOf({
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

  test("enforces minHintIntervalMs across alternating keys and prevents superseded runs from clobbering inFlight", async () => {
    let clockMs = 1_000;
    let faceCount = 2;
    let blockSends = true;
    const sent: Array<{ cameraId: string; hint: CameraIdentityHintPayload }> = [];
    const deferredSends: Array<() => void> = [];

    const runtime = createCameraIdentityRuntime({
      loadModels: async () => ({}),
      loadOwnerProfile: async () => null,
      sendIdentityHint: async (input) => {
        sent.push(input);
        if (blockSends) {
          await new Promise<void>((resolve) => {
            deferredSends.push(resolve);
          });
        }
        return { accepted: true };
      },
      createDetector: async () =>
        detectorOf({
          backend: {
            detectForVideo: () => ({
              faceLandmarks: Array.from({ length: faceCount }, (_, i) =>
                makeFaceLandmarks(0.2 + i * 0.25),
              ),
            }),
          },
          maxFaces: 4,
        }),
      captureFrame: () => ({
        source: {},
        width: 160,
        height: 120,
        readRgba: () => new Uint8ClampedArray(160 * 120 * 4),
      }),
      now: () => clockMs,
      minHintIntervalMs: 2_000,
      hintCooldownMs: 5_000,
    });

    // 1) Superseded run finishing after stop() + start() must NOT clear the new run's inFlight flag.
    runtime.start({ cameraId: "cam-run-1", video: {} as HTMLVideoElement });
    await flushMicrotasks();
    const run1Step = runtime.step(100);
    await flushMicrotasks();
    expect(deferredSends).toHaveLength(1);

    runtime.stop();
    runtime.start({ cameraId: "cam-run-2", video: {} as HTMLVideoElement });
    await flushMicrotasks();
    const run2Step = runtime.step(200);
    await flushMicrotasks();
    expect(deferredSends).toHaveLength(2);

    // Resolve superseded run 1 while run 2 is still in-flight!
    deferredSends[0]!();
    await run1Step;

    // A concurrent step on run 2 must STILL be blocked by run 2's inFlight guard.
    clockMs += 3_000;
    faceCount = 3;
    expect(await runtime.step(3_200)).toBeNull();
    expect(sent).toHaveLength(2);

    // Once run 2 finishes, a later step runs normally, and alternating keys inside 2 s are suppressed.
    blockSends = false;
    deferredSends[1]!();
    await run2Step;

    expect(await runtime.step(3_300)).toEqual({ faceCount: 3, atMs: 3_300 });
    expect(sent).toHaveLength(3);

    clockMs += 500;
    faceCount = 2;
    expect(await runtime.step(3_800)).toBeNull();
    expect(sent).toHaveLength(3);

    clockMs += 1_500;
    expect(await runtime.step(5_300)).toEqual({ faceCount: 2, atMs: 5_300 });
    expect(sent).toHaveLength(4);

    runtime.stop();
  });
});

test("the camera reader consumes real track samples even without a presentation callback and rejects old timestamps", async () => {
  let now = 500;
  let closed = 0,
    invalidated = 0;
  const seen: number[] = [];
  let controller!: ReadableStreamDefaultController<VideoFrame>;
  const source = new ReadableStream<VideoFrame>({
    start(c) {
      controller = c;
    },
  });
  const reading = consumeOwnerFrames(
    source.getReader(),
    () => now,
    (_, ms) => seen.push(ms),
    () => invalidated++,
  );
  const enqueue = async (time: number, mediaTime: number) => {
    now = time;
    controller.enqueue({
      timestamp: mediaTime * 1000,
      close: () => closed++,
    } as unknown as VideoFrame);
    await flushMicrotasks();
  };
  await flushMicrotasks();
  expect(seen).toHaveLength(0);
  await enqueue(500, 1000);
  await enqueue(600, 1100);
  await enqueue(900, 1100);
  await enqueue(910, 1000);
  await enqueue(930, 1150);
  expect(seen).toEqual([500, 600]);
  expect(invalidated).toBe(1);
  await enqueue(1000, 1500);
  expect(seen).toEqual([500, 600, 1000]);
  controller.close();
  await reading;
  expect(closed).toBe(6);
  expect(invalidated).toBe(2);
  expect(source.locked).toBeFalse();
});

test("a slow three-face verification leaves localization and the same verified track running", async () => {
  let now = 0;
  const shown: string[] = [];
  const posts: string[] = [];
  const faces = [makeFaceLandmarks(0.2), makeFaceLandmarks(0.5), makeFaceLandmarks(0.8)];
  let call = 0;
  const slow = Promise.withResolvers<void>();
  const runtime = createCameraIdentityRuntime({
    now: () => now,
    showTrack: (o) => shown.push(o.state),
    loadModels: async () => ({
      embedderBytes: new Uint8Array([2]),
    }),
    loadOwnerProfile: async () => OWNER_PROFILE,
    sendIdentityHint: async ({ hint }) => {
      posts.push(hint.kind ?? "match");
      return { accepted: true };
    },
    createDetector: async () =>
      detectorOf({ backend: { detectForVideo: () => ({ faceLandmarks: faces }) } }),
    createEmbedder: async () => ({
      embed: async () => {
        const i = call++;
        if (i === 3) await slow.promise;
        return i % 3 === 0 ? [1, 0, 0, 0] : [0, 1, 0, 0];
      },
    }),
    captureFrame: () => ({
      source: {},
      width: 160,
      height: 120,
      readRgba: () => new Uint8Array(160 * 120 * 4),
    }),
  });
  runtime.start({ video: {} as HTMLVideoElement, cameraId: "group" });
  await flushMicrotasks();
  for (now = 0; now < 500; now += 100) await runtime.step();
  const before = shown.length;
  const verification = runtime.step();
  expect(shown.length).toBe(before + 1);
  for (now = 566; now <= 698; now += 66) await runtime.step();
  expect(shown.at(-1)).toBe("tracking");
  now = 705;
  slow.resolve();
  await verification;
  expect(shown.at(-1)).toBe("verified");
  expect(posts).toEqual(["match"]);
  expect(call).toBe(6);
  runtime.stop();
});

test("a delayed detector cannot reuse pixels, resurrect a stopped run or unblock a new detector", async () => {
  let now = 100;
  let reads = 0;
  let samples = 0;
  let detections = 0;
  const posts: string[] = [];
  const jobs = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const runtime = createCameraIdentityRuntime({
    now: () => now,
    loadModels: async () => ({
      embedderBytes: new Uint8Array([2]),
    }),
    loadOwnerProfile: async () => OWNER_PROFILE,
    sendIdentityHint: async ({ cameraId, hint }) => {
      if (hint.ownerFaceIndex !== undefined) posts.push(cameraId);
      return { accepted: true };
    },
    createDetector: async () => {
      const detector = createFaceDetector({
        backend: { detectForVideo: () => ({ faceLandmarks: [makeFaceLandmarks(0.5)] }) },
      });
      return {
        async detect(input) {
          const index = detections++;
          await jobs[index]!.promise;
          return detector.detect(input);
        },
        follow: () => {},
        close: () => detector.close(),
      };
    },
    createEmbedder: async () => ({ embed: async () => [1, 0, 0, 0] }),
    captureFrame: () => {
      samples++;
      return {
        source: {},
        width: 160,
        height: 120,
        readRgba: () => {
          reads++;
          return new Uint8Array(160 * 120 * 4);
        },
      };
    },
  });
  const video = {} as HTMLVideoElement;
  runtime.start({ video, cameraId: "previous" });
  await flushMicrotasks();
  const old = runtime.step();
  expect(await runtime.step()).toBeNull();
  expect(samples).toBe(1);
  runtime.stop();
  runtime.start({ video, cameraId: "current" });
  await flushMicrotasks();
  const delayed = runtime.step();
  jobs[0]!.resolve();
  expect(await old).toBeNull();
  expect(await runtime.step()).toBeNull();
  expect(samples).toBe(2);
  now += 251;
  jobs[1]!.resolve();
  expect(await delayed).toBeNull();
  expect(reads).toBe(0);
  expect(posts).toBeEmpty();
  jobs[2]!.resolve();
  await runtime.step();
  expect(posts).toEqual(["current"]);
  expect(reads).toBe(1);
  runtime.stop();
});
