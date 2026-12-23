import { describe, expect, test } from "bun:test";
import {
  ARCFACE_112_TEMPLATE,
  DEFAULT_OWNER_MATCH_THRESHOLD,
  DEFAULT_SFACE_MODEL_NAME,
  FACE_CROP_PIXELS,
  FACE_CROP_RGB_BYTES,
  FACE_CROP_SIZE,
  applyAffine,
  boundingBoxIou,
  computeSimilarityTransform112,
  cosineSimilarity,
  createAlignedOwnerMatchState,
  createOwnerEnroller,
  createOwnerFaceGate,
  embedAlignedCrop112,
  extract5KeypointsFromFaceLandmarks,
  invertAffine,
  l2Normalize,
  loadOnnxFaceEmbedder,
  matchAlignedFaceCropsToOwner,
  packAlignedRgb112ToTensor,
  validateOwnerEmbedding,
  warpFaceCrop112,
  type FaceEmbedder,
  type FaceLandmark,
  type OnnxRuntimeLike,
  type OnnxSessionLike,
  type OwnerEmbedding,
  type OwnerFaceBox,
} from "./index.ts";

function makeEmbedding(
  vector: readonly number[],
  model = DEFAULT_SFACE_MODEL_NAME,
): OwnerEmbedding {
  return {
    version: 1,
    model,
    dims: vector.length,
    vector: l2Normalize(vector),
    enrolledAt: "2026-12-19T00:00:00.000Z",
  };
}

function makeSolidRgb112(r: number, g: number, b: number): Uint8Array {
  const rgb = new Uint8Array(FACE_CROP_RGB_BYTES);
  for (let i = 0; i < FACE_CROP_PIXELS; i += 1) {
    rgb[i * 3] = r;
    rgb[i * 3 + 1] = g;
    rgb[i * 3 + 2] = b;
  }
  return rgb;
}

function makeGradientFrames112(): { rgba: Uint8Array; rgb: Uint8Array } {
  const rgba = new Uint8Array(FACE_CROP_PIXELS * 4);
  const rgb = new Uint8Array(FACE_CROP_RGB_BYTES);
  for (let y = 0; y < FACE_CROP_SIZE; y += 1) {
    for (let x = 0; x < FACE_CROP_SIZE; x += 1) {
      const idx = y * FACE_CROP_SIZE + x;
      const r = (x * 2 + y) & 0xff;
      const g = (y * 2 + 17) & 0xff;
      const b = ((x + y) * 3) & 0xff;
      rgba[idx * 4] = r;
      rgba[idx * 4 + 1] = g;
      rgba[idx * 4 + 2] = b;
      rgba[idx * 4 + 3] = 255;
      rgb[idx * 3] = r;
      rgb[idx * 3 + 1] = g;
      rgb[idx * 3 + 2] = b;
    }
  }
  return { rgba, rgb };
}

function makeLandmarks478(offsetX = 0): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const set = (index: number, x: number, y: number) => {
    landmarks[index] = { x: x + offsetX, y };
  };
  set(468, 0.44, 0.42);
  set(473, 0.56, 0.42);
  set(1, 0.5, 0.52);
  set(61, 0.45, 0.64);
  set(291, 0.55, 0.64);
  return landmarks;
}

// Distinguishes faces by the red channel of their 112x112 RGB crop.
function channelKeyedEmbedder(vectorByRed: Record<number, readonly number[]>) {
  let calls = 0;
  const embedder: FaceEmbedder = {
    model: DEFAULT_SFACE_MODEL_NAME,
    normalize: "raw",
    async embed(tensor) {
      calls += 1;
      const r = Math.round(tensor[0] ?? 0);
      return vectorByRed[r] ?? [0, 1, 0, 0];
    },
  };
  return { embedder, calls: () => calls };
}

