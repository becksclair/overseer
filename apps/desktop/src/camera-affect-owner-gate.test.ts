import { describe, expect, test } from "bun:test";
import { mkdtemp, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OwnerEmbedding } from "@overseer/camera-vision";
import type { FaceLandmark } from "./face-detection.ts";
import {
  ARCFACE_112_TEMPLATE,
  FACE_CROP_PIXELS,
  applyAffine,
  boundingBoxIou,
  computeSimilarityTransform112,
  cosineSimilarity,
  createOwnerEnroller,
  createOwnerFaceGate,
  deleteOwnerEmbedding,
  extract5KeypointsFromFaceLandmarks,
  l2Normalize,
  loadOwnerEmbedding,
  loadOnnxFaceEmbedder,
  saveOwnerEmbedding,
  validateOwnerEmbedding,
  warpFaceCrop112,
  type FaceEmbedder,
  type FaceKeypoints,
  type OwnerEmbeddingFs,
} from "./camera-affect-owner-gate.ts";

function testLandmarks(offsetX = 0): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const set = (index: number, x: number, y: number) => {
    landmarks[index] = { x: x + offsetX, y };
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
  set(4, 0.5, 0.54);
  set(61, 0.46, 0.62);
  set(291, 0.54, 0.62);
  return landmarks;
}

function solidRgba(
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
  a = 255,
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data[index * 4] = r;
    data[index * 4 + 1] = g;
    data[index * 4 + 2] = b;
    data[index * 4 + 3] = a;
  }
  return data;
}

function makeEmbedding(vector: readonly number[]): OwnerEmbedding {
  return {
    version: 1,
    model: "test-model",
    dims: vector.length,
    vector,
    enrolledAt: "2026-01-01T00:00:00.000Z",
  };
}

function queuedEmbedder(vectors: readonly (readonly number[])[]) {
  let call = 0;
  const tensors: Float32Array[] = [];
  const embedder: FaceEmbedder = {
    model: "test-embedder",
    embed(tensor) {
      tensors.push(tensor);
      const vector = vectors[call % vectors.length] ?? vectors[0]!;
      call += 1;
      return vector;
    },
  };
  return {
    embedder,
    tensors,
    calls: () => call,
  };
}

const FACE_BOX_A = { xMin: 0.35, yMin: 0.2, xMax: 0.65, yMax: 0.8 };
const FACE_BOX_B = { xMin: 0.1, yMin: 0.2, xMax: 0.32, yMax: 0.8 };
const FRAME_SIZE = { width: 64, height: 64 };

