import { describe, expect, test } from "bun:test";
import {
  LIVE_VIDEO_STATS_MIME_REGEX,
  createMobileLiveVideoStatsPublisher,
  normalizeMobileLiveVideoStats,
  sanitizeMobileLiveVideoCodec,
  sanitizeMobileLiveVideoDirection,
  type MobileLiveVideoIdentity,
  type MobileLiveVideoOutboundStats,
  type MobileLiveVideoSource,
  type MobileLiveVideoStatsMessage,
} from "./live-video-stats.ts";

/**
 * Exact mirror of `apps/control/src/service.ts` lines 1199-1218 (`z.strictObject`).
 * Every payload emitted by mobile MUST pass every strict constraint here.
 */
const SERVICE_LIVE_VIDEO_STATS_MAX_BYTES = 4096;
const SERVICE_VALID_DIRECTIONS = new Set([
  "sendonly",
  "sendrecv",
  "recvonly",
  "inactive",
  "stopped",
]);
const SERVICE_VALID_SOURCES = new Set(["camera", "screen", "none"]);

function assertMatchesDaemonStatsPayload(raw: unknown): MobileLiveVideoOutboundStats {
  expect(raw).not.toBeNull();
  expect(typeof raw).toBe("object");
  const record = raw as Record<string, unknown>;
  expect(Object.keys(record).toSorted()).toEqual([
    "bytesSent",
    "codec",
    "currentDirection",
    "fps",
    "framesEncoded",
    "framesSent",
  ]);
  for (const key of ["bytesSent", "framesEncoded", "framesSent"] as const) {
    const val = record[key];
    expect(typeof val).toBe("number");
    expect(Number.isFinite(val as number)).toBe(true);
    expect(val as number).toBeGreaterThanOrEqual(0);
  }
  if (record.fps !== null) {
    expect(typeof record.fps).toBe("number");
    expect(Number.isFinite(record.fps as number)).toBe(true);
    expect(record.fps as number).toBeGreaterThanOrEqual(0);
  }
  if (record.codec !== null) {
    expect(typeof record.codec).toBe("string");
    const codec = record.codec as string;
    expect(codec.length).toBeGreaterThanOrEqual(3);
    expect(codec.length).toBeLessThanOrEqual(64);
    expect(LIVE_VIDEO_STATS_MIME_REGEX.test(codec)).toBe(true);
  }
  if (record.currentDirection !== null) {
    expect(typeof record.currentDirection).toBe("string");
    expect(SERVICE_VALID_DIRECTIONS.has(record.currentDirection as string)).toBe(true);
  }
  return record as unknown as MobileLiveVideoOutboundStats;
}

const video = (n: number) => ({
  video: { framesSent: n, framesEncoded: n, bytesSent: n * 100 },
});

function assertMatchesDaemonSchema(payload: MobileLiveVideoStatsMessage) {
  const serialized = JSON.stringify(payload);
  expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(
    SERVICE_LIVE_VIDEO_STATS_MAX_BYTES,
  );
  const parsed = JSON.parse(serialized) as Record<string, unknown>;
  expect(Object.keys(parsed).toSorted()).toEqual([
    "activeSource",
    "connectionEpoch",
    "sessionId",
    "stats",
    "swapGeneration",
    "type",
  ]);
  expect(parsed.type).toBe("client.live_video.stats");
  expect(typeof parsed.sessionId).toBe("string");
  expect((parsed.sessionId as string).length).toBeGreaterThanOrEqual(1);
  expect((parsed.sessionId as string).length).toBeLessThanOrEqual(128);
  expect(typeof parsed.connectionEpoch).toBe("number");
  expect(Number.isInteger(parsed.connectionEpoch)).toBe(true);
  expect(parsed.connectionEpoch as number).toBeGreaterThan(0);
  if (parsed.activeSource !== null) {
    expect(SERVICE_VALID_SOURCES.has(parsed.activeSource as string)).toBe(true);
  }
  if (parsed.stats !== null) {
    assertMatchesDaemonStatsPayload(parsed.stats);
  }
  return parsed as unknown as MobileLiveVideoStatsMessage;
}

