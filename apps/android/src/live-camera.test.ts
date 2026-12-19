import { expect, spyOn, test } from "bun:test";
import {
  FACE_CROP_RGB_BYTES,
  OWNER_EMBEDDING_VERSION,
  type OwnerEmbedding,
} from "@overseer/camera-vision";
import {
  createLiveCameraControls,
  createMobileOwnerIdentitySync,
  decodeOwnerModelBase64,
  type CameraFacing,
  type LiveCameraAvailability,
  type LiveCameraState,
  type NativeCameraOwnerModelResponse,
  type NativeCameraOwnerProfileResponse,
  type NativeLiveCamera,
  type OwnerIdentityInvalidationReason,
} from "./live-camera.ts";
import { createMobileOwnerIdentityMatcher } from "./owner-identity-matcher.ts";

type StartRequest = {
  sessionId: string;
  connectionEpoch: number;
  facing: CameraFacing;
  recordTrace?: boolean;
};

function element() {
  const attrs = new Map<string, string>();
  return Object.assign(new EventTarget(), {
    hidden: false,
    textContent: "",
    attrs,
    setAttribute(name: string, value: string) {
      attrs.set(name, String(value));
    },
    getAttribute(name: string) {
      return attrs.get(name) ?? null;
    },
  });
}

async function tick() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function click(target: EventTarget) {
  target.dispatchEvent(new Event("click"));
  await tick();
}

function setup(
  overrides: {
    start?: (request: StartRequest) => Promise<LiveCameraState>;
    availability?: () => Promise<LiveCameraAvailability>;
    switchFacing?: (request: { facing: CameraFacing }) => Promise<LiveCameraState>;
    stop?: (request?: { reason?: string }) => Promise<{ stopped: boolean; traceDir?: string }>;
    defaultFacing?: CameraFacing;
  } = {},
) {
  const toggleButton = element();
  const indicator = element();
  const facingLabel = element();
  const flipButton = element();
  const stopButton = element();
  const starts: StartRequest[] = [];
  const switches: CameraFacing[] = [];
  const stops: (string | undefined)[] = [];
  const errors: unknown[] = [];
  const states: LiveCameraState[] = [];
  let availabilityCalls = 0;
  let canCapture = true;
  let session: { sessionId: string; connectionEpoch: number } | undefined = {
    sessionId: "call-1",
    connectionEpoch: 4,
  };
  let recordTrace = false;
  let onState: ((state: LiveCameraState) => void) | undefined;
  let listenerRemoved = false;
  let startImpl =
    overrides.start ??
    (async (request: StartRequest): Promise<LiveCameraState> => ({
      active: true,
      facing: request.facing,
      recordingTrace: request.recordTrace,
    }));
  let availabilityImpl = overrides.availability ?? (async () => ({ available: true }));
  let switchImpl =
    overrides.switchFacing ??
    (async (request: { facing: CameraFacing }): Promise<LiveCameraState> => ({
      active: true,
      facing: request.facing,
    }));
  let stopImpl = overrides.stop ?? (async () => ({ stopped: true }));

  const native: NativeLiveCamera = {
    async availability() {
      availabilityCalls++;
      return availabilityImpl();
    },
    async start(request) {
      starts.push(request);
      return startImpl(request);
    },
    async switchFacing(request) {
      switches.push(request.facing);
      return switchImpl(request);
    },
    async stop(request) {
      stops.push(request?.reason);
      return stopImpl(request);
    },
    async addListener(event, listener) {
      if (event === "state") onState = listener as (state: LiveCameraState) => void;
      return {
        async remove() {
          listenerRemoved = true;
        },
      };
    },
  };

  const controls = createLiveCameraControls(
    {
      toggleButton: toggleButton as unknown as HTMLButtonElement,
      indicator: indicator as unknown as HTMLElement,
      facingLabel: facingLabel as unknown as HTMLElement,
      flipButton: flipButton as unknown as HTMLButtonElement,
      stopButton: stopButton as unknown as HTMLButtonElement,
      ...(overrides.defaultFacing ? { defaultFacing: overrides.defaultFacing } : {}),
      recordTraceEnabled: () => recordTrace,
      activeSession: () => session,
      canCapture: () => canCapture,
      onStateChange: (state) => states.push(state),
      onError: (error) => errors.push(error),
    },
    native,
  );

  return {
    controls,
    toggleButton,
    indicator,
    facingLabel,
    flipButton,
    stopButton,
    starts,
    switches,
    stops,
    errors,
    states,
    get availabilityCalls() {
      return availabilityCalls;
    },
    listenerRemoved: () => listenerRemoved,
    setCanCapture(value: boolean) {
      canCapture = value;
    },
    setSession(value: { sessionId: string; connectionEpoch: number } | undefined) {
      session = value;
    },
    setRecordTrace(value: boolean) {
      recordTrace = value;
    },
    setAvailability(impl: () => Promise<LiveCameraAvailability>) {
      availabilityImpl = impl;
    },
    setStart(impl: (request: StartRequest) => Promise<LiveCameraState>) {
      startImpl = impl;
    },
    setSwitchFacing(impl: (request: { facing: CameraFacing }) => Promise<LiveCameraState>) {
      switchImpl = impl;
    },
    emitState(state: LiveCameraState) {
      onState?.(state);
    },
  };
}