describe("shared owner-face-gate math & tensor packing", () => {
  test("matches desktop ArcFace 112 template and cosine threshold contract", () => {
    expect(DEFAULT_OWNER_MATCH_THRESHOLD).toBe(0.42);
    expect(ARCFACE_112_TEMPLATE).toEqual([
      { x: 38.2946, y: 51.6963 },
      { x: 73.5318, y: 51.5014 },
      { x: 56.0252, y: 71.7366 },
      { x: 41.5493, y: 92.3655 },
      { x: 70.7299, y: 92.2041 },
    ]);
    expect(l2Normalize([3, 4])).toEqual([0.6, 0.8]);
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });

  test("computeSimilarityTransform112 recovers exact rigid similarity transform", () => {
    const scale = 2.5;
    const angle = Math.PI / 12;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const tx = 140;
    const ty = 85;
    const source = ARCFACE_112_TEMPLATE.map((p) => ({
      x: (p.x * cos - p.y * sin) * scale + tx,
      y: (p.x * sin + p.y * cos) * scale + ty,
    }));

    const affine = computeSimilarityTransform112(source);
    const inverse = invertAffine(affine);
    for (let i = 0; i < ARCFACE_112_TEMPLATE.length; i += 1) {
      const mapped = applyAffine(affine, source[i]!.x, source[i]!.y);
      expect(mapped.x).toBeCloseTo(ARCFACE_112_TEMPLATE[i]!.x, 4);
      expect(mapped.y).toBeCloseTo(ARCFACE_112_TEMPLATE[i]!.y, 4);
      const back = applyAffine(inverse, mapped.x, mapped.y);
      expect(back.x).toBeCloseTo(source[i]!.x, 4);
      expect(back.y).toBeCloseTo(source[i]!.y, 4);
    }
  });

  test("packAlignedRgb112ToTensor matches warpFaceCrop112 byte-for-byte for SFace raw NCHW", () => {
    const { rgba, rgb } = makeGradientFrames112();
    const identity = { a: 1, b: 0, tx: 0, c: 0, d: 1, ty: 0 };

    for (const normalize of ["raw", "zeroToOne", "minusOneToOne"] as const) {
      for (const layout of ["NCHW", "NHWC"] as const) {
        const warped = warpFaceCrop112(rgba, FACE_CROP_SIZE, FACE_CROP_SIZE, identity, {
          layout,
          normalize,
        });
        const packed = packAlignedRgb112ToTensor(rgb, { layout, normalize });
        expect(packed.length).toBe(FACE_CROP_RGB_BYTES);
        expect(Buffer.from(packed.buffer)).toEqual(Buffer.from(warped.buffer));
      }
    }

    // Default normalization for packAlignedRgb112ToTensor is SFace raw NCHW.
    const defaultPacked = packAlignedRgb112ToTensor(rgb);
    const warpedRaw = warpFaceCrop112(rgba, FACE_CROP_SIZE, FACE_CROP_SIZE, identity, {
      layout: "NCHW",
      normalize: "raw",
    });
    expect(Buffer.from(defaultPacked.buffer)).toEqual(Buffer.from(warpedRaw.buffer));
  });

  test("packAlignedRgb112ToTensor rejects malformed crop lengths", () => {
    expect(() => packAlignedRgb112ToTensor(new Uint8Array(100))).toThrow();
  });

  test("embedAlignedCrop112 packs raw NCHW tensor for SFace embedder", async () => {
    let seenTensor: Float32Array | undefined;
    const embedder: FaceEmbedder = {
      model: DEFAULT_SFACE_MODEL_NAME,
      normalize: "raw",
      embed(tensor) {
        seenTensor = new Float32Array(tensor);
        return [1, 0, 0, 0];
      },
    };
    const crop = makeSolidRgb112(12, 128, 240);
    const out = await embedAlignedCrop112(embedder, crop);
    expect(out).toEqual([1, 0, 0, 0]);
    expect(seenTensor).toBeDefined();
    expect(seenTensor![0]).toBe(12);
    expect(seenTensor![FACE_CROP_PIXELS]).toBe(128);
    expect(seenTensor![FACE_CROP_PIXELS * 2]).toBe(240);
  });

  test("validateOwnerEmbedding normalizes valid v1 vectors and rejects invalid shapes", () => {
    const valid = validateOwnerEmbedding({
      version: 1,
      model: DEFAULT_SFACE_MODEL_NAME,
      dims: 2,
      vector: [3, 4],
      enrolledAt: "2026-12-19T00:00:00.000Z",
    });
    expect(valid?.vector).toEqual([0.6, 0.8]);
    expect(
      validateOwnerEmbedding({ version: 2, model: "x", dims: 2, vector: [1, 0], enrolledAt: "" }),
    ).toBeNull();
    expect(
      validateOwnerEmbedding({ version: 1, model: "x", dims: 2, vector: [0, 0], enrolledAt: "" }),
    ).toBeNull();
    expect(
      validateOwnerEmbedding({ version: 1, model: "x", dims: 3, vector: [1, 0], enrolledAt: "" }),
    ).toBeNull();
  });
});