describe("normalizeMobileLiveVideoStats", () => {
  test("normalizes Android OpenAiMediaPeer stats() output into strict daemon schema", () => {
    const androidStats = normalizeMobileLiveVideoStats({
      enabled: true,
      sending: true,
      bytesSent: 184_320,
      framesEncoded: 150,
      framesSent: 148,
      packetsSent: 310,
      fps: 12.46,
      codec: "video/H264",
      direction: "sendonly",
      currentDirection: "sendonly",
    });

    expect(androidStats).toEqual({
      bytesSent: 184_320,
      framesEncoded: 150,
      framesSent: 148,
      fps: 12.5,
      codec: "video/H264",
      currentDirection: "sendonly",
    });
    expect(assertMatchesDaemonStatsPayload(androidStats)).toEqual(androidStats!);
  });

  test("normalizes iOS VoicePeer stats() output (both full and counters-only legacy shapes)", () => {
    const iosFull = normalizeMobileLiveVideoStats({
      enabled: true,
      sending: true,
      bytesSent: 92_100,
      framesEncoded: 60,
      framesSent: 59,
      packetsSent: 140,
      fps: 14.9,
      codec: "video/H264",
      currentDirection: "sendonly",
    });
    expect(iosFull).toEqual({
      bytesSent: 92_100,
      framesEncoded: 60,
      framesSent: 59,
      fps: 14.9,
      codec: "video/H264",
      currentDirection: "sendonly",
    });
    expect(assertMatchesDaemonStatsPayload(iosFull)).toEqual(iosFull!);

    // Legacy / minimal iOS stats without fps, codec, or currentDirection -> computes delta fps cleanly.
    const iosMinimal = normalizeMobileLiveVideoStats(
      {
        bytesSent: 51_200,
        framesEncoded: 30,
        framesSent: 30,
      },
      {
        nowMs: 3_000,
        previous: { framesSent: 10, atMs: 1_000 },
      },
    );
    expect(iosMinimal).toEqual({
      bytesSent: 51_200,
      framesEncoded: 30,
      framesSent: 30,
      fps: 10,
      codec: null,
      currentDirection: null,
    });
    expect(assertMatchesDaemonStatsPayload(iosMinimal)).toEqual(iosMinimal!);
  });

  test("sanitizes invalid codecs, directions, negative counters, and NaN fps to safe daemon values", () => {
    expect(sanitizeMobileLiveVideoCodec("video/H264")).toBe("video/H264");
    expect(sanitizeMobileLiveVideoCodec("  video/vp8 ")).toBe("video/vp8");
    expect(sanitizeMobileLiveVideoCodec("H264")).toBeNull();
    expect(sanitizeMobileLiveVideoCodec("a/")).toBeNull();
    expect(sanitizeMobileLiveVideoCodec("video/H264; profile=baseline")).toBeNull();
    expect(sanitizeMobileLiveVideoCodec("")).toBeNull();
    expect(sanitizeMobileLiveVideoCodec(null)).toBeNull();

    expect(sanitizeMobileLiveVideoDirection("SENDONLY")).toBe("sendonly");
    expect(sanitizeMobileLiveVideoDirection("stopped")).toBe("stopped");
    expect(sanitizeMobileLiveVideoDirection("bogus")).toBeNull();
    expect(sanitizeMobileLiveVideoDirection(null)).toBeNull();

    const sanitized = normalizeMobileLiveVideoStats({
      bytesSent: -5,
      framesEncoded: Number.NaN,
      framesSent: Number.POSITIVE_INFINITY,
      fps: -1,
      codec: "not a mime",
      currentDirection: "invalid",
    });
    expect(sanitized).toEqual({
      bytesSent: 0,
      framesEncoded: 0,
      framesSent: 0,
      fps: null,
      codec: null,
      currentDirection: null,
    });
    expect(assertMatchesDaemonStatsPayload(sanitized)).toEqual(sanitized!);
    expect(normalizeMobileLiveVideoStats(null)).toBeNull();
  });
});

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createMobileLiveVideoStatsPublisher", () => {
  test("publishes Android and iOS stats periodically independent of orb visibility and sends final stop report", async () => {
    let nowMs = 1_000;
    let identity: MobileLiveVideoIdentity | undefined = {
      sessionId: "sess-mobile-1",
      connectionEpoch: 3,
    };
    let activeSource: MobileLiveVideoSource = "none";
    let peerGeneration = 1;
    let tickHandler: (() => void) | undefined;
    let clearedCount = 0;

    const samples = [
      {
        video: {
          enabled: true,
          sending: true,
          bytesSent: 10_000,
          framesEncoded: 10,
          framesSent: 10,
          packetsSent: 20,
          fps: null,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      },
      {
        video: {
          enabled: true,
          sending: true,
          bytesSent: 42_000,
          framesEncoded: 40,
          framesSent: 35,
          packetsSent: 80,
          fps: null,
          codec: "video/H264",
          currentDirection: "sendonly",
        },
      },
    ];
    let sampleIndex = 0;
    const sent: MobileLiveVideoStatsMessage[] = [];

    const publisher = createMobileLiveVideoStatsPublisher({
      getIdentity: () => identity,
      getActiveSource: () => activeSource,
      getPeerGeneration: () => peerGeneration,
      readStats: async () => samples[sampleIndex++] ?? samples.at(-1),
      send: (payload) => {
        sent.push(payload);
      },
      intervalMs: 2_500,
      now: () => nowMs,
      setIntervalFn: (fn) => {
        tickHandler = fn;
        return 42 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        tickHandler = undefined;
        clearedCount += 1;
      },
    });

    // Camera starts -> immediate publish + interval started (no document.hidden / orb gate).
    activeSource = "camera";
    publisher.onSourceChange("camera");
    await flushMicrotasks();

    expect(tickHandler).toBeDefined();
    expect(sent).toHaveLength(1);
    const first = assertMatchesDaemonSchema(sent[0]!);
    expect(first).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-mobile-1",
      connectionEpoch: 3,
      swapGeneration: 0,
      activeSource: "camera",
      stats: {
        bytesSent: 10_000,
        framesEncoded: 10,
        framesSent: 10,
        fps: null,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });

    // Periodic tick 2.5s later computes delta fps = (35 - 10) / 2.5 = 10.0 fps.
    nowMs = 3_500;
    tickHandler!();
    await flushMicrotasks();

    expect(sent).toHaveLength(2);
    const second = assertMatchesDaemonSchema(sent[1]!);
    expect(second.stats?.fps).toBe(10);
    expect(second.stats?.bytesSent).toBe(42_000);

    // Camera stops -> timer stops immediately & single final stop report emitted.
    activeSource = "none";
    publisher.onSourceChange("none");
    await flushMicrotasks();

    expect(tickHandler).toBeUndefined();
    expect(clearedCount).toBe(1);
    expect(sent).toHaveLength(3);
    const stopReport = assertMatchesDaemonSchema(sent[2]!);
    expect(stopReport).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-mobile-1",
      connectionEpoch: 3,
      swapGeneration: 0,
      activeSource: "none",
      stats: null,
    });

    // Duplicate stop / call end does not emit a redundant stop report.
    publisher.onCallEnded();
    await flushMicrotasks();
    expect(sent).toHaveLength(3);

    publisher.dispose();
  });

  test("swap fences delayed counters and immediately resamples the new leg, including stop and reconnect", async () => {
    const late = Promise.withResolvers<{ video: Record<string, number> }>();
    const sent: MobileLiveVideoStatsMessage[] = [];
    let reads = 0;

    const publisher = createMobileLiveVideoStatsPublisher({
      getIdentity: () => ({ sessionId: "same", connectionEpoch: 2 }),
      getActiveSource: () => "camera",
      getPeerGeneration: () => 1,
      readStats: async () => (++reads === 2 ? late.promise : video(reads === 1 ? 100 : 2)),
      send: (p) => {
        sent.push(p);
      },
      setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => {},
    });
    await publisher.publishNow();
    const stale = publisher.publishNow();
    publisher.beginSwap();
    await publisher.publishNow();
    expect(reads).toBe(2);
    publisher.onPeerChanged(7);
    late.resolve(video(101));
    await stale;
    await flushMicrotasks();
    expect(sent.map((p) => [p.swapGeneration, p.stats?.framesSent])).toEqual([
      [0, 100],
      [7, 2],
    ]);
    publisher.onCallEnded();
    publisher.onPeerChanged();
    await flushMicrotasks();
    expect(sent.map((p) => p.swapGeneration)).toEqual([0, 7, 7, 0]);
    expect(sent[2]?.activeSource).toBe("none");
    publisher.dispose();
  });

  test("drops in-flight stats() samples when source, peerGeneration, or session/epoch changes mid-flight", async () => {
    let identity: MobileLiveVideoIdentity | undefined = {
      sessionId: "sess-race",
      connectionEpoch: 5,
    };
    let activeSource: MobileLiveVideoSource = "camera";
    let peerGeneration = 1;
    let pendingRead = Promise.withResolvers<{ video: Record<string, unknown> }>();
    const sent: MobileLiveVideoStatsMessage[] = [];

    const publisher = createMobileLiveVideoStatsPublisher({
      getIdentity: () => identity,
      getActiveSource: () => activeSource,
      getPeerGeneration: () => peerGeneration,
      readStats: () => pendingRead.promise,
      send: (payload) => {
        sent.push(payload);
      },
      setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: () => {},
    });

    // 1. Peer hot-swaps (Analysis Mode enter) while stats() is in flight -> stale sample dropped.
    const firstPublish = publisher.publishNow();
    peerGeneration = 2;
    pendingRead.resolve({
      video: {
        bytesSent: 99_999,
        framesEncoded: 99,
        framesSent: 99,
        fps: 15,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    await firstPublish;
    expect(sent).toHaveLength(0);

    // 2. Source turns off while stats() is in flight -> stale sample dropped, only stop report emitted.
    pendingRead = Promise.withResolvers<{ video: Record<string, unknown> }>();
    publisher.onSourceChange("camera");
    activeSource = "none";
    publisher.onSourceChange("none");
    pendingRead.resolve({
      video: {
        bytesSent: 55_555,
        framesEncoded: 55,
        framesSent: 55,
        fps: 12,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    await flushMicrotasks();
    expect(sent).toHaveLength(1);
    expect(assertMatchesDaemonSchema(sent[0]!)).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-race",
      connectionEpoch: 5,
      swapGeneration: 0,
      activeSource: "none",
      stats: null,
    });

    // 3. Connection epoch bumps while stats() is in flight -> stale epoch sample dropped.
    activeSource = "camera";
    pendingRead = Promise.withResolvers<{ video: Record<string, unknown> }>();
    const thirdPublish = publisher.publishNow();
    identity = { sessionId: "sess-race", connectionEpoch: 6 };
    pendingRead.resolve({
      video: {
        bytesSent: 12_345,
        framesEncoded: 12,
        framesSent: 12,
        fps: 10,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    await thirdPublish;
    expect(sent).toHaveLength(1);

    // 4. Call ends while active -> emits final stop report using fallback identity if control already cleared.
    pendingRead = Promise.withResolvers<{ video: Record<string, unknown> }>();
    publisher.onSourceChange("camera");
    pendingRead.resolve({
      video: {
        bytesSent: 20_000,
        framesEncoded: 20,
        framesSent: 20,
        fps: 12,
        codec: "video/H264",
        currentDirection: "sendonly",
      },
    });
    await flushMicrotasks();
    expect(sent).toHaveLength(2);

    const lastIdentity = identity;
    identity = undefined;
    activeSource = "none";
    publisher.onCallEnded(lastIdentity);
    await flushMicrotasks();
    expect(sent).toHaveLength(3);
    expect(assertMatchesDaemonSchema(sent[2]!)).toEqual({
      type: "client.live_video.stats",
      sessionId: "sess-race",
      connectionEpoch: 6,
      swapGeneration: 0,
      activeSource: "none",
      stats: null,
    });

    publisher.dispose();
  });
});
