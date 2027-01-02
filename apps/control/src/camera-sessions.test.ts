import { Ledger } from "./ledger.ts";
import type { AuxiliaryUsage } from "@overseer/provider-openai";
import { describe, expect, jest, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createFakeVision,
  createChatVision,
  UNSPECIFIED_RECALL_PLAN,
  type FramePose,
  type RecallPlan,
  type VisionClient,
  type VisionReply,
  type VisionRequest,
} from "@overseer/camera-vision";
import type { VoiceLocale } from "@overseer/protocol";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import {
  CAMERA_LOG_HEADER,
  CameraSessionManager,
  CameraSessions,
  createCameraExaminer,
  lookTwice,
  type CameraNote,
  type CameraUpload,
  type CameraVideoUsageUpdate,
} from "./camera-sessions.ts";
import { LookRayPlacesResolver } from "./look-ray-places.ts";

ownClock();

/** A planner that answers each question with a structured plan, as the real model would. */
function fakePlanner(
  plans: RecallPlan | ((request: VisionRequest) => RecallPlan),
  seen: VisionRequest[] = [],
): VisionClient {
  return {
    model: "fake-planner",
    async look(request) {
      seen.push(request);
      const plan = typeof plans === "function" ? plans(request) : plans;
      return {
        ok: true,
        text: JSON.stringify(plan),
        model: "fake-planner",
        latencyMs: 1,
        usage: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 12, costUsd: null },
      };
    },
  };
}

const beforeTurn = (anchor: number, fineDetail = false): RecallPlan => ({
  moment: { kind: "conversation", relation: "before", anchors: [anchor] },
  fineDetail,
});

function luma(fill: number, width = 16, height = 16) {
  const data = new Uint8Array(width * height).fill(fill);
  // Add an edge band so sharpness > 0 and changeBetween distinguishes fills.
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width / 2; x += 1) {
      data[y * width + x] = (fill + 120) & 0xff;
    }
  }
  return { width, height, data };
}

function blurryLuma(base = 90, width = 16, height = 16) {
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      data[y * width + x] = Math.min(255, base + Math.floor((x + y) / 6));
    }
  }
  return { width, height, data };
}

function sharpCheckeredLuma(quadrant: "tl" | "tr" | "bl" | "br", width = 16, height = 16) {
  const data = new Uint8Array(width * height).fill(80);
  const x0 = quadrant === "tl" || quadrant === "bl" ? 1 : 9;
  const y0 = quadrant === "tl" || quadrant === "tr" ? 1 : 9;
  for (let y = y0; y < y0 + 6; y += 1) {
    for (let x = x0; x < x0 + 6; x += 1) {
      data[y * width + x] = (x + y) % 2 === 0 ? 245 : 15;
    }
  }
  return { width, height, data };
}

function patternedLuma(index: number, width = 16, height = 16) {
  const data = new Uint8Array(width * height).fill(20);
  const bandX = (index * 3) % (width - 4);
  const bandY = (index * 5) % (height - 4);
  for (let y = bandY; y < bandY + 4; y += 1) {
    for (let x = bandX; x < bandX + 4; x += 1) {
      data[y * width + x] = 240;
    }
  }
  return { width, height, data };
}

function upload(
  atMs: number,
  options: {
    sessionId?: string;
    cameraId?: string;
    epoch?: number;
    fill?: number;
    luma?: { width: number; height: number; data: Uint8Array };
    pose?: FramePose;
  } = {},
): CameraUpload {
  return {
    sessionId: options.sessionId ?? "call-1",
    connectionEpoch: options.epoch ?? 1,
    cameraId: options.cameraId ?? "cam-11111111",
    atMs,
    width: 640,
    height: 360,
    jpeg: new Uint8Array([0xff, 0xd8, 1, 2, 3, atMs & 0xff]),
    luma: options.luma ?? luma(options.fill ?? 20),
    ...(options.pose ? { pose: options.pose } : {}),
  };
}

