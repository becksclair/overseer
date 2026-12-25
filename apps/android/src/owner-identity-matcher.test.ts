import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownClock } from "@overseer/test-support/clock";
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
  defaultMobileOnnxWasmPaths,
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

ownClock();

describe("createMobileOwnerIdentityMatcher", () => {
  test("zero faces stay idle and only a verified solo owner is posted", async () => {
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
    expect(zeroRes).toBeNull();
    expect(profileLoads).toBe(0);
    expect(modelLoads).toBe(0);
    expect(embedderCreates).toBe(0);
    expect(fake.embedCalls()).toBe(0);
    expect(matcher.isEmbedderLoaded()).toBe(false);
    expect(sent).toHaveLength(0);

    const solo = { cameraId: "cam-mobile-1", faceCount: 1, boxes: [CENTER_BOX], atMs: 110 };
    const unverified = { ...solo, ownerFaceIndex: 0, ownerBox: CENTER_BOX };
    expect(await matcher.handleEvent(unverified)).toBeNull();
    expect(await matcher.handleEvent({ ...solo, cropsRgb112: ["bad"] })).toBeNull();
    expect(
      await matcher.handleEvent({ ...solo, cropsRgb112: [encodeSolidCrop112(10, 0, 0)] }),
    ).toBeNull();
    expect(sent).toHaveLength(0);

    const oneRes = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 1,
      boxes: [CENTER_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 10, 10)],
      atMs: 250,
    });

    expect(oneRes).toEqual({ faceCount: 1, ownerFaceIndex: 0, ownerBox: CENTER_BOX, atMs: 250 });
    expect(sent).toEqual([{ cameraId: "cam-mobile-1", hint: oneRes! }]);
    expect(profileLoads).toBe(1);
    expect(modelLoads).toBe(1);
    expect(embedderCreates).toBe(1);
    expect(fake.embedCalls()).toBe(2);
    await matcher.dispose();
  });

  test("a failed profile read skips the group hint and retries on the next frame", async () => {
    let attempts = 0;
    const sent: NativeIdentityHintPost[] = [];
    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => {
        if (++attempts === 1) throw new Error("Profile unavailable");
        return makeOwnerEmbedding([1, 0, 0, 0]);
      },
      createEmbedder: () => makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] }).embedder,
      sendIdentityHint: async ({ hint }) => {
        sent.push(hint);
        return { accepted: true };
      },
    });
    const group = {
      cameraId: "cam",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(10, 0, 0), encodeSolidCrop112(200, 0, 0)],
    };
    expect(await matcher.handleEvent({ ...group, atMs: 0 })).toBeNull();
    expect(sent).toHaveLength(0);
    expect((await matcher.handleEvent({ ...group, atMs: 500 }))?.ownerFaceIndex).toBe(1);
    expect(sent).toHaveLength(1);
    await matcher.dispose();
  });

  test("denial drops the grant and embedder before the next frame even without a sharing event", async () => {
    let loads = 0;
    const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: () => (++loads === 1 ? makeOwnerEmbedding([1, 0, 0, 0]) : null),
      createEmbedder: () => fake.embedder,
      sendIdentityHint: async () => ({ accepted: false, denied: true }),
    });
    const frame = {
      cameraId: "cam",
      faceCount: 1,
      boxes: [CENTER_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0)],
    };
    expect(await matcher.handleEvent({ ...frame, atMs: 0 })).toBeNull();
    expect(matcher.isEmbedderLoaded()).toBeFalse();
    expect(await matcher.handleEvent({ ...frame, atMs: 500 })).toBeNull();
    expect(loads).toBe(2);
    expect(fake.embedCalls()).toBe(1);
    await matcher.dispose();
  });

  test("retries undelivered hints and stops using a cleared enrollment during a call", async () => {
    let now = 0;
    let enrolled = true;
    const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
    const matcher = createMobileOwnerIdentityMatcher({
      now: () => now,
      loadOwnerProfile: () => (enrolled ? makeOwnerEmbedding([1, 0, 0, 0]) : null),
      createEmbedder: () => fake.embedder,
      sendIdentityHint: async () => ({ accepted: now > 0 }),
    });
    const frame = () =>
      matcher.handleEvent({
        cameraId: "cam",
        faceCount: 1,
        atMs: now,
        boxes: [CENTER_BOX],
        cropsRgb112: [encodeSolidCrop112(200, 0, 0)],
      });
    expect(await frame()).toBeNull();
    now += 500;
    expect((await frame())?.ownerFaceIndex).toBe(0);
    enrolled = false;
    now += 15_000;
    expect(await frame()).toBeNull();
    expect(fake.embedCalls()).toBe(2);
    await matcher.dispose();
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

    const firstGroup = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      generation: 0,
      sequence: 0,
      capturedAtMs: clockMs,
      faceCount: 3,
      atMs: 400,
      boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(20, 0, 0),
        encodeSolidCrop112(200, 0, 0),
      ],
    });
    expect(firstGroup).toBeNull();
    expect(sent).toHaveLength(0);
    expect(fake.embedCalls()).toBe(0);
    clockMs += 100;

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

    clockMs += 100;
    const withinMinInterval = await matcher.handleEvent({
      cameraId: "cam-mobile-1",
      faceCount: 3,
      boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
      atMs: 600,
    });
    expect(withinMinInterval).toBeNull();
    expect(fake.embedCalls()).toBe(3); // Tracked via box IoU without re-embedding!
    expect(sent).toHaveLength(1);

    for (let i = 1; i <= 23; i++) {
      clockMs += 100;
      await matcher.handleEvent({
        cameraId: "cam-mobile-1",
        faceCount: 3,
        atMs: 600 + i * 100,
        boxes: [LEFT_BOX, CENTER_BOX, RIGHT_BOX],
        ...(i % 6 === 0
          ? {
              cropsRgb112: [
                encodeSolidCrop112(10, 0, 0),
                encodeSolidCrop112(20, 0, 0),
                encodeSolidCrop112(200, 0, 0),
              ],
            }
          : {}),
      });
    }
    clockMs += 100;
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
    expect(fake.embedCalls()).toBe(15); // Four fresh verifications across 2.5 seconds.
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
    expect(sent[1]?.hint.kind).toBe("lost");
    expect(sent).toHaveLength(3);

    clockMs += 15_100;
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
    expect(sent[3]?.hint.kind).toBe("lost");
    expect(sent).toHaveLength(5);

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

  for (const profileFreshnessMs of [0, 30_000]) {
    test(`a regressing elapsed clock cannot reuse a grant (${profileFreshnessMs} ms freshness)`, async () => {
      let now = 1_000;
      let loads = 0;
      const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
      const matcher = createMobileOwnerIdentityMatcher({
        profileFreshnessMs,
        now: () => now,
        loadOwnerProfile: () => (++loads === 1 ? makeOwnerEmbedding([1, 0, 0, 0]) : null),
        createEmbedder: () => {
          now = 0;
          return fake.embedder;
        },
        sendIdentityHint: async () => ({ accepted: true }),
      });
      const hint = await matcher.handleEvent({
        cameraId: "camera",
        faceCount: 2,
        atMs: 1,
        cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      });
      expect(loads).toBe(2);
      expect(fake.embedCalls()).toBe(0);
      expect(hint).toEqual({ faceCount: 2, atMs: 1 });
      await matcher.dispose();
    });
  }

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

  test("configures Capacitor-local ort-wasm paths instead of Electron's overseer-onnx://wasm/", async () => {
    const wasmEnv: { wasmPaths?: string | Record<string, string>; numThreads?: number } = {};
    let sessionReleased = false;
    const fakeRuntime = {
      env: { wasm: wasmEnv },
      Tensor: class FakeTensor {
        constructor(
          public readonly type: "float32",
          public readonly data: Float32Array,
          public readonly dims: readonly number[],
        ) {}
      },
      InferenceSession: {
        async create() {
          return {
            inputNames: ["input"],
            outputNames: ["output"],
            async run(feeds: Record<string, unknown>) {
              const tensor = feeds.input as { data: Float32Array };
              const r = Math.round(tensor.data[0] ?? 0);
              return {
                output: { data: r >= 150 ? [1, 0, 0, 0] : [0, 1, 0, 0] },
              };
            },
            async release() {
              sessionReleased = true;
            },
          };
        },
      },
    };

    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({
        embedderBytes: new Uint8Array([1, 2, 3, 4]),
      }),
      onnxModuleLoader: async () => fakeRuntime,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const result = await matcher.handleEvent({
      cameraId: "cam-mobile-wasm",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 500,
    });

    expect(wasmEnv.wasmPaths).toEqual(defaultMobileOnnxWasmPaths());
    expect(wasmEnv.wasmPaths).not.toBe("overseer-onnx://wasm/");
    expect(defaultMobileOnnxWasmPaths().wasm).toEndWith(".wasm");
    expect(result).toEqual({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: LEFT_BOX,
      atMs: 500,
    });
    expect(sent).toHaveLength(1);

    await matcher.dispose();
    expect(sessionReleased).toBe(true);
  });

  test("runs solo and group matching with the packaged SFace model and WASM binary", async () => {
    const androidDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const dist = mkdtempSync(path.join(tmpdir(), "overseer-sface-"));
    try {
      const build = Bun.spawnSync(["bun", "run", "build", "--outDir", dist], {
        cwd: androidDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (build.exitCode !== 0) throw new Error(build.stderr.toString());

      const assets = readdirSync(path.join(dist, "assets"));
      const wasm = assets.filter((name) => name.endsWith(".wasm"));
      expect(wasm).toHaveLength(1);
      expect(
        assets.some((name) => name.startsWith("ort.wasm.bundle") && name.endsWith(".js")),
      ).toBe(true);
      const ort = await import("onnxruntime-web/wasm");
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmBinary = await Bun.file(path.join(dist, "assets", wasm[0]!)).arrayBuffer();
      const embedderBytes = await Bun.file(
        path.join(dist, "models", DEFAULT_SFACE_MODEL_NAME),
      ).bytes();

      const rgb = Uint8Array.from({ length: FACE_CROP_RGB_BYTES }, (_, i) => (37 * i + 11) % 256);
      const tensor = Float32Array.from(
        rgb,
        (_, i) => rgb[(i % FACE_CROP_PIXELS) * 3 + Math.floor(i / FACE_CROP_PIXELS)]!,
      );
      const session = await ort.InferenceSession.create(embedderBytes, { logSeverityLevel: 3 });
      const { fc1 } = await session.run({
        data: new ort.Tensor("float32", tensor, [1, 3, 112, 112]),
      });
      await session.release();
      const owner = makeOwnerEmbedding(Array.from(fc1!.data as Float32Array));
      expect(owner.dims).toBe(128);
      expect(owner.vector[0]).toBeCloseTo(-0.093186, 4);

      const matcher = createMobileOwnerIdentityMatcher({
        loadOwnerProfile: () => owner,
        now: () => 0, // Isolate model correctness from host load. Capture deadlines have separate tests.
        loadEmbedderModel: () => ({ embedderBytes }),
        sendIdentityHint: async () => ({ accepted: true }),
        minHintIntervalMs: 0,
      });
      try {
        const cameraId = "test-camera";
        const match = Buffer.from(rgb).toString("base64");
        const other = encodeSolidCrop112(0, 0, 0);
        const solo = { cameraId, faceCount: 1, boxes: [CENTER_BOX] };
        expect(await matcher.handleEvent({ ...solo, atMs: 0, cropsRgb112: [other] })).toBeNull();
        expect(await matcher.handleEvent({ ...solo, atMs: 500, cropsRgb112: [match] })).toEqual({
          atMs: 500,
          faceCount: 1,
          ownerFaceIndex: 0,
          ownerBox: CENTER_BOX,
        });
        expect(
          await matcher.handleEvent({
            cameraId,
            atMs: 1000,
            faceCount: 2,
            boxes: [LEFT_BOX, RIGHT_BOX],
            cropsRgb112: [other, match],
          }),
        ).toEqual({ atMs: 1000, faceCount: 2, ownerFaceIndex: 1, ownerBox: RIGHT_BOX });
      } finally {
        await matcher.dispose();
      }
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  test("dispose() mid-loadEmbedderModel() aborts cleanly without creating an embedder or sending a hint", async () => {
    let resolveModel!: (value: { embedderBytes: Uint8Array }) => void;
    let createCalls = 0;
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: () =>
        new Promise((resolve) => {
          resolveModel = resolve;
        }),
      createEmbedder: async () => {
        createCalls += 1;
        return makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] }).embedder;
      },
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const inFlightEvent = matcher.handleEvent({
      cameraId: "cam-race-1",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 500,
    });
    await Promise.resolve();
    await Promise.resolve();

    await matcher.dispose();
    resolveModel({ embedderBytes: new Uint8Array([1, 2, 3]) });

    expect(await inFlightEvent).toBeNull();
    expect(createCalls).toBe(0);
    expect(matcher.isEmbedderLoaded()).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("dispose() mid-createEmbedder() closes the discarded embedder immediately without leaking", async () => {
    let resolveEmbedder!: (value: FaceEmbedder & { close(): Promise<void> }) => void;
    const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1, 2, 3]) }),
      createEmbedder: () =>
        new Promise((resolve) => {
          resolveEmbedder = resolve;
        }),
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const inFlightEvent = matcher.handleEvent({
      cameraId: "cam-race-2",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 500,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    await matcher.dispose();
    resolveEmbedder(fake.embedder);

    expect(await inFlightEvent).toBeNull();
    expect(fake.closed()).toBe(true);
    expect(matcher.isEmbedderLoaded()).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("reset() mid-handleEvent() discards stale profiles and closes/deduplicates stale in-flight embedders", async () => {
    let resolveFirstProfile!: (value: OwnerEmbedding | null) => void;
    let profileCalls = 0;
    let resolveFirstEmbedder!: (value: FaceEmbedder & { close(): Promise<void> }) => void;
    let createCalls = 0;

    const firstFake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
    const secondFake = makeFakeSfaceEmbedder({ 10: [0, 1, 0, 0], 200: [1, 0, 0, 0] });
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];

    // Part A: reset() mid-loadOwnerProfile() prevents stale profile from polluting cache.
    const profileMatcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: () => {
        profileCalls += 1;
        if (profileCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstProfile = resolve;
          });
        }
        return Promise.resolve(makeOwnerEmbedding([0, 1, 0, 0]));
      },
      loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1, 2, 3]) }),
      createEmbedder: async () => secondFake.embedder,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
    });

    const staleProfileEvent = profileMatcher.handleEvent({
      cameraId: "cam-reset-profile",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 100,
    });
    await Promise.resolve();
    profileMatcher.reset();
    // Stale profile [1, 0, 0, 0] resolves after reset; must NOT overwrite cache.
    resolveFirstProfile(makeOwnerEmbedding([1, 0, 0, 0]));
    expect(await staleProfileEvent).toBeNull();

    // Post-reset event loads fresh profile [0, 1, 0, 0], matching face 1 (r=10, RIGHT_BOX).
    const freshProfileResult = await profileMatcher.handleEvent({
      cameraId: "cam-reset-profile",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 200,
    });
    expect(profileCalls).toBe(2);
    expect(freshProfileResult).toEqual({
      faceCount: 2,
      ownerFaceIndex: 1,
      ownerBox: RIGHT_BOX,
      atMs: 200,
    });
    await profileMatcher.dispose();

    // Part B: reset() mid-createEmbedder() + concurrent post-reset handleEvent() deduplicates & closes stale embedder.
    const embedderSent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const freshFake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0], 10: [0, 1, 0, 0] });
    const embedderMatcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1, 2, 3]) }),
      createEmbedder: () => {
        createCalls += 1;
        if (createCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstEmbedder = resolve;
          });
        }
        return Promise.resolve(freshFake.embedder);
      },
      sendIdentityHint: async (input) => {
        embedderSent.push(input);
        return { accepted: true };
      },
    });

    const firstEvent = embedderMatcher.handleEvent({
      cameraId: "cam-reset-embedder",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 300,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    embedderMatcher.reset();
    // Start a second event while the first createEmbedder() is still pending.
    const secondEvent = embedderMatcher.handleEvent({
      cameraId: "cam-reset-embedder",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: [encodeSolidCrop112(200, 0, 0), encodeSolidCrop112(10, 0, 0)],
      atMs: 400,
    });
    await Promise.resolve();
    await Promise.resolve();
    // Deduplicated: second createEmbedder has NOT started while first is still pending.
    expect(createCalls).toBe(1);

    resolveFirstEmbedder(firstFake.embedder);
    expect(await firstEvent).toBeNull();
    const secondResult = await secondEvent;
    expect(firstFake.closed()).toBe(true);
    expect(createCalls).toBe(2);
    expect(secondResult).toEqual({
      faceCount: 2,
      ownerFaceIndex: 0,
      ownerBox: LEFT_BOX,
      atMs: 400,
    });
    expect(embedderSent).toHaveLength(1);
    await embedderMatcher.dispose();
    expect(freshFake.closed()).toBe(true);
  });

  test("preserves parallel (box, crop) index alignment when a box is malformed or a crop is empty", async () => {
    let clockMs = 10_000;
    const sent: Array<{ cameraId: string; hint: NativeIdentityHintPost }> = [];
    const fake = makeFakeSfaceEmbedder({
      10: [0, 1, 0, 0], // stranger
      20: [0, 0, 1, 0], // stranger
      200: [0.96, 0.28, 0, 0], // Bex
    });

    const matcher = createMobileOwnerIdentityMatcher({
      loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
      loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1, 2, 3]) }),
      createEmbedder: async () => fake.embedder,
      sendIdentityHint: async (input) => {
        sent.push(input);
        return { accepted: true };
      },
      now: () => clockMs,
    });

    const malformedBox: OwnerFaceBox = { xMin: Number.NaN, yMin: 0.2, xMax: 0.5, yMax: 0.6 };

    // Index 0 has a malformed box; index 1 is Bex at RIGHT_BOX; index 2 is stranger at LEFT_BOX.
    // Previously, dropping index 0 from boxes without dropping crops[0] shifted RIGHT_BOX to index 0
    // and paired crops[1] (Bex) with LEFT_BOX!
    const aligned = await matcher.handleEvent({
      cameraId: "cam-align-1",
      faceCount: 3,
      boxes: [malformedBox, RIGHT_BOX, LEFT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(200, 0, 0),
        encodeSolidCrop112(20, 0, 0),
      ],
      atMs: 500,
    });
    expect(aligned).toEqual({
      faceCount: 3,
      ownerFaceIndex: 1,
      ownerBox: RIGHT_BOX,
      atMs: 500,
    });
    expect(ownerFaceLabelFromBox(aligned!.ownerBox)).toBe("right");

    // If the malformed box itself belonged to Bex's crop, filtering the pair drops BOTH so Bex is
    // never misattributed to RIGHT_BOX.
    matcher.reset();
    clockMs += 10_000;
    const malformedOwner = await matcher.handleEvent({
      cameraId: "cam-align-2",
      faceCount: 3,
      boxes: [malformedBox, RIGHT_BOX, LEFT_BOX],
      cropsRgb112: [
        encodeSolidCrop112(200, 0, 0),
        encodeSolidCrop112(10, 0, 0),
        encodeSolidCrop112(20, 0, 0),
      ],
      atMs: 1_500,
    });
    expect(malformedOwner).toEqual({ faceCount: 3, atMs: 1_500 });
    expect(malformedOwner?.ownerFaceIndex).toBeUndefined();
    expect(malformedOwner?.ownerBox).toBeUndefined();

    // Per-face empty crop placeholder ("") preserves alignment for the remaining valid faces.
    matcher.reset();
    clockMs += 10_000;
    const withPlaceholder = await matcher.handleEvent({
      cameraId: "cam-align-3",
      faceCount: 2,
      boxes: [LEFT_BOX, RIGHT_BOX],
      cropsRgb112: ["", encodeSolidCrop112(200, 0, 0)],
      atMs: 2_500,
    });
    expect(withPlaceholder).toEqual({
      faceCount: 2,
      ownerFaceIndex: 1,
      ownerBox: RIGHT_BOX,
      atMs: 2_500,
    });
    await matcher.dispose();
  });
});

