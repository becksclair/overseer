import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SFACE_MODEL_NAME,
  FACE_CROP_PIXELS,
  FACE_CROP_RGB_BYTES,
  l2Normalize,
  ownerFaceLabelFromBox,
  type FaceEmbedder,
  type OwnerEmbedding,
  type OwnerFaceBox,
} from "@overseer/camera-vision";
import type { NativeIdentityHintPost } from "./live-camera.ts";
import {
  createMobileOwnerIdentityMatcher,
  decodeBase64CropRgb112,
} from "./owner-identity-matcher.ts";

function makeOwnerEmbedding(vector: readonly number[]): OwnerEmbedding {
  return {
    version: 1,
    model: DEFAULT_SFACE_MODEL_NAME,
    dims: vector.length,
    vector: l2Normalize(vector),
    enrolledAt: "2026-12-19T00:00:00.000Z",
  };
}

function encodeSolidCrop112(r: number, g: number, b: number): string {
  const bytes = new Uint8Array(FACE_CROP_RGB_BYTES);
  for (let i = 0; i < FACE_CROP_PIXELS; i += 1) {
    bytes[i * 3] = r;
    bytes[i * 3 + 1] = g;
    bytes[i * 3 + 2] = b;
  }
  return Buffer.from(bytes).toString("base64");
}

function makeFakeSfaceEmbedder(vectorByRed: Record<number, readonly number[]>) {
  let embedCalls = 0;
  let closed = false;
  const embedder: FaceEmbedder & { close(): Promise<void> } = {
    model: DEFAULT_SFACE_MODEL_NAME,
    normalize: "raw",
    async embed(tensor) {
      embedCalls += 1;
      const r = Math.round(tensor[0] ?? 0);
      return vectorByRed[r] ?? [0, 1, 0, 0];
    },
    async close() {
      closed = true;
    },
  };
  return {
    embedder,
    embedCalls: () => embedCalls,
    closed: () => closed,
  };
}

const LEFT_BOX: OwnerFaceBox = { xMin: 0.05, yMin: 0.2, xMax: 0.28, yMax: 0.65 };
const CENTER_BOX: OwnerFaceBox = { xMin: 0.38, yMin: 0.2, xMax: 0.62, yMax: 0.65 };
const RIGHT_BOX: OwnerFaceBox = { xMin: 0.72, yMin: 0.2, xMax: 0.95, yMax: 0.65 };