describe("matchAlignedFaceCropsToOwner", () => {
  const owner = makeEmbedding([1, 0, 0, 0]);
  const leftBox: OwnerFaceBox = { xMin: 0.08, yMin: 0.2, xMax: 0.3, yMax: 0.65 };
  const centerBox: OwnerFaceBox = { xMin: 0.4, yMin: 0.2, xMax: 0.6, yMax: 0.65 };
  const rightBox: OwnerFaceBox = { xMin: 0.7, yMin: 0.2, xMax: 0.92, yMax: 0.65 };

  test("skips empty frames and verifies a solo face directly on every observation", async () => {
    const { embedder, calls } = channelKeyedEmbedder({ 200: [1, 0, 0, 0] });
    const state = createAlignedOwnerMatchState();

    const zero = await matchAlignedFaceCropsToOwner({
      atMs: 100,
      faceCount: 0,
      boxes: [],
      cropsRgb112: [],
      embedding: owner,
      embedder,
      state,
    });
    expect(zero).toEqual({ status: "no_face", faceCount: 0, didEmbed: false });

    expect(calls()).toBe(0);
    const one = await matchAlignedFaceCropsToOwner({
      atMs: 200,
      faceCount: 1,
      boxes: [centerBox],
      cropsRgb112: [makeSolidRgb112(200, 0, 0)],
      embedding: owner,
      embedder,
      state,
    });
    expect(one).toMatchObject({
      status: "matched",
      faceCount: 1,
      ownerFaceIndex: 0,
      ownerBox: centerBox,
      didEmbed: true,
    });
    const stranger = await matchAlignedFaceCropsToOwner({
      atMs: 230,
      boxes: [centerBox],
      cropsRgb112: [makeSolidRgb112(10, 0, 0)],
      embedding: owner,
      embedder,
      state,
    });
    expect(stranger.status).toBe("non_owner");
    expect(stranger.ownerFaceIndex).toBeUndefined();
    expect(calls()).toBe(2);
  });

  test("matches enrolled owner among 3 faces and tracks via box IoU between ~2 Hz reverifications", async () => {
    const { embedder, calls } = channelKeyedEmbedder({
      10: [0, 1, 0, 0], // stranger A (cosine 0.0)
      200: [0.95, 0.31, 0, 0], // Bex (cosine ~0.95)
      20: [0, 0, 1, 0], // stranger B (cosine 0.0)
    });
    const state = createAlignedOwnerMatchState();

    // First multi-face frame at t=1000ms: runs embedder on all 3 faces.
    const first = await matchAlignedFaceCropsToOwner({
      atMs: 1_000,
      faceCount: 3,
      boxes: [leftBox, rightBox, centerBox],
      cropsRgb112: [
        makeSolidRgb112(10, 0, 0),
        makeSolidRgb112(200, 0, 0),
        makeSolidRgb112(20, 0, 0),
      ],
      embedding: owner,
      embedder,
      state,
    });
    expect(first.status).toBe("matched");
    expect(first.ownerFaceIndex).toBe(1);
    expect(first.ownerBox).toEqual(rightBox);
    expect(first.didEmbed).toBe(true);
    expect(calls()).toBe(3);

    // Intermediate frame at t=1200ms (< 500ms reverifyIntervalMs): tracks by IoU without re-embedding!
    const slightlyShiftedRight: OwnerFaceBox = { xMin: 0.71, yMin: 0.21, xMax: 0.93, yMax: 0.66 };
    const tracked = await matchAlignedFaceCropsToOwner({
      atMs: 1_200,
      faceCount: 3,
      boxes: [leftBox, slightlyShiftedRight, centerBox],
      cropsRgb112: [
        makeSolidRgb112(10, 0, 0),
        makeSolidRgb112(200, 0, 0),
        makeSolidRgb112(20, 0, 0),
      ],
      embedding: owner,
      embedder,
      state,
    });
    expect(tracked.status).toBe("matched");
    expect(tracked.ownerFaceIndex).toBe(1);
    expect(tracked.ownerBox).toEqual(slightlyShiftedRight);
    expect(tracked.didEmbed).toBe(false);
    expect(calls()).toBe(3);

    // Re-verification frame at t=1550ms (>= 500ms): re-embeds and updates match.
    const reverified = await matchAlignedFaceCropsToOwner({
      atMs: 1_550,
      faceCount: 2,
      boxes: [leftBox, slightlyShiftedRight],
      cropsRgb112: [makeSolidRgb112(10, 0, 0), makeSolidRgb112(200, 0, 0)],
      embedding: owner,
      embedder,
      state,
    });
    expect(reverified.status).toBe("matched");
    expect(reverified.ownerFaceIndex).toBe(1);
    expect(reverified.didEmbed).toBe(true);
    expect(calls()).toBe(5);
  });

  test("desktop batches preserve source order and wait for every worker on a failed group", async () => {
    for (const fail of [false, true]) {
      const started: number[] = [];
      const tasks = Array.from({ length: 3 }, () => Promise.withResolvers<readonly number[]>());
      let settled = false;
      const result = matchAlignedFaceCropsToOwner({
        atMs: 0,
        boxes: [leftBox, centerBox, rightBox],
        embedding: owner,
        tensorForFace: (i) => Float32Array.of(i),
        embedder: {
          concurrency: 2,
          embed(tensor) {
            const index = tensor[0]!;
            started.push(index);
            return tasks[index]!.promise;
          },
        },
      }).then((r) => {
        settled = true;
        return r;
      });
      expect(started).toEqual([0, 1]);
      if (fail) tasks[1]!.reject(new Error("worker unavailable"));
      else tasks[1]!.resolve([1, 0, 0, 0]);
      await Bun.sleep(0);
      expect(settled).toBeFalse();
      expect(started).toHaveLength(2);
      tasks[0]!.resolve([0, 1, 0, 0]);
      tasks[2]!.resolve([0, 1, 0, 0]);
      const match = await result;
      expect(match.ownerFaceIndex).toBe(fail ? undefined : 1);
      expect(match.status).toBe(fail ? "non_owner" : "matched");
      expect(started).toEqual(fail ? [0, 1] : [0, 1, 2]);
    }
  });

  test("a fresh tie or inference failure clears a previous owner at the same position", async () => {
    const { embedder } = channelKeyedEmbedder({ 200: [1, 0, 0, 0], 10: [0, 1, 0, 0] });
    const input = {
      boxes: [leftBox, rightBox],
      embedding: owner,
      embedder,
      state: createAlignedOwnerMatchState(),
    };
    const known = makeSolidRgb112(200, 0, 0);
    const group = [known, makeSolidRgb112(10, 0, 0)];
    const first = await matchAlignedFaceCropsToOwner({ ...input, atMs: 0, cropsRgb112: group });
    expect(first.ownerFaceIndex).toBe(0);
    const tied = await matchAlignedFaceCropsToOwner({
      ...input,
      atMs: 500,
      cropsRgb112: [known, known],
    });
    expect(tied.status).toBe("non_owner");
    const retry = await matchAlignedFaceCropsToOwner({ ...input, atMs: 1000, cropsRgb112: group });
    expect(retry.ownerFaceIndex).toBe(0);
    const failed = await matchAlignedFaceCropsToOwner({
      ...input,
      atMs: 1500,
      cropsRgb112: group,
      embedder: {
        embed() {
          throw new Error("Model unavailable");
        },
      },
    });
    expect(failed.status).toBe("non_owner");
    expect(failed.ownerFaceIndex).toBeUndefined();
  });

  test("never guesses on unknown group (all cosine < 0.42) or close ties within margin", async () => {
    const { embedder } = channelKeyedEmbedder({
      10: [0.2, 0.98, 0, 0], // cosine ~0.20 < 0.42
      20: [0.35, 0.93, 0, 0], // cosine ~0.35 < 0.42
      30: [0.7, 0.71, 0, 0], // cosine ~0.70
      31: [0.68, 0.73, 0, 0], // cosine ~0.68 (gap 0.02 < 0.05 margin)
    });

    const unknown = await matchAlignedFaceCropsToOwner({
      atMs: 1_000,
      faceCount: 2,
      boxes: [leftBox, rightBox],
      cropsRgb112: [makeSolidRgb112(10, 0, 0), makeSolidRgb112(20, 0, 0)],
      embedding: owner,
      embedder,
    });
    expect(unknown.status).toBe("non_owner");
    expect(unknown.ownerFaceIndex).toBeUndefined();
    expect(unknown.ownerBox).toBeUndefined();

    const tied = await matchAlignedFaceCropsToOwner({
      atMs: 2_000,
      faceCount: 2,
      boxes: [leftBox, rightBox],
      cropsRgb112: [makeSolidRgb112(30, 0, 0), makeSolidRgb112(31, 0, 0)],
      embedding: owner,
      embedder,
    });
    expect(tied.status).toBe("non_owner");
    expect(tied.ownerFaceIndex).toBeUndefined();
    expect(tied.ownerBox).toBeUndefined();
  });
});