describe("owner gate math", () => {
  test("normalizes and compares embeddings", () => {
    expect(l2Normalize([3, 4])).toEqual([0.6, 0.8]);
    expect(l2Normalize([0, 0])).toEqual([0, 0]);
    expect(l2Normalize([1, Number.NaN])).toEqual([1, 0]);
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1);
    expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);
  });

  test("extracts five keypoints in pixel coordinates with eye-corner fallback", () => {
    const landmarks = testLandmarks();
    const keypoints = extract5KeypointsFromFaceLandmarks(landmarks, 640, 480);
    expect(keypoints.leftEye).toEqual({ x: 0.47 * 640, y: 0.42 * 480 });
    expect(keypoints.rightEye).toEqual({ x: 0.53 * 640, y: 0.42 * 480 });
    expect(keypoints.noseTip).toEqual({ x: 0.5 * 640, y: 0.52 * 480 });
    expect(keypoints.mouthLeft).toEqual({ x: 0.46 * 640, y: 0.62 * 480 });
    expect(keypoints.mouthRight).toEqual({ x: 0.54 * 640, y: 0.62 * 480 });

    const sparse = testLandmarks();
    sparse[468] = { x: Number.NaN, y: Number.NaN };
    sparse[473] = { x: Number.NaN, y: Number.NaN };
    const fallback = extract5KeypointsFromFaceLandmarks(sparse, 640, 480);
    expect(fallback.leftEye.x).toBeCloseTo(0.47 * 640);
    expect(fallback.leftEye.y).toBeCloseTo(0.42 * 480);
    expect(fallback.rightEye.x).toBeCloseTo(0.53 * 640);
    expect(fallback.rightEye.y).toBeCloseTo(0.42 * 480);

    expect(() => extract5KeypointsFromFaceLandmarks([], 640, 480)).toThrow();
  });

  test("computes the similarity alignment to the 112x112 template", () => {
    const angle = 0.3;
    const scale = 2;
    const toSource = (point: { x: number; y: number }) => ({
      x: 100 + scale * (Math.cos(angle) * point.x - Math.sin(angle) * point.y),
      y: 60 + scale * (Math.sin(angle) * point.x + Math.cos(angle) * point.y),
    });
    const sourceKeypoints: FaceKeypoints = {
      leftEye: toSource(ARCFACE_112_TEMPLATE[0]),
      rightEye: toSource(ARCFACE_112_TEMPLATE[1]),
      noseTip: toSource(ARCFACE_112_TEMPLATE[2]),
      mouthLeft: toSource(ARCFACE_112_TEMPLATE[3]),
      mouthRight: toSource(ARCFACE_112_TEMPLATE[4]),
    };
    const matrix = computeSimilarityTransform112(sourceKeypoints);
    const sources = [
      sourceKeypoints.leftEye,
      sourceKeypoints.rightEye,
      sourceKeypoints.noseTip,
      sourceKeypoints.mouthLeft,
      sourceKeypoints.mouthRight,
    ];
    for (let index = 0; index < sources.length; index += 1) {
      const mapped = applyAffine(matrix, sources[index]!.x, sources[index]!.y);
      expect(Math.abs(mapped.x - ARCFACE_112_TEMPLATE[index]!.x)).toBeLessThan(1e-6);
      expect(Math.abs(mapped.y - ARCFACE_112_TEMPLATE[index]!.y)).toBeLessThan(1e-6);
    }

    const arrayInput = [
      sourceKeypoints.leftEye,
      sourceKeypoints.rightEye,
      sourceKeypoints.noseTip,
      sourceKeypoints.mouthLeft,
      sourceKeypoints.mouthRight,
    ];
    expect(computeSimilarityTransform112(arrayInput)).toEqual(matrix);

    expect(matrix.a).toBeCloseTo(Math.cos(-angle) / scale, 6);
    expect(matrix.c).toBeCloseTo(Math.sin(-angle) / scale, 6);

    expect(() =>
      computeSimilarityTransform112([
        { x: 1, y: 1 },
        { x: 1, y: 1 },
      ]),
    ).toThrow("Degenerate");
  });

  test("warps a 112x112 RGB tensor in NCHW or NHWC layout with bilinear sampling", () => {
    const rgba = solidRgba(112, 112, 255, 128, 0);
    const identity = { a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 };
    const nchw = warpFaceCrop112(rgba, 112, 112, identity, {
      layout: "NCHW",
      normalize: "minusOneToOne",
    });
    expect(nchw).toHaveLength(FACE_CROP_PIXELS * 3);
    expect(nchw[0]).toBeCloseTo(1);
    expect(nchw[FACE_CROP_PIXELS]).toBeCloseTo((128 - 127.5) / 127.5);
    expect(nchw[FACE_CROP_PIXELS * 2]).toBeCloseTo(-1);

    const nhwc = warpFaceCrop112(rgba, 112, 112, identity, {
      layout: "NHWC",
      normalize: "zeroToOne",
    });
    expect(nhwc[0]).toBeCloseTo(1);
    expect(nhwc[1]).toBeCloseTo(128 / 255);
    expect(nhwc[2]).toBeCloseTo(0);
    expect(nhwc[3 * 111 * 112 + 1]).toBeCloseTo(128 / 255);

    const raw = warpFaceCrop112(rgba, 112, 112, identity, {
      layout: "NHWC",
      normalize: "raw",
    });
    expect(raw[0]).toBeCloseTo(255);
    expect(raw[1]).toBeCloseTo(128);

    const reusable = new Float32Array(FACE_CROP_PIXELS * 3);
    const out = warpFaceCrop112(rgba, 112, 112, identity, { out: reusable });
    expect(out).toBe(reusable);
    expect(() => warpFaceCrop112(rgba, 112, 112, identity, { out: new Float32Array(3) })).toThrow();

    // Bilinear interpolation across a smooth horizontal ramp.
    const ramp = new Uint8ClampedArray(112 * 112 * 4);
    for (let y = 0; y < 112; y += 1) {
      for (let x = 0; x < 112; x += 1) {
        const offset = (y * 112 + x) * 4;
        ramp[offset] = x * 2;
        ramp[offset + 1] = y * 2;
        ramp[offset + 2] = 0;
        ramp[offset + 3] = 255;
      }
    }
    const halfShift = warpFaceCrop112(
      ramp,
      112,
      112,
      { ...identity, tx: -0.5, c: 0 },
      {
        layout: "NHWC",
        normalize: "raw",
      },
    );
    expect(halfShift[0]).toBeCloseTo(1, 1);
    expect(halfShift[(10 * 112 + 10) * 3]).toBeCloseTo(21, 1);
    expect(halfShift[(10 * 112 + 10) * 3 + 1]).toBeCloseTo(20, 1);

    // Out-of-frame samples become black.
    const outside = warpFaceCrop112(
      rgba,
      112,
      112,
      { ...identity, tx: -500, ty: -500 },
      {
        layout: "NHWC",
        normalize: "raw",
      },
    );
    expect(outside[0]).toBe(0);
    expect(outside[1]).toBe(0);
    expect(outside[2]).toBe(0);
    expect(() => warpFaceCrop112(rgba, 0, 112, identity)).toThrow();
  });

  test("computes bounding-box IoU", () => {
    expect(boundingBoxIou(FACE_BOX_A, FACE_BOX_A)).toBeCloseTo(1);
    expect(boundingBoxIou(FACE_BOX_A, FACE_BOX_B)).toBe(0);
    const shifted = { ...FACE_BOX_A, xMin: 0.425, xMax: 0.725 };
    expect(boundingBoxIou(FACE_BOX_A, shifted)).toBeCloseTo(0.6);
  });
});