describe("CameraSessions ($0-idle ring, unified sender state, metering, swap continuity, OCR recall)", () => {
  test("a shared feed stays bound to its native session until the camera changes", () => {
    const cameras = new CameraSessions({ note: () => true });
    expect(cameras.frame({ ...upload(0), nativeShare: "original" })).toBe(true);
    expect(cameras.nativeShare("call-1")).toBe("original");
    expect(cameras.frame({ ...upload(250), nativeShare: "replacement" })).toBe(false);
    expect(cameras.frame(upload(500))).toBe(false);
    expect(cameras.frame(upload(0, { cameraId: "hardware" }))).toBe(true);
    expect(cameras.nativeShare("call-1")).toBeUndefined();
  });

  test("revocation outruns uploads and map searches without stopping the camera", async () => {
    const pose: FramePose = {
      facing: "environment",
      headingDeg: 0,
      pitchDeg: 0,
      location: { latitude: 40.4168, longitude: -3.7038, accuracyM: 8, ageMs: 100, source: "gps" },
    };
    let requests = 0;
    const lookRayPlaces = new LookRayPlacesResolver({
      search: async () => {
        requests++;
        return [{ name: "Cafe Norte", latitude: 40.417, longitude: -3.7038, address: "" }];
      },
    });
    const cameras = new CameraSessions({ note: () => true, lookRayPlaces });
    cameras.revokeLocation("call-1", "cam-11111111", 1, 1);
    cameras.frame(upload(0, { pose: { ...pose } }));
    expect(cameras.latestPose("call-1")?.location).toBeUndefined();
    cameras.frame({ ...upload(250, { pose: { ...pose } }), locationGeneration: 1 });
    cameras.revokeLocation("call-1", "cam-11111111", 1, 2);
    await Bun.sleep(0);
    expect(requests).toBe(0);
    cameras.frame({ ...upload(500, { pose: { ...pose } }), locationGeneration: 2 });
    await Bun.sleep(0);
    expect(cameras.recentLog("call-1")).toContain("Cafe Norte");
    cameras.frame({ ...upload(750, { pose: { facing: "environment" } }), locationGeneration: 3 });
    expect(lookRayPlaces.peekCached("call-1", pose)).toBeUndefined();
    expect(cameras.isOn("call-1")).toBe(true);
    cameras.closeAll();
  });

  test("exports CameraSessionManager alias cleanly", () => {
    expect(CameraSessionManager).toBe(CameraSessions);
  });

  test("a camera that looks for its owner stays on without pictures and says so once", async () => {
    let clock = 1_000;
    let talking = true;
    const notes: CameraNote[] = [];
    const examiner = createFakeVision(() => "SEEN f-000001\nAn empty room.");
    const cameras = new CameraSessions({
      examiner,
      lostAfterMs: 60,
      now: () => clock,
      note: (_session, note) => {
        if (note.kind === "identity" && talking) return false;
        notes.push(note);
        return true;
      },
    });
    expect(cameras.searching("call-1", "cam-11111111", 1)).toBe(false);
    cameras.frame(upload(0));
    expect(await cameras.inspectSilentVisual("call-1")).toBe("An empty room.");
    cameras.searching("call-1", "cam-11111111", 1);
    expect(await cameras.inspectSilentVisual("call-1")).toBeUndefined();
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(20);
      clock += 1_000;
      expect(cameras.searching("call-1", "cam-11111111", 1)).toBe(true);
      talking = i < 2;
    }
    expect(cameras.searching("call-1", "cam-22222222", 1)).toBe(false);
    expect(cameras.searching("call-1", "cam-11111111", 2)).toBe(false);
    expect(cameras.isOn("call-1")).toBe(true);
    expect(await cameras.ask("call-1", "What do you see?")).toContain("turning to look for you");
    const told = () => notes.flatMap((note) => (note.kind === "identity" ? [note.text] : []));
    expect(told()).toHaveLength(1);

    cameras.frame(upload(500));
    cameras.frame(upload(1_000));
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain("Pictures arrive again");
    cameras.closeAll();
  });

  test("runs strictly $0-idle on frame arrival (zero background vision calls) and answers on-demand ask() over the RAM ring", async () => {
    let clock = 1_000;
    const notes: Array<{ sessionId: string; note: CameraNote }> = [];
    const visionRequests: VisionRequest[] = [];
    const examiner: VisionClient = {
      model: "fake-examiner",
      async look(request) {
        visionRequests.push(request);
        return {
          ok: true,
          text: `SEEN ${request.frames.at(-1)?.id ?? "f-000001"}\nThe mug is on the left side of the desk.`,
          model: "fake-examiner",
          latencyMs: 12,
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 15, costUsd: null },
        };
      },
    };

    const planRequests: VisionRequest[] = [];
    const cameras = new CameraSessions({
      examiner,
      recallPlanner: fakePlanner({ moment: { kind: "earlier" }, fineDetail: false }, planRequests),
      note: (sessionId, note) => {
        notes.push({ sessionId, note });
        return true;
      },
      now: () => clock,
    });

    // 10 frames arrive -> ZERO vision model calls, ZERO scene notes.
    for (let i = 0; i < 10; i += 1) {
      clock += 500;
      expect(cameras.frame(upload(i * 500, { luma: patternedLuma(i) }))).toBe(true);
    }
    expect(cameras.isOn("call-1", 1)).toBe(true);
    expect(cameras.isOn("call-1", 2)).toBe(false);
    expect(visionRequests).toHaveLength(0);
    expect(planRequests).toHaveLength(0);
    expect(notes.every((entry) => entry.note.kind === "on")).toBe(true);
    expect(cameras.bufferStats("call-1")?.keyFrames).toBeGreaterThanOrEqual(1);

    // Explicit on-demand ask invokes examiner once with frames from the RAM ring.
    const answer = await cameras.ask("call-1", "Where did I put the mug earlier?");
    expect(answer).toBe("The mug is on the left side of the desk.");
    expect(visionRequests).toHaveLength(1);
    expect(visionRequests[0]!.purpose).toBe("examine");
    expect(visionRequests[0]!.frames.length).toBeGreaterThanOrEqual(2);
    // The planner read the question without images before any frame was chosen.
    expect(planRequests).toHaveLength(1);
    expect(planRequests[0]!.purpose).toBe("plan");
    expect(planRequests[0]!.frames).toEqual([]);
    expect(planRequests[0]!.context).toContain("Where did I put the mug earlier?");

    cameras.stop("call-1", "cam-11111111");
    expect(cameras.isOn("call-1")).toBe(false);
    expect(notes.at(-1)).toEqual({ sessionId: "call-1", note: { kind: "off" } });
    // Late frames for a stopped camera id are rejected and cannot re-open it.
    expect(cameras.frame(upload(6_000))).toBe(false);
    expect(cameras.isOn("call-1")).toBe(false);
  });

  test("who was at the door is a question like any other", async () => {
    const asked: VisionRequest[] = [];
    const cameras = new CameraSessions({
      examiner: {
        model: "fake-examiner",
        async look(request) {
          asked.push(request);
          return {
            ok: true,
            text: `SEEN ${request.frames.at(-1)!.id}\nYes, that was Marco, in his red jacket.`,
            model: "fake-examiner",
            latencyMs: 1,
            usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, costUsd: null },
          };
        },
      },
      recallPlanner: fakePlanner({ moment: { kind: "earlier" }, fineDetail: false }, []),
      note: () => true,
    });
    cameras.frame(upload(0));
    expect(await cameras.ask("call-1", "Was that Marco at the door?")).toBe(
      "Yes, that was Marco, in his red jacket.",
    );
    expect(asked[0]!.instructions).not.toMatch(/identify people|personal traits/iu);
    cameras.closeAll();
  });

  test("returns localized fallback messages when camera is off, frozen, or examiner is absent", async () => {
    let clock = 1_000;
    let locale: VoiceLocale = "en";
    const cameras = new CameraSessions({
      note: () => true,
      personaLanguage: () => locale,
      now: () => clock,
    });

    expect(await cameras.ask("call-1", "What's there?")).toContain("camera is off");

    cameras.frame(upload(0));
    expect(await cameras.ask("call-1", "Read the receipt")).toContain("detailed lookback");

    locale = "es-ES";
    clock += 4_000;
    expect(await cameras.ask("call-1", "¿Qué ves?")).toContain("congelada");
    cameras.closeAll();
  });

  test("a position stops grounding answers 30 seconds after its fix, until a fresh one arrives", async () => {
    let clock = 10_000;
    const cameras = new CameraSessions({
      note: () => true,
      now: () => clock,
      lookRayPlaces: new LookRayPlacesResolver({
        search: async () => [
          { name: "Cafe Norte", latitude: 40.417, longitude: -3.7038, address: "Calle Norte 1" },
        ],
        now: () => clock,
      }),
    });
    const frame = (atMs: number, ageMs: number) =>
      cameras.frame(
        upload(atMs, {
          sessionId: "walk-1",
          pose: {
            facing: "environment",
            headingDeg: 0,
            location: { latitude: 40.4168, longitude: -3.7038, accuracyM: 1, ageMs, source: "vps" },
          },
        }),
      );
    frame(0, 20_000);
    await Bun.sleep(5);
    clock += 9_999;
    expect(cameras.recentLog("walk-1")).toContain("Cafe Norte");
    clock += 1;
    expect(cameras.recentLog("walk-1")).toContain("Cafe Norte");
    clock += 1;
    expect(cameras.recentLog("walk-1")).not.toContain("Cafe Norte");

    frame(10_001, 0);
    await Bun.sleep(5);
    expect(cameras.recentLog("walk-1")).toContain("Cafe Norte");
    cameras.closeAll();
  });

  test("inlines spatial trace (pose, blur_drop, turn, vps_state) and rear lookRayPlaces directly on frame arrival", async () => {
    let clock = 10_000;
    const spatialTrace = new SpatialTraceRing({ now: () => clock });
    const lookRayPlaces = new LookRayPlacesResolver({
      search: async () => [
        { name: "Cafe Norte", latitude: 40.417, longitude: -3.7038, address: "Calle Norte 1" },
      ],
      now: () => clock,
    });
    const cameras = new CameraSessions({
      note: () => true,
      spatialTrace,
      lookRayPlaces,
      now: () => clock,
    });

    // Stable rear frame facing north with GPS -> pose + vps_state + look_ray
    cameras.frame(
      upload(0, {
        sessionId: "walk-1",
        pose: {
          facing: "environment",
          headingDeg: 0,
          pitchDeg: 0,
          angularVelDegPerSec: 5,
          location: {
            latitude: 40.4168,
            longitude: -3.7038,
            accuracyM: 8,
            headingAccuracyDeg: 10,
            ageMs: 500,
            source: "gps",
          },
        },
      }),
    );
    await Bun.sleep(5);

    const northLog = cameras.recentLog("walk-1") ?? "";
    expect(northLog).toContain(CAMERA_LOG_HEADER);
    expect(northLog).toContain("Cafe Norte");

    // Blurry/shaky frame -> blur_drop logged, excluded from turn detection
    clock += 500;
    cameras.frame(
      upload(500, {
        sessionId: "walk-1",
        pose: {
          facing: "environment",
          headingDeg: 10,
          pitchDeg: 0,
          angularVelDegPerSec: 180,
          location: {
            latitude: 40.4168,
            longitude: -3.7038,
            accuracyM: 8,
            headingAccuracyDeg: 10,
            ageMs: 500,
            source: "gps",
          },
        },
      }),
    );

    // Significant right turn (0 -> 90 deg) when stable -> turn logged
    clock += 1_500;
    cameras.frame(
      upload(2_000, {
        sessionId: "walk-1",
        pose: {
          facing: "environment",
          headingDeg: 90,
          pitchDeg: 0,
          angularVelDegPerSec: 4,
          location: {
            latitude: 40.4168,
            longitude: -3.7038,
            accuracyM: 8,
            headingAccuracyDeg: 10,
            ageMs: 500,
            source: "vps",
          },
        },
      }),
    );

    const traced = spatialTrace.query("walk-1");
    expect(traced.counters.blurDrops).toBe(1);
    expect(traced.counters.significantTurns).toBe(1);
    expect(traced.counters.gpsSamples).toBeGreaterThanOrEqual(1);
    expect(traced.counters.vpsSamples).toBeGreaterThanOrEqual(1);
    expect(traced.counters.lookRayQueries).toBeGreaterThanOrEqual(1);

    // recentFrames excludes rear ("environment") frames
    expect(cameras.recentFrames("walk-1")).toHaveLength(0);

    cameras.closeSession("walk-1");
  });

  test("meters screen-only video accurately while camera is OFF and exposes isVideoTransmitting=true", () => {
    let clock = 0;
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-screen-1",
      onVideoSeconds: (update) => usageUpdates.push(update),
      videoMeterFlushMs: 10_000,
      now: () => clock,
    });

    expect(cameras.isOn("call-screen")).toBe(false);
    expect(cameras.isVideoTransmitting("call-screen")).toBe(false);

    // Screen share starts with zero camera uploads!
    const state0 = cameras.recordLiveVideoStats({
      sessionId: "call-screen",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 50_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    expect(state0.source).toBe("screen");
    expect(state0.cameraId).toBeUndefined();
    expect(state0.outboundProgressing).toBe(true);
    expect(state0.localFramesBuffered).toBe(0);
    expect(state0.meteringEstimateLabel).toBe("local_estimated_outbound_video_seconds");
    expect(cameras.isOn("call-screen")).toBe(false);
    expect(cameras.isVideoTransmitting("call-screen")).toBe(true);

    // 12 s of screen-only outbound RTP progress -> flushes 12 s!
    clock = 12_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-screen",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 480_000,
        framesEncoded: 130,
        framesSent: 130,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    expect(cameras.videoActiveSeconds("call-screen", "ps-screen-1")).toBe(12);
    expect(usageUpdates.at(-1)).toEqual({
      sessionId: "call-screen",
      providerSessionId: "ps-screen-1",
      videoActiveSeconds: 12,
      meteringKind: "local_estimated_outbound_rtp",
      source: "screen",
    });

    // Global camera disable (`closeAll`) must NOT kill an active screen-share sender!
    clock = 15_000;
    cameras.closeAll();
    expect(cameras.isVideoTransmitting("call-screen")).toBe(true);
    expect(cameras.getVideoSenderState("call-screen")?.source).toBe("screen");

    // Stopping screen sender flushes final 3 s -> 15 s total, isVideoTransmitting becomes false.
    cameras.stopVideoSender("call-screen", { source: "screen" });
    expect(cameras.isVideoTransmitting("call-screen")).toBe(false);
    expect(cameras.videoActiveSeconds("call-screen", "ps-screen-1")).toBe(15);
    expect(usageUpdates.at(-1)?.videoActiveSeconds).toBe(15);
  });

  test("camera alive locally with failed/zero-progress or stalled outbound WebRTC sender is NOT metered as billed video", () => {
    let clock = 0;
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-broken-rtp",
      onVideoSeconds: (update) => usageUpdates.push(update),
      outboundStaleMs: 15_000,
      now: () => clock,
    });

    // Local camera frames keep uploading to RAM for 30 s, while WebRTC outbound sender reports 0 bytes/frames.
    for (let sec = 0; sec <= 30; sec += 5) {
      clock = sec * 1_000;
      cameras.frame(upload(clock));
      cameras.recordLiveVideoStats({
        sessionId: "call-1",
        connectionEpoch: 1,
        activeSource: "camera",
        stats: {
          bytesSent: 0,
          framesEncoded: 0,
          framesSent: 0,
          fps: 0,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      });
    }

    expect(cameras.isOn("call-1")).toBe(true);
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);
    expect(cameras.videoActiveSeconds("call-1", "ps-broken-rtp")).toBe(0);
    expect(usageUpdates).toHaveLength(0);
    const senderState = cameras.getVideoSenderState("call-1");
    expect(senderState?.outboundProgressing).toBe(false);
    expect(senderState?.localFramesBuffered).toBeGreaterThanOrEqual(2);
    expect(senderState?.estimatedVideoActiveSeconds).toBe(0);

    // Now outbound RTP actually starts at t=35s, progresses to t=40s (5s billed), then stalls!
    clock = 35_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: { bytesSent: 40_000, framesEncoded: 12, framesSent: 12, fps: 12, codec: "video/H264" },
    });
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    clock = 40_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: {
        bytesSent: 140_000,
        framesEncoded: 72,
        framesSent: 72,
        fps: 12,
        codec: "video/H264",
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-broken-rtp")).toBe(5);

    // Sender flatlines (same bytesSent=140_000) for 25 seconds while local frames keep arriving.
    clock = 45_000;
    cameras.frame(upload(clock));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: { bytesSent: 140_000, framesEncoded: 72, framesSent: 72, fps: 0, codec: "video/H264" },
    });
    clock = 65_000;
    cameras.frame(upload(clock));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: { bytesSent: 140_000, framesEncoded: 72, framesSent: 72, fps: 0, codec: "video/H264" },
    });

    // Past outboundStaleMs (25s > 15s): NOT transmitting, and ZERO phantom stalled seconds billed!
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);
    expect(cameras.videoActiveSeconds("call-1", "ps-broken-rtp")).toBe(5);
    cameras.closeSession("call-1");
  });

  test("handles Camera -> Screen -> Standby -> Analysis Swap transitions with ZERO double-counting and ignores out-of-order stats", () => {
    let clock = 0;
    let currentProviderId: string | undefined = "ps-1";
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => currentProviderId,
      onVideoSeconds: (update) => usageUpdates.push(update),
      videoMeterFlushMs: 10_000,
      now: () => clock,
    });

    // Phase 1: Camera active on ps-1 for 8 s (t=0..8s)
    cameras.frame(upload(0, { cameraId: "cam-1" }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: {
        bytesSent: 20_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: 15,
        codec: "video/H264",
        reportedAtMs: 0,
      },
    });
    clock = 6_000;
    cameras.frame(upload(6_000, { cameraId: "cam-1" }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: {
        bytesSent: 120_000,
        framesEncoded: 100,
        framesSent: 100,
        fps: 15,
        codec: "video/H264",
        reportedAtMs: 6_000,
      },
    });
    // Out-of-order stale report (reportedAtMs: 3_000) and duplicate report -> ignored, ZERO double-counting!
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: {
        bytesSent: 60_000,
        framesEncoded: 50,
        framesSent: 50,
        fps: 15,
        codec: "video/H264",
        reportedAtMs: 3_000,
      },
    });
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      stats: {
        bytesSent: 120_000,
        framesEncoded: 100,
        framesSent: 100,
        fps: 15,
        codec: "video/H264",
        reportedAtMs: 6_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(6);

    // Phase 2: Switch Camera -> Screen on SAME leg ps-1 at t=8s (screen RTP counters restart from smaller values!)
    clock = 8_000;
    const screenState = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 15_000,
        framesEncoded: 4,
        framesSent: 4,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 8_000,
      },
    });
    expect(screenState.source).toBe("screen");
    expect(screenState.cameraId).toBeUndefined();
    expect(screenState.outboundProgressing).toBe(true);
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(8);

    // Screen runs 7 more seconds (t=8s..15s) -> ps-1 hits 15s exactly!
    clock = 15_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 220_000,
        framesEncoded: 74,
        framesSent: 74,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 15_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(15);

    // Phase 3: Enter standby for 60 s (t=15s..75s) -> ZERO seconds billed even if stray stats arrive!
    cameras.setStandby("call-1", true);
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);
    clock = 45_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 260_000,
        framesEncoded: 90,
        framesSent: 90,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 45_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(15);
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);

    // Resume from standby at t=75s, stream 5s (t=75s..80s) -> ps-1 hits 20s exactly!
    clock = 75_000;
    cameras.setStandby("call-1", false);
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 280_000,
        framesEncoded: 100,
        framesSent: 100,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 75_000,
      },
    });
    clock = 80_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 380_000,
        framesEncoded: 150,
        framesSent: 150,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 80_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(20);

    // Phase 4: Analysis Mode swap ps-1 -> ps-2 with 4 s swap gap (t=80s..84s) -> ZERO swap gap billed!
    cameras.setWatchInstructions("call-1", "Watch the terminal output for red build failures");
    cameras.setRecentVisualContext("call-1", "User sharing VS Code terminal running tests");
    const preSwap = cameras.beginAnalysisSwap("call-1", { reason: "enter-analysis" });
    expect(preSwap.source).toBe("screen");
    expect(preSwap.bytesSent).toBe(380_000);
    expect(preSwap.framesSent).toBe(150);
    expect(preSwap.preSwapEstimatedVideoActiveSeconds).toBe(20);
    expect(preSwap.watchInstructions).toBe("Watch the terminal output for red build failures");
    expect(preSwap.recentVisualContext).toBe("User sharing VS Code terminal running tests");

    // 4 s swap gap: ZERO seconds billed on ps-1 or ps-2
    clock = 84_000;
    currentProviderId = "ps-2";
    const postSwap = cameras.completeAnalysisSwap("call-1", "ps-2");
    expect(postSwap?.providerSessionId).toBe("ps-2");
    expect(postSwap?.source).toBe("screen");
    expect(postSwap?.watchInstructions).toBe("Watch the terminal output for red build failures");
    expect(postSwap?.recentVisualContext).toBe("User sharing VS Code terminal running tests");
    expect(postSwap?.preSwapSnapshot).toEqual(preSwap);
    expect(postSwap?.outboundProgressing).toBe(false); // new leg hasn't sent RTP yet!
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(20);
    expect(cameras.videoActiveSeconds("call-1", "ps-2")).toBe(0);

    // New leg ps-2 sends outbound RTP for 6 s (t=85s..91s) -> ps-2 bills 6 s, ps-1 stays 20 s, total = 26 s!
    clock = 85_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 30_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 85_000,
      },
    });
    clock = 91_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 190_000,
        framesEncoded: 70,
        framesSent: 70,
        fps: 10,
        codec: "video/VP8",
        reportedAtMs: 91_000,
      },
    });
    cameras.stopVideoSender("call-1");

    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(20);
    expect(cameras.videoActiveSeconds("call-1", "ps-2")).toBe(6);
    expect(cameras.videoActiveSeconds("call-1")).toBe(26);
    expect(usageUpdates.at(-1)).toMatchObject({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      videoActiveSeconds: 6,
      meteringKind: "local_estimated_outbound_rtp",
    });
  });

  test("pauseProviderLeg and activateProviderLeg prevent recovery over-billing and preserve monotonic per-leg totals", () => {
    let clock = 0;
    let currentProviderId: string | undefined = "ps-1";
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => currentProviderId,
      onVideoSeconds: (update) => usageUpdates.push(update),
      videoMeterFlushMs: 10_000,
      now: () => clock,
    });

    // Active 10 s on ps-1
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 10_000, framesEncoded: 5, framesSent: 5 },
    });
    clock = 10_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 200_000, framesEncoded: 100, framesSent: 100 },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(10);

    // Pause during disconnected media recovery for 30 s -> ZERO billed even if stray stats arrive
    cameras.pauseProviderLeg("call-1");
    currentProviderId = undefined;
    clock = 25_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 220_000, framesEncoded: 110, framesSent: 110 },
    });
    clock = 40_000;
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(10);

    // Activate replacement leg ps-2 at t=40s; outbound RTP flows for 5 s (t=40s..45s) -> ps-2 bills 5 s
    currentProviderId = "ps-2";
    cameras.activateProviderLeg("call-1", "ps-2");
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 20_000, framesEncoded: 8, framesSent: 8 },
    });
    clock = 45_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 120_000, framesEncoded: 58, framesSent: 58 },
    });
    cameras.stopVideoSender("call-1");

    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBe(10);
    expect(cameras.videoActiveSeconds("call-1", "ps-2")).toBe(5);
    expect(usageUpdates.at(-1)?.videoActiveSeconds).toBe(5);
  });

  test("red-pen diagnostics explicitly distinguish never_transmitted, transmitted_unverified_perception, shown_before_swap, and history_expired", () => {
    let clock = 0;
    let currentProviderId = "ps-pre";
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => currentProviderId,
      frameBufferOptions: { denseMs: 10_000, keyMs: 600_000 },
      now: () => clock,
    });

    // 1) Local frames buffered in RAM, but WebRTC sender sent 0 bytes/frames -> never_transmitted!
    cameras.frame(upload(0, { luma: sharpCheckeredLuma("tl") }));
    clock = 2_000;
    cameras.frame(upload(2_000, { luma: sharpCheckeredLuma("tr") }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      stats: { bytesSent: 0, framesEncoded: 0, framesSent: 0, codec: "video/H264" },
    });

    const neverSent = cameras.inspectLiveVideo("call-1");
    expect(neverSent.diagnosis).toBe("never_transmitted");
    expect(neverSent.perceptionVerified).toBe(false);
    expect(neverSent.videoTransmitting).toBe(false);
    expect(neverSent.localBuffer.framesBuffered).toBeGreaterThanOrEqual(2);
    expect(neverSent.summary).toContain("0 bytes");

    // 2) Outbound RTP progresses on ps-pre -> transmitted_unverified_perception (NEVER claims model saw the red pen!)
    clock = 5_000;
    cameras.frame(upload(5_000, { luma: sharpCheckeredLuma("bl") }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      stats: {
        bytesSent: 180_000,
        framesEncoded: 45,
        framesSent: 45,
        fps: 15,
        codec: "video/H264",
      },
    });

    const transmitted = cameras.inspectLiveVideo("call-1");
    expect(transmitted.diagnosis).toBe("transmitted_unverified_perception");
    expect(transmitted.perceptionVerified).toBe(false);
    expect(transmitted.videoTransmitting).toBe(true);
    expect(transmitted.summary).toContain("do NOT verify");
    expect(transmitted.summary).toContain("180000");

    // 3) Analysis swap ps-pre -> ps-post: pre-swap red-pen frames are retained in local RAM -> shown_before_swap!
    cameras.setWatchInstructions("call-1", "Look for the red pen");
    cameras.setRecentVisualContext("call-1", "Red pen held near desk lamp");
    currentProviderId = "ps-post";
    cameras.swapProviderLeg("call-1", "ps-post", { reason: "analysis-entry" });

    const beforeSwap = cameras.inspectLiveVideo("call-1");
    expect(beforeSwap.diagnosis).toBe("shown_before_swap");
    expect(beforeSwap.perceptionVerified).toBe(false);
    expect(beforeSwap.preSwapFramesAvailable).toBe(true);
    expect(beforeSwap.historicalLookbackAvailable).toBe(true);
    expect(beforeSwap.watchInstructions).toBe("Look for the red pen");
    expect(beforeSwap.recentVisualContext).toBe("Red pen held near desk lamp");
    expect(beforeSwap.preSwapSnapshot?.bytesSent).toBe(180_000);
    expect(beforeSwap.preSwapSnapshot?.localFramesCount).toBeGreaterThanOrEqual(2);

    // Even after post-swap RTP starts, asking about a pre-swap moment still diagnoses shown_before_swap!
    clock = 30_000;
    cameras.frame(upload(30_000, { luma: sharpCheckeredLuma("br") }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-post",
      activeSource: "camera",
      stats: { bytesSent: 90_000, framesEncoded: 25, framesSent: 25, fps: 15, codec: "video/H264" },
    });
    const targetedPreSwap = cameras.inspectLiveVideo("call-1", { targetAtMs: 5_000 });
    expect(targetedPreSwap.diagnosis).toBe("shown_before_swap");
    expect(targetedPreSwap.perceptionVerified).toBe(false);

    // 4) Advance past 10-minute RAM retention (> 605 s) -> pre-swap frames expire -> history_expired!
    clock = 700_000;
    cameras.frame(upload(700_000, { luma: sharpCheckeredLuma("br") }));
    const expiredPreSwap = cameras.inspectLiveVideo("call-1", {
      moment: { kind: "seconds_ago", seconds: 660 },
    });
    expect(expiredPreSwap.diagnosis).toBe("history_expired");
    expect(expiredPreSwap.historyStatus).toBe("expired");
    expect(expiredPreSwap.perceptionVerified).toBe(false);
    expect(expiredPreSwap.preSwapFramesAvailable).toBe(false);
    expect(expiredPreSwap.summary).toContain("10-minute");

    cameras.closeSession("call-1");
  });

  test("a refused loss survives matcher disposal, but a new match supersedes it", async () => {
    for (const rematch of [false, true]) {
      let lossAttempts = 0;
      const cameras = new CameraSessions({
        note: (_, note) => {
          if (note.kind === "identity" && note.text.includes("no longer current"))
            return ++lossAttempts > 1;
          return true;
        },
      });
      cameras.frame(upload(0));
      const match = { kind: "match" as const, faceCount: 1, ownerFaceIndex: 0, atMs: 10 };
      expect(cameras.noteIdentityHint("call-1", match)).toBeTrue();
      cameras.noteIdentityHint("call-1", { kind: "lost", faceCount: 0, atMs: 11 });
      if (rematch) cameras.noteIdentityHint("call-1", { ...match, atMs: 12 });
      await Bun.sleep(620);
      expect(lossAttempts).toBe(rematch ? 1 : 2);
      cameras.closeAll();
    }
  });

  test("only delivered evidence or call end cancels a refused loss", async () => {
    const cases = ["refused", "stop", "disconnect", "call end", "new camera"] as const;
    const runs = cases.map((action) => {
      let losses = 0;
      let acceptMatch = true;
      const cameras = new CameraSessions({
        note: (_, note) => {
          if (note.kind !== "identity") return true;
          if (note.text.includes("no longer current")) return ++losses > 1;
          return acceptMatch;
        },
      });
      const first = upload(0);
      cameras.frame(first);
      const match = { faceCount: 1, ownerFaceIndex: 0, atMs: 10 };
      expect(cameras.noteIdentityHint("call-1", match)).toBeTrue();
      if (action === "refused") {
        cameras.noteIdentityHint("call-1", {
          kind: "lost",
          faceCount: 0,
          atMs: 11,
        });
        acceptMatch = false;
        expect(cameras.noteIdentityHint("call-1", { ...match, atMs: 12 })).toBeFalse();
      } else if (action === "disconnect") cameras.closeConnection("call-1", first.connectionEpoch);
      else if (action === "call end") cameras.closeSession("call-1");
      else {
        cameras.stop("call-1", first.cameraId);
        if (action === "new camera") {
          cameras.frame({ ...first, cameraId: "cam-22222222" });
          expect(cameras.noteIdentityHint("call-1", match)).toBeTrue();
        }
      }
      return { cameras, losses: () => losses };
    });
    await Bun.sleep(620);
    const results = runs.map((r) => r.losses());
    for (const r of runs) r.cameras.closeSession("call-1");
    expect(results).toEqual([2, 2, 2, 1, 1]);
  });

  test("a loss supersedes late matches and a fresh match bypasses cooldown", () => {
    const notes: CameraNote[] = [];
    const cameras = new CameraSessions({
      note: (_, note) => {
        notes.push(note);
        return true;
      },
    });
    cameras.frame(upload(0));
    const match = { kind: "match" as const, faceCount: 1, ownerFaceIndex: 0, atMs: 150 };
    const lost = { kind: "lost" as const, faceCount: 0, atMs: 190 };
    expect(cameras.noteIdentityHint("call-1", match)).toBeTrue();
    expect(cameras.noteIdentityHint("call-1", lost)).toBeTrue();
    expect(cameras.noteIdentityHint("call-1", match)).toBeFalse();
    expect(cameras.noteIdentityHint("call-1", { ...match, atMs: 200 })).toBeTrue();
    expect(notes.filter((n) => n.kind === "identity")).toHaveLength(3);
    cameras.closeAll();
  });

  test("delivers localized multi-face owner identity hints only when faceCount >= 2 with cooldown", () => {
    let clock = 5_000;
    const notes: CameraNote[] = [];
    const cameras = new CameraSessions({
      note: (_sessionId, note) => {
        notes.push(note);
        return true;
      },
      personaLanguage: () => "en",
      now: () => clock,
    });

    cameras.frame(upload(0));

    expect(cameras.noteIdentityHint("call-1", { faceCount: 0, atMs: 100 })).toBe(false);
    expect(cameras.noteIdentityHint("call-1", { faceCount: 1, atMs: 200 })).toBe(false);
    expect(notes.filter((n) => n.kind === "identity")).toHaveLength(0);

    expect(
      cameras.noteIdentityHint("call-1", {
        faceCount: 2,
        ownerFaceIndex: 1,
        ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
        atMs: 300,
      }),
    ).toBe(true);
    const identityNotes = notes.filter((n) => n.kind === "identity");
    expect(identityNotes).toHaveLength(1);
    expect(identityNotes[0]?.kind === "identity" && identityNotes[0].text).toContain("on the left");

    clock += 2_000;
    expect(
      cameras.noteIdentityHint("call-1", {
        faceCount: 2,
        ownerFaceIndex: 1,
        ownerBox: { xMin: 0.12, yMin: 0.2, xMax: 0.32, yMax: 0.6 },
        atMs: 2_300,
      }),
    ).toBe(false);

    clock += 500;
    expect(
      cameras.noteIdentityHint(
        "call-1",
        {
          faceCount: 2,
          ownerFaceIndex: 0,
          ownerBox: { xMin: 0.7, yMin: 0.2, xMax: 0.9, yMax: 0.6 },
          atMs: 2_800,
        },
        { cameraId: "cam-11111111", connectionEpoch: 1 },
      ),
    ).toBe(true);
    expect(notes.filter((n) => n.kind === "identity")).toHaveLength(2);

    clock += 500;
    expect(
      cameras.noteIdentityHint(
        "call-1",
        {
          faceCount: 2,
          ownerFaceIndex: 1,
          ownerBox: { xMin: 0.1, yMin: 0.2, xMax: 0.3, yMax: 0.6 },
          atMs: 3_300,
        },
        { cameraId: "cam-11111111", connectionEpoch: 1 },
      ),
    ).toBe(false);

    clock += 20_000;
    expect(cameras.isActiveCamera("call-1", "cam-11111111", 1)).toBe(true);
    expect(cameras.isActiveCamera("call-1", "cam-stale-99", 1)).toBe(false);
    expect(
      cameras.noteIdentityHint(
        "call-1",
        { faceCount: 2, atMs: 24_800 },
        { cameraId: "cam-stale-99", connectionEpoch: 1 },
      ),
    ).toBe(false);

    cameras.closeAll();
  });

  test("ask() and recallHistory() use temporal phrases + transcript anchors, prefer sharp/distinct frames, generate OCR crops, and honestly report history_expired", async () => {
    let clock = 0;
    const visionRequests: VisionRequest[] = [];
    const examiner: VisionClient = {
      model: "fake-examiner",
      async look(request) {
        visionRequests.push(request);
        return {
          ok: true,
          text: `SEEN ${request.frames[0]?.id ?? "f-000001"}\nThe serial number reads SN-9942-AX.`,
          model: "fake-examiner",
          latencyMs: 8,
          usage: { inputTokens: 120, cachedInputTokens: 0, outputTokens: 16, costUsd: null },
        };
      },
    };
    const planRequests: VisionRequest[] = [];
    const cameras = new CameraSessions({
      examiner,
      recallPlanner: fakePlanner(
        (request) => beforeTurn(0, request.context.includes("serial number")),
        planRequests,
      ),
      cropFrame: (frame, region) => ({
        ...frame,
        id: `${frame.id}-crop-${region.label}`,
        width: 320,
        height: 180,
      }),
      note: () => true,
      now: () => clock,
    });

    // t=120s..170s (before router discussion at 180s): 4 blurry duplicates + 1 sharp label frame + 1 distinct sharp frame
    const feedKey = (t: number, frameLuma: { width: number; height: number; data: Uint8Array }) => {
      clock = t;
      cameras.frame(upload(t, { luma: frameLuma }));
      clock = t + 600;
      cameras.frame(upload(t + 600, { luma: frameLuma }));
    };

    feedKey(125_000, blurryLuma(90));
    feedKey(132_000, blurryLuma(91));
    feedKey(139_000, blurryLuma(90));
    feedKey(146_000, sharpCheckeredLuma("tl")); // sharp label frame before router discussion!
    feedKey(165_000, sharpCheckeredLuma("br")); // second distinct sharp frame before router discussion!

    // Unrelated later frames during/after router discussion (t=200s..320s)
    feedKey(220_000, sharpCheckeredLuma("tr"));
    feedKey(320_000, sharpCheckeredLuma("bl"));
    clock = 321_000;
    cameras.frame(upload(321_000, { luma: sharpCheckeredLuma("bl") }));

    const transcriptAnchors = [
      { atMs: 180_000, text: "Let's debug the router firmware and WAN settings now." },
      { atMs: 280_000, text: "Next up is the Lisbon hotel reservation." },
    ];

    // 1) Transcript-anchored OCR question ("before the router discussion") -> picks pre-180s sharp frames + OCR crop!
    const answer = await cameras.ask(
      "call-1",
      "Read the serial number I showed before the router discussion",
      { transcriptAnchors },
    );
    expect(answer).toBe("The serial number reads SN-9942-AX.");
    expect(visionRequests).toHaveLength(1);
    const reqFrames = visionRequests[0]!.frames;
    expect(reqFrames.length).toBeGreaterThanOrEqual(2);
    // Every examined frame must be from <= 180_000 ms (before router discussion), NEVER the 220s/320s frames!
    expect(reqFrames.every((frame) => frame.atMs <= 180_000)).toBe(true);
    // Sharp frames selected and high-res OCR crop materialized!
    expect(reqFrames.some((frame) => frame.atMs >= 146_000 && frame.atMs <= 147_000)).toBe(true);
    expect(reqFrames.some((frame) => frame.id.includes("-crop-"))).toBe(true);
    expect(visionRequests[0]!.context).toContain("Fine-OCR mode");
    // The planner saw the conversation turns by number, with their age, to place the question.
    expect(planRequests[0]!.context).toContain(
      "0. 2:21 ago: Let's debug the router firmware and WAN settings now.",
    );

    // 2) Advance past 10-minute retention (t=900s) so pre-router frames expire -> ask() refuses honestly with ZERO examiner calls!
    feedKey(900_000, sharpCheckeredLuma("tr"));
    clock = 901_000;
    cameras.frame(upload(901_000, { luma: sharpCheckeredLuma("tr") }));

    const expiredRecall = await cameras.recallHistory("call-1", {
      plan: beforeTurn(0),
      transcriptAnchors,
    });
    expect(expiredRecall.historyStatus).toBe("expired");
    expect(expiredRecall.frames).toEqual([]);
    expect(expiredRecall.oldestRetainedAtMs).toBeGreaterThan(180_000);
    expect(expiredRecall.diagnostic).toContain("10-minute in-memory frame buffer");

    const expiredAnswer = await cameras.ask(
      "call-1",
      "What did I hold up before the router discussion?",
      { transcriptAnchors },
    );
    expect(expiredAnswer).toContain("10-minute in-memory camera buffer");
    // Crucial: examiner was NOT called with unrelated recent frames!
    expect(visionRequests).toHaveLength(1);

    cameras.closeAll();
  });

  test("general lookback samples sharp distinct frames across 10 minutes without dense recent frames starving earlier history", async () => {
    let clock = 0;
    const seenAtMs: number[] = [];
    const examiner: VisionClient = {
      model: "fake-examiner",
      async look(request) {
        seenAtMs.push(...request.frames.map((frame) => frame.atMs));
        return {
          ok: true,
          text: `SEEN ${request.frames.at(-1)?.id ?? "f-000001"}\nLooked across history.`,
          model: "fake-examiner",
          latencyMs: 5,
          usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 15, costUsd: null },
        };
      },
    };
    const cameras = new CameraSessions({
      examiner,
      recallPlanner: fakePlanner({ moment: { kind: "earlier" }, fineDetail: false }),
      note: () => true,
      now: () => clock,
    });

    for (let i = 0; i < 10; i += 1) {
      const t = i * 60_000;
      clock = t;
      cameras.frame(upload(t, { luma: patternedLuma(i) }));
      clock = t + 1_500;
      cameras.frame(upload(t + 1_500, { luma: patternedLuma(i) }));
    }
    expect(cameras.bufferStats("call-1")?.keyFrames).toBeGreaterThanOrEqual(8);
    // 40 dense near-duplicate frames in the final 10 seconds
    for (let i = 0; i <= 40; i += 1) {
      const t = 590_000 + i * 250;
      clock = t;
      cameras.frame(upload(t, { luma: patternedLuma(9) }));
    }

    const answer = await cameras.ask("call-1", "What did I hold up earlier?");
    expect(answer).toBe("Looked across history.");
    expect(seenAtMs).toHaveLength(8);
    expect(seenAtMs.at(-1)).toBe(600_000);
    for (let i = 1; i < seenAtMs.length; i += 1) {
      expect(seenAtMs[i]!).toBeGreaterThan(seenAtMs[i - 1]!);
    }
    expect(seenAtMs.filter((t) => t < 590_000).length).toBeGreaterThanOrEqual(6);
    cameras.closeAll();
  });

  test("LOST_AFTER_MS inactivity timeout closes frozen camera and bills outbound sender only up to last confirmed progress", async () => {
    let clock = 0;
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-lost",
      onVideoSeconds: (update) => usageUpdates.push(update),
      lostAfterMs: 30,
      now: () => clock,
    });

    cameras.frame(upload(0));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      stats: { bytesSent: 20_000, framesEncoded: 10, framesSent: 10 },
    });
    clock = 5_000;
    cameras.frame(upload(5_000));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      stats: { bytesSent: 120_000, framesEncoded: 60, framesSent: 60 },
    });
    // Camera window freezes; 10 s later the inactivity timeout fires.
    clock = 15_000;
    await Bun.sleep(60);

    expect(cameras.isOn("call-1")).toBe(false);
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);
    expect(cameras.videoActiveSeconds("call-1", "ps-lost")).toBe(5);
    expect(usageUpdates.at(-1)).toMatchObject({
      sessionId: "call-1",
      providerSessionId: "ps-lost",
      videoActiveSeconds: 5,
    });
  });

  test("lookTwice hedges a stalled request and returns the first successful reply", async () => {
    let calls = 0;
    const client = createFakeVision((_req) => {
      calls += 1;
      if (calls === 1) return new Promise<VisionReply>(() => {});
      return "Fast second reply";
    });
    const reply = await lookTwice(
      client,
      {
        purpose: "examine",
        instructions: "",
        context: "q",
        frames: [],
        maxOutputTokens: 20,
      },
      25,
    );
    expect(reply.ok).toBe(true);
    if (reply.ok) expect(reply.text).toBe("Fast second reply");
    expect(calls).toBe(2);
  });

  test("closeAll preserves cumulative per-leg videoActiveSeconds when camera is re-enabled on the same leg", () => {
    let clock = 1_000;
    const reports: CameraVideoUsageUpdate[] = [];
    const sessions = new CameraSessions({
      note: () => true,
      now: () => clock,
      providerSessionId: () => "ps-same-leg",
      onVideoSeconds: (report) => reports.push(report),
    });

    sessions.frame(upload(0, { cameraId: "cam-a" }));
    sessions.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-a",
      stats: { bytesSent: 10_000, framesEncoded: 5, framesSent: 5 },
    });
    clock = 13_000;
    sessions.frame(upload(12_000, { cameraId: "cam-a" }));
    sessions.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-a",
      stats: { bytesSent: 250_000, framesEncoded: 125, framesSent: 125 },
    });
    // Global camera disable mid-call
    sessions.closeAll();
    expect(reports.at(-1)).toMatchObject({
      sessionId: "call-1",
      providerSessionId: "ps-same-leg",
      videoActiveSeconds: 12,
    });

    // Camera re-enabled during the same provider leg continues accumulating monotonically past 12 s
    clock = 20_000;
    sessions.frame(upload(0, { cameraId: "cam-b" }));
    sessions.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-b",
      stats: { bytesSent: 15_000, framesEncoded: 6, framesSent: 6 },
    });
    clock = 26_000;
    sessions.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-b",
      stats: { bytesSent: 140_000, framesEncoded: 66, framesSent: 66 },
    });
    sessions.stop("call-1", "cam-b");
    expect(reports.at(-1)).toMatchObject({
      sessionId: "call-1",
      providerSessionId: "ps-same-leg",
      videoActiveSeconds: 18,
    });
  });

  test("P0 #1: read-only observers (getVideoSenderState, inspectLiveVideo, videoActiveSeconds) never mutate state or bill phantom stalled seconds", () => {
    let clock = 0;
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-observe",
      onVideoSeconds: (update) => usageUpdates.push(update),
      outboundStaleMs: 15_000,
      now: () => clock,
    });

    // t=0: first positive report (10_000 bytes sent)
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 10_000, framesEncoded: 5, framesSent: 5, reportedAtMs: 1_000 },
    });

    // t=14_000: poll read-only observers repeatedly while within outboundStaleMs
    clock = 14_000;
    const polledState = cameras.getVideoSenderState("call-1");
    const polledDiag = cameras.inspectLiveVideo("call-1");
    const polledSeconds = cameras.videoActiveSeconds("call-1", "ps-observe");
    expect(polledState?.outboundProgressing).toBe(true);
    expect(polledDiag.diagnosis).toBe("transmitted_unverified_perception");
    expect(polledSeconds).toBe(14); // live preview only — MUST NOT mutate committed state!
    expect(usageUpdates).toHaveLength(0);

    // t=14_500: flat stats report arrives (still 10_000 bytes -> sender was stalled since t=0!)
    clock = 14_500;
    const flatState = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 10_000, framesEncoded: 5, framesSent: 5, reportedAtMs: 15_500 },
    });
    expect(flatState.estimatedVideoActiveSeconds).toBe(0);
    expect(cameras.videoActiveSeconds("call-1", "ps-observe")).toBe(0);
    expect(cameras.inspectLiveVideo("call-1").estimatedVideoActiveSeconds).toBe(0);

    // Even after stopping the sender, billed seconds MUST remain 0!
    cameras.stopVideoSender("call-1");
    expect(cameras.videoActiveSeconds("call-1", "ps-observe")).toBe(0);
    expect(usageUpdates).toHaveLength(0);
  });

  test("P1 #2: resets RTP counters on cameraId change, zero-counter broken sender, and strict counter drop on newer reportedAtMs", () => {
    let clock = 0;
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-reset",
      outboundStaleMs: 15_000,
      now: () => clock,
    });

    // Start front camera cam-front
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-front",
      stats: { bytesSent: 50_000, framesEncoded: 20, framesSent: 20, reportedAtMs: 100 },
    });
    clock = 5_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-front",
      stats: { bytesSent: 250_000, framesEncoded: 100, framesSent: 100, reportedAtMs: 5_100 },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(5);
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    // (a) Flip to rear camera cam-back: fresh smaller positive counters are accepted immediately!
    clock = 7_000;
    const flipped = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 12_000, framesEncoded: 4, framesSent: 4, reportedAtMs: 7_100 },
    });
    expect(flipped.cameraId).toBe("cam-back");
    expect(flipped.bytesSent).toBe(12_000);
    expect(flipped.framesSent).toBe(4);
    expect(flipped.outboundProgressing).toBe(true);
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(7);

    clock = 10_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 112_000, framesEncoded: 44, framesSent: 44, reportedAtMs: 10_100 },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(10);

    // (b) Broken sender reports bytesSent=0, framesSent=0 on a newer report -> flips isVideoTransmitting false immediately!
    clock = 11_000;
    const broken = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 0, framesEncoded: 0, framesSent: 0, reportedAtMs: 11_100 },
    });
    expect(broken.bytesSent).toBe(0);
    expect(broken.framesSent).toBe(0);
    expect(broken.lastProgressAtMs).toBeUndefined();
    expect(broken.outboundProgressing).toBe(false);
    expect(cameras.isVideoTransmitting("call-1")).toBe(false);
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(10);

    // (c) Sender recovers, then counters strictly drop on a newer reportedAtMs (replaceTrack / ICE restart)
    clock = 15_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 300_000, framesEncoded: 120, framesSent: 120, reportedAtMs: 15_100 },
    });
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    clock = 18_000;
    const replaced = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 18_000, framesEncoded: 6, framesSent: 6, reportedAtMs: 18_100 },
    });
    expect(replaced.bytesSent).toBe(18_000);
    expect(replaced.framesSent).toBe(6);
    expect(replaced.outboundProgressing).toBe(true);
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(13);

    clock = 21_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-back",
      stats: { bytesSent: 90_000, framesEncoded: 36, framesSent: 36, reportedAtMs: 21_100 },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-reset")).toBe(16);
  });

  test("P1 #3: prevents late retired-provider stats rollback, PENDING_LEG_KEY swap counter leak, and swapProviderLeg double-snapshot clobber", () => {
    // (1) Late stats from retired ps-1 after swap to ps-2 must NOT roll back active leg
    {
      let clock = 0;
      const cameras = new CameraSessions({
        note: () => true,
        now: () => clock,
      });

      cameras.recordLiveVideoStats({
        sessionId: "call-retire",
        providerSessionId: "ps-1",
        activeSource: "camera",
        cameraId: "cam-1",
        stats: { bytesSent: 40_000, framesEncoded: 15, framesSent: 15, reportedAtMs: 100 },
      });
      clock = 5_000;
      cameras.recordLiveVideoStats({
        sessionId: "call-retire",
        providerSessionId: "ps-1",
        activeSource: "camera",
        cameraId: "cam-1",
        stats: { bytesSent: 140_000, framesEncoded: 65, framesSent: 65, reportedAtMs: 5_100 },
      });

      cameras.swapProviderLeg("call-retire", "ps-2", { reason: "enter-analysis" });
      expect(cameras.getVideoSenderState("call-retire")?.providerSessionId).toBe("ps-2");

      // Late packet from retired ps-1 arrives after swap!
      clock = 6_000;
      const lateResult = cameras.recordLiveVideoStats({
        sessionId: "call-retire",
        providerSessionId: "ps-1",
        activeSource: "camera",
        cameraId: "cam-1",
        stats: { bytesSent: 160_000, framesEncoded: 75, framesSent: 75, reportedAtMs: 6_100 },
      });
      expect(lateResult.providerSessionId).toBe("ps-2");
      expect(cameras.getVideoSenderState("call-retire")?.providerSessionId).toBe("ps-2");
      expect(cameras.videoActiveSeconds("call-retire", "ps-1")).toBe(5);
      expect(cameras.videoActiveSeconds("call-retire", "ps-2")).toBe(0);
    }

    // (2) completeAnalysisSwap while activeKey === PENDING_LEG_KEY must start ps-2 with fresh counters
    {
      let clock = 0;
      const cameras = new CameraSessions({
        note: () => true,
        now: () => clock,
      });

      // Stats arrive before any providerSessionId is bound (stored under PENDING_LEG_KEY)
      cameras.recordLiveVideoStats({
        sessionId: "call-pending",
        activeSource: "camera",
        cameraId: "cam-1",
        stats: { bytesSent: 20_000, framesEncoded: 10, framesSent: 10, reportedAtMs: 100 },
      });
      clock = 4_000;
      cameras.recordLiveVideoStats({
        sessionId: "call-pending",
        activeSource: "camera",
        cameraId: "cam-1",
        stats: { bytesSent: 90_000, framesEncoded: 45, framesSent: 45, reportedAtMs: 4_100 },
      });

      const postSwap = cameras.completeAnalysisSwap("call-pending", "ps-2");
      expect(postSwap?.providerSessionId).toBe("ps-2");
      expect(postSwap?.bytesSent).toBe(0);
      expect(postSwap?.framesSent).toBe(0);
      expect(postSwap?.lastProgressAtMs).toBeUndefined();
      expect(postSwap?.outboundProgressing).toBe(false);
      expect(cameras.videoActiveSeconds("call-pending", "ps-2")).toBe(0);
      // Pre-swap pending seconds remain preserved in session total without leaking onto ps-2
      expect(cameras.videoActiveSeconds("call-pending")).toBe(4);
    }

    // (3) swapProviderLeg called after beginAnalysisSwap preserves captured outboundRtpProgressing & reason
    {
      let clock = 0;
      const cameras = new CameraSessions({
        note: () => true,
        now: () => clock,
      });

      cameras.recordLiveVideoStats({
        sessionId: "call-double",
        providerSessionId: "ps-1",
        activeSource: "screen",
        stats: { bytesSent: 80_000, framesEncoded: 20, framesSent: 20, reportedAtMs: 100 },
      });
      const initialSnap = cameras.beginAnalysisSwap("call-double", {
        reason: "enter-analysis",
        watchInstructions: "Check compiler errors",
      });
      expect(initialSnap.outboundRtpProgressing).toBe(true);
      expect(initialSnap.reason).toBe("enter-analysis");

      clock = 2_000;
      const swapped = cameras.swapProviderLeg("call-double", "ps-2");
      expect(swapped?.preSwapSnapshot).toEqual(initialSnap);
      expect(swapped?.preSwapSnapshot?.outboundRtpProgressing).toBe(true);
      expect(swapped?.preSwapSnapshot?.reason).toBe("enter-analysis");
    }
  });

  test("an unreadable plan leaves recall unnarrowed and says so; a caller's plan skips the planner", async () => {
    let clock = 0;
    const examined: VisionRequest[] = [];
    const planned: VisionRequest[] = [];
    const logs: string[] = [];
    const usage: string[] = [];
    let plannerText = "I think they mean a while ago.";
    const cameras = new CameraSessions({
      examiner: createFakeVision((request) => {
        examined.push(request);
        return "SEEN f\nA red pen.";
      }),
      recallPlanner: {
        model: "fake-planner",
        async look(request) {
          planned.push(request);
          request.onUsage?.({ createdAt: "2026-12-21T00:00:00Z", requestId: "plan-1" });
          return {
            ok: true,
            text: plannerText,
            model: "fake-planner",
            latencyMs: 1,
            usage: { inputTokens: 40, cachedInputTokens: 0, outputTokens: 12, costUsd: null },
          };
        },
      },
      onExaminerUsage: (receipt) => usage.push(receipt.model),
      log: (message) => logs.push(message),
      note: () => true,
      now: () => clock,
    });
    for (let i = 0; i < 6; i += 1) {
      for (const t of [i * 60_000, i * 60_000 + 1_500]) {
        clock = t;
        cameras.frame(upload(t, { luma: patternedLuma(i) }));
      }
    }

    // The planner's reply is not a plan: no wording is guessed at, the examiner sees the kept
    // history with scene times and is told the frames were not narrowed.
    expect(await cameras.ask("call-1", "What pen did I show a few minutes ago?")).toBe(
      "A red pen.",
    );
    expect(planned).toHaveLength(1);
    expect(usage).toContain("fake-planner");
    expect(logs.some((line) => line.includes("recall not planned"))).toBe(true);
    expect(examined[0]!.context).toContain("not narrowed to a moment the question names");
    expect(examined[0]!.frames.some((frame) => frame.atMs <= 120_000)).toBe(true);

    // A structured plan with three minutes ago narrows the window around 2:00.
    plannerText =
      '```json\n{"moment":{"kind":"seconds_ago","seconds":180},"fineDetail":false}\n```';
    await cameras.ask("call-1", "What pen did I show three minutes ago?");
    expect(planned).toHaveLength(2);
    expect(examined[1]!.context).not.toContain("not narrowed");
    expect(examined[1]!.frames.length).toBeGreaterThan(0);
    expect(
      examined[1]!.frames.every((frame) => frame.atMs >= 90_000 && frame.atMs <= 150_000),
    ).toBe(true);

    // A plan the caller already holds (for example from a tool call) is used as given.
    await cameras.ask("call-1", "Whatever was said", {
      plan: { moment: { kind: "just_now" }, fineDetail: true, region: "top-left" },
    });
    expect(planned).toHaveLength(2);
    expect(examined[2]!.frames.every((frame) => frame.atMs >= 286_500)).toBe(true);
    expect(examined[2]!.context).toContain("Fine-OCR mode");

    // A conversation moment naming a turn that was never supplied is reported, not guessed.
    const unknownTurn = await cameras.recallHistory("call-1", { plan: beforeTurn(4) });
    expect(unknownTurn.temporalAnchor.matched).toBe(false);
    expect(unknownTurn.temporalAnchor.diagnostic).toContain("names no turn");
    cameras.closeAll();
  });

  test("P1 #4: uses per-frame historical highDetailCropRect, writes honest Fine-OCR prompt text, and survives cropFrame exceptions", async () => {
    let clock = 0;
    const visionRequests: VisionRequest[] = [];
    const examiner: VisionClient = {
      model: "fake-examiner",
      async look(request) {
        visionRequests.push(request);
        return {
          ok: true,
          text: `SEEN ${request.frames[0]?.id ?? "f-000001"}\nLabel reads A123.`,
          model: "fake-examiner",
          latencyMs: 5,
          usage: { inputTokens: 80, cachedInputTokens: 0, outputTokens: 10, costUsd: null },
        };
      },
    };

    const cameras = new CameraSessions({
      examiner,
      recallPlanner: fakePlanner(beforeTurn(0, true)),
      note: () => true,
      now: () => clock,
    });

    const feedKey = (t: number, frameLuma: { width: number; height: number; data: Uint8Array }) => {
      clock = t;
      cameras.frame(upload(t, { luma: frameLuma }));
      clock = t + 600;
      cameras.frame(upload(t + 600, { luma: frameLuma }));
    };

    // Historical frame (before router discussion at 180s) has sharp text detail in TOP-LEFT
    feedKey(150_000, sharpCheckeredLuma("tl", 18, 18));
    // Current/latest frame at 320s has sharp detail in BOTTOM-RIGHT (different region!)
    feedKey(320_000, sharpCheckeredLuma("br", 18, 18));
    clock = 321_000;
    cameras.frame(upload(321_000, { luma: sharpCheckeredLuma("br", 18, 18) }));

    const anchors = [{ atMs: 180_000, text: "Let's check the router settings now." }];

    // 1) Without cropFrame: prompt MUST honestly say no cropped detail tiles materialized
    await cameras.ask("call-1", "Read the serial number before the router discussion", {
      transcriptAnchors: anchors,
    });
    expect(visionRequests).toHaveLength(1);
    expect(visionRequests[0]!.context).toContain(
      "full-resolution sharp frames prioritized (no cropped detail tiles materialized)",
    );
    expect(visionRequests[0]!.context).not.toContain("cropped focus regions included");

    // 2) With cropFrame: historical frame uses ITS OWN top-left highDetailCropRect (NOT latestLuma bottom-right!)
    // and prompt honestly says "cropped focus regions included"
    const seenRegions: Array<{ frameAtMs: number; x: number; y: number; label: string }> = [];
    await cameras.ask("call-1", "Read the serial number before the router discussion", {
      transcriptAnchors: anchors,
      cropFrame: (frame, region) => {
        seenRegions.push({ frameAtMs: frame.atMs, x: region.x, y: region.y, label: region.label });
        return { ...frame, id: `${frame.id}-crop-${region.label}`, width: 320, height: 180 };
      },
    });
    expect(visionRequests).toHaveLength(2);
    expect(seenRegions[0]).toMatchObject({ label: "high-detail" });
    expect(seenRegions[0]!.frameAtMs).toBeLessThanOrEqual(180_000);
    expect(seenRegions[0]!.x).toBeLessThanOrEqual(0.1);
    expect(seenRegions[0]!.y).toBeLessThanOrEqual(0.1);
    expect(visionRequests[1]!.context).toContain("cropped focus regions included");

    // 3) With throwing cropFrame: ask() does NOT abort; falls back to full sharp frames with honest prompt!
    const fallbackAnswer = await cameras.ask(
      "call-1",
      "Read the serial number before the router discussion",
      {
        transcriptAnchors: anchors,
        cropFrame: () => {
          throw new Error("boom crop");
        },
      },
    );
    expect(fallbackAnswer).toBe("Label reads A123.");
    expect(visionRequests).toHaveLength(3);
    expect(visionRequests[2]!.frames.some((f) => f.id.includes("-crop-"))).toBe(false);
    expect(visionRequests[2]!.context).toContain(
      "full-resolution sharp frames prioritized (no cropped detail tiles materialized)",
    );
    cameras.closeAll();
  });

  test("P1 #5: normalizes both Date.now() wall anchors and monotonic performance.now() anchors after long camera uptime", async () => {
    // Process started 10s ago; camera runs for 300s (camera uptime 300s >> process uptime 10s at start!)
    let monoClock = 10_000;
    const baseWallMs = 1_770_000_000_000;
    let wallClock = baseWallMs;

    const cameras = new CameraSessions({
      note: () => true,
      now: () => monoClock,
      wallNow: () => wallClock,
    });

    const advanceToScene = (
      sceneMs: number,
      frameLuma: { width: number; height: number; data: Uint8Array },
    ) => {
      monoClock = 10_000 + sceneMs;
      wallClock = baseWallMs + sceneMs;
      cameras.frame(upload(sceneMs, { luma: frameLuma }));
    };

    advanceToScene(0, sharpCheckeredLuma("tl"));
    advanceToScene(100_000, sharpCheckeredLuma("tr"));
    advanceToScene(101_000, sharpCheckeredLuma("tr"));
    advanceToScene(150_000, sharpCheckeredLuma("bl"));
    advanceToScene(151_000, sharpCheckeredLuma("bl"));
    advanceToScene(300_000, sharpCheckeredLuma("br"));

    // 1) Unix wall-clock anchors (Date.now() >= 1e12) in default "auto" mode -> resolves to scene 180_000!
    const wallRecall = await cameras.recallHistory("call-1", {
      plan: beforeTurn(0),
      transcriptAnchors: [
        { atMs: baseWallMs + 180_000, text: "Let's check the router firmware settings." },
      ],
    });
    expect(wallRecall.temporalAnchor.kind).toBe("transcript_before");
    expect(wallRecall.temporalAnchor.anchorAtMs).toBe(180_000);
    expect(wallRecall.frames.every((f) => f.atMs <= 180_000)).toBe(true);
    expect(wallRecall.frames.some((f) => f.atMs >= 150_000 && f.atMs <= 151_000)).toBe(true);

    // 2) Monotonic performance.now() anchors with anchorTimebase: "wall" (and "monotonic") -> resolves to scene 180_000!
    const monoExplicit = await cameras.recallHistory("call-1", {
      plan: beforeTurn(0),
      anchorTimebase: "wall",
      transcriptAnchors: [
        { atMs: 10_000 + 180_000, text: "Let's check the router firmware settings." },
      ],
    });
    expect(monoExplicit.temporalAnchor.kind).toBe("transcript_before");
    expect(monoExplicit.temporalAnchor.anchorAtMs).toBe(180_000);

    // 3) Monotonic performance.now() batch in "auto" mode when recent anchor lies past sceneNow in [startedAt, now]
    const monoAuto = await cameras.recallHistory("call-1", {
      plan: beforeTurn(0),
      transcriptAnchors: [
        { atMs: 10_000 + 180_000, text: "Let's check the router firmware settings." },
        { atMs: 10_000 + 298_000, text: "And we wrapped up the meeting." },
      ],
    });
    expect(monoAuto.temporalAnchor.kind).toBe("transcript_before");
    expect(monoAuto.temporalAnchor.anchorAtMs).toBe(180_000);

    cameras.closeAll();
  });

  test("P1 #6: inspectLiveVideo rejects restarted-camera pre-swap collision and diagnoses post-swap broken leg as never_transmitted", () => {
    let clock = 0;
    const cameras = new CameraSessions({
      note: () => true,
      now: () => clock,
    });

    // Pre-swap frames on cam-1 up to scene t=5_000 with active RTP
    cameras.frame(upload(0, { cameraId: "cam-1", luma: sharpCheckeredLuma("tl") }));
    clock = 5_000;
    cameras.frame(upload(5_000, { cameraId: "cam-1", luma: sharpCheckeredLuma("tr") }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-pre",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 120_000, framesEncoded: 40, framesSent: 40, reportedAtMs: 5_000 },
    });

    // Swap to ps-post; post-swap WebRTC sender fails (0 bytesSent, 0 framesSent)
    cameras.swapProviderLeg("call-1", "ps-post", { reason: "enter-analysis" });

    // (1) Same camera still running at post-swap moment t=30_000 while ps-post failed -> never_transmitted!
    clock = 30_000;
    cameras.frame(upload(30_000, { cameraId: "cam-1", luma: sharpCheckeredLuma("bl") }));
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-post",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 0, framesEncoded: 0, framesSent: 0, reportedAtMs: 30_000 },
    });

    const postSwapTarget = cameras.inspectLiveVideo("call-1", { targetAtMs: 30_000 });
    expect(postSwapTarget.diagnosis).toBe("never_transmitted");

    const postSwapJustNow = cameras.inspectLiveVideo("call-1", {
      moment: { kind: "just_now" },
    });
    expect(postSwapJustNow.diagnosis).toBe("never_transmitted");

    // Pre-swap target still diagnoses shown_before_swap while cam-1 is still active
    expect(cameras.inspectLiveVideo("call-1", { targetAtMs: 5_000 }).diagnosis).toBe(
      "shown_before_swap",
    );

    // (2) Restart camera to cam-2 (fresh buffer starts at atMs=0!) -> NEVER falsely claims preSwapFramesAvailable=true!
    clock = 35_000;
    cameras.stop("call-1", "cam-1");
    cameras.frame(upload(0, { cameraId: "cam-2", luma: sharpCheckeredLuma("br") }));
    cameras.frame(upload(1_000, { cameraId: "cam-2", luma: sharpCheckeredLuma("tl") }));

    const restartedDiag = cameras.inspectLiveVideo("call-1");
    expect(restartedDiag.preSwapFramesAvailable).toBe(false);
    expect(restartedDiag.diagnosis).toBe("never_transmitted");

    cameras.closeSession("call-1");
  });

  test("P2 #9: guards non-finite RTP stats inputs and returns client lastReportedAtMs for outboundWebRtc.reportedAtMs", () => {
    let clock = 5_000;
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-hygiene",
      now: () => clock,
    });

    const valid = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      observedAtMs: Number.NaN, // must fall back to this.#now() (5_000)
      stats: {
        bytesSent: 40_000,
        framesEncoded: 20,
        framesSent: 20,
        fps: Number.POSITIVE_INFINITY, // ignored cleanly -> undefined
        reportedAtMs: 1_770_000_005_123,
      },
    });
    expect(valid.lastStatsAtMs).toBe(5_000);
    expect(valid.lastReportedAtMs).toBe(1_770_000_005_123);
    expect(valid.fps).toBeUndefined();

    // Non-finite bytesSent / framesSent MUST be ignored and MUST NOT wedge counters at Infinity/NaN!
    clock = 8_000;
    const rejectedInf = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: {
        bytesSent: Number.POSITIVE_INFINITY,
        framesEncoded: 30,
        framesSent: 30,
        reportedAtMs: 1_770_000_008_000,
      },
    });
    expect(rejectedInf.bytesSent).toBe(40_000);
    expect(rejectedInf.framesSent).toBe(20);

    const rejectedNaN = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: {
        bytesSent: Number.NaN,
        framesEncoded: Number.NaN,
        framesSent: Number.NaN,
        reportedAtMs: 1_770_000_008_500,
      },
    });
    expect(rejectedNaN.bytesSent).toBe(40_000);
    expect(rejectedNaN.outboundProgressing).toBe(true);

    // Subsequent valid report advances normally!
    clock = 10_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      activeSource: "camera",
      cameraId: "cam-1",
      stats: {
        bytesSent: 90_000,
        framesEncoded: 50,
        framesSent: 50,
        fps: 15,
        reportedAtMs: 1_770_000_010_999,
      },
    });

    const diag = cameras.inspectLiveVideo("call-1");
    // outboundWebRtc.reportedAtMs MUST be client stats clock (lastReportedAtMs), NOT server clock (10_000)!
    expect(diag.outboundWebRtc?.reportedAtMs).toBe(1_770_000_010_999);
    expect(diag.outboundWebRtc?.bytesSent).toBe(90_000);
    expect(cameras.videoActiveSeconds("call-1", "ps-hygiene")).toBe(5);
  });

  test("Bugbot catches: late stats cannot undo source switch, single-counter/no-timestamp reset recovers, invalid newer-epoch stats do not reset counters, and stale swap snapshot is not reused", () => {
    let clock = 0;
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-1",
      now: () => clock,
    });

    // 1) Late camera report arriving AFTER a switch to screen MUST be ignored (cannot revert source).
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 50_000, framesEncoded: 20, framesSent: 20, reportedAtMs: 1_000 },
    });
    clock = 3_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: { bytesSent: 80_000, framesEncoded: 30, framesSent: 30, reportedAtMs: 4_000 },
    });
    clock = 4_000;
    const afterLateCam = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      cameraId: "cam-1",
      stats: { bytesSent: 60_000, framesEncoded: 25, framesSent: 25, reportedAtMs: 2_000 },
    });
    expect(afterLateCam.source).toBe("screen");
    expect(afterLateCam.bytesSent).toBe(80_000);
    expect(afterLateCam.lastReportedAtMs).toBe(4_000);

    // 2) Malformed packet from a NEWER connectionEpoch MUST NOT wipe RTP counters or advance epoch.
    clock = 5_000;
    const afterBadEpoch = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 2,
      activeSource: "screen",
      stats: { bytesSent: Number.NaN, framesEncoded: 10, framesSent: 10, reportedAtMs: 5_000 },
    });
    expect(afterBadEpoch.bytesSent).toBe(80_000);
    expect(afterBadEpoch.connectionEpoch).toBe(1);
    expect(afterBadEpoch.outboundProgressing).toBe(true);

    // 3) Same-source sender restart when ONLY one counter drops (or reportedAtMs omitted) still resets cleanly.
    clock = 7_000;
    const singleDrop = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: { bytesSent: 100_000, framesEncoded: 3, framesSent: 3, reportedAtMs: 7_000 },
    });
    expect(singleDrop.framesSent).toBe(3);
    expect(singleDrop.outboundProgressing).toBe(true);

    clock = 9_000;
    const noTsReset = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: { bytesSent: 15_000, framesEncoded: 2, framesSent: 2 },
    });
    expect(noTsReset.bytesSent).toBe(15_000);
    expect(noTsReset.outboundProgressing).toBe(true);

    // 4) completeAnalysisSwap() without a fresh beginAnalysisSwap() MUST NOT reuse a stale snapshot from an earlier swap.
    cameras.beginAnalysisSwap("call-1", { reason: "first-swap" });
    const leg2 = cameras.completeAnalysisSwap("call-1", "ps-2");
    expect(leg2?.source).toBe("screen");
    expect(leg2?.preSwapSnapshot?.source).toBe("screen");

    // Switch back to camera on leg 2, then complete a second swap directly without beginAnalysisSwap().
    clock = 12_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      connectionEpoch: 1,
      activeSource: "camera",
      cameraId: "cam-2",
      stats: { bytesSent: 30_000, framesEncoded: 10, framesSent: 10, reportedAtMs: 12_000 },
    });
    clock = 14_000;
    const leg3 = cameras.completeAnalysisSwap("call-1", "ps-3");
    expect(leg3?.source).toBe("camera");
    expect(leg3?.cameraId).toBe("cam-2");
    expect(leg3?.preSwapSnapshot).toBeUndefined();
  });

  test("Bugbot catches: lagging scene clock does not misclassify scene anchors as monotonic, and expired history flag does not stick on recent asks", async () => {
    // 1) Lagging scene clock: camera.startedAt=10_000, sceneNow lags slightly behind a valid scene
    //    anchor at 25_000 (sceneNow=23_000, now=33_000). Auto mode MUST keep 25_000 as scene time,
    //    NOT shift it by -10_000 to 15_000!
    let monoClock = 10_000;
    const cameras = new CameraSessions({
      note: () => true,
      now: () => monoClock,
    });
    cameras.frame(upload(0, { luma: sharpCheckeredLuma("tl") }));
    monoClock = 33_000;
    cameras.frame(upload(23_000, { luma: sharpCheckeredLuma("br") }));

    const sceneRecall = await cameras.recallHistory("call-1", {
      plan: beforeTurn(0),
      transcriptAnchors: [{ atMs: 25_000, text: "router config" }],
    });
    expect(sceneRecall.temporalAnchor.anchorAtMs).toBe(25_000);

    // 2) Expired keyframe past 10m retention does NOT mark recent asks as partial/expired.
    const seenContexts: string[] = [];
    let clock2 = 0;
    const cameras2 = new CameraSessions({
      note: () => true,
      now: () => clock2,
      examiner: createFakeVision((req) => {
        seenContexts.push(req.context);
        return "SEEN: f\nBlue mug.";
      }),
      recallPlanner: fakePlanner(UNSPECIFIED_RECALL_PLAN),
    });
    cameras2.frame(upload(0, { luma: sharpCheckeredLuma("tl") }));
    clock2 = 700_000;
    cameras2.frame(upload(700_000, { luma: sharpCheckeredLuma("br") }));
    // First keyframe expired past 600s retention, so hasExpiredKeyWindow is true.
    const recentReply = await cameras2.ask("call-1", "What am I holding right now?");
    expect(recentReply).toBe("Blue mug.");
    expect(seenContexts[0]).not.toContain("History note:");
    expect(seenContexts[0]).not.toContain("anything earlier has been forgotten");
    cameras.closeAll();
    cameras2.closeAll();
  });

  test("same-epoch swapGeneration fencing drops delayed old-leg stats during and after Analysis swap with zero double-bill or counter corruption", () => {
    let clock = 0;
    let activeProvider = "ps-1";
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      now: () => clock,
      providerSessionId: () => activeProvider,
      videoMeterFlushMs: 5_000,
      onVideoSeconds: (update) => usageUpdates.push(update),
    });

    // Leg 1 (ps-1, connectionEpoch 1, swapGeneration 0): 10s of active screen-only video (camera OFF).
    expect(cameras.isOn("call-1")).toBe(false);
    clock = 0;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 50_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 0,
      },
    });
    expect(cameras.isOn("call-1")).toBe(false);
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    clock = 10_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 300_000,
        framesEncoded: 100,
        framesSent: 100,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 10_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBeCloseTo(10, 3);

    // Begin Analysis swap on same connectionEpoch (1) targeting swapGeneration 1.
    clock = 12_000;
    cameras.beginAnalysisSwap("call-1", { reason: "analysis-enter", swapGeneration: 1 });
    expect(cameras.isAnalysisSwapInProgress("call-1")).toBe(true);

    // Delayed pre-swap sample (swapGeneration 0) arriving while swapInProgress MUST be dropped.
    clock = 13_000;
    const droppedDuringSwap = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "camera",
      stats: {
        bytesSent: 350_000,
        framesEncoded: 120,
        framesSent: 120,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 13_000,
      },
    });
    expect(droppedDuringSwap.source).toBe("screen");
    expect(droppedDuringSwap.bytesSent).toBe(300_000);
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBeCloseTo(12, 3);

    // Complete swap onto ps-2 at swapGeneration 1.
    clock = 14_000;
    activeProvider = "ps-2";
    const postSwap = cameras.completeAnalysisSwap("call-1", "ps-2", { swapGeneration: 1 });
    expect(postSwap?.swapGeneration).toBe(1);
    expect(postSwap?.source).toBe("screen");
    expect(postSwap?.bytesSent).toBe(0);

    // Fresh lower post-swap counters arrive on ps-2 (swapGeneration 1).
    clock = 15_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      connectionEpoch: 1,
      swapGeneration: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 20_000,
        framesEncoded: 5,
        framesSent: 5,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 15_000,
      },
    });
    clock = 20_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-2",
      connectionEpoch: 1,
      swapGeneration: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 120_000,
        framesEncoded: 55,
        framesSent: 55,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 20_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-2")).toBeCloseTo(5, 3);

    // Delayed old-leg packet (swapGeneration 0, high counters, camera source, even with newer timestamp
    // and no providerSessionId override!) arrives AFTER same-epoch swap -> MUST be dropped cleanly!
    clock = 22_000;
    const afterDelayedOld = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "camera",
      stats: {
        bytesSent: 999_999,
        framesEncoded: 500,
        framesSent: 500,
        fps: 15,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 22_000,
      },
    });
    expect(afterDelayedOld.source).toBe("screen");
    expect(afterDelayedOld.bytesSent).toBe(120_000);
    expect(afterDelayedOld.framesSent).toBe(55);
    expect(afterDelayedOld.swapGeneration).toBe(1);
    // Zero double-billing on ps-1 or ps-2.
    expect(cameras.videoActiveSeconds("call-1", "ps-1")).toBeCloseTo(12, 3);
    expect(cameras.videoActiveSeconds("call-1", "ps-2")).toBeCloseTo(7, 3);

    // Client-ahead swapGeneration advance (1 -> 2) on same epoch resets counters cleanly with zero double-bill.
    clock = 25_000;
    const clientAhead = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      swapGeneration: 2,
      activeSource: "camera",
      stats: {
        bytesSent: 15_000,
        framesEncoded: 4,
        framesSent: 4,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 25_000,
      },
    });
    expect(clientAhead.swapGeneration).toBe(2);
    expect(clientAhead.source).toBe("camera");
    expect(clientAhead.bytesSent).toBe(15_000);

    // Reconnect on a newer connectionEpoch (2) resets swapGeneration back to 0 cleanly.
    clock = 28_000;
    const reconnected = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 2,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 8_000,
        framesEncoded: 2,
        framesSent: 2,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 28_000,
      },
    });
    expect(reconnected.connectionEpoch).toBe(2);
    expect(reconnected.swapGeneration).toBe(0);
    expect(reconnected.source).toBe("screen");
    expect(reconnected.bytesSent).toBe(8_000);
    expect(usageUpdates.some((u) => u.providerSessionId === "ps-1")).toBe(true);
    expect(usageUpdates.some((u) => u.providerSessionId === "ps-2")).toBe(true);

    cameras.closeSession("call-1");
  });

  test("Neon review regressions (P0 #1, P0 #2, P1 #5, P2 #6): gateway-authorized rollback, activateProviderLeg swapGeneration reset, activeSource+null stats preservation, and untagged mid-swap fence", async () => {
    let clock = 1_000;
    const usageUpdates: Array<{ providerSessionId: string; videoActiveSeconds: number }> = [];
    const stoppedEvents: Array<{ sessionId: string; previousSource: string }> = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => "ps-1",
      now: () => clock,
      videoMeterFlushMs: 1_000,
      onVideoSeconds: (update) => {
        usageUpdates.push({
          providerSessionId: update.providerSessionId,
          videoActiveSeconds: update.videoActiveSeconds,
        });
      },
      onVideoSenderStopped: (event) => {
        stoppedEvents.push(event);
      },
    });

    cameras.activateProviderLeg("call-1", "ps-1");
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 20_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 1_000,
      },
    });
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    clock = 4_000;
    cameras.beginAnalysisSwap("call-1", { reason: "analysis-enter", swapGeneration: 1 });
    // A slow failed offer can still be parked beyond the former camera deadline.
    jest.advanceTimersByTime(21_000);
    expect(cameras.isAnalysisSwapInProgress("call-1")).toBe(true);
    expect(cameras.getVideoSenderState("call-1")?.paused).toBe(true);

    // 2) P2 #6: While swapInProgress === true, an untagged stats packet (swapGeneration: undefined)
    // MUST be dropped without mutating leg.source or counters.
    clock = 5_000;
    const droppedUntagged = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      connectionEpoch: 1,
      activeSource: "camera",
      cameraId: "cam-untagged",
      stats: {
        bytesSent: 999_000,
        framesEncoded: 400,
        framesSent: 400,
        fps: 15,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 5_000,
      },
    });
    expect(droppedUntagged.source).toBe("screen");
    expect(droppedUntagged.bytesSent).toBe(20_000);

    expect(cameras.cancelAnalysisSwap("call-1", 0)).toBeFalse();
    expect(cameras.getVideoSenderState("call-1")?.paused).toBeTrue();
    expect(cameras.cancelAnalysisSwap("call-1", 1)).toBeTrue();
    expect(cameras.isAnalysisSwapInProgress("call-1")).toBe(false);
    expect(cameras.getVideoSenderState("call-1")?.paused).toBe(false);

    clock = 7_000;
    const resumedAfterCancel = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 45_000,
        framesEncoded: 22,
        framesSent: 22,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 7_000,
      },
    });
    expect(resumedAfterCancel.outboundProgressing).toBe(true);
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    // 3) P1 #5: activeSource !== "none" && stats === null preserves declared leg.source while keeping billing at zero;
    // activeSource === "none" clears leg.source to "none".
    clock = 9_000;
    const noStatsYet = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-1",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: null,
    });
    expect(noStatsYet.source).toBe("screen");
    expect(noStatsYet.bytesSent).toBe(0);
    expect(noStatsYet.outboundProgressing).toBe(false);
    expect(cameras.inspectLiveVideo("call-1").activeSource).toBe("screen");

    // 4) P0 #2: Enter + Exit Analysis Mode (swapGeneration = 2), then same-epoch media-recovery
    // (pauseProviderLeg -> activateProviderLeg("ps-recovered")) MUST reset swapGeneration to 0!
    clock = 11_000;
    cameras.beginAnalysisSwap("call-1", { reason: "analysis-enter", swapGeneration: 1 });
    cameras.completeAnalysisSwap("call-1", "ps-analysis", { swapGeneration: 1 });
    clock = 13_000;
    cameras.beginAnalysisSwap("call-1", { reason: "analysis-exit", swapGeneration: 2 });
    cameras.completeAnalysisSwap("call-1", "ps-post-exit", { swapGeneration: 2 });
    expect(cameras.getVideoSenderState("call-1")?.swapGeneration).toBe(2);

    // Same-epoch media-recovery teardown & fresh non-swap leg activation:
    clock = 15_000;
    cameras.pauseProviderLeg("call-1");
    cameras.activateProviderLeg("call-1", "ps-recovered");
    expect(cameras.getVideoSenderState("call-1")?.swapGeneration).toBe(0);

    clock = 16_000;
    const recoveredSample1 = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-recovered",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 12_000,
        framesEncoded: 5,
        framesSent: 5,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 16_000,
      },
    });
    expect(recoveredSample1.outboundProgressing).toBe(true);
    expect(cameras.isVideoTransmitting("call-1")).toBe(true);

    clock = 20_000;
    cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-recovered",
      connectionEpoch: 1,
      swapGeneration: 0,
      activeSource: "screen",
      stats: {
        bytesSent: 60_000,
        framesEncoded: 30,
        framesSent: 30,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 20_000,
      },
    });
    expect(cameras.videoActiveSeconds("call-1", "ps-recovered")).toBeCloseTo(4, 3);
    expect(usageUpdates.some((u) => u.providerSessionId === "ps-recovered")).toBe(true);

    // Non-swap untagged mobile stats packet still works when swapInProgress === false.
    clock = 22_000;
    const untaggedNormal = cameras.recordLiveVideoStats({
      sessionId: "call-1",
      providerSessionId: "ps-recovered",
      connectionEpoch: 1,
      activeSource: "screen",
      stats: {
        bytesSent: 85_000,
        framesEncoded: 42,
        framesSent: 42,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
        reportedAtMs: 22_000,
      },
    });
    expect(untaggedNormal.bytesSent).toBe(85_000);

    // stopVideoSender fires onVideoSenderStopped for screen-only sender.
    cameras.closeConnection("call-1", 1);
    expect(stoppedEvents).toEqual([{ sessionId: "call-1", previousSource: "screen" }]);

    cameras.closeSession("call-1");
  });
});

