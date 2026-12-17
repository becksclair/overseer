import { describe, expect, test } from "bun:test";
import { BLENDSHAPE_NAMES, type OwnerGateResult } from "@overseer/camera-affect";
import {
  createVisualAffectExtractor,
  extractBlendshapes,
  eyeOpennessFromBlendshapes,
  gazeFromBlendshapes,
  handFaceCueFromLandmarks,
  headPoseFromMatrix,
  loadMediaPipeFaceLandmarker,
  visualSampleForGate,
  type FaceLandmark,
  type FaceLandmarkerBackend,
  type LandmarkerFrame,
} from "./camera-affect-visual.ts";

type Matrix3 = [number[], number[], number[]];

function multiply3(a: Matrix3, b: Matrix3): Matrix3 {
  const result: Matrix3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      result[row]![col] =
        a[row]![0]! * b[0]![col]! + a[row]![1]! * b[1]![col]! + a[row]![2]! * b[2]![col]!;
    }
  }
  return result;
}

function rotationX(deg: number): Matrix3 {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [
    [1, 0, 0],
    [0, c, -s],
    [0, s, c],
  ];
}

function rotationYDeg(deg: number): Matrix3 {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [
    [c, 0, s],
    [0, 1, 0],
    [-s, 0, c],
  ];
}

function rotationZ(deg: number): Matrix3 {
  const r = (deg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [
    [c, -s, 0],
    [s, c, 0],
    [0, 0, 1],
  ];
}

function toColumnMajor(rotation: Matrix3): number[] {
  const data = Array.from({ length: 16 }, () => 0);
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) data[col * 4 + row] = rotation[row]![col]!;
  }
  data[15] = 1;
  return data;
}

function poseMatrix(pitchDeg: number, yawDeg: number, rollDeg: number): number[] {
  // R = Rz(roll) * Ry(-yaw) * Rx(pitch) in camera coordinates (x right, y up, z toward viewer).
  const rotation = multiply3(
    multiply3(rotationZ(rollDeg), rotationYDeg(-yawDeg)),
    rotationX(pitchDeg),
  );
  return toColumnMajor(rotation);
}

function expectClose(actual: number, expected: number, tolerance = 1e-4): void {
  expect(Math.abs(actual - expected)).toBeLessThan(tolerance);
}

function neutralLandmarks(): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const set = (index: number, x: number, y: number, visibility?: number) => {
    landmarks[index] = visibility === undefined ? { x, y } : { x, y, visibility };
  };
  // Vertical extent of the face.
  set(10, 0.5, 0.25);
  set(152, 0.5, 0.75);
  // Left eye (viewer's left) open EAR ~0.3.
  set(33, 0.42, 0.42);
  set(133, 0.46, 0.42);
  set(160, 0.43, 0.414);
  set(158, 0.45, 0.414);
  set(153, 0.45, 0.426);
  set(144, 0.43, 0.426);
  set(468, 0.44, 0.42);
  // Right eye (viewer's right).
  set(362, 0.54, 0.42);
  set(263, 0.58, 0.42);
  set(385, 0.55, 0.414);
  set(387, 0.57, 0.414);
  set(373, 0.57, 0.426);
  set(380, 0.55, 0.426);
  set(473, 0.56, 0.42);
  // Brow / cheek points used for visibility cues.
  set(159, 0.43, 0.405);
  set(145, 0.43, 0.435);
  set(386, 0.57, 0.405);
  set(374, 0.57, 0.435);
  // Nose and mouth.
  set(1, 0.5, 0.52);
  set(4, 0.5, 0.54);
  set(61, 0.45, 0.62);
  set(291, 0.55, 0.62);
  set(13, 0.5, 0.61);
  set(14, 0.5, 0.615);
  set(0, 0.5, 0.62);
  set(17, 0.5, 0.62);
  return landmarks;
}

