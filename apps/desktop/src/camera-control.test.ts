import { describe, expect, test } from "bun:test";
import type { FrameCandidate } from "@overseer/camera-vision";
import type { CameraAccess } from "./camera-access.ts";
import {
  CAMERA_NOTICES,
  CAMERA_SILENCE_LIMIT_MS,
  cameraFrameFromCandidate,
  createCameraController,
  type CameraCall,
  type CameraFrame,
  type CameraFrameOutcome,
  type CameraSource,
  type CameraStopReason,
  type CameraView,
} from "./camera-control.ts";

const IDENTITY = { sessionId: "session-1", connectionEpoch: 2 };
const CALL: CameraCall = {
  running: true,
  provider: "openai",
  identity: IDENTITY,
  standby: false,
  indicator: true,
};

function frame(atMs: number): CameraFrame {
  return {
    atMs,
    width: 640,
    height: 360,
    lumaWidth: 2,
    lumaHeight: 2,
    luma: new Uint8Array(4),
    jpeg: Uint8Array.of(0xff, 0xd8, 0xff, atMs & 0xff),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
};

class FakeSource implements CameraSource {
  stops = 0;
  handlers: Parameters<CameraSource["start"]>[0] | undefined;
  start(handlers: Parameters<CameraSource["start"]>[0]) {
    this.handlers = handlers;
  }
  stop() {
    this.stops += 1;
  }
}

function fixture(options: { available?: boolean | Error; access?: "granted" | "denied" } = {}) {
  const sources: FakeSource[] = [];
  const sent: number[] = [];
  const ends: string[] = [];
  const begins: Array<{
    cameraId: string;
    sessionId: string;
    connectionEpoch: number;
    shared?: true;
  }> = [];
  const timers: Array<{ at: number; callback: () => void; live: boolean }> = [];
  const views: CameraView[] = [];
  const state = {
    now: 0,
    nextId: 0,
    access: deferred<CameraAccess>(),
    gate: undefined as ReturnType<typeof deferred<void>> | undefined,
    outcome: "accepted" as CameraFrameOutcome,
    openSource: undefined as ReturnType<typeof deferred<FakeSource>> | undefined,
    beginResult: { ok: true } as { ok: true } | { ok: false; reason: string },
    inFlight: 0,
    maxInFlight: 0,
    throwOnSend: false,
    available: options.available ?? (true as boolean | Error),
  };
  const ports = {
    checkAvailable: async () => {
      if (state.available instanceof Error) throw state.available;
      return state.available;
    },
    requestAccess: (): Promise<CameraAccess> => {
      if (options.access === "denied")
        return Promise.resolve({
          granted: false as const,
          reason: "Allow the camera in System Settings.",
        });
      return options.access === "granted"
        ? Promise.resolve({ granted: true as const })
        : state.access.promise;
    },
    openSource: async () => {
      if (state.openSource) return state.openSource.promise;
      const source = new FakeSource();
      sources.push(source);
      return source;
    },
    begin: async (cameraId: string, identity: typeof IDENTITY, shared: boolean) => {
      begins.push({ cameraId, ...identity, ...(shared ? { shared: true as const } : {}) });
      return state.beginResult;
    },
    sendFrame: async (_cameraId: string, sending: CameraFrame) => {
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      sent.push(sending.atMs);
      await state.gate?.promise;
      state.inFlight -= 1;
      if (state.throwOnSend) throw new Error("ipc failed");
      return state.outcome;
    },
    end: async (cameraId: string) => {
      ends.push(cameraId);
    },
    newId: () => `camera-${++state.nextId}`,
    setTimer: (callback: () => void, ms: number) => {
      const timer = { at: state.now + ms, callback, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer: unknown) => {
      (timer as { live: boolean }).live = false;
    },
  };
  const controller = createCameraController(ports, (view) => views.push(view));
  const advance = (ms: number) => {
    state.now += ms;
    for (const timer of timers)
      if (timer.live && timer.at <= state.now) {
        timer.live = false;
        timer.callback();
      }
  };
  const view = () => controller.view();
  /** Starts a call, lets the daemon answer, and turns the camera on. */
  const turnOn = async (call: CameraCall = CALL) => {
    controller.update(call);
    await settle();
    state.access.resolve({ granted: true });
    const toggled = controller.toggle();
    await settle();
    await toggled;
    return sources.at(-1)!;
  };
  return { controller, state, sources, sent, ends, begins, views, advance, view, turnOn };
}

describe("camera button", () => {
  test("the selected shared camera ends without opening a device when revoked", async () => {
    const { view, sources, begins } = await sharedFixture();
    expect(view()).toMatchObject({ state: "on", shared: true });
    expect(begins).toEqual([{ cameraId: "camera-1", ...IDENTITY, shared: true }]);
    sources[0]!.handlers!.onEnded();
    await settle();
    expect(view()).toMatchObject({ state: "off", shared: false });
    expect(begins).toHaveLength(1);
    expect(sources).toHaveLength(1);
  });

  test("is absent when the daemon says the camera is unavailable", async () => {
    const { controller, view } = fixture({ available: false });
    controller.update(CALL);
    await settle();
    expect(view().visible).toBe(false);
    expect(view().enabled).toBe(false);
  });

  test("is absent when the availability request fails", async () => {
    const { controller, view } = fixture({ available: new Error("offline") });
    controller.update(CALL);
    await settle();
    expect(view().visible).toBe(false);
  });

  test("is absent until the daemon has answered", () => {
    const { controller, view } = fixture();
    controller.update(CALL);
    expect(view().visible).toBe(false);
  });

  test("shows only on a running OpenAI call", async () => {
    const { controller, view } = fixture();
    controller.update({ ...CALL, running: false });
    await settle();
    expect(view().visible).toBe(false);
    controller.update({ ...CALL, provider: "gemini" });
    await settle();
    expect(view().visible).toBe(false);
    controller.update(CALL);
    await settle();
    expect(view()).toMatchObject({ visible: true, enabled: true, state: "off", pressed: false });
    expect(view().label).toBe("Camera: Off");
  });

  test("cannot be used while the call is in standby or has no connection yet", async () => {
    const { controller, view } = fixture();
    controller.update({ ...CALL, identity: undefined });
    await settle();
    expect(view()).toMatchObject({ visible: true, enabled: false });
    controller.update({ ...CALL, indicator: false });
    expect(controller.view().enabled).toBe(false);
    controller.update({ ...CALL, standby: true });
    expect(view()).toMatchObject({ visible: true, enabled: false });
  });
});

describe("turning the camera on", () => {
  test("nothing but a toggle turns it on", async () => {
    const { controller, sources, begins, state, view } = fixture({ access: "granted" });
    controller.update(CALL);
    await settle();
    controller.update({ ...CALL, identity: { ...IDENTITY, connectionEpoch: 3 } });
    controller.update(CALL);
    await settle();
    expect(sources).toHaveLength(0);
    expect(begins).toHaveLength(0);
    expect(view().state).toBe("off");
    expect(state.nextId).toBe(0);
  });

  test("asks for access, opens the camera, tells the daemon and shows it is on", async () => {
    const { controller, turnOn, begins, view } = fixture();
    const source = await turnOn();
    expect(begins).toEqual([{ cameraId: "camera-1", ...IDENTITY }]);
    expect(source.handlers).toBeDefined();
    expect(view()).toMatchObject({ state: "on", pressed: true, label: "Camera: On" });
    expect(controller.active()).toBe(true);
  });

  test("each time it is turned on gets a new camera id", async () => {
    const { controller, begins, ends } = fixture({ access: "granted" });
    controller.update(CALL);
    await settle();
    await controller.toggle();
    await controller.toggle();
    await controller.toggle();
    expect(begins.map((begin) => begin.cameraId)).toEqual(["camera-1", "camera-2"]);
    expect(ends).toEqual(["camera-1"]);
  });

  test("a refused permission says so and opens nothing", async () => {
    const { controller, sources, begins, view } = fixture({ access: "denied" });
    controller.update(CALL);
    await settle();
    await controller.toggle();
    expect(sources).toHaveLength(0);
    expect(begins).toHaveLength(0);
    expect(view().state).toBe("off");
    expect(view().notice).toBe("Allow the camera in System Settings.");
  });

  test("a camera that cannot be opened says why and sends no DELETE", async () => {
    const f = fixture({ access: "granted" });
    const failing = createCameraController(
      {
        checkAvailable: async () => true,
        requestAccess: async () => ({ granted: true }),
        openSource: async () => {
          throw new Error("No camera was found.");
        },
        begin: async () => ({ ok: true }),
        sendFrame: async () => "accepted",
        end: async (id) => void f.ends.push(id),
        newId: () => "never",
        setTimer: () => ({}),
        clearTimer: () => {},
      },
      () => {},
    );
    failing.update(CALL);
    await settle();
    await failing.toggle();
    expect(failing.view().notice).toBe("No camera was found.");
    expect(failing.view().state).toBe("off");
    expect(f.ends).toEqual([]);
  });

  test("a daemon that will not take the camera turns it off again with its tracks stopped", async () => {
    const { controller, state, sources, ends, view } = fixture({ access: "granted" });
    state.beginResult = { ok: false, reason: "The voice call is not connected" };
    controller.update(CALL);
    await settle();
    await controller.toggle();
    expect(sources[0]!.stops).toBeGreaterThan(0);
    expect(view()).toMatchObject({ state: "off", notice: "The voice call is not connected" });
    expect(ends).toEqual([]);
  });

  test("is off for every call: nothing is remembered", async () => {
    const { controller, turnOn, view } = fixture();
    await turnOn();
    controller.update({ ...CALL, running: false });
    await settle();
    controller.update(CALL);
    await settle();
    expect(view()).toMatchObject({ state: "off", pressed: false });
  });

  test("clicking again while it is starting cancels it", async () => {
    const { controller, state, sources, begins, ends } = fixture();
    controller.update(CALL);
    await settle();
    const starting = controller.toggle();
    await settle();
    expect(controller.view().state).toBe("starting");
    await controller.toggle();
    state.access.resolve({ granted: true });
    await starting;
    await settle();
    expect(controller.view().state).toBe("off");
    expect(sources).toHaveLength(0);
    expect(begins).toHaveLength(0);
    expect(ends).toEqual([]);
  });
});

describe("late answers", () => {
  test("a permission result after the call ended does not turn the camera on", async () => {
    const { controller, state, sources, begins, ends, view } = fixture();
    controller.update(CALL);
    await settle();
    const starting = controller.toggle();
    await settle();
    controller.update({ ...CALL, running: false });
    state.access.resolve({ granted: true });
    await starting;
    await settle();
    expect(sources).toHaveLength(0);
    expect(begins).toHaveLength(0);
    expect(ends).toEqual([]);
    expect(view().state).toBe("off");
    expect(controller.active()).toBe(false);
  });

  test("a camera that opens after the call ended is stopped and never started", async () => {
    const { controller, state, sources, begins, view } = fixture({ access: "granted" });
    state.openSource = deferred<FakeSource>();
    controller.update(CALL);
    await settle();
    const starting = controller.toggle();
    await settle();
    controller.update({ ...CALL, running: false });
    const late = new FakeSource();
    sources.push(late);
    state.openSource.resolve(late);
    await starting;
    await settle();
    expect(late.stops).toBe(1);
    expect(late.handlers).toBeUndefined();
    expect(begins).toHaveLength(0);
    expect(view().state).toBe("off");
  });

  test("a call that ends while the daemon is being told still gets one DELETE", async () => {
    const { controller, sources, ends, begins } = fixture({ access: "granted" });
    controller.update(CALL);
    await settle();
    const starting = controller.toggle();
    // begin() is a pending IPC when the call ends.
    await Promise.resolve();
    await Promise.resolve();
    controller.update({ ...CALL, running: false });
    await starting;
    await settle();
    expect(begins).toHaveLength(1);
    expect(ends).toEqual(["camera-1"]);
    expect(sources[0]!.stops).toBeGreaterThan(0);
    expect(sources[0]!.handlers).toBeUndefined();
  });
});

describe("stop reasons", () => {
  const reasons: Array<{
    name: CameraStopReason;
    cause: (f: ReturnType<typeof fixture>, source: FakeSource) => Promise<void> | void;
  }> = [
    { name: "user", cause: (f) => f.controller.toggle() },
    { name: "call-ended", cause: (f) => f.controller.update({ ...CALL, running: false }) },
    { name: "call-failed", cause: (f) => f.controller.stop("call-failed") },
    { name: "standby", cause: (f) => f.controller.update({ ...CALL, standby: true }) },
    {
      name: "connection-changed",
      cause: (f) => f.controller.update({ ...CALL, identity: { ...IDENTITY, connectionEpoch: 3 } }),
    },
    {
      name: "connection-changed",
      cause: (f) => f.controller.update({ ...CALL, identity: { ...IDENTITY, sessionId: "other" } }),
    },
    {
      name: "connection-changed",
      cause: (f) => f.controller.update({ ...CALL, identity: undefined }),
    },
    { name: "window-closed", cause: (f) => f.controller.stop("window-closed") },
    { name: "track-ended", cause: (_f, source) => source.handlers!.onEnded() },
    { name: "system", cause: (f) => f.controller.stopped("camera-1", "system") },
    {
      name: "refused",
      cause: async (f, source) => {
        f.state.outcome = "refused";
        source.handlers!.onFrame(frame(0));
        await settle();
      },
    },
    {
      name: "connection-lost",
      cause: (f) => f.advance(CAMERA_SILENCE_LIMIT_MS),
    },
  ];

  for (const { name, cause } of reasons) {
    test(`${name} stops every track, clears the preview state and sends exactly one DELETE`, async () => {
      const f = fixture();
      const source = await f.turnOn();
      expect(f.view().state).toBe("on");
      await cause(f, source);
      await settle();
      expect(source.stops).toBeGreaterThanOrEqual(1);
      expect(f.view()).toMatchObject({ state: "off", pressed: false, label: "Camera: Off" });
      expect(f.controller.active()).toBe(false);
      expect(f.ends).toEqual(["camera-1"]);
      // Stopping again, for any reason, changes nothing.
      await f.controller.stop("window-closed");
      await f.controller.toggle().catch(() => {});
      await f.controller.stopped("camera-1", "system");
      expect(f.ends.filter((id) => id === "camera-1")).toHaveLength(1);
    });
  }

  test("a stop the person might not expect leaves a short notice; one they asked for does not", async () => {
    for (const reason of Object.keys(CAMERA_NOTICES) as CameraStopReason[]) {
      const f = fixture();
      await f.turnOn();
      await f.controller.stop(reason);
      expect(f.view().notice).toBe(CAMERA_NOTICES[reason]!);
    }
    for (const reason of ["user", "call-ended", "call-failed", "window-closed"] as const) {
      const f = fixture();
      await f.turnOn();
      await f.controller.stop(reason);
      expect(f.view().notice).toBeUndefined();
    }
    expect(CAMERA_NOTICES["connection-lost"]).toContain("connection was lost");
  });

  test("a stop reported by the main process for another camera is ignored", async () => {
    const f = fixture();
    await f.turnOn();
    await f.controller.stopped("camera-9", "system");
    expect(f.view().state).toBe("on");
    expect(f.ends).toEqual([]);
  });

  test("the camera stays off after a stop until the person turns it on again", async () => {
    const f = fixture({ access: "granted" });
    f.controller.update(CALL);
    await settle();
    await f.controller.toggle();
    await f.controller.update({ ...CALL, standby: true });
    await settle();
    f.controller.update(CALL);
    await settle();
    expect(f.view().state).toBe("off");
    expect(f.sources).toHaveLength(1);
  });
});

describe("sending frames", () => {
  test("a frame waiting at stop is never sent", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.gate = deferred<void>();
    source.handlers!.onFrame(frame(0));
    await settle();
    source.handlers!.onFrame(frame(250));
    source.handlers!.onFrame(frame(500));
    expect(f.sent).toEqual([0]);
    const stopping = f.controller.stop("user");
    f.state.gate.resolve();
    await stopping;
    await settle();
    expect(f.sent).toEqual([0]);
    expect(f.ends).toEqual(["camera-1"]);
    // Nothing the camera still delivers after the stop goes anywhere.
    source.handlers!.onFrame(frame(750));
    await settle();
    expect(f.sent).toEqual([0]);
  });

  test("keeps only the newest waiting frame and sends one at a time", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.gate = deferred<void>();
    source.handlers!.onFrame(frame(0));
    await settle();
    for (const atMs of [250, 500, 750, 1000]) source.handlers!.onFrame(frame(atMs));
    expect(f.sent).toEqual([0]);
    f.state.gate.resolve();
    f.state.gate = undefined;
    await settle();
    expect(f.sent).toEqual([0, 1000]);
    expect(f.state.maxInFlight).toBe(1);
    source.handlers!.onFrame(frame(1250));
    await settle();
    expect(f.sent).toEqual([0, 1000, 1250]);
  });

  test("a 4xx turns the camera off and says so", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.outcome = "refused";
    source.handlers!.onFrame(frame(0));
    await settle();
    expect(f.view()).toMatchObject({ state: "off", notice: CAMERA_NOTICES.refused });
    expect(f.ends).toEqual(["camera-1"]);
    expect(source.stops).toBeGreaterThan(0);
  });

  test("a session that is gone turns the camera off", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.outcome = "ended";
    source.handlers!.onFrame(frame(0));
    await settle();
    expect(f.view().state).toBe("off");
    expect(f.ends).toEqual(["camera-1"]);
  });

  test("a frame that fails is dropped and the camera goes on", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.outcome = "failed";
    source.handlers!.onFrame(frame(0));
    await settle();
    source.handlers!.onFrame(frame(250));
    await settle();
    expect(f.sent).toEqual([0, 250]);
    expect(f.view().state).toBe("on");
    expect(f.ends).toEqual([]);
  });

  test("a send that throws counts as a failed frame", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.throwOnSend = true;
    source.handlers!.onFrame(frame(0));
    await settle();
    source.handlers!.onFrame(frame(250));
    await settle();
    expect(f.sent).toEqual([0, 250]);
    expect(f.view().state).toBe("on");
  });
});