test("native geometry follows a match but a new contradicting crop, empty frame or stale capture clears it", async () => {
  const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
  const shown: string[] = [];
  const posts: string[] = [];
  const matcher = createMobileOwnerIdentityMatcher({
    loadOwnerProfile: async () => makeOwnerEmbedding([1, 0, 0, 0]),
    loadEmbedderModel: async () => ({ embedderBytes: new Uint8Array([1]) }),
    createEmbedder: async () => fake.embedder,
    currentRevision: () => "current",
    showTrack: (o) => shown.push(o.state),
    sendIdentityHint: async ({ hint }) => {
      posts.push(hint.kind ?? "match");
      return { accepted: true };
    },
  });
  const frame = (sequence: number, red?: number, age = 0) =>
    matcher.handleEvent({
      cameraId: "cam-mobile-1",
      generation: 1,
      sequence,
      atMs: sequence * 70,
      capturedAtMs: Date.now() - age,
      faceCount: 1,
      boxes: [CENTER_BOX],
      ...(red !== undefined ? { cropsRgb112: [encodeSolidCrop112(red, 0, 0)] } : {}),
    });
  await frame(1, 200);
  await frame(2);
  await frame(1, 10);
  expect(shown).toEqual(["verified", "tracking"]);
  await frame(3, 10);
  expect(shown.at(-1)).toBe("ambiguous");
  await frame(4, 200);
  await frame(5, 200, 300);
  expect(shown.at(-1)).toBe("lost");
  await frame(6, 200);
  await matcher.handleEvent({
    cameraId: "cam-mobile-1",
    generation: 1,
    sequence: 7,
    capturedAtMs: Date.now(),
    atMs: 490,
    faceCount: 0,
    boxes: [],
  });
  expect(posts).toEqual(["match", "lost", "match", "lost", "match", "lost"]);
  await matcher.dispose();
});