test("stays off by default and only shows the toggle when available during a capturable call", async () => {
  const {
    controls,
    toggleButton,
    indicator,
    facingLabel,
    starts,
    stops,
    setCanCapture,
    setAvailability,
  } = setup();
  expect(toggleButton.hidden).toBe(true);
  expect(indicator.hidden).toBe(true);
  expect(facingLabel.textContent).toBe("Rear");
  expect(toggleButton.getAttribute("aria-pressed")).toBe("false");

  setCanCapture(false);
  await controls.syncAvailability();
  expect(toggleButton.hidden).toBe(true);
  expect(indicator.hidden).toBe(true);
  expect(starts).toEqual([]);

  setCanCapture(true);
  await controls.syncAvailability();
  expect(toggleButton.hidden).toBe(false);
  expect(indicator.hidden).toBe(true);
  expect(starts).toEqual([]);

  await click(toggleButton);
  expect(starts).toEqual([
    { sessionId: "call-1", connectionEpoch: 4, facing: "environment", recordTrace: false },
  ]);
  expect(indicator.hidden).toBe(false);
  expect(toggleButton.getAttribute("aria-pressed")).toBe("true");

  setAvailability(async () => ({ available: false, reason: "permission_denied" }));
  await controls.syncAvailability();
  expect(toggleButton.hidden).toBe(true);
  expect(indicator.hidden).toBe(true);
  expect(stops).toEqual(["unavailable"]);
});

test("toggle starts only on tap, ignores double taps, and stops with the user reason", async () => {
  let resolveStart!: (state: LiveCameraState) => void;
  const {
    controls,
    toggleButton,
    indicator,
    facingLabel,
    stopButton,
    starts,
    stops,
    setRecordTrace,
  } = setup({
    start: () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
  });
  setRecordTrace(true);
  await controls.syncAvailability();

  toggleButton.dispatchEvent(new Event("click"));
  toggleButton.dispatchEvent(new Event("click"));
  expect(starts).toEqual([
    { sessionId: "call-1", connectionEpoch: 4, facing: "environment", recordTrace: true },
  ]);
  resolveStart({
    active: true,
    cameraId: "back-0",
    facing: "environment",
    recordingTrace: true,
  });
  await tick();
  expect(indicator.hidden).toBe(false);
  expect(indicator.textContent).toBe("Camera on");
  expect(facingLabel.textContent).toBe("Rear · Rec");
  expect(toggleButton.getAttribute("aria-pressed")).toBe("true");

  await click(toggleButton);
  expect(stops).toEqual(["user"]);
  expect(indicator.hidden).toBe(true);
  expect(facingLabel.textContent).toBe("Rear");
  expect(toggleButton.getAttribute("aria-pressed")).toBe("false");

  await click(toggleButton);
  await tick();
  resolveStart({ active: true, facing: "environment" });
  await tick();
  await click(stopButton);
  expect(stops).toEqual(["user", "user"]);
  expect(indicator.hidden).toBe(true);
});

