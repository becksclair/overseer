import { describe, expect, test } from "bun:test";
import type { OwnerEmbedding } from "@overseer/camera-vision";
import { until } from "@overseer/test-support";
import { createFaceDetector, type FaceLandmark, type LandmarkerFrame } from "./face-detection.ts";
import {
  createOwnerFaceController,
  formatOwnerEnrolledAt,
  OWNER_ENROLLMENT_MODEL_NAME,
  type EnrollmentCameraSource,
  type EnrollmentEmbedder,
  type EnrollmentFrame,
  type OwnerEnrollmentDialogView,
  type OwnerFacePorts,
  type OwnerFaceStatusView,
} from "./owner-enrollment.ts";

function makeFaceLandmarks(offsetX = 0): FaceLandmark[] {
  const landmarks: FaceLandmark[] = Array.from({ length: 478 }, () => ({
    x: 0.5 + offsetX,
    y: 0.5,
    z: 0,
  }));
  landmarks[468] = { x: 0.38 + offsetX, y: 0.42 };
  landmarks[473] = { x: 0.62 + offsetX, y: 0.42 };
  landmarks[1] = { x: 0.5 + offsetX, y: 0.54 };
  landmarks[61] = { x: 0.41 + offsetX, y: 0.68 };
  landmarks[291] = { x: 0.59 + offsetX, y: 0.68 };
  return landmarks;
}

function makeSolidFrame(
  atMs: number,
  rgb: [number, number, number] = [200, 140, 80],
): EnrollmentFrame {
  const width = 160;
  const height = 120;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = rgb[0];
    rgba[offset + 1] = rgb[1];
    rgba[offset + 2] = rgb[2];
    rgba[offset + 3] = 255;
  }
  return { source: {}, width, height, rgba, atMs };
}

function createHarness(overrides: Partial<OwnerFacePorts> = {}, options = {}) {
  let clockMs = 1_000;
  const fixedDate = new Date("2026-12-17T19:30:00Z");
  const statusViews: OwnerFaceStatusView[] = [];
  const dialogViews: OwnerEnrollmentDialogView[] = [];
  const profileChanges: Array<OwnerEmbedding | null> = [];
  const savedEmbeddings: OwnerEmbedding[] = [];
  let storedProfile: OwnerEmbedding | null = null;
  let shared = false;
  let cameraStops = 0;
  let extractorCloses = 0;
  let embedderCloses = 0;
  let cameraOpened = 0;
  let modelsLoaded = 0;

  const defaultCamera: EnrollmentCameraSource = {
    captureFrame: (atMs) => makeSolidFrame(atMs),
    stop: () => {
      cameraStops += 1;
    },
  };

  const defaultEmbedder: EnrollmentEmbedder = {
    model: OWNER_ENROLLMENT_MODEL_NAME,
    embed: async () => [0.6, 0.8, 0, 0],
    ready: async () => {},
    close: async () => {
      embedderCloses += 1;
    },
  };

  const ports: OwnerFacePorts = {
    loadOwnerProfile: async () => storedProfile,
    saveOwnerProfile: async (embedding) => {
      savedEmbeddings.push(embedding);
      storedProfile = embedding;
      return { ok: true };
    },
    clearOwnerProfile: async () => {
      storedProfile = null;
      return { ok: true };
    },
    ownerProfileShared: async () => shared,
    shareOwnerProfile: async () => {
      shared = true;
      return { ok: true };
    },
    unshareOwnerProfile: async () => {
      shared = false;
      return { ok: true };
    },
    requestCameraAccess: async () => ({ granted: true }),
    loadModels: async () => {
      modelsLoaded += 1;
      return {
        landmarkerBytes: new Uint8Array([1, 2, 3]),
        embedderBytes: new Uint8Array([4, 5, 6]),
      };
    },
    openCamera: async () => {
      cameraOpened += 1;
      return defaultCamera;
    },
    createExtractor: async () =>
      createFaceDetector({
        backend: {
          detectForVideo: () => ({ faceLandmarks: [makeFaceLandmarks()] }),
          close: () => {
            extractorCloses += 1;
          },
        },
        maxFaces: 3,
      }),
    createEmbedder: async () => defaultEmbedder,
    onProfileChanged: (profile) => profileChanges.push(profile),
    now: () => clockMs,
    dateNow: () => fixedDate,
    sleep: async (ms, signal) => {
      if (signal.aborted) return;
      clockMs += ms;
    },
    ...overrides,
  };

  const controller = createOwnerFaceController(
    ports,
    {
      renderStatus: (view) => statusViews.push(view),
      renderDialog: (view) => dialogViews.push(view),
    },
    options,
  );

  return {
    controller,
    statusViews,
    dialogViews,
    profileChanges,
    savedEmbeddings,
    setStoredProfile: (next: OwnerEmbedding | null) => {
      storedProfile = next;
    },
    counts: () => ({
      cameraOpened,
      modelsLoaded,
      cameraStops,
      extractorCloses,
      embedderCloses,
    }),
  };
}

