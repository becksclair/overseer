import { expect, spyOn, test } from "bun:test";
import {
  FACE_CROP_RGB_BYTES,
  OWNER_EMBEDDING_VERSION,
  type OwnerEmbedding,
} from "@overseer/camera-vision";
import { createMobileOwnerIdentityMatcher } from "./owner-identity-matcher.ts";
import {
  createLiveCameraControls,
  type CameraFacing,
  type LiveCameraAvailability,
  type LiveCameraState,
  type NativeLiveCamera,
  type NativeIdentityHintEvent,
} from "./live-camera.ts";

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
    loadOwnerProfile?: NativeLiveCamera["loadOwnerProfile"];
    postIdentityHint?: NativeLiveCamera["postIdentityHint"];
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
  let callGeneration = 1;
  let session: { sessionId: string; connectionEpoch: number } | undefined = {
    sessionId: "call-1",
    connectionEpoch: 4,
  };
  let recordTrace = false;
  let onState: ((state: LiveCameraState) => void) | undefined;
  let listenerRemoved = false;
  let onIdentityHint: ((event: NativeIdentityHintEvent) => void) | undefined;
  let identityListenerRemoved = false;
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
    loadOwnerProfile: overrides.loadOwnerProfile ?? (async () => ({ profile: null })),
    postIdentityHint: overrides.postIdentityHint ?? (async () => ({ accepted: false })),
    async addListener(event, listener) {
      if (event === "identityHint") onIdentityHint = listener as typeof onIdentityHint;
      if (event === "state") onState = listener as (state: LiveCameraState) => void;
      return {
        async remove() {
          if (event === "state") listenerRemoved = true;
          else identityListenerRemoved = true;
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
      activeSession: () => session && { ...session, callGeneration },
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
    identityListenerRemoved: () => identityListenerRemoved,
    emitIdentityHint: (event: NativeIdentityHintEvent) => onIdentityHint?.(event),
    newCall() {
      callGeneration++;
    },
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

  await controls.syncAvailability();
  expect(indicator.hidden).toBe(false);
  await controls.onForegroundLost();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded"]);

  await controls.syncAvailability();
  expect(indicator.hidden).toBe(false);
  await controls.onDisconnected();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded", "disconnected"]);
  expect(toggleButton.hidden).toBe(true);
  await controls.onDisconnected();
  expect(stops).toEqual(["call_ended", "standby", "backgrounded", "disconnected"]);
  expect(starts.length).toBe(4);

  await controls.stop();
  expect(stops.length).toBe(4);
});

test("returning to the call restores the last lens, including one the assistant opened", async () => {
  const { controls, emitState, indicator, starts, setSession, setCanCapture, toggleButton } =
    setup();
  await controls.syncAvailability();
  emitState({ active: true, facing: "user", startedBy: "assistant" });
  emitState({ active: false, facing: "user", reason: "screen_locked" });
  expect(indicator.hidden).toBe(true);
  setCanCapture(false);
  await controls.syncAvailability();
  expect(starts).toHaveLength(0);

  setCanCapture(true);
  setSession({ sessionId: "call-1", connectionEpoch: 5 });
  await controls.syncAvailability();
  expect(starts).toEqual([
    { sessionId: "call-1", connectionEpoch: 5, facing: "user", recordTrace: false },
  ]);
  expect(indicator.hidden).toBe(false);

  emitState({ active: false, facing: "user", reason: "backgrounded" });
  await controls.syncAvailability();
  expect(starts).toHaveLength(2);
  await click(toggleButton);
  await controls.onForegroundLost();
  await controls.syncAvailability();
  expect(indicator.hidden).toBe(true);
  expect(starts).toHaveLength(2);
});

test("a reconnect while the screen is still locked leaves the restart for unlock", async () => {
  const { controls, emitState, setStart, indicator, errors } = setup();
  await controls.syncAvailability();
  emitState({ active: true, facing: "user", startedBy: "assistant" });
  emitState({ active: false, facing: "user", reason: "screen_locked" });
  await controls.onDisconnected();
  setStart(async () => {
    throw Object.assign(new Error("locked"), { code: "NOT_FOREGROUND" });
  });
  await controls.syncAvailability();
  expect(indicator.hidden).toBe(true);
  expect(errors).toEqual([]);

  setStart(async ({ facing }) => ({ active: true, facing }));
  await controls.syncAvailability();
  expect(indicator.hidden).toBe(false);
  expect(controls.currentState().facing).toBe("user");
});

test("a paused camera never follows the next call or overrides a stop", async () => {
  const { controls, emitState, starts, newCall } = setup();
  await controls.syncAvailability();
  const pause = () => {
    emitState({ active: true, facing: "user", startedBy: "assistant" });
    emitState({ active: false, facing: "user", reason: "backgrounded" });
  };
  pause();
  newCall();
  await controls.syncAvailability();
  pause();
  await controls.onCallEnded();
  await controls.syncAvailability();
  for (const reason of ["assistant", "notification", "user"]) {
    pause();
    emitState({ active: false, facing: "user", reason });
    await controls.syncAvailability();
  }
  expect(starts).toHaveLength(0);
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

test("a camera that the assistant turned on stays on, also after an earlier one was stopped", async () => {
  const { controls, toggleButton, emitState, stops } = setup();
  await controls.syncAvailability();
  await click(toggleButton);
  await controls.onDisconnected();
  expect(stops).toEqual(["disconnected"]);

  emitState({ active: true, facing: "environment", cameraId: "hers", startedBy: "assistant" });
  await tick();
  expect(stops).toEqual(["disconnected"]);
  expect(controls.currentState()).toMatchObject({ active: true, cameraId: "hers" });
  // It is a camera like any other from here on.
  emitState({ active: true, facing: "user", cameraId: "hers" });
  await controls.stop("user");
  expect(stops).toEqual(["disconnected", "user"]);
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

test("matches only the active camera and call, suppresses unknown solos and strips private fields", async () => {
  const loads: string[] = [];
  const posts: unknown[] = [];
  const cameraId = "cam-1";
  const { controls, toggleButton, emitIdentityHint, identityListenerRemoved, setSession } = setup({
    start: async ({ facing }) => ({ active: true, cameraId, facing }),
    loadOwnerProfile: async (request) => {
      loads.push(request.cameraId);
      return { profile: null };
    },
    postIdentityHint: async (payload) => {
      posts.push(payload);
      return { accepted: true };
    },
  });
  const event = { cameraId, faceCount: 1, atMs: 100, cropsRgb112: ["private"] };
  await controls.syncAvailability();
  emitIdentityHint(event);
  await click(toggleButton);
  emitIdentityHint({ ...event, cameraId: "stale" });
  emitIdentityHint({ ...event, cameraId: "" });
  emitIdentityHint({ ...event, faceCount: 0 });
  await tick();
  expect(loads).toEqual([]);

  emitIdentityHint(event);
  await tick();
  expect(loads).toEqual([cameraId]);
  expect(posts).toEqual([]);
  const group = { ...event, faceCount: 2, atMs: 600, cropsRgb112: ["private", "other"] };
  emitIdentityHint(group);
  await tick();
  expect(loads).toEqual([cameraId]);
  expect(posts).toEqual([{ cameraId, hint: { faceCount: 2, atMs: 600 } }]);

  await controls.stop();
  emitIdentityHint(group);
  await click(toggleButton);
  setSession({ sessionId: "call-1", connectionEpoch: 5 });
  emitIdentityHint(group);
  await tick();
  expect(loads).toEqual([cameraId]);
  expect(posts).toHaveLength(1);
  controls.dispose();
  await tick();
  expect(identityListenerRemoved()).toBe(true);
});

test("discards a late profile after camera stop and reloads for the next camera", async () => {
  let starts = 0;
  let resolve!: (value: { profile: null }) => void;
  const loads: string[] = [];
  const posts: unknown[] = [];
  const { controls, toggleButton, emitIdentityHint } = setup({
    start: async ({ facing }) => ({ active: true, cameraId: String(++starts), facing }),
    loadOwnerProfile: ({ cameraId }) => {
      loads.push(cameraId);
      return new Promise((done) => {
        resolve = done;
      });
    },
    postIdentityHint: async (payload) => {
      posts.push(payload);
      return { accepted: true };
    },
  });
  const group = { faceCount: 2, atMs: 200, cropsRgb112: ["private", "other"] };
  await controls.syncAvailability();
  await click(toggleButton);
  emitIdentityHint({ ...group, cameraId: "1" });
  await controls.onForegroundLost();
  resolve({ profile: null });
  await tick();
  expect(posts).toEqual([]);

  await click(toggleButton);
  emitIdentityHint({ ...group, cameraId: "1" });
  emitIdentityHint({ ...group, cameraId: "2" });
  resolve({ profile: null });
  await tick();
  expect(loads).toEqual(["1", "2"]);
  expect(posts).toEqual([{ cameraId: "2", hint: { faceCount: 2, atMs: 200 } }]);
  controls.dispose();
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

test("sharing changes discard a pending profile and reload on the next frame without restarting the camera", async () => {
  const stale = Promise.withResolvers<{ profile: OwnerEmbedding; revision: string }>();
  let loads = 0;
  const posts: unknown[] = [];
  const cameraId = "active-camera";
  const { controls, toggleButton, emitIdentityHint, starts, stops } = setup({
    start: async ({ facing }) => ({ active: true, cameraId, facing }),
    loadOwnerProfile: async () =>
      ++loads === 1 ? stale.promise : { profile: makeOwnerProfile(0) },
    postIdentityHint: async (payload) => {
      posts.push(payload);
      return { accepted: true };
    },
  });
  const group = { cameraId, faceCount: 2, atMs: 200, cropsRgb112: ["private", "other"] };
  await controls.syncAvailability();
  controls.invalidateOwnerProfile();
  expect(starts).toHaveLength(0);
  await click(toggleButton);
  emitIdentityHint(group);
  controls.invalidateOwnerProfile();
  stale.resolve({ profile: makeOwnerProfile(0), revision: "revoked" });
  await tick();
  expect(posts).toEqual([]);

  // A legacy profile without a sharing revision cannot authorize owner matching.
  emitIdentityHint(group);
  await tick();
  expect(loads).toBe(2);
  expect(posts).toEqual([{ cameraId, hint: { faceCount: 2, atMs: 200 } }]);
  expect(starts).toHaveLength(1);
  expect(stops).toHaveLength(0);
  controls.dispose();
});

for (const stage of ["model", "inference", "last-crop"]) {
  for (const { refresh, scenario = "", elapsedMs = 31_000, wallMs = 31_000 } of [
    { refresh: "opt-out" },
    { refresh: "opt-out", scenario: " after clock rollback", wallMs: 31_000 - 3_600_000 },
    { refresh: "opt-out", scenario: " after small clock correction", wallMs: 14_000 },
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
      const sent: unknown[] = [];
      let revision: string | null = null;
      const matcher = createMobileOwnerIdentityMatcher({
        async loadOwnerProfile() {
          requests++;
          if (requests > 1 && refresh === "offline") throw new Error("timeout");
          if (requests > 1 && refresh === "opt-out") return null;
          revision = requests > 1 && refresh === "revision" ? "new" : "original";
          return profile;
        },
        currentRevision: () => revision,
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

test("main.ts wires the live video stats publisher and owner identity matcher", async () => {
  const main = await Bun.file(new URL("./main.ts", import.meta.url)).text();
  expect(main).toContain("createMobileLiveVideoStatsPublisher");
  expect(main).toContain('message.type === "camera.owner_profile.changed"');
  expect(main).toContain("liveCamera.invalidateOwnerProfile()");
  expect(main).toContain("liveVideoStatsPublisher.onCallEnded");
});