test("flip flips between rear and front only while active", async () => {
  const { controls, toggleButton, facingLabel, flipButton, switches, setRecordTrace } = setup();
  setRecordTrace(true);
  await click(flipButton);
  expect(switches).toEqual([]);

  await controls.syncAvailability();
  await click(toggleButton);
  expect(facingLabel.textContent).toBe("Rear · Rec");
  expect(switches).toEqual([]);

  await click(flipButton);
  expect(switches).toEqual(["user"]);
  expect(facingLabel.textContent).toBe("Front · Rec");

  await click(flipButton);
  expect(switches).toEqual(["user", "environment"]);
  expect(facingLabel.textContent).toBe("Rear · Rec");
});

test("lifecycle hooks stop idempotently with their reasons and hide the toggle on end or disconnect", async () => {
  const { controls, toggleButton, indicator, starts, stops } = setup();
  const startCamera = async () => {
    await controls.syncAvailability();
    await click(toggleButton);
    expect(indicator.hidden).toBe(false);
  };

  await startCamera();
  await controls.onCallEnded();
  expect(stops).toEqual(["call_ended"]);
  expect(indicator.hidden).toBe(true);
  expect(toggleButton.hidden).toBe(true);
  expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
  await controls.onCallEnded();
  expect(stops).toEqual(["call_ended"]);

  await startCamera();
  await controls.onStandby();
  expect(stops).toEqual(["call_ended", "standby"]);
  expect(indicator.hidden).toBe(true);
  await controls.onStandby();
  expect(stops).toEqual(["call_ended", "standby"]);

  await startCamera();
  await controls.onForegroundLost();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded"]);

  await startCamera();
  await controls.onDisconnected();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded", "disconnected"]);
  expect(toggleButton.hidden).toBe(true);
  await controls.onDisconnected();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded", "disconnected"]);
  expect(starts.length).toBe(4);

  await controls.stop();
  expect(stops.length).toBe(4);
});

test("native state events immediately clear the live UI, and dispose removes listeners", async () => {
  const { controls, toggleButton, indicator, facingLabel, starts, states, emitState } = setup();
  await tick();
  await controls.syncAvailability();
  await click(toggleButton);
  expect(indicator.hidden).toBe(false);

  const stopped: LiveCameraState = {
    active: false,
    facing: "environment",
    reason: "preview_detached",
    error: "preview detached",
  };
  emitState(stopped);
  expect(indicator.hidden).toBe(true);
  expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
  expect(facingLabel.textContent).toBe("Rear");
  expect(states.at(-1)).toEqual(stopped);

  await click(toggleButton);
  const startsBeforeDispose = starts.length;
  controls.dispose();
  expect(toggleButton.hidden).toBe(true);
  expect(indicator.hidden).toBe(true);
  expect(starts.length).toBe(startsBeforeDispose);
  await click(toggleButton);
  expect(starts.length).toBe(startsBeforeDispose);
});

test("start errors reset the UI and dispose removes the native listener", async () => {
  const { controls, toggleButton, indicator, errors, setStart, listenerRemoved } = setup({
    start: async () => {
      throw new Error("camera busy");
    },
  });
  await tick();
  await controls.syncAvailability();
  await click(toggleButton);
  expect(errors.length).toBe(1);
  expect(indicator.hidden).toBe(true);
  expect(toggleButton.getAttribute("aria-pressed")).toBe("false");

  setStart(async (request) => ({ active: true, facing: request.facing }));
  await click(toggleButton);
  expect(indicator.hidden).toBe(false);

  controls.dispose();
  await tick();
  expect(listenerRemoved()).toBe(true);
});