async function sharedFixture() {
  const f = fixture();
  f.controller.update(CALL);
  await settle();
  f.state.access.resolve({ granted: true, shared: true });
  await f.controller.toggle();
  return { ...f, handlers: f.sources[0]!.handlers! };
}

describe("silence", () => {
  test("a sustained shared pan keeps video live without sending motion samples", async () => {
    const f = await sharedFixture();
    for (let second = 1; second <= 12; second++) {
      f.advance(1000);
      f.handlers.onMovingFrame(second * 1000);
      await settle();
    }
    expect(f.sent).toEqual([]);
    expect(f.view().state).toBe("on");
    f.handlers.onFrame(frame(12_250));
    await settle();
    f.advance(4000);
    f.handlers.onMovingFrame(16_250);
    await settle();
    f.advance(1000);
    expect(f.view().state).toBe("on");
    expect(f.sent).toEqual([12_250]);
    f.advance(CAMERA_SILENCE_LIMIT_MS - 1000);
    expect(f.view().state).toBe("off");
  });

  test("motion cannot mask unreachable daemon or a failed or blocked upload", async () => {
    for (const failure of ["offline", "failed", "blocked"]) {
      const f = await sharedFixture();
      if (failure === "offline") f.state.available = new Error("offline");
      else {
        if (failure === "blocked") f.state.gate = deferred<void>();
        f.state.outcome = "failed";
        f.handlers.onFrame(frame(0));
        await settle();
      }
      for (let second = 1; second <= 5; second++) {
        f.advance(1000);
        f.handlers.onMovingFrame(second * 1000);
        await settle();
      }
      expect(f.view(), failure).toMatchObject({
        state: "off",
        notice: CAMERA_NOTICES["connection-lost"],
      });
      f.state.gate?.resolve();
    }
  });

  test("a late motion probe cannot bypass the deadline for a new upload", async () => {
    const f = await sharedFixture();
    f.advance(4000);
    f.handlers.onMovingFrame(4000);
    f.state.outcome = "failed";
    f.handlers.onFrame(frame(4000));
    await settle();
    f.advance(1000);
    expect(f.view().state).toBe("off");
  });

  test("5 s without an accepted frame turns the camera off and says the connection was lost", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.state.outcome = "failed";
    for (let at = 0; at < 4; at += 1) {
      source.handlers!.onFrame(frame(at * 1000));
      await settle();
      f.advance(1_000);
    }
    expect(f.view().state).toBe("on");
    f.advance(1_000);
    await settle();
    expect(f.view()).toMatchObject({ state: "off", notice: CAMERA_NOTICES["connection-lost"] });
    expect(f.ends).toEqual(["camera-1"]);
    expect(source.stops).toBeGreaterThan(0);
  });

  test("an accepted frame starts the 5 s over", async () => {
    const f = fixture();
    const source = await f.turnOn();
    f.advance(4_000);
    source.handlers!.onFrame(frame(4_000));
    await settle();
    f.advance(4_000);
    expect(f.view().state).toBe("on");
    f.advance(1_000);
    await settle();
    expect(f.view().state).toBe("off");
  });

  test("a camera that sends no frames at all is also turned off after 5 s", async () => {
    const f = fixture();
    await f.turnOn();
    f.advance(CAMERA_SILENCE_LIMIT_MS - 1);
    expect(f.view().state).toBe("on");
    f.advance(1);
    await settle();
    expect(f.view().state).toBe("off");
  });

  test("the timer is cleared when the camera is turned off", async () => {
    const f = fixture();
    await f.turnOn();
    await f.controller.stop("user");
    f.advance(60_000);
    await settle();
    expect(f.ends).toEqual(["camera-1"]);
  });

  test("refreshAvailability shows the button when re-enabled and stops an active camera when disabled", async () => {
    const f = fixture({ available: false, access: "granted" });
    f.controller.update(CALL);
    await settle();
    expect(f.view().visible).toBe(false);

    f.state.available = true;
    f.controller.refreshAvailability();
    await settle();
    expect(f.view().visible).toBe(true);

    const toggled = f.controller.toggle();
    await settle();
    await toggled;
    expect(f.view().state).toBe("on");

    f.state.available = false;
    f.controller.refreshAvailability();
    await settle();
    expect(f.view().state).toBe("off");
    expect(f.view().visible).toBe(false);
    expect(f.ends).toEqual(["camera-1"]);
  });

  test("setAvailable updates visibility and stops an active camera synchronously without flashing a notice", async () => {
    const f = fixture({ available: true, access: "granted" });
    await f.turnOn();
    expect(f.view().state).toBe("on");

    f.controller.setAvailable(false);
    await settle();
    expect(f.view().state).toBe("off");
    expect(f.view().visible).toBe(false);
    expect(f.view().notice).toBeUndefined();
    expect(f.ends).toEqual(["camera-1"]);

    f.controller.setAvailable(true);
    expect(f.view().visible).toBe(true);
  });
});

describe("frames from the capture", () => {
  test("a candidate becomes the frame the daemon takes", () => {
    const candidate: FrameCandidate = {
      frame: {
        id: "cam-1",
        atMs: 750,
        mime: "image/jpeg",
        bytes: Uint8Array.of(1, 2, 3),
        width: 640,
        height: 360,
      },
      luma: { width: 160, height: 90, data: new Uint8Array(160 * 90) },
    };
    expect(cameraFrameFromCandidate(candidate)).toEqual({
      atMs: 750,
      width: 640,
      height: 360,
      lumaWidth: 160,
      lumaHeight: 90,
      luma: candidate.luma.data,
      jpeg: candidate.frame.bytes,
    });
  });
});
