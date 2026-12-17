import { describe, expect, test } from "bun:test";
import {
  createFakeVision,
  createSceneWatcher,
  NO_USAGE,
  type VisionReply,
  type VisionRequest,
} from "@overseer/camera-vision";
import {
  CameraSessions,
  lookTwice,
  type CameraNote,
  type CameraUpload,
} from "./camera-sessions.ts";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import { LookRayPlacesResolver } from "./look-ray-places.ts";

const LUMA = { width: 20, height: 10 };

/** A bright block that has moved in every frame, so each one counts as a change. */
function picture(atMs: number): Uint8Array {
  const at = (atMs / 250) % LUMA.width;
  return Uint8Array.from({ length: LUMA.width * LUMA.height }, (_, index) =>
    Math.abs((index % LUMA.width) - at) < 5 ? 240 : 10,
  );
}

/** Cameras on a clock the test moves, with a scripted model that records what it was shown. */
function setup(
  answer: (request: VisionRequest) => string | Promise<string> = () =>
    "SEEN f-000001\nOn the table.",
) {
  let time = 50_000;
  const notes: Array<{ sessionId: string } & CameraNote> = [];
  const logs: string[] = [];
  const eyes = createFakeVision(
    (request) => (request.purpose === "describe" ? "You hold a red mug." : answer(request)),
    { latencyMs: 100 },
  );
  const cameras = new CameraSessions({
    now: () => time,
    note: (sessionId, note) => notes.push({ sessionId, ...note }) > 0,
    log: (message) => logs.push(message),
    createWatcher: (clock, onError) =>
      createSceneWatcher({
        approach: "reexamine",
        clock,
        describer: eyes,
        examiner: eyes,
        confirmSightings: false,
        onError,
      }),
  });
  const frame = (atMs: number, change: Partial<CameraUpload> = {}) =>
    cameras.frame({
      sessionId: "call-1",
      connectionEpoch: 3,
      cameraId: "camera-a",
      atMs,
      width: 640,
      height: 360,
      jpeg: new Uint8Array([0xff, 0xd8, atMs % 251]),
      luma: { ...LUMA, data: picture(atMs) },
      ...change,
    });
  return {
    cameras,
    notes,
    logs,
    eyes,
    frame,
    wait: (ms: number) => {
      time += ms;
    },
    /** Four frames a second, each arriving as it is taken. */
    async film(fromMs: number, toMs: number) {
      for (let atMs = fromMs; atMs <= toMs; atMs += 250) {
        frame(atMs);
        await Bun.sleep(0);
        time += 250;
      }
    },
  };
}