describe("createOwnerFaceGate", () => {
  test("reports disabled, unenrolled, and no_face without running the embedder", () => {
    const rig = queuedEmbedder([[1, 0, 0]]);
    const disabled = createOwnerFaceGate({
      enabled: false,
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
    });
    expect(disabled.evaluate({ atMs: 0, faces: [], ...FRAME_SIZE })).toEqual({
      status: "disabled",
      faceCount: 0,
    });
    expect(disabled.needsPixels(0)).toBe(false);

    const unenrolled = createOwnerFaceGate({ embedder: rig.embedder, embedding: null });
    expect(unenrolled.evaluate({ atMs: 0, faces: [], ...FRAME_SIZE })).toEqual({
      status: "unenrolled",
      faceCount: 0,
    });
    expect(unenrolled.needsPixels(0)).toBe(false);

    const noEmbedder = createOwnerFaceGate({ embedding: makeEmbedding([1, 0, 0]) });
    expect(noEmbedder.evaluate({ atMs: 0, faces: [], ...FRAME_SIZE }).status).toBe("unenrolled");

    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
    });
    expect(gate.evaluate({ atMs: 0, faces: [], ...FRAME_SIZE })).toEqual({
      status: "no_face",
      faceCount: 0,
    });
    expect(rig.calls()).toBe(0);
  });

  test("matches the owner face and tracks it by IoU between verifications", () => {
    const rig = queuedEmbedder([[0.81, 0.585, 0]]);
    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding(l2Normalize([1, 0, 0])),
      reverifyIntervalMs: 500,
    });
    const rgba = solidRgba(64, 64, 120, 140, 200);
    const first = gate.evaluate({
      atMs: 0,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    });
    expect(first.status).toBe("matched");
    expect(first.ownerFaceIndex).toBe(0);
    expect(first.faceCount).toBe(1);
    expect(first.similarity).toBeCloseTo(0.81);
    expect(rig.calls()).toBe(1);
    expect(rig.tensors[0]).toHaveLength(FACE_CROP_PIXELS * 3);

    expect(gate.needsPixels(0)).toBe(false);
    expect(gate.needsPixels(499)).toBe(false);
    expect(gate.needsPixels(500)).toBe(true);

    for (let atMs = 66; atMs < 500; atMs += 66) {
      const shifted = {
        ...FACE_BOX_A,
        xMin: FACE_BOX_A.xMin + atMs / 100_000,
        xMax: FACE_BOX_A.xMax + atMs / 100_000,
      };
      const tracked = gate.evaluate({
        atMs,
        faces: [{ landmarks: testLandmarks(), faceBox: shifted }],
        width: 64,
        height: 64,
        rgba,
      });
      expect(tracked.status).toBe("matched");
      expect(tracked.ownerFaceIndex).toBe(0);
    }
    expect(rig.calls()).toBe(1);

    const reverified = gate.evaluate({
      atMs: 500,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    });
    expect(reverified.status).toBe("matched");
    expect(rig.calls()).toBe(2);
  });

  test("ignores non-owner faces and picks the highest-similarity owner among several faces", () => {
    const owner = makeEmbedding(l2Normalize([1, 0, 0, 0]));
    const stranger = queuedEmbedder([[0, 1, 0, 0]]);
    const nonOwner = createOwnerFaceGate({ embedder: stranger.embedder, embedding: owner });
    const rgba = solidRgba(64, 64, 120, 140, 200);
    const result = nonOwner.evaluate({
      atMs: 0,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    });
    expect(result.status).toBe("non_owner");
    expect(result.similarity).toBeCloseTo(0);
    expect(result.ownerFaceIndex).toBeUndefined();

    const multi = queuedEmbedder([
      [0, 1, 0, 0],
      [0.9, 0.1, 0.1, 0],
    ]);
    const multiGate = createOwnerFaceGate({
      embedder: multi.embedder,
      embedding: owner,
      margin: 0.05,
    });
    const multiResult = multiGate.evaluate({
      atMs: 0,
      faces: [
        { landmarks: testLandmarks(0.2), faceBox: FACE_BOX_B },
        { landmarks: testLandmarks(-0.2), faceBox: FACE_BOX_A },
      ],
      width: 64,
      height: 64,
      rgba,
    });
    expect(multiResult.status).toBe("matched");
    expect(multiResult.ownerFaceIndex).toBe(1);
    expect(multiResult.similarity).toBeGreaterThan(0.9);
  });

  test("applies a margin between competing similar faces", () => {
    const owner = makeEmbedding(l2Normalize([1, 0, 0]));
    const closeVectors = [
      [1, 0, 0],
      [0.98, 0.2, 0],
    ];
    const strict = queuedEmbedder(closeVectors);
    const strictGate = createOwnerFaceGate({
      embedder: strict.embedder,
      embedding: owner,
      margin: 0.05,
    });
    const rgba = solidRgba(64, 64, 100, 100, 100);
    const rejected = strictGate.evaluate({
      atMs: 0,
      faces: [
        { landmarks: testLandmarks(), faceBox: FACE_BOX_A },
        { landmarks: testLandmarks(0.1), faceBox: FACE_BOX_B },
      ],
      width: 64,
      height: 64,
      rgba,
    });
    expect(rejected.status).toBe("non_owner");

    const relaxed = queuedEmbedder(closeVectors);
    const relaxedGate = createOwnerFaceGate({
      embedder: relaxed.embedder,
      embedding: owner,
      margin: 0.01,
    });
    const accepted = relaxedGate.evaluate({
      atMs: 0,
      faces: [
        { landmarks: testLandmarks(), faceBox: FACE_BOX_A },
        { landmarks: testLandmarks(0.1), faceBox: FACE_BOX_B },
      ],
      width: 64,
      height: 64,
      rgba,
    });
    expect(accepted.status).toBe("matched");
    expect(accepted.ownerFaceIndex).toBe(0);
  });

  test("keeps sticky tracking when face order changes between verifications", () => {
    const rig = queuedEmbedder([
      [1, 0, 0],
      [0, 1, 0],
      [0, 1, 0],
      [1, 0, 0],
    ]);
    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
    });
    const rgba = solidRgba(64, 64, 10, 20, 30);
    const matched = gate.evaluate({
      atMs: 0,
      faces: [
        { landmarks: testLandmarks(), faceBox: FACE_BOX_A },
        { landmarks: testLandmarks(0.1), faceBox: FACE_BOX_B },
      ],
      width: 64,
      height: 64,
      rgba,
    });
    expect(matched.status).toBe("matched");
    expect(matched.ownerFaceIndex).toBe(0);

    const reordered = gate.evaluate({
      atMs: 66,
      faces: [
        { landmarks: testLandmarks(0.1), faceBox: FACE_BOX_B },
        { landmarks: testLandmarks(), faceBox: FACE_BOX_A },
      ],
      width: 64,
      height: 64,
      rgba,
    });
    expect(reordered.status).toBe("matched");
    expect(reordered.ownerFaceIndex).toBe(1);
    expect(rig.calls()).toBe(2);
  });

  test("handles asynchronous embedders and tracks pending verification", async () => {
    let calls = 0;
    let resolveEmbed: ((vector: readonly number[]) => void) | undefined;
    const asyncEmbedder: FaceEmbedder = {
      embed() {
        calls += 1;
        return new Promise((resolve) => {
          resolveEmbed = resolve;
        });
      },
    };
    const gate = createOwnerFaceGate({
      embedder: asyncEmbedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
    });
    const rgba = solidRgba(64, 64, 10, 20, 30);
    const frame = {
      atMs: 0,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    };
    const pending = gate.evaluate(frame);
    expect(pending.status).toBe("non_owner");
    expect(gate.needsPixels(0)).toBe(false);
    expect(calls).toBe(1);
    resolveEmbed?.([1, 0, 0]);
    await Bun.sleep(0);
    const resolved = gate.evaluate({ ...frame, atMs: 66 });
    expect(resolved.status).toBe("matched");
    expect(resolved.ownerFaceIndex).toBe(0);
    expect(calls).toBe(1);
  });

  test("revokes sticky owner match when async re-verification sees a stranger in the same box", async () => {
    const resolvers: Array<(vector: readonly number[]) => void> = [];
    const seenTensors: Float32Array[] = [];
    const asyncEmbedder: FaceEmbedder = {
      normalize: "raw",
      embed(tensor) {
        seenTensors.push(new Float32Array(tensor));
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
    const gate = createOwnerFaceGate({
      embedder: asyncEmbedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
      occlusionGraceMs: 1_000,
    });
    const rgba = solidRgba(64, 64, 200, 120, 40);
    const frame = {
      atMs: 0,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    };

    expect(gate.evaluate(frame).status).toBe("non_owner");
    expect(resolvers).toHaveLength(1);
    // Raw SFace normalization preserves [0..255] channel values instead of [-1..1].
    expect(Math.max(...seenTensors[0]!)).toBeGreaterThan(100);

    resolvers[0]!([1, 0, 0]);
    await Bun.sleep(0);
    expect(gate.evaluate({ ...frame, atMs: 66 }).status).toBe("matched");

    // Next re-verify triggers asynchronously in the exact same bounding box.
    expect(gate.evaluate({ ...frame, atMs: 600 }).status).toBe("matched");
    expect(resolvers).toHaveLength(2);

    // Async re-verification completes with a stranger vector on an earlier frame timestamp (600ms),
    // then the next frame arrives at 666ms -> sticky match MUST be revoked immediately.
    resolvers[1]!([0, 1, 0]);
    await Bun.sleep(0);
    const revoked = gate.evaluate({ ...frame, atMs: 666 });
    expect(revoked.status).toBe("non_owner");
    expect(revoked.similarity).toBeCloseTo(0, 5);
    expect(gate.evaluate({ ...frame, atMs: 733 }).status).toBe("non_owner");
  });

  test("clears stale verification after no_face so a stranger in the same box never leaks while async verification is pending", async () => {
    const resolvers: Array<(vector: readonly number[]) => void> = [];
    const asyncEmbedder: FaceEmbedder = {
      embed() {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
    const gate = createOwnerFaceGate({
      embedder: asyncEmbedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
      occlusionGraceMs: 1_000,
    });
    const rgba = solidRgba(64, 64, 120, 120, 120);
    const faceFrame = (atMs: number) => ({
      atMs,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    });

    // Owner matches at t=0..66.
    gate.evaluate(faceFrame(0));
    resolvers[0]!([1, 0, 0]);
    await Bun.sleep(0);
    expect(gate.evaluate(faceFrame(66)).status).toBe("matched");

    // Owner leaves past occlusionGraceMs -> no_face clears stale verification.
    expect(gate.evaluate({ atMs: 1_200, faces: [], ...FRAME_SIZE }).status).toBe("no_face");

    // Stranger sits in the exact same bounding box while async verification is pending -> must fail closed.
    const pendingStranger = gate.evaluate(faceFrame(1_250));
    expect(pendingStranger.status).toBe("non_owner");
    expect(resolvers).toHaveLength(2);
    resolvers[1]!([0, 1, 0]);
    await Bun.sleep(0);
    expect(gate.evaluate(faceFrame(1_316)).status).toBe("non_owner");
  });

  test("expires sticky verification and fails closed when async re-verification rejects or stalls past the freshness ceiling", async () => {
    let calls = 0;
    const rejectingEmbedder: FaceEmbedder = {
      embed() {
        calls += 1;
        if (calls === 1) return Promise.resolve([1, 0, 0]);
        return Promise.reject(new Error("session failed"));
      },
    };
    const gate = createOwnerFaceGate({
      embedder: rejectingEmbedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
      occlusionGraceMs: 1_000,
    });
    const rgba = solidRgba(64, 64, 120, 120, 120);
    const frame = (atMs: number) => ({
      atMs,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    });

    gate.evaluate(frame(0));
    await Bun.sleep(0);
    expect(gate.evaluate(frame(66)).status).toBe("matched");

    // Re-verification at t=500 fails, resetting lastVerifyAtMs while keeping match only within freshness ceiling.
    expect(gate.evaluate(frame(500)).status).toBe("matched");
    await Bun.sleep(0);

    // Past maxVerifyAgeMs (1_500 ms), stale verification and matchedTrack expire -> fails closed.
    const expired = gate.evaluate(frame(1_600));
    expect(expired.status).toBe("non_owner");
    await Bun.sleep(0);

    // Also verify a permanently stalled async re-verification fails closed past freshness ceiling.
    let stallCalls = 0;
    const stallingEmbedder: FaceEmbedder = {
      embed() {
        stallCalls += 1;
        if (stallCalls === 1) return Promise.resolve([1, 0, 0]);
        return new Promise(() => {
          // Intentionally never settles.
        });
      },
    };
    const stallGate = createOwnerFaceGate({
      embedder: stallingEmbedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
      occlusionGraceMs: 1_000,
    });
    stallGate.evaluate(frame(0));
    await Bun.sleep(0);
    expect(stallGate.evaluate(frame(66)).status).toBe("matched");
    expect(stallGate.evaluate(frame(500)).status).toBe("matched");
    expect(stallGate.evaluate(frame(1_600)).status).toBe("non_owner");
  });

  test("reports occluded when the tracked owner face drops, then no_face after grace", () => {
    const rig = queuedEmbedder([[1, 0, 0]]);
    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
      occlusionGraceMs: 1_000,
    });
    const rgba = solidRgba(64, 64, 10, 20, 30);
    expect(
      gate.evaluate({
        atMs: 0,
        faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
        width: 64,
        height: 64,
        rgba,
      }).status,
    ).toBe("matched");
    expect(gate.evaluate({ atMs: 100, faces: [], ...FRAME_SIZE })).toEqual({
      status: "occluded",
      faceCount: 0,
    });
    expect(gate.evaluate({ atMs: 1_200, faces: [], ...FRAME_SIZE })).toEqual({
      status: "no_face",
      faceCount: 0,
    });
    expect(
      gate.evaluate({
        atMs: 1_300,
        faces: [{ landmarks: testLandmarks().slice(0, 10), faceBox: FACE_BOX_A }],
        width: 64,
        height: 64,
        rgba,
      }).status,
    ).toBe("occluded");
  });

  test("returns occluded when the tracked face is covered and non_owner for wrong faces", () => {
    const vectors = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const rig = queuedEmbedder(vectors);
    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
      reverifyIntervalMs: 500,
      occlusionGraceMs: 1_000,
    });
    const rgba = solidRgba(64, 64, 10, 20, 30);
    expect(
      gate.evaluate({
        atMs: 0,
        faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
        width: 64,
        height: 64,
        rgba,
      }).status,
    ).toBe("matched");
    // Face box jumps away while verification is not due -> occluded during grace.
    expect(
      gate.evaluate({
        atMs: 66,
        faces: [{ landmarks: testLandmarks(0.3), faceBox: FACE_BOX_B }],
        width: 64,
        height: 64,
        rgba,
      }).status,
    ).toBe("occluded");
    // Once verification runs and sees a stranger -> non_owner.
    const stranger = gate.evaluate({
      atMs: 500,
      faces: [{ landmarks: testLandmarks(0.3), faceBox: FACE_BOX_B }],
      width: 64,
      height: 64,
      rgba,
    });
    expect(stranger.status).toBe("non_owner");
  });

  test("supports updating embedding and enabled state", () => {
    const rig = queuedEmbedder([[1, 0, 0]]);
    const gate = createOwnerFaceGate({
      embedder: rig.embedder,
      embedding: makeEmbedding([1, 0, 0]),
    });
    const rgba = solidRgba(64, 64, 10, 20, 30);
    const frame = {
      atMs: 0,
      faces: [{ landmarks: testLandmarks(), faceBox: FACE_BOX_A }],
      width: 64,
      height: 64,
      rgba,
    };
    expect(gate.evaluate(frame).status).toBe("matched");
    gate.setEnabled(false);
    expect(gate.isEnabled()).toBe(false);
    expect(gate.evaluate(frame).status).toBe("disabled");
    gate.setEnabled(true);
    expect(gate.needsPixels(10)).toBe(true);
    gate.setEmbedding(null);
    expect(gate.currentEmbedding()).toBeNull();
    expect(gate.evaluate({ ...frame, atMs: 100 }).status).toBe("unenrolled");
    expect(validateOwnerEmbedding(makeEmbedding([1, 0]))).not.toBeNull();
    expect(validateOwnerEmbedding({ ...makeEmbedding([1, 0]), dims: 3 })).toBeNull();
  });
});