describe("extractBlendshapes", () => {
  test("maps all canonical channels, clamps scores, and ignores neutral/unknown names", () => {
    const shapes = extractBlendshapes([
      { categoryName: "jawOpen", score: 0.7 },
      { categoryName: "eyeBlinkLeft", score: 1.4 },
      { categoryName: "eyeBlinkRight", score: -0.3 },
      { categoryName: "_neutral", score: 0.99 },
      { categoryName: "notAChannel", score: 0.5 },
      { categoryName: "mouthSmileLeft", score: Number.NaN },
    ]);
    expect(Object.keys(shapes)).toHaveLength(BLENDSHAPE_NAMES.length);
    for (const name of BLENDSHAPE_NAMES) {
      const value = shapes[name];
      expect(typeof value).toBe("number");
      expect(value!).toBeGreaterThanOrEqual(0);
      expect(value!).toBeLessThanOrEqual(1);
    }
    expect(shapes.jawOpen).toBe(0.7);
    expect(shapes.eyeBlinkLeft).toBe(1);
    expect(shapes.eyeBlinkRight).toBe(0);
    expect(shapes.mouthSmileLeft).toBe(0);
    expect(shapes.browDownLeft).toBe(0);
    expect("_neutral" in shapes).toBe(false);
    expect("notAChannel" in shapes).toBe(false);
  });
});

describe("headPoseFromMatrix", () => {
  test("positive pitch is chin down", () => {
    const pose = headPoseFromMatrix(poseMatrix(30, 0, 0));
    expectClose(pose.pitchDeg, 30);
    expectClose(pose.yawDeg, 0);
    expectClose(pose.rollDeg, 0);
  });

  test("positive yaw turns toward the subject's right", () => {
    const pose = headPoseFromMatrix(poseMatrix(0, 25, 0));
    expectClose(pose.pitchDeg, 0);
    expectClose(pose.yawDeg, 25);
    expectClose(pose.rollDeg, 0);
  });

  test("positive roll tilts toward the subject's right shoulder", () => {
    const pose = headPoseFromMatrix(poseMatrix(0, 0, 20));
    expectClose(pose.pitchDeg, 0);
    expectClose(pose.yawDeg, 0);
    expectClose(pose.rollDeg, 20);
  });

  test("recovers combined pose from a column-major matrix object", () => {
    const data = poseMatrix(-15, -30, 12);
    const pose = headPoseFromMatrix({ data: Float32Array.from(data) });
    expectClose(pose.pitchDeg, -15, 1e-3);
    expectClose(pose.yawDeg, -30, 1e-3);
    expectClose(pose.rollDeg, 12, 1e-3);
  });

  test("returns zero pose for missing matrix data", () => {
    expect(headPoseFromMatrix([])).toEqual({ pitchDeg: 0, yawDeg: 0, rollDeg: 0 });
  });
});

describe("gazeFromBlendshapes", () => {
  test("maps horizontal and vertical eye-look blendshapes", () => {
    const right = gazeFromBlendshapes({ eyeLookOutLeft: 1, eyeLookInRight: 1 });
    expect(right.x).toBe(1);
    expect(right.y).toBe(0);
    expect(right.onScreen).toBe(false);

    const left = gazeFromBlendshapes({ eyeLookInLeft: 1, eyeLookOutRight: 1 });
    expect(left.x).toBe(-1);
    expect(left.onScreen).toBe(false);

    const down = gazeFromBlendshapes({ eyeLookDownLeft: 0.5, eyeLookDownRight: 0.5 });
    expect(down.y).toBeCloseTo(0.5);
    expect(down.onScreen).toBe(true);

    const up = gazeFromBlendshapes({ eyeLookUpLeft: 0.5, eyeLookUpRight: 0.5 });
    expect(up.y).toBeCloseTo(-0.5);

    const center = gazeFromBlendshapes({});
    expect(center).toEqual({ x: 0, y: 0, onScreen: true });
  });
});