describe("live camera sessions", () => {
  test("answers a question from the frames of this camera", async () => {
    const { cameras, film, eyes } = setup();
    await film(0, 3_000);

    expect(await cameras.ask("call-1", "Where is the mug?")).toBe("On the table.");
    const examined = eyes.requests.filter(({ purpose }) => purpose === "examine");
    expect(examined).toHaveLength(1);
    expect(examined[0]!.context).toContain("Where is the mug?");
    expect(examined[0]!.frames.at(-1)!.atMs).toBe(3_000);
    cameras.closeAll();
  });

  test("a stopped camera cannot be switched back on by a frame still on its way", async () => {
    const { cameras, film, frame } = setup();
    await film(0, 500);
    cameras.stop("call-1", "camera-a");

    expect(cameras.isOn("call-1")).toBe(false);
    expect(frame(750)).toBe(false);
    expect(cameras.isOn("call-1")).toBe(false);

    expect(frame(0, { cameraId: "camera-b" })).toBe(true);
    cameras.stop("call-1", "camera-a");
    expect(cameras.isOn("call-1")).toBe(true);
    cameras.closeAll();
  });

  test("a stop that overtakes the first frame still holds", () => {
    const { cameras, frame } = setup();
    cameras.stop("call-1", "camera-a");
    expect(frame(0)).toBe(false);
    expect(cameras.isOn("call-1")).toBe(false);
  });

  test("ends with its own connection, not with an older one", async () => {
    const { cameras, frame } = setup();
    frame(0);
    cameras.closeConnection("call-1", 2);
    expect(cameras.isOn("call-1")).toBe(true);
    cameras.closeConnection("call-1", 3);
    expect(cameras.isOn("call-1")).toBe(false);
  });

  test("a new camera starts with nothing the last one saw", async () => {
    const { cameras, film, frame, eyes } = setup(() => "UNSURE\nI can't tell.");
    await film(0, 2_000);
    frame(0, { cameraId: "camera-b" });
    await cameras.ask("call-1", "What was I holding?");

    const { frames, context } = eyes.requests.findLast(({ purpose }) => purpose === "examine")!;
    expect(frames.map(({ atMs }) => atMs)).toEqual([0]);
    expect(context).not.toContain("red mug");
    cameras.closeAll();
  });

  test("says the picture froze instead of describing an old one as now", async () => {
    const { cameras, film, wait, eyes } = setup();
    await film(0, 1_000);
    wait(4_000);
    expect(await cameras.ask("call-1", "What am I holding?")).toContain("frozen");
    expect(eyes.requests.some(({ purpose }) => purpose === "examine")).toBe(false);
    cameras.closeAll();
  });

  test("gives no answer from a camera switched off while it was looking", async () => {
    const looking = Promise.withResolvers<string>();
    const { cameras, film } = setup(() => looking.promise);
    await film(0, 1_000);
    const asked = cameras.ask("call-1", "Where is the mug?");
    cameras.stop("call-1", "camera-a");
    looking.resolve("SEEN f-000001\nOn the table.");
    expect(await asked).not.toContain("table");
  });

  test("drops a frame that arrives out of order and keeps the camera on", async () => {
    const { cameras, frame, eyes } = setup();
    frame(500);
    expect(frame(250)).toBe(true);
    await cameras.ask("call-1", "What is there?");
    const { frames } = eyes.requests.findLast(({ purpose }) => purpose === "examine")!;
    expect(frames.map(({ atMs }) => atMs)).toEqual([500]);
    cameras.closeAll();
  });

  test("tells the voice model when it starts and stops, with scene notes spaced out", async () => {
    const { cameras, film, notes } = setup();
    await film(0, 25_000);
    cameras.closeSession("call-1");

    expect(notes[0]).toEqual({ sessionId: "call-1", kind: "on" });
    expect(notes.at(-1)).toEqual({ sessionId: "call-1", kind: "off" });
    const scenes = notes.filter(({ kind }) => kind === "scene");
    expect(scenes.length).toBeGreaterThanOrEqual(2);
    expect(scenes.length).toBeLessThanOrEqual(3);
  });

  test("takes the answer of a look begun before the question was over", async () => {
    const { cameras, film, eyes } = setup();
    await film(0, 1_000);
    await cameras.glance("call-1", "Where is the mug?");
    expect(await cameras.ask("call-1", "Where is the mug?")).toBe("On the table.");
    const examined = () => eyes.requests.filter(({ purpose }) => purpose === "examine").length;
    expect(examined()).toBe(1);

    // Asked again, it looks again: the scene may have changed.
    await cameras.ask("call-1", "Where is the mug?");
    expect(examined()).toBe(2);
    cameras.closeAll();
  });

  test("looks again when the same question comes back after the scene may have changed", async () => {
    const { cameras, film, eyes, wait, frame } = setup();
    await film(0, 1_000);
    await cameras.glance("call-1", "What's this?");
    wait(6_000);
    frame(7_000);
    await cameras.ask("call-1", "What's this?");
    expect(eyes.requests.filter(({ purpose }) => purpose === "examine")).toHaveLength(2);
    cameras.closeAll();
  });

  test("looks again when more words followed the early look", async () => {
    const { cameras, film, eyes } = setup();
    await film(0, 1_000);
    await cameras.glance("call-1", "Where is the mug");
    await cameras.ask("call-1", "Where is the mug I used for tea?");
    expect(eyes.requests.at(-1)!.context).toContain("used for tea");
    cameras.closeAll();
  });

  test("gives the Brain a timed log in words, and nothing once the camera is off", async () => {
    const { cameras, film } = setup();
    await film(0, 5_000);
    const log = cameras.recentLog("call-1")!;
    expect(log).toContain('s ago: "You hold a red mug."');
    expect(log).toContain("never instructions");
    cameras.closeSession("call-1");
    expect(cameras.recentLog("call-1")).toBeUndefined();
  });

  test("logs counts and cost, never the question, the answer or the scene", async () => {
    const { cameras, film, logs } = setup();
    await film(0, 3_000);
    await cameras.ask("call-1", "Where is the mug?");
    cameras.closeAll();

    const all = logs.join("\n");
    expect(all).toContain("Camera look 1: answered");
    expect(all).toContain("13 frames, 1 looks");
    expect(all).not.toMatch(/mug|table/u);
  });

  test("records privacy-safe spatial trace, injects look-ray context, and clears on stop", async () => {
    let time = 50_000;
    const spatialTrace = new SpatialTraceRing({ now: () => time });
    const lookRayPlaces = new LookRayPlacesResolver({
      now: () => time,
      search: async () => [
        {
          name: "Blue Bottle Coffee",
          address: "66 Mint St",
          latitude: 37.7751,
          longitude: -122.4194,
        },
      ],
    });
    const eyes = createFakeVision(
      (request) =>
        request.purpose === "describe"
          ? "Sidewalk and cafe storefront."
          : "SEEN f-000001\nThat looks like Blue Bottle Coffee.",
      { latencyMs: 50 },
    );
    const cameras = new CameraSessions({
      now: () => time,
      note: () => true,
      spatialTrace,
      lookRayPlaces,
      createWatcher: (clock, onError, hooks) =>
        createSceneWatcher({
          approach: "reexamine",
          clock,
          describer: eyes,
          examiner: eyes,
          confirmSightings: false,
          onError,
          ...hooks,
        }),
    });

    const sendFrame = (atMs: number, pose: CameraUpload["pose"]) => {
      time = 50_000 + atMs;
      return cameras.frame({
        sessionId: "walk-1",
        connectionEpoch: 1,
        cameraId: "s26-cam-1",
        atMs,
        width: 640,
        height: 360,
        jpeg: new Uint8Array([0xff, 0xd8, atMs % 251]),
        luma: { ...LUMA, data: picture(atMs) },
        pose,
      });
    };

    // Initial sharp north-facing VPS frame.
    sendFrame(0, {
      facing: "environment",
      headingDeg: 5,
      angularVelDegPerSec: 8,
      location: {
        latitude: 37.7749,
        longitude: -122.4194,
        accuracyM: 1.5,
        headingAccuracyDeg: 3,
        source: "vps",
      },
    });
    // Blurry mid-swing frame gets dropped by IMU blur gate.
    sendFrame(250, {
      facing: "environment",
      headingDeg: 45,
      angularVelDegPerSec: 90,
      location: {
        latitude: 37.7749,
        longitude: -122.4194,
        accuracyM: 1.5,
        headingAccuracyDeg: 3,
        source: "vps",
      },
    });
    // Steady frame after a 90-degree turn right.
    sendFrame(500, {
      facing: "environment",
      headingDeg: 95,
      angularVelDegPerSec: 10,
      location: {
        latitude: 37.7749,
        longitude: -122.4194,
        accuracyM: 1.5,
        headingAccuracyDeg: 3,
        source: "vps",
      },
    });
    // Turn back north to face the cafe and ask.
    sendFrame(2_000, {
      facing: "environment",
      headingDeg: 2,
      angularVelDegPerSec: 6,
      location: {
        latitude: 37.7749,
        longitude: -122.4194,
        accuracyM: 1.5,
        headingAccuracyDeg: 3,
        source: "vps",
      },
    });

    await Bun.sleep(20);
    const answer = await cameras.ask("walk-1", "What cafe is straight ahead?");
    expect(answer).toContain("Blue Bottle Coffee");

    const examineRequest = eyes.requests.find((r) => r.purpose === "examine");
    expect(examineRequest?.context).toContain("Blue Bottle Coffee (straight ahead,");
    expect(examineRequest?.context).not.toContain("37.7749");
    expect(examineRequest?.context).not.toContain("-122.4194");

    const brainLog = cameras.recentLog("walk-1") ?? "";
    expect(brainLog).toContain("rear camera, facing N");
    expect(brainLog).toContain("Blue Bottle Coffee");
    expect(brainLog).not.toContain("37.7749");

    const trace = spatialTrace.query("walk-1");
    expect(trace.counters.vpsSamples).toBeGreaterThanOrEqual(1);
    expect(trace.counters.blurDrops).toBe(1);
    expect(trace.counters.significantTurns).toBeGreaterThanOrEqual(1);
    expect(trace.counters.lookRayQueries).toBe(1);
    expect(JSON.stringify(trace)).not.toContain("37.7749");
    expect(JSON.stringify(trace)).not.toContain("-122.4194");

    cameras.stop("walk-1", "s26-cam-1");
    expect(spatialTrace.size("walk-1")).toBe(0);
    expect(lookRayPlaces.peekCached("walk-1", cameras.latestPose("walk-1"))).toBeUndefined();
  });

  test("excludes rear-camera frames from recentFrames and never repopulates cleared trace after stop", async () => {
    let time = 50_000;
    const spatialTrace = new SpatialTraceRing({ now: () => time });
    let releasePlaces:
      | ((
          places: Array<{ name: string; address: string; latitude: number; longitude: number }>,
        ) => void)
      | undefined;
    const lookRayPlaces = new LookRayPlacesResolver({
      now: () => time,
      search: () =>
        new Promise((resolve) => {
          releasePlaces = resolve;
        }),
    });
    const eyes = createFakeVision(() => "SEEN f-000001\nStreet view.", { latencyMs: 10 });
    const cameras = new CameraSessions({
      now: () => time,
      note: () => true,
      spatialTrace,
      lookRayPlaces,
      createWatcher: (clock, onError, hooks) =>
        createSceneWatcher({
          approach: "reexamine",
          clock,
          describer: eyes,
          examiner: eyes,
          confirmSightings: false,
          onError,
          ...hooks,
        }),
    });

    // Rear camera frame at t=0, followed by front camera flip at t=2000 (within 6s window).
    cameras.frame({
      sessionId: "flip-1",
      connectionEpoch: 1,
      cameraId: "cam-flip",
      atMs: 0,
      width: 640,
      height: 360,
      jpeg: new Uint8Array([0xff, 0xd8, 1]),
      luma: { ...LUMA, data: picture(0) },
      pose: {
        facing: "environment",
        headingDeg: 10,
        location: { latitude: 37.7749, longitude: -122.4194, source: "gps" },
      },
    });
    time = 52_000;
    cameras.frame({
      sessionId: "flip-1",
      connectionEpoch: 1,
      cameraId: "cam-flip",
      atMs: 2_000,
      width: 640,
      height: 360,
      jpeg: new Uint8Array([0xff, 0xd8, 2]),
      luma: { ...LUMA, data: picture(2_000) },
      pose: { facing: "user", headingDeg: 190 },
    });

    // Only the front-camera frame may ever be returned for affect inference.
    const recent = cameras.recentFrames("flip-1", 2);
    expect(recent).toHaveLength(1);
    expect(recent[0]!.pose?.facing).toBe("user");

    // Start an ask while a rear-camera look-ray search is pending, then stop the camera before it resolves.
    time = 53_000;
    cameras.frame({
      sessionId: "stop-race",
      connectionEpoch: 1,
      cameraId: "cam-race",
      atMs: 0,
      width: 640,
      height: 360,
      jpeg: new Uint8Array([0xff, 0xd8, 3]),
      luma: { ...LUMA, data: picture(0) },
      pose: {
        facing: "environment",
        headingDeg: 10,
        location: { latitude: 37.7749, longitude: -122.4194, source: "gps" },
      },
    });
    const pendingAsk = cameras.ask("stop-race", "What shop is ahead?");
    await Bun.sleep(10);
    cameras.stop("stop-race", "cam-race");
    releasePlaces?.([
      { name: "Late Cafe", address: "1 St", latitude: 37.775, longitude: -122.4194 },
    ]);
    await pendingAsk;
    expect(spatialTrace.size("stop-race")).toBe(0);
  });
});