test("stop while starting cancels native startup and suppresses stale native active events", async () => {
  let resolveStart!: (state: LiveCameraState) => void;
  const { controls, toggleButton, indicator, stops, emitState } = setup({
    start: () =>
      new Promise((resolve) => {
        resolveStart = resolve;
      }),
  });
  await tick();
  await controls.syncAvailability();

  toggleButton.dispatchEvent(new Event("click"));
  await controls.onForegroundLost();
  expect(stops).toEqual(["backgrounded"]);
  expect(indicator.hidden).toBe(true);

  emitState({ active: true, facing: "environment" });
  expect(indicator.hidden).toBe(true);

  resolveStart({ active: true, facing: "environment" });
  await tick();
  expect(indicator.hidden).toBe(true);
});

test("native inactive state invalidates an in-flight flipFacing call", async () => {
  let resolveFlip!: (state: LiveCameraState) => void;
  const { controls, toggleButton, indicator, flipButton, emitState } = setup({
    switchFacing: () =>
      new Promise((resolve) => {
        resolveFlip = resolve;
      }),
  });
  await tick();
  await controls.syncAvailability();
  await click(toggleButton);
  expect(indicator.hidden).toBe(false);

  flipButton.dispatchEvent(new Event("click"));
  emitState({ active: false, facing: "environment", reason: "notification" });
  expect(indicator.hidden).toBe(true);

  resolveFlip({ active: true, facing: "user" });
  await tick();
  expect(indicator.hidden).toBe(true);
});

test("treats UNIMPLEMENTED plugin errors silently as unavailable", async () => {
  const unimplemented = Object.assign(new Error("LiveCamera is not implemented on ios"), {
    code: "UNIMPLEMENTED",
  });
  const { controls, toggleButton, errors } = setup({
    availability: async () => {
      throw unimplemented;
    },
  });
  await controls.syncAvailability();
  expect(toggleButton.hidden).toBe(true);
  expect(errors).toEqual([]);
});

test("forwards multi-face identityHint events only when faceCount >= 2 and posts identity hints", async () => {
  const toggleButton = element();
  const indicator = element();
  const facingLabel = element();
  const flipButton = element();
  const stopButton = element();
  const starts: StartRequest[] = [];
  const receivedHints: unknown[] = [];
  const postedHints: unknown[] = [];
  let onIdentityHint: ((hint: unknown) => void) | undefined;
  let identityListenerRemoved = false;

  const native: NativeLiveCamera = {
    availability: async () => ({ available: true }),
    start: async (request) => {
      starts.push(request);
      return { active: true, cameraId: "cam-11111111", facing: request.facing };
    },
    switchFacing: async (request) => ({
      active: true,
      cameraId: "cam-11111111",
      facing: request.facing,
    }),
    stop: async () => ({ stopped: true }),
    postIdentityHint: async (payload) => {
      postedHints.push(payload);
      return { accepted: true };
    },
    addListener: (async (event: string, listener: (value: unknown) => void) => {
      if (event === "identityHint") onIdentityHint = listener;
      return {
        async remove() {
          if (event === "identityHint") identityListenerRemoved = true;
        },
      };
    }) as NativeLiveCamera["addListener"],
  };

  const controls = createLiveCameraControls(
    {
      toggleButton: toggleButton as unknown as HTMLButtonElement,
      indicator: indicator as unknown as HTMLElement,
      facingLabel: facingLabel as unknown as HTMLElement,
      flipButton: flipButton as unknown as HTMLButtonElement,
      stopButton: stopButton as unknown as HTMLButtonElement,
      defaultFacing: "user",
      activeSession: () => ({ sessionId: "sess-1", connectionEpoch: 2 }),
      canCapture: () => true,
      onIdentityHint: (hint) => receivedHints.push(hint),
      onError: () => {},
    },
    native,
  );

  await tick();
  await controls.syncAvailability();

  await click(toggleButton);
  expect(starts).toEqual([
    {
      sessionId: "sess-1",
      connectionEpoch: 2,
      facing: "user",
      recordTrace: false,
    },
  ]);

  // 0 or 1 faces stay completely idle
  onIdentityHint?.({ cameraId: "cam-11111111", faceCount: 0, boxes: [], atMs: 50 });
  onIdentityHint?.({ cameraId: "cam-11111111", faceCount: 1, atMs: 100 });
  expect(receivedHints).toHaveLength(0);
  expect(await controls.postIdentityHint("cam-11111111", { faceCount: 0, atMs: 50 })).toEqual({
    accepted: false,
  });
  expect(await controls.postIdentityHint("cam-11111111", { faceCount: 1, atMs: 100 })).toEqual({
    accepted: false,
  });
  expect(postedHints).toHaveLength(0);

  // 2+ faces (including iOS OwnerFaceCounter events with `boxes`) forward cleanly
  onIdentityHint?.({
    cameraId: "cam-11111111",
    faceCount: 2,
    boxes: [
      { x: 0.1, y: 0.2, width: 0.2, height: 0.25 },
      { x: 0.6, y: 0.2, width: 0.18, height: 0.22 },
    ],
    atMs: 200,
  });
  expect(receivedHints).toHaveLength(1);

  const hintRes = await controls.postIdentityHint("cam-11111111", {
    faceCount: 2,
    ownerFaceIndex: 0,
    atMs: 200,
  });
  expect(hintRes).toEqual({ accepted: true });
  expect(postedHints).toHaveLength(1);

  controls.dispose();
  await tick();
  expect(identityListenerRemoved).toBe(true);
});