describe("createOwnerEnroller", () => {
  test("rejects degenerate, mismatched, and inconsistent samples", () => {
    const enroller = createOwnerEnroller({
      minSamples: 5,
      maxConsistencySpread: 0.1,
      model: "test-embedder",
      dims: 3,
      now: () => new Date("2026-02-03T04:05:06.000Z"),
    });
    expect(enroller.addSample([]).reason).toBe("degenerate");
    expect(enroller.addSample([0, 0, 0]).reason).toBe("degenerate");
    expect(enroller.addSample([1, Number.NaN, 0]).reason).toBe("degenerate");
    expect(enroller.addSample([1, 0]).reason).toBe("dimension-mismatch");

    expect(enroller.addSample([1, 0, 0]).accepted).toBe(true);
    const inconsistent = enroller.addSample([0, 1, 0]);
    expect(inconsistent.accepted).toBe(false);
    expect(inconsistent.reason).toBe("inconsistent");
    expect(inconsistent.spread).toBeCloseTo(1);
  });

  test("builds a normalized averaged OwnerEmbedding once enough samples are collected", () => {
    const enroller = createOwnerEnroller({
      minSamples: 3,
      model: "test-embedder",
      now: () => new Date("2026-02-03T04:05:06.000Z"),
    });
    expect(enroller.build()).toBeNull();
    expect(enroller.progress()).toEqual({ count: 0, required: 3, ready: false });
    expect(enroller.addSample([2, 0, 0]).accepted).toBe(true);
    expect(enroller.addSample([1.8, 0.2, 0]).accepted).toBe(true);
    expect(enroller.build()).toBeNull();
    expect(enroller.addSample([2, 0.1, 0]).accepted).toBe(true);
    expect(enroller.progress()).toEqual({ count: 3, required: 3, ready: true });

    const embedding = enroller.build();
    expect(embedding).not.toBeNull();
    expect(embedding!.version).toBe(1);
    expect(embedding!.model).toBe("test-embedder");
    expect(embedding!.dims).toBe(3);
    expect(embedding!.enrolledAt).toBe("2026-02-03T04:05:06.000Z");
    expect(embedding!.vector).toHaveLength(3);
    const norm = Math.hypot(...embedding!.vector);
    expect(norm).toBeCloseTo(1, 6);
    expect(embedding!.vector[0]).toBeGreaterThan(0.99);

    enroller.reset();
    expect(enroller.progress()).toEqual({ count: 0, required: 3, ready: false });
    expect(enroller.build()).toBeNull();
  });
});