test("a continuous track refreshes the same grant ahead of expiry", async () => {
  let now = 0,
    loads = 0,
    losses = 0;
  const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
  const matcher = createMobileOwnerIdentityMatcher({
    now: () => now,
    loadOwnerProfile: async () => {
      loads++;
      return makeOwnerEmbedding([1, 0, 0, 0]);
    },
    createEmbedder: async () => fake.embedder,
    showTrack: (o) => {
      if (!o.box) losses++;
    },
    sendIdentityHint: async () => ({ accepted: true }),
  });
  for (let i = 0; i < 480; i++) {
    now = Math.round((i * 1000) / 15);
    await matcher.handleEvent({
      cameraId: "cam",
      faceCount: 1,
      atMs: now,
      boxes: [CENTER_BOX],
      ...(i % 8 === 0 ? { cropsRgb112: [encodeSolidCrop112(200, 0, 0)] } : {}),
    });
  }
  expect(loads).toBe(3);
  expect(losses).toBe(0);
  await matcher.dispose();
});

test("a slow background renewal cannot hold a verification past the frame deadline", async () => {
  for (const outcome of ["same", "revoked", "replaced", "expired"] as const) {
    let now = 0;
    let loads = 0;
    let revision: string | null = "valid";
    const events: string[] = [];
    const renewal = Promise.withResolvers<OwnerEmbedding | null>();
    const owner = makeOwnerEmbedding([1, 0, 0, 0]);
    const fake = makeFakeSfaceEmbedder({ 200: [1, 0, 0, 0] });
    const matcher = createMobileOwnerIdentityMatcher({
      now: () => now,
      profileFreshnessMs: 4000,
      loadOwnerProfile: async () => (++loads === 1 ? owner : renewal.promise),
      createEmbedder: async () => fake.embedder,
      currentRevision: () => revision,
      showTrack: (o) => events.push(o.state),
      sendIdentityHint: async () => ({ accepted: true }),
    });
    const frame = (at: number, verify = false) => {
      now = at;
      return matcher.handleEvent({
        cameraId: "mobile",
        faceCount: 1,
        atMs: now,
        boxes: [CENTER_BOX],
        ...(verify ? { cropsRgb112: [encodeSolidCrop112(200, 0, 0)] } : {}),
      });
    };
    for (let i = 0; i < 30; i++) await frame(i * 100, i % 5 === 0);
    const verifying = frame(3000, true);
    await Bun.sleep(0);
    expect(loads).toBe(2);
    expect(fake.embedCalls(), outcome).toBe(7);
    await verifying;
    for (let i = 31; i <= 36; i++) await frame(i * 100, i % 5 === 0);
    expect(events).not.toContain("lost");
    expect(loads).toBe(2);
    if (outcome === "expired") {
      for (let i = 37; i <= 40; i++) await frame(i * 100);
      expect(events.at(-1)).toBe("lost");
    }
    if (outcome === "replaced") revision = "other";
    if (outcome === "revoked") revision = null;
    renewal.resolve(outcome === "revoked" ? null : owner);
    await Bun.sleep(0);
    if (outcome === "same") {
      await frame(3700);
      expect(events.at(-1)).toBe("tracking");
      expect(events).not.toContain("lost");
    } else {
      expect(events.at(-1)).toBe("lost");
    }
    await matcher.dispose();
  }
});