function makeOwnerProfile(seed: number): OwnerEmbedding {
  const vector = Array.from({ length: 128 }, (_, i) => (i === seed ? 1 : 0));
  return {
    version: OWNER_EMBEDDING_VERSION,
    model: "face_recognition_sface_2021dec.onnx",
    dims: 128,
    enrolledAt: "2026-12-19T12:00:00.000Z",
    vector,
  };
}

test("createMobileOwnerIdentitySync handles enrolled, unenrolled, revision change, 304 model ETag, 404, and 401/403 invalidation", async () => {
  const profileRev1 = makeOwnerProfile(0);
  const profileRev2 = makeOwnerProfile(1);
  let profileResponse: NativeCameraOwnerProfileResponse = {
    status: 200,
    enrolled: true,
    profile: profileRev1,
    revision: "sha256-rev-1",
  };
  const modelBytes = new Uint8Array([0x08, 0x07, 0x12, 0x05, 0x53, 0x46, 0x61, 0x63, 0x65]);
  const modelBase64 = Buffer.from(modelBytes).toString("base64");
  const modelRequestEtags: Array<string | undefined> = [];
  let modelHandler = async (options?: {
    etag?: string;
  }): Promise<NativeCameraOwnerModelResponse> => {
    modelRequestEtags.push(options?.etag);
    if (options?.etag === '"etag-sface-1"') {
      return {
        status: 304,
        notModified: true,
        etag: '"etag-sface-1"',
        modelName: "face_recognition_sface_2021dec.onnx",
      };
    }
    return {
      status: 200,
      available: true,
      base64: modelBase64,
      etag: '"etag-sface-1"',
      modelName: "face_recognition_sface_2021dec.onnx",
    };
  };

  const invalidations: OwnerIdentityInvalidationReason[] = [];
  let profileError: Error | undefined;
  const sync = createMobileOwnerIdentitySync({
    native: {
      async getCameraOwnerProfile() {
        if (profileError) throw profileError;
        return profileResponse;
      },
      async getCameraOwnerModel(options) {
        return modelHandler(options);
      },
    },
    onInvalidated: (reason) => invalidations.push(reason),
  });

  // 1. Initial enrolled profile load ({ enrolled: true, profile, revision }).
  const loaded1 = await sync.refreshOwnerProfile();
  expect(loaded1).toEqual(profileRev1);
  expect(sync.currentRevision()).toBe("sha256-rev-1");
  expect(invalidations).toEqual([]);

  // 2. Owner model 200 OK -> decodes bytes & caches ETag; subsequent call sends If-None-Match -> 304 reuses bytes.
  const assets1 = await sync.loadEmbedderModel();
  expect(assets1?.embedderModelName).toBe("face_recognition_sface_2021dec.onnx");
  expect(Array.from(assets1!.embedderBytes!)).toEqual(Array.from(modelBytes));
  expect(sync.hasCachedModel()).toBe(true);
  expect(modelRequestEtags).toEqual([undefined]);

  const assets2 = await sync.loadEmbedderModel();
  expect(Array.from(assets2!.embedderBytes!)).toEqual(Array.from(modelBytes));
  expect(modelRequestEtags).toEqual([undefined, '"etag-sface-1"']);

  // 3. Revision change -> replaces cached profile & triggers revision_changed invalidation.
  profileResponse = {
    status: 200,
    enrolled: true,
    profile: profileRev2,
    revision: "sha256-rev-2",
  };
  const loaded2 = await sync.refreshOwnerProfile();
  expect(loaded2).toEqual(profileRev2);
  expect(sync.currentRevision()).toBe("sha256-rev-2");
  expect(invalidations).toEqual(["revision_changed"]);

  // 4. Enrollment cleared ({ enrolled: false, profile: null, revision: null }) -> clears profile & triggers unenrolled.
  profileResponse = {
    status: 200,
    enrolled: false,
    profile: null,
    revision: null,
  };
  const loadedCleared = await sync.refreshOwnerProfile();
  expect(loadedCleared).toBeNull();
  expect(sync.currentRevision()).toBeNull();
  expect(invalidations).toEqual(["revision_changed", "unenrolled"]);

  // 5. 401/403 structured response clears BOTH cached profile AND cached ONNX model immediately.
  profileResponse = {
    status: 403,
    enrolled: false,
    profile: null,
    revision: null,
    revoked: true,
  };
  expect(await sync.refreshOwnerProfile()).toBeNull();
  expect(sync.hasCachedModel()).toBe(false);
  expect(sync.currentRevision()).toBeNull();
  expect(invalidations).toEqual(["revision_changed", "unenrolled", "unauthorized"]);

  // 6. 404 owner_model_missing degrades gracefully without crashing or revoking.
  modelHandler = async () => ({
    status: 404,
    available: false,
    reason: "owner_model_missing",
  });
  expect(await sync.loadEmbedderModel()).toBeNull();
  expect(sync.hasCachedModel()).toBe(false);

  // 7. Thrown HTTP_401 error also triggers unauthorized invalidation cleanly.
  profileError = Object.assign(new Error("Unauthorized"), { code: "HTTP_401" });
  expect(await sync.refreshOwnerProfile()).toBeNull();
  expect(invalidations).toEqual(["revision_changed", "unenrolled", "unauthorized", "unauthorized"]);

  expect(decodeOwnerModelBase64("")).toBeNull();
  expect(decodeOwnerModelBase64(undefined)).toBeNull();
});