describe("createMobileOwnerIdentityMatcher", () => {
  test("scenario 3: 0 or 1 face stays completely idle (zero embedder init, zero decode, zero network)", async () => {
    let profileLoads = 0;
    let modelLoads = 0;
    let embedderCreates = 0;
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => {
        profileLoads += 1;
        return makeOwnerEmbedding([1, 0, 0, 0]);
      },
      loadEmbedderModel: async () => {
        modelLoads += 1;
        return { embedderBytes: new Uint8Array([1, 2, 3]) };
      },
      createEmbedder: async () => {
        embedderCreates += 1;
        return fake.embedder;
      },
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const zeroRes = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 0,
      boxes: [],
      cropsRgb112: [],
      atMs: 100,
    });
    const oneRes = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 1,
      boxes: [CENTER_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 10, 10)],
      atMs: 250,
    });

    expect(zeroRes).toBeNull();
    expect(oneRes).toBeNull();
    expect(profileLoads).toBe(0);
    expect(modelLoads).toBe(0);
    expect(embedderCreates).toBe(0);
    expect(fake.embedCalls()).toBe(0);
    expect(matcher.isEmbedderLoaded()).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("scenario 1: matches known Bex among 3 faces, emits exact ownerFaceIndex + ownerBox (left/center/right) and strips crops", async () => {
    let clockMs = 10_000;
    let embedderCreates = 0;
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const fake = makeFakeSfaceEmbedder({
      10: [0, 1, 0, 0], // stranger 1 (cosine 0.0)
      200: [0.96, 0.28, 0, 0], // Bex (cosine 0.96 >= 0.42)
      20: [0, 0, 1, 0], // stranger 2 (cosine 0.0)
    });

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({
        embedderBytes: new Uint8Array([9, 8, 7]),
        embedderModelName: DEFAULT_SFACE_MODEL_NAME,
      }),
      createEmbedder: async () => {
        embedderCreates += 1;
        return fake.embedder;
      },
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      now: () => clockMs,
    });

    // Bex is on the right (index 2).
    const first = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 3,
      boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(20, 0, 0),
        encodeSolidCrop112(200, 0, 0),
      ],
      atMs: 500,
    });

    expect(embedderCreates).toBe(1);
    expect(matcher.isEmbedderLoaded()).toBe(true);
    expect(fake.embedCalls()).toBe(3);
    expect(first).toEqual({
      faceCount: 3,
      ownerFaceIndex: 2,
      ownerBox: RIGHT_BOX,
      atMs: 500,
    });
    expect(ownerFaceLabelFromBox(first!.ownerBox)).toBe("right");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.cameraId).toBe("cam-mobile-1");
    // Privacy check: cropsRgb112 and boxes never leave the device.
    expect("cropsRgb112" in sent[0]!.hint).toBe(false);
    expect("boxes" in sent[0]!.hint).toBe(false);

    // 2s min-interval suppression + IoU tracking between ~2 Hz re-verifications (no re-embed at +200ms).
    clockMs += 200;
    const withinMinInterval = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 3,
      boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(20, 0, 0),
        encodeSolidCrop112(200, 0, 0),
      ],
      atMs: 700,
    });
    expect(withinMinInterval).toBeNull();
    expect(fake.embedCalls()).toBe(3); // Tracked via box IoU without re-embedding!
    expect(sent).toHaveLength(1);

    // Same key within 5s cooldown (at +2500ms) is still suppressed even after re-verification.
    clockMs += 2_300;
    const sameKeyCooldown = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 3,
      boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(20, 0, 0),
        encodeSolidCrop112(200, 0, 0),
      ],
      atMs: 3_000,
    });
    expect(sameKeyCooldown).toBeNull();
    expect(fake.embedCalls()).toBe(6); // Re-verified after >= 500ms.
    expect(sent).toHaveLength(1);

    // Bex moves to the left (index 0) after >= 2s min interval -> key changes -> emits immediately!
    clockMs += 2_100;
    const movedLeft = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 5_100,
    });
    expect(movedLeft).toEqual({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: LEFT_BOX,
      atMs: 5_100,
    });
    expect(ownerFaceLabelFromBox(movedLeft!.ownerBox)).toBe("left");
    expect(sent).toHaveLength(2);

    // Same key again after >= 5s cooldown -> emits refresh!
    clockMs += 5_100;
    const afterCooldown = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 10_200,
    });
    expect(afterCooldown).toEqual({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: LEFT_BOX,
      atMs: 10_200,
    });
    expect(sent).toHaveLength(3);

    await matcher.dispose();
    expect(fake.closed()).toBe(true);
    expect(matcher.isEmbedderLoaded()).toBe(false);
  });

  test("scenario 2: unknown group of 2+ faces (all cosine < 0.42) never guesses and omits ownerFaceIndex/ownerBox", async () => {
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const fake = makeFakeSfaceEmbedder({
      10: [0.3, 0.95, 0, 0], // cosine ~0.30 < 0.42
      20: [0.1, 0.99, 0, 0], // cosine ~0.10 < 0.42
    });

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1, 2, 3]) }),
      createEmbedder: async () => fake.embedder,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const result = await matcher.handleEvent({
      cameraId: "cam-mobile-2",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(10, 0, 0), encodeSolidCrop112(20, 0, 0)],
      atMs: 800,
    });

    expect(result).toEqual({ faceCount: 2, atMs: 800 });
    expect(result?.ownerFaceIndex).toBeUndefined();
    expect(result?.ownerBox).toBeUndefined();
    expect(sent).toEqual([{ cameraId: "cam-mobile-2", hint: { faceCount: 2, atMs: 800 } }]);
  });

  test("unenrolled user never loads ONNX embedder and emits unidentified multi-face hint", async () => {
    let modelLoads = 0;
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => null,
      loadEmbedderModel: async () => {
        modelLoads += 1;
        return { embedderBytes: new Uint8Array([1, 2, 3]) };
      },
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const result = await matcher.handleEvent({
      cameraId: "cam-mobile-3",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 400,
    });

    expect(modelLoads).toBe(0);
    expect(matcher.isEmbedderLoaded()).toBe(false);
    expect(result).toEqual({ faceCount: 2, atMs: 400 });
    expect(sent).toHaveLength(1);
  });

  test("decodeBase64CropRgb112 validates exact 112x112x3 byte length", () => {
    const valid = encodeSolidCrop112(11, 22, 33);
    const decoded = decodeBase64CropRgb112(valid);
    expect(decoded?.length).toBe(FACE_CROP_RGB_BYTES);
    expect(decoded?.[0]).toBe(11);
    expect(decoded?.[1]).toBe(22);
    expect(decoded?.[2]).toBe(33);
    expect(decodeBase64CropRgb112("")).toBeNull();
    expect(decodeBase64CropRgb112(Buffer.from([1, 2, 3]).toString("base64"))).toBeNull();
  });
});