describe("owner embedding storage", () => {
  test("writes atomically with 0600 mode, reads back, and deletes", async () => {
    const files = new Map<string, string>();
    const calls: Array<{ op: string; path: string; mode?: number }> = [];
    let renameCount = 0;
    const fakeFs: OwnerEmbeddingFs = {
      async mkdir(path, options) {
        calls.push({ op: "mkdir", path, mode: options.mode });
      },
      async writeFile(path, data, options) {
        calls.push({ op: "writeFile", path, mode: options.mode });
        if (options.encoding !== "utf8") throw new Error("expected utf8");
        files.set(path, data);
      },
      async rename(oldPath, newPath) {
        renameCount += 1;
        calls.push({ op: "rename", path: `${oldPath}->${newPath}` });
        const data = files.get(oldPath);
        if (data === undefined) throw new Error("ENOENT");
        files.delete(oldPath);
        files.set(newPath, data);
      },
      async readFile(path) {
        const data = files.get(path);
        if (data === undefined) {
          const error = new Error("missing") as Error & { code: string };
          error.code = "ENOENT";
          throw error;
        }
        return data;
      },
      async unlink(path) {
        if (!files.delete(path)) {
          const error = new Error("missing") as Error & { code: string };
          error.code = "ENOENT";
          throw error;
        }
      },
      async chmod(path, mode) {
        calls.push({ op: "chmod", path, mode });
      },
    };
    const path = "/tmp/overseer-camera-affect/owner-embedding.json";
    const embedding = makeEmbedding(l2Normalize([1, 2, 3]));
    await saveOwnerEmbedding(path, embedding, { fs: fakeFs });
    expect(renameCount).toBe(1);
    expect(calls.find((call) => call.op === "mkdir")).toEqual({
      op: "mkdir",
      path: "/tmp/overseer-camera-affect",
      mode: 0o700,
    });
    const write = calls.find((call) => call.op === "writeFile")!;
    expect(write.mode).toBe(0o600);
    expect(write.path).toContain("owner-embedding.json.");
    expect(write.path.endsWith(".tmp")).toBe(true);
    expect(calls.filter((call) => call.op === "chmod").every((call) => call.mode === 0o600)).toBe(
      true,
    );
    expect(files.size).toBe(1);
    expect([...files.keys()][0]).toBe(path);

    const loaded = await loadOwnerEmbedding(path, { fs: fakeFs });
    expect(loaded).not.toBeNull();
    expect(loaded!.vector).toHaveLength(3);
    expect(loaded!.model).toBe("test-model");

    expect(await deleteOwnerEmbedding(path, { fs: fakeFs })).toBe(true);
    expect(await deleteOwnerEmbedding(path, { fs: fakeFs })).toBe(false);
    expect(await loadOwnerEmbedding(path, { fs: fakeFs })).toBeNull();

    files.set(path, "not json");
    expect(await loadOwnerEmbedding(path, { fs: fakeFs })).toBeNull();
    files.set(path, JSON.stringify({ ...embedding, vector: [0, 0, 0] }));
    expect(await loadOwnerEmbedding(path, { fs: fakeFs })).toBeNull();
    await expect(
      saveOwnerEmbedding(path, { ...embedding, vector: [0, 0, 0] }, { fs: fakeFs }),
    ).rejects.toThrow("Invalid owner embedding");
  });

  test("cleans up the temporary file when an atomic write fails", async () => {
    const files = new Map<string, string>();
    const fakeFs: OwnerEmbeddingFs = {
      async mkdir() {},
      async writeFile(path, data) {
        files.set(path, data);
      },
      async rename() {
        throw new Error("disk full");
      },
      async readFile() {
        throw new Error("unused");
      },
      async unlink(path) {
        files.delete(path);
      },
    };
    await expect(
      saveOwnerEmbedding("/tmp/x/owner.json", makeEmbedding([1, 0]), { fs: fakeFs }),
    ).rejects.toThrow("disk full");
    expect(files.size).toBe(0);
  });

  test("writes a 0600 file on the real filesystem", async () => {
    const directory = await mkdtemp(join(tmpdir(), "overseer-owner-"));
    try {
      const path = join(directory, "owner-embedding.json");
      const embedding = makeEmbedding(l2Normalize([0.5, 0.25, 0.75]));
      await saveOwnerEmbedding(path, embedding);
      const info = await stat(path);
      expect(info.mode & 0o777).toBe(0o600);
      const loaded = await loadOwnerEmbedding(path);
      expect(loaded).not.toBeNull();
      expect(loaded!.model).toBe("test-model");
      expect(loaded!.vector).toHaveLength(3);
      expect(loaded?.pairedRevision).toBeUndefined();
      await saveOwnerEmbedding(path, embedding, { pairedRevision: "opt-in" });
      const shared = await loadOwnerEmbedding(path);
      expect(shared?.pairedRevision).toBe("opt-in");
      // Re-enrollment or opt-out never inherits the previous consent, even with the same input.
      await saveOwnerEmbedding(path, shared!);
      expect((await loadOwnerEmbedding(path))?.pairedRevision).toBeUndefined();
      expect(await deleteOwnerEmbedding(path)).toBe(true);
      expect(await loadOwnerEmbedding(path)).toBeNull();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("loadOnnxFaceEmbedder", () => {
  test("runs the session with an NCHW 112x112 float tensor", async () => {
    const tensorCalls: Array<{ type: string; len: number; dims: readonly number[] }> = [];
    const runInputs: Record<string, unknown>[] = [];
    let released = 0;
    class FakeTensor {
      constructor(type: string, data: Float32Array, dims: readonly number[]) {
        tensorCalls.push({ type, len: data.length, dims });
        this.data = data;
      }
      data: Float32Array;
    }
    const session = {
      async run(feeds: Record<string, unknown>) {
        runInputs.push(feeds);
        return { embedding: { data: Float32Array.from([0.75, -0.5, 0.25]) } };
      },
      release() {
        released += 1;
      },
    };
    const embedder = loadOnnxFaceEmbedder({
      modelUrl: "https://local.test/models/sface.onnx?x=1",
      inputName: "images",
      runtime: {
        Tensor: FakeTensor as unknown as new (
          type: "float32",
          data: Float32Array,
          dims: readonly number[],
        ) => unknown,
        InferenceSession: { create: async () => session },
      },
      session,
    });
    expect(embedder.model).toBe("sface.onnx");
    const tensor = new Float32Array(FACE_CROP_PIXELS * 3);
    const embedding = await embedder.embed(tensor);
    expect(embedding).toEqual([0.75, -0.5, 0.25]);
    expect(tensorCalls).toEqual([
      { type: "float32", len: FACE_CROP_PIXELS * 3, dims: [1, 3, 112, 112] },
    ]);
    expect(runInputs).toHaveLength(1);
    expect("images" in runInputs[0]!).toBe(true);
    await embedder.close();
    expect(released).toBe(1);
    await expect(embedder.embed(tensor)).rejects.toThrow("closed");
  });

  test("lazily loads onnxruntime-web and creates the session", async () => {
    let loaderCalls = 0;
    let createArgs: { model: string; options: Record<string, unknown> | undefined } | undefined;
    const embedder = loadOnnxFaceEmbedder({
      modelUrl: "/models/arcface-w600k.onnx",
      executionProviders: ["webgpu", "wasm"],
      modelName: "arcface-w600k",
      moduleLoader: async () => {
        loaderCalls += 1;
        return {
          Tensor: class {
            data: Float32Array;
            constructor(_type: string, data: Float32Array) {
              this.data = data;
            }
          },
          InferenceSession: {
            async create(model: string, options?: Record<string, unknown>) {
              createArgs = { model, options };
              return {
                async run() {
                  return { identity: { data: new Float32Array([1, 0, 0, 0]) } };
                },
              };
            },
          },
        };
      },
    });
    expect(loaderCalls).toBe(0);
    await embedder.ready();
    expect(loaderCalls).toBe(1);
    expect(createArgs?.model).toBe("/models/arcface-w600k.onnx");
    expect(createArgs?.options).toEqual({
      executionProviders: ["webgpu", "wasm"],
      logSeverityLevel: 3,
    });
    expect(await embedder.embed(new Float32Array(10))).toEqual([1, 0, 0, 0]);
    expect(loaderCalls).toBe(1);
  });

  test("fails cleanly for a missing module, missing model, or bad output", async () => {
    const broken = loadOnnxFaceEmbedder({
      modelUrl: "/model.onnx",
      moduleLoader: async () => ({}),
    });
    await expect(broken.ready()).rejects.toThrow("onnxruntime-web");

    const noModel = loadOnnxFaceEmbedder({
      runtime: {
        Tensor: Float32Array as unknown as new (
          type: "float32",
          data: Float32Array,
          dims: readonly number[],
        ) => unknown,
        InferenceSession: {
          async create() {
            return {
              async run() {
                return {};
              },
            };
          },
        },
      },
    });
    await expect(noModel.ready()).rejects.toThrow("modelUrl");

    const badOutput = loadOnnxFaceEmbedder({
      modelUrl: "/model.onnx",
      session: {
        async run() {
          return { output: { data: Float32Array.from([1, Number.NaN]) } };
        },
      },
      runtime: {
        Tensor: Float32Array as unknown as new (
          type: "float32",
          data: Float32Array,
          dims: readonly number[],
        ) => unknown,
        InferenceSession: {
          async create() {
            return {
              async run() {
                return {};
              },
            };
          },
        },
      },
    });
    await expect(badOutput.embed(new Float32Array(4))).rejects.toThrow("non-finite");
  });

  test("configures local overseer-onnx://wasm/, SFace raw normalization, dynamic input/output names, and safe byte copies", async () => {
    const wasmEnv: {
      wasmPaths?: string | Record<string, string>;
      numThreads?: number;
      proxy?: boolean;
    } = {};
    let seenFeedKey: string | undefined;
    let released = 0;
    const callerBytes = Uint8Array.of(9, 8, 7, 6);

    const embedder = loadOnnxFaceEmbedder({
      modelBytes: callerBytes,
      modelName: "face_recognition_sface_2021dec.onnx",
      moduleLoader: async () => ({
        env: { wasm: wasmEnv },
        Tensor: class FakeTensor {
          constructor(
            readonly type: string,
            readonly data: Float32Array,
            readonly dims: readonly number[],
          ) {}
        },
        InferenceSession: {
          async create(model: string | Uint8Array) {
            if (model instanceof Uint8Array) {
              // Simulate ORT transferring/detaching the buffer passed to create().
              structuredClone(model, { transfer: [model.buffer] });
            }
            return {
              inputNames: ["data"],
              outputNames: ["fc1"],
              async run(feeds: Record<string, unknown>) {
                seenFeedKey = Object.keys(feeds)[0];
                return { fc1: { data: Float32Array.from([0.5, 0.5, 0.5, 0.5]) } };
              },
              async release() {
                released += 1;
              },
            };
          },
        },
      }),
    });

    expect(embedder.normalize).toBe("raw");
    const vec = await embedder.embed(new Float32Array(112 * 112 * 3));
    expect(wasmEnv).toEqual({
      wasmPaths: "overseer-onnx://wasm/",
      numThreads: 1,
      proxy: false,
    });
    expect(seenFeedKey).toBe("data");
    expect(vec).toEqual([0.5, 0.5, 0.5, 0.5]);
    expect([...callerBytes]).toEqual([9, 8, 7, 6]);
    await embedder.close();
    expect(released).toBe(1);
  });

  test("serializes concurrent embed() calls, deduplicates moduleLoader, and waits for in-flight work before release on close()", async () => {
    let loaderCalls = 0;
    let createCalls = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let released = 0;
    const runResolvers: Array<() => void> = [];

    const embedder = loadOnnxFaceEmbedder({
      modelBytes: Uint8Array.of(1, 2, 3, 4),
      modelName: "face_recognition_sface_2021dec.onnx",
      moduleLoader: async () => {
        loaderCalls += 1;
        await Bun.sleep(5);
        return {
          Tensor: class FakeTensor {
            constructor(
              readonly type: string,
              readonly data: Float32Array,
              readonly dims: readonly number[],
            ) {}
          },
          InferenceSession: {
            async create() {
              createCalls += 1;
              return {
                inputNames: ["data"],
                outputNames: ["fc1"],
                async run() {
                  inFlight += 1;
                  maxInFlight = Math.max(maxInFlight, inFlight);
                  await new Promise<void>((resolve) => {
                    runResolvers.push(resolve);
                  });
                  inFlight -= 1;
                  return { fc1: { data: Float32Array.from([1, 0, 0, 0]) } };
                },
                async release() {
                  expect(inFlight).toBe(0);
                  released += 1;
                },
              };
            },
          },
        };
      },
    });

    const tensor = new Float32Array(112 * 112 * 3);
    const p1 = embedder.embed(tensor);
    const p2 = embedder.embed(tensor);
    const p3 = embedder.embed(tensor);

    // Wait for the first run to enter while p2 and p3 remain queued.
    while (runResolvers.length < 1) await Bun.sleep(1);
    expect(loaderCalls).toBe(1);
    expect(createCalls).toBe(1);
    expect(inFlight).toBe(1);

    // Finish p1, let p2 start, then call close() while p2 is in flight and p3 is still queued.
    runResolvers[0]!();
    expect(await p1).toEqual([1, 0, 0, 0]);
    while (runResolvers.length < 2) await Bun.sleep(1);
    expect(inFlight).toBe(1);

    let closeFinished = false;
    const closePromise = embedder.close().then(() => {
      closeFinished = true;
    });
    await Bun.sleep(5);
    expect(released).toBe(0);
    expect(closeFinished).toBe(false);

    // Finishing p2 lets p3 reject immediately without invoking run(), then release() runs once.
    runResolvers[1]!();
    expect(await p2).toEqual([1, 0, 0, 0]);
    await expect(p3).rejects.toThrow("closed");
    await closePromise;
    expect(maxInFlight).toBe(1);
    expect(runResolvers).toHaveLength(2);
    expect(released).toBe(1);
  });

  test("waits for an in-flight InferenceSession.create() and releases it cleanly when close() races init", async () => {
    let released = 0;
    let resolveCreate: (() => void) | undefined;
    let markCreateEntered: (() => void) | undefined;
    const createEntered = new Promise<void>((resolve) => {
      markCreateEntered = resolve;
    });
    const embedder = loadOnnxFaceEmbedder({
      modelBytes: Uint8Array.of(5, 6, 7, 8),
      modelName: "face_recognition_sface_2021dec.onnx",
      moduleLoader: async () => ({
        Tensor: Float32Array as unknown as new (
          type: "float32",
          data: Float32Array,
          dims: readonly number[],
        ) => unknown,
        InferenceSession: {
          async create() {
            await new Promise<void>((resolve) => {
              resolveCreate = resolve;
              markCreateEntered?.();
            });
            return {
              async run() {
                return { fc1: { data: Float32Array.from([1, 0]) } };
              },
              async release() {
                released += 1;
              },
            };
          },
        },
      }),
    });

    const readyPromise = embedder.ready();
    await createEntered;

    let closeResolved = false;
    const closePromise = embedder.close().then(() => {
      closeResolved = true;
    });
    await Bun.sleep(5);
    expect(closeResolved).toBe(false);
    expect(released).toBe(0);

    resolveCreate?.();
    await expect(readyPromise).rejects.toThrow("closed");
    await closePromise;
    expect(closeResolved).toBe(true);
    expect(released).toBe(1);
  });
});