describe("eyeOpennessFromBlendshapes", () => {
  test("uses blink blendshapes when landmarks are absent", () => {
    expect(eyeOpennessFromBlendshapes({})).toBe(1);
    expect(eyeOpennessFromBlendshapes({ eyeBlinkLeft: 1, eyeBlinkRight: 1 })).toBe(0);
    expect(eyeOpennessFromBlendshapes({ eyeBlinkLeft: 0.8, eyeBlinkRight: 0.4 })).toBeCloseTo(0.4);
  });

  test("prefers EAR from eye landmarks when present", () => {
    const open = neutralLandmarks();
    expect(eyeOpennessFromBlendshapes({ eyeBlinkLeft: 1 }, open)).toBeGreaterThan(0.9);

    const closed = neutralLandmarks();
    for (const index of [160, 158, 385, 387]) closed[index] = { x: closed[index]!.x, y: 0.42 };
    for (const index of [153, 144, 373, 380]) closed[index] = { x: closed[index]!.x, y: 0.42 };
    expect(eyeOpennessFromBlendshapes({ eyeBlinkLeft: 0 }, closed)).toBe(0);
  });
});

describe("handFaceCueFromLandmarks", () => {
  test("stays quiet for a normal face", () => {
    const cue = handFaceCueFromLandmarks(neutralLandmarks(), {
      xMin: 0.4,
      yMin: 0.23,
      xMax: 0.6,
      yMax: 0.77,
    });
    expect(cue.handNearFace).toBe(false);
    expect(cue.handCoveringEyes).toBe(false);
    expect(cue.handCoveringMouth).toBe(false);
    expect(cue.headInHands).toBe(false);
    expect(cue.confidence).toBe(0);
  });

  test("flags sudden face shrinkage and head-in-hands conservatively", () => {
    const cue = handFaceCueFromLandmarks(
      neutralLandmarks(),
      { xMin: 0.3, yMin: 0.1, xMax: 0.7, yMax: 0.9 },
      { pitchDeg: 32, yawDeg: 0, rollDeg: 0 },
    );
    expect(cue.handNearFace).toBe(true);
    expect(cue.headInHands).toBe(true);
    expect(cue.confidence).toBeGreaterThan(0.5);
  });

  test("uses landmark visibility when available", () => {
    const landmarks = neutralLandmarks();
    for (const index of [33, 133, 362, 263, 159, 145, 386, 374]) {
      landmarks[index] = { ...landmarks[index]!, visibility: 0.1 };
    }
    const cue = handFaceCueFromLandmarks(landmarks);
    expect(cue.handCoveringEyes).toBe(true);
    expect(cue.handNearFace).toBe(true);
  });

  test("missing landmarks never fabricate cues", () => {
    const cue = handFaceCueFromLandmarks(undefined, undefined, {
      pitchDeg: 40,
      yawDeg: 0,
      rollDeg: 0,
    });
    expect(cue).toEqual({
      handNearFace: false,
      handCoveringEyes: false,
      handCoveringMouth: false,
      headInHands: false,
      confidence: 0,
    });
  });
});