describe("createOwnerFaceGate, createOwnerEnroller, and loadOnnxFaceEmbedder", () => {
  test("createOwnerFaceGate matches face with shared math", () => {
    const owner = makeEmbedding([1, 0, 0, 0]);
    const embedder: FaceEmbedder = {
      model: DEFAULT_SFACE_MODEL_NAME,
      normalize: "raw",
      embed: () => [0.95, 0.31, 0, 0],
    };
    const gate = createOwnerFaceGate({ embedder, embedding: owner });
    const rgba = new Uint8Array(64 * 64 * 4).fill(128);
    const result = gate.evaluate({
      atMs: 500,
      width: 64,
      height: 64,
      rgba,
      faces: [
        {
          landmarks: makeLandmarks478(),
          faceBox: { xMin: 0.3, yMin: 0.2, xMax: 0.7, yMax: 0.8 },
        },
      ],
    });
    expect(result.status).toBe("matched");
    expect(result.ownerFaceIndex).toBe(0);
    expect(
      boundingBoxIou(
        { xMin: 0, yMin: 0, xMax: 1, yMax: 1 },
        { xMin: 0, yMin: 0, xMax: 1, yMax: 1 },
      ),
    ).toBe(1);
    const kp = extract5KeypointsFromFaceLandmarks(makeLandmarks478(), 100, 100);
    expect(kp.leftEye.x).toBeCloseTo(44, 4);
  });

  test("createOwnerEnroller aggregates consistent samples into OwnerEmbedding v1", () => {
    const enroller = createOwnerEnroller({ minSamples: 3, model: DEFAULT_SFACE_MODEL_NAME });
    expect(enroller.addSample([1, 0.05, 0]).accepted).toBe(true);
    expect(enroller.addSample([0, 1, 0]).reason).toBe("inconsistent");
    expect(enroller.addSample([1, -0.05, 0]).accepted).toBe(true);
    expect(enroller.addSample([1, 0, 0]).accepted).toBe(true);
    const built = enroller.build();
    expect(built?.version).toBe(1);
    expect(built?.model).toBe(DEFAULT_SFACE_MODEL_NAME);
    expect(built?.dims).toBe(3);
  });

  test("loadOnnxFaceEmbedder lazily loads module, defaults SFace to raw normalization, and runs tensor", async () => {
    let loaderCalls = 0;
    let released = false;
    const seenDims: (readonly number[])[] = [];
    const session: OnnxSessionLike = {
      inputNames: ["data"],
      outputNames: ["fc1"],
      async run(feeds) {
        const input = feeds.data as { dims: readonly number[] };
        seenDims.push(input.dims);
        return { fc1: { data: new Float32Array([0.6, 0.8]) } };
      },
      async release() {
        released = true;
      },
    };
    const runtime: OnnxRuntimeLike = {
      env: { wasm: {} },
      Tensor: class {
        constructor(
          public type: string,
          public data: Float32Array,
          public dims: readonly number[],
        ) {}
      },
      InferenceSession: {
        async create() {
          return session;
        },
      },
    };

    const embedder = loadOnnxFaceEmbedder({
      modelBytes: new Uint8Array([1, 2, 3]),
      modelName: DEFAULT_SFACE_MODEL_NAME,
      moduleLoader: async () => {
        loaderCalls += 1;
        return runtime;
      },
    });
    expect(embedder.normalize).toBe("raw");
    expect(loaderCalls).toBe(0);

    const vec = await embedder.embed(new Float32Array(FACE_CROP_RGB_BYTES));
    expect(loaderCalls).toBe(1);
    expect(seenDims).toEqual([[1, 3, 112, 112]]);
    expect(vec[0]).toBeCloseTo(0.6, 5);
    expect(vec[1]).toBeCloseTo(0.8, 5);

    await embedder.close();
    expect(released).toBe(true);
  });
});