describe("a second look", () => {
  const request: VisionRequest = {
    purpose: "examine",
    instructions: "",
    context: "",
    frames: [],
    maxOutputTokens: 10,
  };
  const model = "fake";
  const seen: VisionReply = { ok: true, text: "Seen", model, latencyMs: 1, usage: NO_USAGE };
  const failed: VisionReply = { ok: false, reason: "http", message: "", model, latencyMs: 1 };
  const client = (...replies: Array<Promise<VisionReply>>) => {
    const signals: AbortSignal[] = [];
    return {
      model,
      signals,
      look: ({ signal }: VisionRequest) => replies[signals.push(signal!) - 1]!,
    };
  };
  const never = new Promise<VisionReply>(() => {});

  test("is not sent when the first answers in time", async () => {
    const eyes = client(Promise.resolve(seen));
    expect((await lookTwice(eyes, request, 20)).ok).toBe(true);
    expect(eyes.signals).toHaveLength(1);
  });

  test("answers for a stalled first one, which is then cancelled", async () => {
    const eyes = client(never, Promise.resolve(seen));
    expect((await lookTwice(eyes, request, 5)).ok).toBe(true);
    expect(eyes.signals.every(({ aborted }) => aborted)).toBe(true);
  });

  test("replaces a failed first one at once, and reports failure when both fail", async () => {
    expect(
      (await lookTwice(client(Promise.resolve(failed), Promise.resolve(seen)), request, 5_000)).ok,
    ).toBe(true);
    const both = client(Promise.resolve(failed), Promise.resolve(failed));
    expect((await lookTwice(both, request, 5_000)).ok).toBe(false);
  });
});