test("missed opt-out pushes cannot extend biometric consent across a timeout or camera restart", async () => {
  let now = 0;
  let failure: Error | undefined;
  let profile = makeOwnerProfile(0);
  const sync = createMobileOwnerIdentitySync({
    now: () => now,
    native: {
      async getCameraOwnerProfile() {
        if (failure) throw failure;
        return { status: 200, enrolled: true, profile, revision: "current" };
      },
    },
  });
  expect(await sync.loadOwnerProfile()).toEqual(profile);
  now += 31_000;
  failure = new Error("network timeout");
  expect(await sync.loadOwnerProfile()).toBeNull();
  now += 600_000;
  expect(await sync.loadOwnerProfile()).toBeNull();
  failure = undefined;
  now += 31_000;
  profile = makeOwnerProfile(1);
  expect(await sync.loadOwnerProfile()).toEqual(profile);
  sync.invalidateProfile();
  failure = Object.assign(new Error("unavailable"), { code: "HTTP_503" });
  expect(await sync.loadOwnerProfile()).toBeNull();
  failure = undefined;
  now += 31_000;
  profile = makeOwnerProfile(2);
  expect(await sync.loadOwnerProfile()).toEqual(profile);
});

for (const stage of ["model", "inference", "last-crop"]) {
  for (const { refresh, scenario = "", elapsedMs = 31_000, wallMs = 31_000 } of [
    { refresh: "opt-out" },
    { refresh: "opt-out", scenario: " after clock rollback", wallMs: 31_000 - 3_600_000 },
    { refresh: "opt-out", scenario: " after small clock correction", wallMs: 29_000 },
    { refresh: "opt-out", scenario: " after sleep", elapsedMs: 0 },
    { refresh: "offline" },
    { refresh: "revision" },
    { refresh: "unchanged" },
  ]) {
    test(`expired grant during ${stage} rechecks owner before use: ${refresh}${scenario}`, async () => {
      let requests = 0;
      let embeddings = 0;
      const blocked = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const wait = async () => {
        blocked.resolve();
        await resume.promise;
      };
      const profile = makeOwnerProfile(0);
      const sync = createMobileOwnerIdentitySync({
        native: {
          async getCameraOwnerProfile() {
            requests++;
            if (requests > 1 && refresh === "offline") throw new Error("timeout");
            if (requests > 1 && refresh === "opt-out") {
              return { status: 200, enrolled: false, profile: null, revision: null };
            }
            return {
              status: 200,
              enrolled: true,
              profile,
              revision: requests > 1 && refresh === "revision" ? "new" : "original",
            };
          },
        },
      });
      const sent: unknown[] = [];
      const matcher = createMobileOwnerIdentityMatcher({
        profileFreshnessMs: 0,
        loadOwnerProfile: sync.loadOwnerProfile,
        currentRevision: sync.currentRevision,
        createEmbedder: async () => {
          return {
            async ready() {
              if (stage === "model") await wait();
            },
            model: profile.model,
            normalize: "raw",
            async embed() {
              embeddings++;
              if (
                (embeddings === 1 && stage === "inference") ||
                (embeddings === 2 && stage === "last-crop")
              )
                await wait();
              return makeOwnerProfile(embeddings === 1 ? 0 : 5).vector;
            },
          };
        },
        sendIdentityHint: async ({ hint }) => {
          sent.push(hint);
          return { accepted: true };
        },
      });
      const crop = Buffer.alloc(FACE_CROP_RGB_BYTES, 10).toString("base64");
      const start = Date.now();
      const wall = spyOn(Date, "now").mockReturnValue(start);
      const elapsed = spyOn(performance, "now").mockReturnValue(0);
      try {
        const pending = matcher.handleEvent({
          cameraId: "camera",
          faceCount: 2,
          atMs: 1,
          cropsRgb112: [crop, crop],
        });
        await blocked.promise;
        elapsed.mockReturnValue(elapsedMs);
        wall.mockReturnValue(start + wallMs);
        resume.resolve();
        await pending;
      } finally {
        elapsed.mockRestore();
        wall.mockRestore();
      }
      expect(requests).toBe(2);
      if (refresh !== "unchanged")
        expect(embeddings).toBe(stage === "model" ? 0 : stage === "inference" ? 1 : 2);
      expect(sent).toEqual([
        { faceCount: 2, atMs: 1, ...(refresh === "unchanged" ? { ownerFaceIndex: 0 } : {}) },
      ]);
      await matcher.dispose();
    });
  }
}