describe("createVisualAffectExtractor", () => {
  test("converts landmarker output, sorts largest face first, and closes the backend", () => {
    const small = neutralLandmarks();
    const large = neutralLandmarks().map((point) => ({
      x: 0.2 + (point.x - 0.42) * 1.2,
      y: 0.2 + (point.y - 0.25) * 1.2,
    }));
    let closed = 0;
    const backend: FaceLandmarkerBackend = {
      detectForVideo() {
        return {
          faceLandmarks: [small, large],
          faceBlendshapes: [
            { categories: [{ categoryName: "jawOpen", score: 0.2 }] },
            { categories: [{ categoryName: "jawOpen", score: 0.8 }] },
          ],
          facialTransformationMatrixes: [poseMatrix(10, 0, 0), poseMatrix(-20, 15, 0)],
          faceConfidences: [0.6, 0.95],
        };
      },
      close() {
        closed += 1;
      },
    };
    const extractor = createVisualAffectExtractor({ backend });
    const analysis = extractor.extract({
      source: {},
      width: 640,
      height: 480,
      atMs: 0,
    });
    expect(analysis.facePresent).toBe(true);
    expect(analysis.faces).toHaveLength(2);
    expect(analysis.faces[0]!.confidence).toBe(0.95);
    expect(analysis.faces[0]!.blendshapes.jawOpen).toBe(0.8);
    expect(analysis.faces[0]!.headPose.pitchDeg).toBeCloseTo(-20, 1e-3);
    expect(analysis.faces[1]!.confidence).toBe(0.6);
    expect(analysis.faces[1]!.blendshapes.jawOpen).toBe(0.2);
    expect(analysis.confidence).toBe(0.95);
    expect(analysis.faces[0]!.index).toBe(0);
    expect(analysis.faces[1]!.index).toBe(1);
    extractor.close();
    expect(closed).toBe(1);
  });

  test("keeps backend timestamps strictly increasing and reports no face", () => {
    const timestamps: number[] = [];
    const backend: FaceLandmarkerBackend = {
      detectForVideo(_source, timestampMs) {
        timestamps.push(timestampMs);
        const frame: LandmarkerFrame = { faceLandmarks: [] };
        return frame;
      },
    };
    const extractor = createVisualAffectExtractor({ backend });
    const first = extractor.extract({ source: {}, width: 640, height: 480, atMs: 100 });
    const second = extractor.extract({ source: {}, width: 640, height: 480, atMs: 100 });
    expect(first.facePresent).toBe(false);
    expect(second.facePresent).toBe(false);
    expect(second.atMs).toBe(100);
    expect(timestamps).toEqual([100, 101]);
  });

  test("populates facial features only when the owner gate allows them", () => {
    const backend: FaceLandmarkerBackend = {
      detectForVideo() {
        return {
          faceLandmarks: [neutralLandmarks(), neutralLandmarks()],
          faceBlendshapes: [
            { categories: [{ categoryName: "jawOpen", score: 0.4 }] },
            { categories: [{ categoryName: "jawOpen", score: 0.9 }] },
          ],
          facialTransformationMatrixes: [poseMatrix(5, 0, 0), poseMatrix(20, 0, 0)],
        };
      },
    };
    const extractor = createVisualAffectExtractor({ backend });
    const analysis = extractor.extract({ source: {}, width: 640, height: 480, atMs: 0 });

    const disabled = visualSampleForGate(analysis, { status: "disabled", faceCount: 2 });
    expect(disabled.facePresent).toBe(true);
    expect(disabled.blendshapes?.jawOpen).toBe(0.4);
    expect(disabled.headPose?.pitchDeg).toBeCloseTo(5, 1e-3);
    expect(disabled.gaze?.onScreen).toBe(true);
    expect(disabled.eyeOpenness).toBeDefined();
    expect(disabled.handFace).toBeDefined();

    const matched = visualSampleForGate(analysis, {
      status: "matched",
      similarity: 0.8,
      faceCount: 2,
      ownerFaceIndex: 1,
    });
    expect(matched.facePresent).toBe(true);
    expect(matched.ownerGate.ownerFaceIndex).toBe(1);
    expect(matched.blendshapes?.jawOpen).toBe(0.9);
    expect(matched.headPose?.pitchDeg).toBeCloseTo(20, 1e-3);

    for (const status of ["non_owner", "unenrolled", "no_face", "occluded"] as const) {
      const gate: OwnerGateResult = {
        status,
        faceCount: 2,
        ...(status === "non_owner" ? { similarity: 0.2 } : {}),
      };
      const stripped = visualSampleForGate(analysis, gate);
      expect(stripped.facePresent).toBe(false);
      expect(stripped.confidence).toBe(0);
      expect(stripped.blendshapes).toBeUndefined();
      expect(stripped.headPose).toBeUndefined();
      expect(stripped.gaze).toBeUndefined();
      expect(stripped.handFace).toBeUndefined();
      expect(stripped.eyeOpenness).toBeUndefined();
    }

    const matchedMissingIndex = visualSampleForGate(analysis, {
      status: "matched",
      faceCount: 2,
    });
    expect(matchedMissingIndex.facePresent).toBe(false);
    expect(matchedMissingIndex.blendshapes).toBeUndefined();
  });
});

