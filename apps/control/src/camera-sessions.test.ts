import { describe, expect, test } from "bun:test";
import {
  createFakeVision,
  type FramePose,
  type VisionClient,
  type VisionReply,
  type VisionRequest,
} from "@overseer/camera-vision";
import type { VoiceLocale } from "@overseer/protocol";
import { SpatialTraceRing } from "./analysis-spatial-trace.ts";
import {
  CAMERA_LOG_HEADER,
  CameraSessions,
  lookTwice,
  type CameraNote,
  type CameraUpload,
  type CameraVideoUsageUpdate,
} from "./camera-sessions.ts";
import { LookRayPlacesResolver } from "./look-ray-places.ts";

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

function upload(
  atMs: number,
  options: {
    sessionId?: string;
    cameraId?: string;
    epoch?: number;
    fill?: number;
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
    luma: luma(options.fill ?? 20),
    ...(options.pose ? { pose: options.pose } : {}),
  };
}

describe("CameraSessions ($0-idle ring, spatial trace, on-demand lookback, identity hints, video metering)", () => {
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

    const cameras = new CameraSessions({
      examiner,
      note: (sessionId, note) => {
        notes.push({ sessionId, note });
        return true;
      },
      now: () => clock,
    });

    // 10 frames arrive -> ZERO vision model calls, ZERO scene notes.
    for (let i = 0; i < 10; i += 1) {
      clock += 500;
      expect(cameras.frame(upload(i * 500, { fill: i % 2 === 0 ? 10 : 180 }))).toBe(true);
    }
    expect(cameras.isOn("call-1")).toBe(true);
    expect(visionRequests).toHaveLength(0);
    expect(notes.every((entry) => entry.note.kind === "on")).toBe(true);
    expect(cameras.bufferStats("call-1")?.keyFrames).toBeGreaterThanOrEqual(1);

    // Explicit on-demand ask invokes examiner once with frames from the RAM ring.
    const answer = await cameras.ask("call-1", "Where did I put the mug earlier?");
    expect(answer).toBe("The mug is on the left side of the desk.");
    expect(visionRequests).toHaveLength(1);
    expect(visionRequests[0]!.purpose).toBe("examine");
    expect(visionRequests[0]!.frames.length).toBeGreaterThanOrEqual(2);

    cameras.stop("call-1", "cam-11111111");
    expect(cameras.isOn("call-1")).toBe(false);
    expect(notes.at(-1)).toEqual({ sessionId: "call-1", note: { kind: "off" } });
    // Late frames for a stopped camera id are rejected and cannot re-open it.
    expect(cameras.frame(upload(6_000))).toBe(false);
    expect(cameras.isOn("call-1")).toBe(false);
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

  test("meters local video_active_seconds monotonically and NEVER bills during standby", () => {
    let clock = 0;
    let currentProviderId: string | undefined = "live-1";
    const usageUpdates: CameraVideoUsageUpdate[] = [];
    const cameras = new CameraSessions({
      note: () => true,
      providerSessionId: () => currentProviderId,
      onVideoSeconds: (update) => usageUpdates.push(update),
      videoMeterFlushMs: 10_000,
      now: () => clock,
    });

    // Turn camera on at t=0
    cameras.frame(upload(0));

    // Active for 12 s -> flushes 12 s
    clock = 12_000;
    cameras.frame(upload(12_000));
    expect(usageUpdates.at(-1)).toEqual({
      sessionId: "call-1",
      providerSessionId: "live-1",
      videoActiveSeconds: 12,
    });

    // Enter standby at t=15 s -> flushes 15 s cumulative, pauses timer
    clock = 15_000;
    cameras.setStandby("call-1", true);
    expect(usageUpdates.at(-1)?.videoActiveSeconds).toBe(15);

    // Stay in standby for 60 s (even if stray frames arrive) -> ZERO seconds billed!
    clock = 75_000;
    cameras.frame(upload(75_000));
    expect(cameras.videoActiveSeconds("call-1", "live-1")).toBe(15);

    // Resume from standby at t=75 s, run 5 s, then stop camera at t=80 s -> 20 s total!
    cameras.setStandby("call-1", false);
    clock = 80_000;
    cameras.stop("call-1", "cam-11111111");
    expect(usageUpdates.at(-1)).toEqual({
      sessionId: "call-1",
      providerSessionId: "live-1",
      videoActiveSeconds: 20,
    });

    // Re-open camera in the SAME provider session -> continues accumulating from 20 s!
    clock = 100_000;
    cameras.frame(upload(0, { cameraId: "cam-22222222" }));
    clock = 105_000;
    cameras.stop("call-1", "cam-22222222");
    expect(usageUpdates.at(-1)).toEqual({
      sessionId: "call-1",
      providerSessionId: "live-1",
      videoActiveSeconds: 25,
    });

    // Reconnect to a new provider session -> tracks new leg separately from 0.
    currentProviderId = "live-2";
    clock = 110_000;
    cameras.frame(upload(0, { cameraId: "cam-33333333" }));
    clock = 117_000;
    cameras.closeSession("call-1");
    expect(usageUpdates.at(-1)).toEqual({
      sessionId: "call-1",
      providerSessionId: "live-2",
      videoActiveSeconds: 7,
    });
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

    // 0 and 1 face -> completely idle
    expect(cameras.noteIdentityHint("call-1", { faceCount: 0, atMs: 100 })).toBe(false);
    expect(cameras.noteIdentityHint("call-1", { faceCount: 1, atMs: 200 })).toBe(false);
    expect(notes.filter((n) => n.kind === "identity")).toHaveLength(0);

    // 2 faces -> emits silent hint locating Bex on the left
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

    // Duplicate within cooldown -> deduplicated
    clock += 2_000;
    expect(
      cameras.noteIdentityHint("call-1", {
        faceCount: 2,
        ownerFaceIndex: 1,
        ownerBox: { xMin: 0.12, yMin: 0.2, xMax: 0.32, yMax: 0.6 },
        atMs: 2_300,
      }),
    ).toBe(false);

    // Position changes to right -> emits immediately
    clock += 500;
    expect(
      cameras.noteIdentityHint("call-1", {
        faceCount: 2,
        ownerFaceIndex: 0,
        ownerBox: { xMin: 0.7, yMin: 0.2, xMax: 0.9, yMax: 0.6 },
        atMs: 2_800,
      }),
    ).toBe(true);
    expect(notes.filter((n) => n.kind === "identity")).toHaveLength(2);

    cameras.closeAll();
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
});