test("the camera examiner stays on Ultrafast unless a cheaper tier is chosen", async () => {
  const served = "accounts/fireworks/models/deepseek-v4p1-flash-1214";
  const router = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
  for (const [tier, model] of [
    [undefined, router],
    ["priority", served],
  ] as const) {
    const bodies: Array<Record<string, unknown>> = [];
    const receipts: AuxiliaryUsage[] = [];
    const examiner = createCameraExaminer(async () => "fw_fixture", tier, (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const choice = { delta: { content: "a cup" }, finish_reason: "stop" };
      const usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
      return new Response(
        `data: ${JSON.stringify({ id: "look", choices: [choice], usage })}\n\ndata: [DONE]\n\n`,
      );
    }) as typeof fetch);
    const cameras = new CameraSessions({
      note: () => true,
      examiner,
      onExaminerUsage: (usage) => receipts.push(usage),
    });
    try {
      cameras.frame(upload(0));
      await cameras.ask("call-1", "What is it?", { plan: UNSPECIFIED_RECALL_PLAN });
    } finally {
      cameras.closeSession("call-1");
    }
    expect(bodies.map((body) => [body.model, body.service_tier])).toEqual([[model, tier]]);
    expect(receipts).toMatchObject([{ model, ...(tier && { serviceTier: tier }) }]);
  }
});