describe("formatOwnerEnrolledAt", () => {
  test("formats valid timestamps and falls back cleanly for invalid input", () => {
    const now = new Date("2026-12-17T20:00:00Z");
    const sameYear = formatOwnerEnrolledAt("2026-12-17T19:30:00Z", now);
    expect(sameYear).toStartWith("Enrolled ");
    expect(sameYear).not.toContain("2026");

    const priorYear = formatOwnerEnrolledAt("2025-11-05T14:15:00Z", now);
    expect(priorYear).toStartWith("Enrolled ");
    expect(priorYear).toContain("2025");

    expect(formatOwnerEnrolledAt("not-a-date", now)).toBe("Enrolled");
  });
});

describe("createOwnerFaceController", () => {
  test("loads enrolled vs unenrolled state without exposing embedding vectors", async () => {
    const h = createHarness();
    expect(h.statusViews[0]?.status).toBe("loading");
    expect(h.statusViews[0]?.canEnroll).toBe(false);

    await h.controller.load();
    expect(h.controller.statusView()).toMatchObject({
      status: "not-enrolled",
      badge: "Not enrolled",
      enrollLabel: "Enroll my face",
      canEnroll: true,
      canRemove: false,
    });

    const sampleVector = [0.123456, 0.789012, -0.345678, 0.491234];
    h.setStoredProfile({
      version: 1,
      model: OWNER_ENROLLMENT_MODEL_NAME,
      dims: 4,
      vector: sampleVector,
      enrolledAt: "2026-12-17T19:30:00Z",
    });

    await h.controller.load();
    const view = h.controller.statusView();
    expect(view).toMatchObject({
      status: "enrolled",
      badge: "Enrolled",
      enrollLabel: "Re-enroll",
      canEnroll: true,
      canRemove: true,
    });
    expect(view.summary).toContain("Enrolled ");
    const serialized = JSON.stringify(view);
    for (const component of sampleVector) {
      expect(serialized).not.toContain(String(component));
    }
  });

  test("enrolls 5 spaced single-face samples using raw SFace normalization by default, saves, syncs, and cleans up", async () => {
    const observedTensors: Float32Array[] = [];
    let embedderCloses = 0;

    const h = createHarness(
      {
        createEmbedder: async () => ({
          model: OWNER_ENROLLMENT_MODEL_NAME,
          embed: async (tensor) => {
            observedTensors.push(new Float32Array(tensor));
            return [0.6, 0.8, 0, 0];
          },
          ready: async () => {},
          close: async () => {
            embedderCloses += 1;
          },
        }),
      },
      { minSamples: 5, sampleIntervalMs: 400, pollIntervalMs: 160 },
    );

    await h.controller.load();
    const ok = await h.controller.startEnrollment();

    expect(ok).toBe(true);
    expect(observedTensors).toHaveLength(5);
    // Raw [0..255] normalization for SFace: solid frame (200, 140, 80) produces values > 1.
    expect(Math.max(...observedTensors[0]!)).toBeGreaterThan(150);
    expect(h.savedEmbeddings).toHaveLength(1);
    expect(h.savedEmbeddings[0]).toMatchObject({
      version: 1,
      model: OWNER_ENROLLMENT_MODEL_NAME,
      dims: 4,
    });
    expect(h.profileChanges).toHaveLength(1);
    expect(h.profileChanges[0]).toEqual(h.savedEmbeddings[0]);
    expect(h.controller.statusView().status).toBe("enrolled");
    expect(h.controller.dialogView().open).toBe(false);
    expect(h.counts().cameraStops).toBe(1);
    expect(h.counts().extractorCloses).toBe(1);
    expect(embedderCloses).toBe(1);
  });

  test("honors explicit embedder.normalize when provided", async () => {
    let seenMax = 0;
    const h = createHarness(
      {
        createEmbedder: async () => ({
          model: "arcface",
          normalize: "minusOneToOne",
          embed: async (tensor) => {
            seenMax = Math.max(...tensor);
            return [1, 0, 0, 0];
          },
        }),
      },
      { minSamples: 2, sampleIntervalMs: 200, pollIntervalMs: 100 },
    );

    await h.controller.load();
    const ok = await h.controller.startEnrollment();
    expect(ok).toBe(true);
    expect(seenMax).toBeLessThanOrEqual(1);
    expect(seenMax).toBeGreaterThan(-1);
  });

  test("rejects multi-face and zero-face frames without embedding them, then completes once single face returns", async () => {
    const frames: LandmarkerFrame[] = [
      { faceLandmarks: [] },
      { faceLandmarks: [makeFaceLandmarks(-0.15), makeFaceLandmarks(0.15)] },
      { faceLandmarks: [makeFaceLandmarks(-0.15), makeFaceLandmarks(0.15)] },
      { faceLandmarks: [makeFaceLandmarks()] },
      { faceLandmarks: [makeFaceLandmarks()] },
      { faceLandmarks: [makeFaceLandmarks()] },
    ];
    let frameIndex = 0;
    let embedCalls = 0;

    const h = createHarness(
      {
        createExtractor: async () =>
          createFaceDetector({
            backend: {
              detectForVideo: () => frames[Math.min(frameIndex++, frames.length - 1)]!,
            },
            maxFaces: 3,
          }),
        createEmbedder: async () => ({
          model: OWNER_ENROLLMENT_MODEL_NAME,
          embed: async () => {
            embedCalls += 1;
            return [0.6, 0.8, 0, 0];
          },
        }),
      },
      { minSamples: 3, sampleIntervalMs: 200, pollIntervalMs: 200 },
    );

    await h.controller.load();
    const ok = await h.controller.startEnrollment();

    expect(ok).toBe(true);
    expect(embedCalls).toBe(3);
    expect(h.dialogViews.some((view) => view.faceState === "none")).toBe(true);
    expect(
      h.dialogViews.some(
        (view) =>
          view.faceState === "multiple" &&
          view.guidanceText.includes("Only your face should be in frame"),
      ),
    ).toBe(true);
  });

  test("rejects inconsistent samples and resets after consecutive mismatches so a bad first sample cannot stall", async () => {
    // First sample is an outlier [1,0,0,0], followed by steady [0,1,0,0] samples.
    const vectors: number[][] = [
      [1, 0, 0, 0],
      [0, 1, 0, 0],
      [0, 1, 0, 0],
      [0, 1, 0, 0],
      [0, 1, 0, 0],
      [0, 1, 0, 0],
      [0, 1, 0, 0],
    ];
    let index = 0;

    const h = createHarness(
      {
        createEmbedder: async () => ({
          model: OWNER_ENROLLMENT_MODEL_NAME,
          embed: async () => vectors[Math.min(index++, vectors.length - 1)]!,
        }),
      },
      {
        minSamples: 3,
        sampleIntervalMs: 100,
        pollIntervalMs: 100,
        maxInconsistentStreak: 3,
      },
    );

    await h.controller.load();
    const ok = await h.controller.startEnrollment();

    expect(ok).toBe(true);
    expect(h.dialogViews.some((view) => view.faceState === "inconsistent")).toBe(true);
    expect(h.savedEmbeddings).toHaveLength(1);
    expect(h.savedEmbeddings[0]!.vector[1]).toBeCloseTo(1, 5);
  });

  test("reports actionable errors when camera permission is denied or local models are missing without opening camera", async () => {
    const denied = createHarness({
      requestCameraAccess: async () => ({ granted: false, reason: "Camera permission denied." }),
    });
    await denied.controller.load();
    expect(await denied.controller.startEnrollment()).toBe(false);
    expect(denied.controller.dialogView()).toMatchObject({
      open: true,
      phase: "error",
      canRetry: true,
    });
    expect(denied.controller.dialogView().guidanceText).toContain("System Settings");
    expect(denied.counts().modelsLoaded).toBe(0);
    expect(denied.counts().cameraOpened).toBe(0);

    const missingEmbedder = createHarness({
      loadModels: async () => ({ landmarkerBytes: new Uint8Array([1, 2, 3]) }),
    });
    await missingEmbedder.controller.load();
    expect(await missingEmbedder.controller.startEnrollment()).toBe(false);
    expect(missingEmbedder.controller.dialogView().guidanceText).toContain(
      "face_recognition_sface_2021dec.onnx",
    );
    expect(missingEmbedder.controller.dialogView().guidanceText).toContain("~/.overseer/models/");
    expect(missingEmbedder.counts().cameraOpened).toBe(0);

    const missingLandmarker = createHarness({
      loadModels: async () => ({ embedderBytes: new Uint8Array([4, 5, 6]) }),
    });
    await missingLandmarker.controller.load();
    expect(await missingLandmarker.controller.startEnrollment()).toBe(false);
    expect(missingLandmarker.controller.dialogView().guidanceText).toContain(
      "face_landmarker.task",
    );
    expect(missingLandmarker.counts().cameraOpened).toBe(0);

    const missingBoth = createHarness({
      loadModels: async () => ({}),
    });
    await missingBoth.controller.load();
    expect(await missingBoth.controller.startEnrollment()).toBe(false);
    expect(missingBoth.controller.dialogView().guidanceText).toContain("face_landmarker.task");
    expect(missingBoth.controller.dialogView().guidanceText).toContain(
      "face_recognition_sface_2021dec.onnx",
    );
    expect(missingBoth.counts().cameraOpened).toBe(0);
  });

  test("canceling mid-enrollment stops camera synchronously, closes extractor and embedder, and never saves", async () => {
    const embedStarted = Promise.withResolvers<void>();
    const embedDeferred = Promise.withResolvers<readonly number[]>();
    let embedderClosed = false;

    const h = createHarness(
      {
        createEmbedder: async () => ({
          model: OWNER_ENROLLMENT_MODEL_NAME,
          embed: () => {
            embedStarted.resolve();
            return embedDeferred.promise;
          },
          close: async () => {
            embedderClosed = true;
          },
        }),
      },
      { minSamples: 5, sampleIntervalMs: 100, pollIntervalMs: 100 },
    );

    await h.controller.load();
    const runPromise = h.controller.startEnrollment();
    await embedStarted.promise;

    h.controller.cancelEnrollment();
    // Camera tracks are stopped synchronously on cancel (important for pagehide).
    expect(h.counts().cameraStops).toBe(1);
    expect(h.controller.dialogView().open).toBe(false);

    embedDeferred.resolve([0.6, 0.8, 0, 0]);
    expect(await runPromise).toBe(false);
    expect(h.savedEmbeddings).toHaveLength(0);
    expect(h.profileChanges).toHaveLength(0);
    expect(h.counts().extractorCloses).toBe(1);
    expect(embedderClosed).toBe(true);
    expect(h.controller.statusView().note).toContain("canceled");
  });

  test("cleans up camera and extractor when embedder initialization fails", async () => {
    let embedderClosed = false;
    const h = createHarness({
      createEmbedder: async () => ({
        model: OWNER_ENROLLMENT_MODEL_NAME,
        embed: async () => [1, 0, 0, 0],
        ready: async () => {
          throw new Error("ONNX session failed");
        },
        close: async () => {
          embedderClosed = true;
        },
      }),
    });

    await h.controller.load();
    expect(await h.controller.startEnrollment()).toBe(false);
    expect(h.counts().cameraStops).toBe(1);
    expect(h.counts().extractorCloses).toBe(1);
    expect(embedderClosed).toBe(true);
    expect(h.controller.dialogView()).toMatchObject({
      open: true,
      phase: "error",
      guidanceText: "ONNX session failed",
    });
  });

  test("handles unexpected camera disconnect cleanly", async () => {
    const endedRegistered = Promise.withResolvers<() => void>();
    const capturingStarted = Promise.withResolvers<void>();
    const waitSleep = Promise.withResolvers<void>();

    const h = createHarness({
      openCamera: async () => ({
        captureFrame: () => null,
        onEnded: (listener) => {
          endedRegistered.resolve(listener);
          return () => {};
        },
        stop: () => {},
      }),
      sleep: (_ms, signal) => {
        capturingStarted.resolve();
        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
          void waitSleep.promise.then(resolve);
        });
      },
    });

    await h.controller.load();
    const runPromise = h.controller.startEnrollment();
    const [triggerEnded] = await Promise.all([endedRegistered.promise, capturingStarted.promise]);

    triggerEnded();
    expect(await runPromise).toBe(false);
    expect(h.controller.dialogView()).toMatchObject({
      open: true,
      phase: "error",
      canRetry: true,
    });
    expect(h.controller.dialogView().guidanceText).toContain("stopped unexpectedly");
    expect(h.counts().extractorCloses).toBe(1);
    expect(h.counts().embedderCloses).toBe(1);
  });

  const enrolled: OwnerEmbedding = {
    version: 1,
    model: OWNER_ENROLLMENT_MODEL_NAME,
    dims: 2,
    vector: [1, 0],
    enrolledAt: "2026-12-17T19:30:00Z",
  };

  test("sharing is off by default, bound to this enrollment and reversible", async () => {
    const given: string[] = [];
    const h = createHarness({
      loadOwnerProfile: async () => enrolled,
      shareOwnerProfile: async (at) => {
        given.push(at);
        return { ok: true };
      },
    });
    await h.controller.load();
    expect(h.controller.statusView().shared).toBeFalse();
    expect(await h.controller.setSharing(true)).toBeTrue();
    expect(given).toEqual([enrolled.enrolledAt]);
    expect(h.controller.statusView().shared).toBeTrue();
    expect(await h.controller.setSharing(false)).toBeTrue();
    expect(h.controller.statusView().shared).toBeFalse();
  });

  test("the profile on this computer is shown before the service answers", async () => {
    const answer = Promise.withResolvers<boolean>();
    const h = createHarness({ ownerProfileShared: () => answer.promise });
    h.setStoredProfile(enrolled);
    const loading = h.controller.load();
    await until(() => h.controller.statusView().status === "enrolled");
    expect(h.controller.statusView().shared).toBeFalse();
    answer.resolve(true);
    await loading;
    expect(h.controller.statusView().shared).toBeTrue();
  });

  test("a copy that could not be deleted stays shown until it is", async () => {
    let isReachable = true;
    let isKept = true;
    const h = createHarness({
      ownerProfileShared: async () => (isReachable ? isKept : undefined),
      clearOwnerProfile: async () => ({ ok: true, copyRemains: !isReachable }),
      unshareOwnerProfile: async () => {
        isKept &&= !isReachable;
        return { ok: true, copyRemains: isKept };
      },
    });
    h.setStoredProfile(enrolled);
    await h.controller.load();
    isReachable = false;
    expect(await h.controller.removeProfile()).toBeTrue();
    const removed = { status: "not-enrolled", shared: true, noteIsError: true } as const;
    expect(h.controller.statusView()).toMatchObject(removed);
    expect(await h.controller.setSharing(false)).toBeFalse();
    expect(h.controller.statusView()).toMatchObject(removed);
    // Nothing is enrolled here, so there is nothing to share either.
    expect(await h.controller.setSharing(true)).toBeFalse();

    isReachable = true;
    expect(await h.controller.setSharing(false)).toBeTrue();
    expect(h.controller.statusView()).toMatchObject({ shared: false, noteIsError: false });
  });

  test.each([
    ["nobody knows of a copy", undefined],
    // Another computer can have shared one since.
    ["there was no copy before", false],
  ])("removing the profile out of reach of the service when %s", async (_when, known) => {
    const h = createHarness({
      ownerProfileShared: async () => known,
      clearOwnerProfile: async () => ({ ok: true, copyRemains: true }),
    });
    h.setStoredProfile(enrolled);
    await h.controller.load();
    expect(h.controller.statusView().shared).toBeFalse();
    expect(await h.controller.removeProfile()).toBeTrue();
    expect(h.controller.statusView()).toMatchObject({
      shared: true,
      noteIsError: true,
      note: expect.stringContaining("Could not reach Overseer to delete a copy"),
    });
  });

  test("sharing that got no answer is shown as possible until the service says", async () => {
    let known: boolean | undefined = false;
    const h = createHarness({
      ownerProfileShared: async () => known,
      shareOwnerProfile: async () => {
        known = undefined;
        return { ok: false };
      },
    });
    h.setStoredProfile(enrolled);
    await h.controller.load();
    expect(await h.controller.setSharing(true)).toBeFalse();
    const maybe = { shared: true, noteIsError: true } as const;
    expect(h.controller.statusView()).toMatchObject({
      ...maybe,
      note: expect.stringContaining("may be shared now"),
    });
    await h.controller.load();
    expect(h.controller.statusView()).toMatchObject({
      ...maybe,
      note: expect.stringContaining("Could not reach Overseer to see"),
    });
    known = false;
    await h.controller.load();
    expect(h.controller.statusView()).toMatchObject({ shared: false, noteIsError: false });
  });

  test("settings that are opened while a new enrollment is saved do not bring back the old one", async () => {
    const before = Promise.withResolvers<boolean>();
    const saved = Promise.withResolvers<{ ok: boolean }>();
    const saving = Promise.withResolvers<void>();
    let asked = 0;
    const h = createHarness({
      ownerProfileShared: async () => (asked++ ? before.promise : true),
      saveOwnerProfile: () => {
        saving.resolve();
        return saved.promise;
      },
    });
    h.setStoredProfile(enrolled);
    await h.controller.load();
    const enrolling = h.controller.startEnrollment();
    await saving.promise;
    const reloading = h.controller.load();
    await until(() => asked === 2);
    saved.resolve({ ok: true });
    expect(await enrolling).toBeTrue();
    before.resolve(true);
    await reloading;
    expect(h.controller.statusView().shared).toBeFalse();
  });

  test("settings that are opened during a change do not bring back what was before", async () => {
    const taken = Promise.withResolvers<{ ok: boolean }>();
    const before = Promise.withResolvers<boolean>();
    let asked = 0;
    const h = createHarness({
      ownerProfileShared: async () => (asked++ ? before.promise : false),
      shareOwnerProfile: () => taken.promise,
    });
    h.setStoredProfile(enrolled);
    await h.controller.load();
    const sharing = h.controller.setSharing(true);
    const reloading = h.controller.load();
    await until(() => asked === 2);
    taken.resolve({ ok: true });
    expect(await sharing).toBeTrue();
    before.resolve(false);
    await reloading;
    expect(h.controller.statusView().shared).toBeTrue();
  });

  test("a profile that another computer shared can be taken back here", async () => {
    let isKept = true;
    const h = createHarness({
      ownerProfileShared: async () => isKept,
      unshareOwnerProfile: async () => {
        isKept = false;
        return { ok: true };
      },
    });
    h.setStoredProfile(null);
    await h.controller.load();
    expect(h.controller.statusView()).toMatchObject({ status: "not-enrolled", shared: true });
    expect(await h.controller.setSharing(false)).toBeTrue();
    expect(h.controller.statusView().shared).toBeFalse();
    expect(isKept).toBeFalse();
  });

  test("removes an enrolled face profile, notifies live runtime, and preserves state on failure", async () => {
    let allowClear = false;
    const h = createHarness({
      clearOwnerProfile: async () => ({ ok: allowClear }),
    });
    h.setStoredProfile({
      version: 1,
      model: OWNER_ENROLLMENT_MODEL_NAME,
      dims: 4,
      vector: [0.5, 0.5, 0.5, 0.5],
      enrolledAt: "2026-12-17T19:30:00Z",
    });

    await h.controller.load();
    expect(h.controller.statusView().status).toBe("enrolled");

    expect(await h.controller.removeProfile()).toBe(false);
    expect(h.controller.statusView().status).toBe("enrolled");
    expect(h.controller.statusView().noteIsError).toBe(true);
    expect(h.profileChanges).toHaveLength(0);

    allowClear = true;
    expect(await h.controller.removeProfile()).toBe(true);
    expect(h.controller.statusView().status).toBe("not-enrolled");
    expect(h.controller.statusView().canRemove).toBe(false);
    expect(h.profileChanges).toEqual([null]);
  });

  test("ignores a stale in-flight load that resolves after profile removal", async () => {
    const staleLoad = Promise.withResolvers<OwnerEmbedding | null>();
    const existing: OwnerEmbedding = {
      version: 1,
      model: OWNER_ENROLLMENT_MODEL_NAME,
      dims: 4,
      vector: [0.5, 0.5, 0.5, 0.5],
      enrolledAt: "2026-12-17T19:30:00Z",
    };
    let loadCalls = 0;

    const h = createHarness({
      loadOwnerProfile: async () => {
        loadCalls += 1;
        return loadCalls === 1 ? existing : staleLoad.promise;
      },
    });

    await h.controller.load();
    const overlapping = h.controller.load();
    expect(await h.controller.removeProfile()).toBe(true);
    staleLoad.resolve(existing);
    await overlapping;

    expect(h.controller.statusView().status).toBe("not-enrolled");
  });

  test("canceling while openCamera is pending still stops the resolved camera source", async () => {
    const openStarted = Promise.withResolvers<void>();
    const openDeferred = Promise.withResolvers<EnrollmentCameraSource>();
    let pendingCameraStops = 0;

    const h = createHarness({
      openCamera: () => {
        openStarted.resolve();
        return openDeferred.promise;
      },
    });

    await h.controller.load();
    const runPromise = h.controller.startEnrollment();
    await openStarted.promise;

    h.controller.cancelEnrollment();
    openDeferred.resolve({
      captureFrame: () => null,
      stop: () => {
        pendingCameraStops += 1;
      },
    });

    expect(await runPromise).toBe(false);
    expect(pendingCameraStops).toBe(1);
    expect(h.savedEmbeddings).toHaveLength(0);
  });

  test("stale canceled enrollment finally block does not clobber busy state of a subsequent removeProfile", async () => {
    const openStarted = Promise.withResolvers<void>();
    const openDeferred = Promise.withResolvers<EnrollmentCameraSource>();
    const clearDeferred = Promise.withResolvers<{ ok: boolean }>();

    const h = createHarness({
      openCamera: () => {
        openStarted.resolve();
        return openDeferred.promise;
      },
      clearOwnerProfile: () => clearDeferred.promise,
    });
    h.setStoredProfile({
      version: 1,
      model: OWNER_ENROLLMENT_MODEL_NAME,
      dims: 4,
      vector: [0.5, 0.5, 0.5, 0.5],
      enrolledAt: "2026-12-17T19:30:00Z",
    });

    await h.controller.load();
    const runPromise = h.controller.startEnrollment();
    await openStarted.promise;
    h.controller.cancelEnrollment();

    // Immediately kick off removeProfile while the canceled run's openCamera is still pending.
    const removePromise = h.controller.removeProfile();
    expect(h.controller.statusView().busy).toBe(true);

    openDeferred.resolve({ captureFrame: () => null, stop: () => {} });
    expect(await runPromise).toBe(false);
    // The stale finally block must NOT clear busy while removeProfile is still in flight.
    expect(h.controller.statusView().busy).toBe(true);
    expect(h.controller.statusView().canEnroll).toBe(false);

    clearDeferred.resolve({ ok: true });
    expect(await removePromise).toBe(true);
    expect(h.controller.statusView().busy).toBe(false);
    expect(h.controller.statusView().status).toBe("not-enrolled");
  });
});