test("mobile owner identity matcher + sync stays idle on 0-1 faces and matches 2+ faces with stripped crops", async () => {
  let profileCalls = 0;
  let modelCalls = 0;
  const ownerProfile = makeOwnerProfile(0);
  let now = 10_000;
  const sync = createMobileOwnerIdentitySync({
    now: () => now,
    native: {
      async getCameraOwnerProfile() {
        profileCalls += 1;
        if (profileCalls === 2) throw new Error("timeout");
        return {
          status: 200,
          enrolled: true,
          profile: ownerProfile,
          revision: "sha256-match-1",
        };
      },
      async getCameraOwnerModel() {
        modelCalls += 1;
        return {
          status: 200,
          available: true,
          base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
          etag: '"etag-1"',
          modelName: "face_recognition_sface_2021dec.onnx",
        };
      },
    },
  });

  const sentHints: Array<{ cameraId: string; hint: Record<string, unknown> }> = [];
  const matcher = createMobileOwnerIdentityMatcher({
    profileFreshnessMs: 0,
    loadOwnerProfile: () => sync.loadOwnerProfile(),
    loadEmbedderModel: () => sync.loadEmbedderModel(),
    createEmbedder: async () => ({
      model: "face_recognition_sface_2021dec.onnx",
      normalize: "raw",
      async embed(tensor) {
        // Owner crop has R=10 -> matches ownerProfile (seed 0); stranger crop has R=200 -> seed 5.
        const r = Math.round(tensor[0] ?? 0);
        const vec = Array.from({ length: 128 }, () => 0);
        vec[r === 10 ? 0 : 5] = 1;
        return vec;
      },
    }),
    sendIdentityHint: async ({ cameraId, hint }) => {
      sentHints.push({ cameraId, hint: hint as unknown as Record<string, unknown> });
      return { accepted: true };
    },
    now: () => now,
  });

  // Strict 0-1 face idle invariant: zero profile load, zero model load, zero posts.
  expect(await matcher.handleEvent({ cameraId: "cam-1", faceCount: 0, atMs: 100 })).toBeNull();
  expect(await matcher.handleEvent({ cameraId: "cam-1", faceCount: 1, atMs: 200 })).toBeNull();
  expect(profileCalls).toBe(0);
  expect(modelCalls).toBe(0);
  expect(sentHints).toHaveLength(0);

  // 2+ faces triggers lazy profile + model load, matches face 1 as owner, and strips cropsRgb112/boxes.
  const strangerCrop = new Uint8Array(FACE_CROP_RGB_BYTES).fill(200);
  const ownerCrop = new Uint8Array(FACE_CROP_RGB_BYTES).fill(10);
  const frame = {
    cameraId: "cam-1",
    faceCount: 2,
    boxes: [
      { xMin: 0.05, yMin: 0.1, xMax: 0.3, yMax: 0.45 },
      { xMin: 0.6, yMin: 0.12, xMax: 0.85, yMax: 0.5 },
    ],
    cropsRgb112: [
      Buffer.from(strangerCrop).toString("base64"),
      Buffer.from(ownerCrop).toString("base64"),
    ],
    atMs: 500,
  };
  const emitted = await matcher.handleEvent(frame);
  expect(profileCalls).toBe(1);
  expect(modelCalls).toBe(1);
  expect(emitted).toEqual({
    faceCount: 2,
    ownerFaceIndex: 1,
    ownerBox: { xMin: 0.6, yMin: 0.12, xMax: 0.85, yMax: 0.5 },
    atMs: 500,
  });
  expect(sentHints).toHaveLength(1);
  expect(sentHints[0]!.hint).not.toHaveProperty("cropsRgb112");
  expect(sentHints[0]!.hint).not.toHaveProperty("boxes");

  now += 29_000;
  await matcher.handleEvent({ ...frame, atMs: now });
  expect(profileCalls).toBe(1);
  now += 2_000;
  expect(await matcher.handleEvent({ ...frame, atMs: now })).toEqual({ faceCount: 2, atMs: now });
  now += 31_000;
  expect((await matcher.handleEvent({ ...frame, atMs: now }))?.ownerFaceIndex).toBe(1);
  await matcher.dispose();
});

test("main.ts wires Wave 2D-Native videoEnabled, live video stats publisher, prewarm producer, and owner identity matcher", async () => {
  const main = await Bun.file(new URL("./main.ts", import.meta.url)).text();
  expect(main).toContain("createMobileLiveVideoStatsPublisher");
  expect(main).toContain("schedulePrewarmOpenAiMedia");
  expect(main).toContain("videoEnabled: true");
  expect(main).toContain("createMobileOwnerIdentitySync");
  expect(main).toContain("createMobileOwnerIdentityMatcher");
  expect(main).not.toContain("ownerIdentitySync.refreshOwnerProfile()");
  expect(main).toContain("ownerIdentitySync.invalidateProfile()");
  expect(main).toContain('ownerIdentitySync.clearAll("unauthorized")');
  expect(main).toContain("liveVideoStatsPublisher.onCallEnded");
  expect(main).toContain("candidate.rebindActiveHooks");
});