test("camera receipts include each billed attempt, preserve call ownership and omit visual content", async () => {
  const db = new Ledger(":memory:");
  const owner = { voiceSessionId: "call-1", logicalCallId: "origin" };
  const receipts: AuxiliaryUsage[] = [];
  let sent = 0;
  const model = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
  const stream = createChatVision({
    model,
    baseUrl: "https://fixture.invalid",
    apiKey: "fixture",
    timeoutMs: 1000,
    fetch: Object.assign(async () => {
      sent++;
      const event = {
        id: "chat_" + sent,
        choices: [
          {
            delta: { content: "private answer" },
            finish_reason: sent === 1 ? "content_filter" : "stop",
          },
        ],
      };
      const data: unknown[] = [event];
      if (sent === 1)
        data.push({
          id: event.id,
          usage: {
            prompt_tokens: 120,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 20 },
            cost_usd: 0.003,
          },
        });
      if (sent === 2)
        data.push({
          id: event.id,
          usage: {
            prompt_tokens: 120,
            completion_tokens: 10,
            total_tokens: 135,
            prompt_tokens_details: { cached_tokens: 20 },
          },
        });
      return new Response(
        data.map((e) => "data: " + JSON.stringify(e) + "\n\n").join("") + "data: [DONE]\n\n",
      );
    }, fetch),
  });
  const cameras = new CameraSessions({
    note: () => true,
    examiner: { model, look: (request) => lookTwice(stream, request, 500) },
    onExaminerUsage: (usage, origin) => {
      receipts.push(usage);
      db.usage.recordAuxiliaryUsage(usage, origin);
    },
  });
  try {
    db.usage.upsertVoiceUsage({ ...owner, providerSessionId: "leg", activeSeconds: 15 });
    cameras.frame(upload(0));
    expect(receipts).toHaveLength(0);
    // A plan from the caller skips the planner, so only the examiner's two requests are metered.
    await cameras.ask("call-1", "private prompt", {
      usageOwner: owner,
      plan: UNSPECIFIED_RECALL_PLAN,
    });
    expect(sent).toBe(2);
    expect(receipts).toHaveLength(2);
    expect(db.usage.callRollup("call-1", "origin")).toMatchObject({
      llmCostUsd: 0.00306015,
      totalTokens: 265,
      costBasis: { reported: 1, estimated: 2, missing: 0 },
    });
    await cameras.inspectSilentVisual("call-1", undefined, owner);
    expect(db.usage.callRollup("call-1", "origin").costBasis.missing).toBe(1);
    await cameras.ask("call-1", "private prompt", { plan: UNSPECIFIED_RECALL_PLAN });
    expect(db.usage.callRollup("call-1", "origin").costBasis.missing).toBe(1);
    expect(db.usage.monthlyRollup(new Date().toISOString().slice(0, 7)).costBasis.missing).toBe(2);
    expect(JSON.stringify(receipts)).not.toMatch(/prompt|private|frame|image|fixture|jpeg/);
  } finally {
    cameras.closeAll();
    db.close();
  }
});