describe("loadMediaPipeFaceLandmarker", () => {
  test("creates a VIDEO-mode FaceLandmarker with blendshapes and matrices enabled", async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    let wasmPath: string | undefined;
    let closed = 0;
    const fakeModule = {
      FilesetResolver: {
        async forVisionTasks(path?: string) {
          wasmPath = path;
          return { fileset: true };
        },
      },
      FaceLandmarker: {
        async createFromOptions(_vision: unknown, options: Record<string, unknown>) {
          capturedOptions = options;
          return {
            detectForVideo() {
              return {
                faceLandmarks: [neutralLandmarks()],
                faceBlendshapes: [{ categories: [{ categoryName: "jawOpen", score: 0.5 }] }],
                facialTransformationMatrixes: [poseMatrix(10, 0, 0)],
              };
            },
            close() {
              closed += 1;
            },
          };
        },
      },
    };

    const backend = await loadMediaPipeFaceLandmarker({
      modelAssetPath: "/models/face_landmarker.task",
      wasmLoaderPath: "/wasm",
      delegate: "GPU",
      moduleLoader: async () => fakeModule,
    });

    expect(wasmPath).toBe("/wasm");
    expect(capturedOptions).toMatchObject({
      baseOptions: { modelAssetPath: "/models/face_landmarker.task", delegate: "GPU" },
      runningMode: "VIDEO",
      numFaces: 3,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
    });
    const result = backend.detectForVideo({}, 0);
    expect(result.faceLandmarks).toHaveLength(1);
    expect(result.faceBlendshapes?.[0]?.categories?.[0]?.score).toBe(0.5);
    backend.close?.();
    expect(closed).toBe(1);
  });

  test("requires a model source", async () => {
    await expect(loadMediaPipeFaceLandmarker({})).rejects.toThrow("modelAssetPath");
  });

  test("defaults wasmLoaderPath to local overseer-mediapipe://wasm and falls back from GPU to CPU without losing detached buffer", async () => {
    let wasmPath: string | undefined;
    const delegates: string[] = [];
    const seenBytes: number[][] = [];
    const fakeModule = {
      FilesetResolver: {
        async forVisionTasks(path?: string) {
          wasmPath = path;
          return { fileset: true };
        },
      },
      FaceLandmarker: {
        async createFromOptions(_vision: unknown, options: Record<string, unknown>) {
          const base = options.baseOptions as { delegate: string; modelAssetBuffer?: Uint8Array };
          delegates.push(base.delegate);
          seenBytes.push([...(base.modelAssetBuffer ?? [])]);
          if (base.delegate === "GPU" && base.modelAssetBuffer) {
            // Simulate MediaPipe transferring/detaching the attempt's ArrayBuffer before failing.
            structuredClone(base.modelAssetBuffer, {
              transfer: [base.modelAssetBuffer.buffer],
            });
            throw new Error("WebGL unavailable");
          }
          return {
            detectForVideo() {
              return { faceLandmarks: [] };
            },
          };
        },
      },
    };

    const callerBytes = Uint8Array.of(1, 2, 3, 4);
    const backend = await loadMediaPipeFaceLandmarker({
      modelAssetBuffer: callerBytes,
      moduleLoader: async () => fakeModule,
    });

    expect(wasmPath).toBe("overseer-mediapipe://wasm");
    expect(delegates).toEqual(["GPU", "CPU"]);
    expect(seenBytes).toEqual([
      [1, 2, 3, 4],
      [1, 2, 3, 4],
    ]);
    expect([...callerBytes]).toEqual([1, 2, 3, 4]);
    expect(backend.detectForVideo({}, 0).faceLandmarks).toEqual([]);
  });

  test("serializes concurrent createFromOptions calls to prevent global ModuleFactory races", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fakeModule = {
      FilesetResolver: {
        async forVisionTasks() {
          return { fileset: true };
        },
      },
      FaceLandmarker: {
        async createFromOptions() {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await Bun.sleep(15);
          inFlight -= 1;
          return {
            detectForVideo() {
              return { faceLandmarks: [] };
            },
          };
        },
      },
    };

    await Promise.all([
      loadMediaPipeFaceLandmarker({
        modelAssetPath: "/a.task",
        delegate: "CPU",
        moduleLoader: async () => fakeModule,
      }),
      loadMediaPipeFaceLandmarker({
        modelAssetPath: "/b.task",
        delegate: "CPU",
        moduleLoader: async () => fakeModule,
      }),
    ]);

    expect(maxInFlight).toBe(1);
  });
});
