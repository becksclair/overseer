import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopTelemetry } from "../apps/control/src/desktop-telemetry.ts";
import { buildDesktopTimeline, muxDesktopVideo } from "./desktop-timeline.ts";

const privateText = "private-fixture";
const report = {
  startedAt: "2026-01-01T00:00:00Z",
  voiceStartMs: 1000,
  audioStartMs: 1100,
  clockUncertaintyMs: 50,
  markers: [
    { at: 1020, name: "call.connected" },
    { at: 1070, name: privateText },
  ],
  voiceEvents: [
    { at: 0, type: "session.started" },
    {
      at: 120,
      type: "partner.session.output_transcript.delta",
      transcript: privateText,
      endAt: 250,
    },
    { at: 180, type: "session.input_transcript.delta", transcript: privateText },
    { at: 240, type: "session.delegation.created" },
    { at: 640, type: "session.commentary.appended" },
    { at: 660, type: "session.output_transcript.delta", transcript: privateText },
    { at: 720, type: privateText },
  ],
  recordingAnalysis: {
    durationMs: 900,
    user: [{ startMs: 10, endMs: 200 }],
    assistant: [{ startMs: 550, endMs: 850 }],
    responseDelaysMs: [350, privateText],
  },
  events: [{ payload: privateText }],
  recording: privateText,
};
const line = (atMs: number, kind: string, status?: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ atMs, kind, status, id: privateText, payload: privateText, ...extra });
const trace = [
  line(1250, "request"),
  line(1260, "delivery", "progress"),
  line(1270, "capture", "ok", { durationMs: 10 }),
  line(1280, "decision", "ok", { operation: "click" }),
  line(1300, "action", "ok"),
  line(1320, "retry"),
  line(1350, "correction", "ok", { operation: "retarget" }),
  line(1400, "action", "ok", { attempt: 2 }),
  line(1470, "readback", "verified"),
  line(1500, "claim"),
  line(1600, "delivery", "final"),
  line(1650, "playback", "ok"),
  line(1670, "usage", "ok", { inputTokens: 30, outputTokens: 20, cachedTokens: 12, costUsd: 0.01 }),
  line(1680, "usage", "ok", { inputTokens: 10, outputTokens: 5, operation: privateText }),
].join("\n");

test("correlates partner events, speech, control and guest time without turns or content", () => {
  const result = buildDesktopTimeline({
    report,
    trace,
    videoStartMs: 900,
    videoDurationMs: 2000,
    daemonLog:
      "Live usage: 1 billable s (active 1, standby 0)\nLive usage: 4.5 billable s (active 4, standby 0.5), context 3%",
  });
  expect(result.failures).toEqual([]);
  expect(result.missing).toEqual([]);
  expect(result.sync.offsetMs).toBe(200);
  expect(
    result.timeline.find((e) => e.kind === "partner.session.output_transcript.delta"),
  ).toMatchObject({ atMs: 1120, videoMs: 220, durationMs: 130 });
  expect(result.timeline.find((e) => e.kind === "assistant")).toMatchObject({
    atMs: 1650,
    videoMs: 750,
    durationMs: 300,
  });
  expect(result.timeline.find((e) => e.kind === "call.connected")?.videoMs).toBe(120);
  expect(result.work[0]).toMatchObject({
    firstCaptureMs: 20,
    firstActionMs: 50,
    firstProgressMs: 10,
    verifiedMs: 220,
    finalDeliveryMs: 350,
    playbackMs: 400,
    deliveryToNextSpeechMs: 50,
  });
  expect(result.work[0]?.evidence.map((e) => e.verifiedAtMs)).toEqual([1470, 1470]);
  expect(result.performance).toEqual({
    responseDelaysMs: [350],
    retries: 1,
    corrections: 1,
    usage: {
      inputTokens: 40,
      outputTokens: 25,
      cachedTokens: 12,
      costUsd: 0.01,
      liveSeconds: 4.5,
      activeSeconds: 4,
      standbySeconds: 0.5,
    },
  });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

test("never upgrades a delivery or speech to proof; checks each claim against its own earlier work", () => {
  const events = [
    line(100, "request"),
    line(101, "claim"),
    line(110, "readback", "verified", { stepId: "a" }),
    line(111, "claim", "final", { stepId: "b" }),
    line(112, "playback", "ok", { id: "different" }),
    line(113, "action", "ok"),
    line(114, "playback", "ok"),
    line(115, "readback", "mismatch"),
    line(116, "delivery", "final"),
    line(117, "cancellation"),
  ];
  const result = buildDesktopTimeline({ trace: events.join("\n"), report });
  expect(result.failures).toContain("claim-without-verified-readback");
  expect(result.failures).toContain("playback-without-verified-readback");
  expect(result.failures).toContain("readback-mismatch");
  expect(result.work[0]?.evidence.map((e) => e.verifiedAtMs)).toEqual([null, null, null]);
  expect(result.work[0]?.cancelledMs).toBe(17);
  expect(result.work[1]?.missing).toContain("request");
  const noPlayback = buildDesktopTimeline({ report, trace: line(110, "delivery", "final") });
  expect(noPlayback.missing).toContain("playback");
  expect(noPlayback.missing).toContain("claim");
});

test("distinguishes an earlier verified step, progress audio and later incomplete playback", () => {
  const events = [
    line(1000, "request"),
    line(1100, "readback", "verified"),
    line(1120, "claim"),
    line(1130, "delivery", "final"),
    line(1140, "playback"),
    line(1160, "correction"),
    line(1200, "playback", "progress"),
    line(1300, "readback", "verified"),
    line(1400, "delivery", "final"),
    line(1500, "playback", "start"),
    line(1600, "usage", "ok", { id: "usage-only" }),
  ];
  const result = buildDesktopTimeline({
    trace: events.join("\n"),
    report,
    videoStartMs: 1200,
    videoDurationMs: 500,
  });
  expect(result.failures).toEqual(["work-outside-video"]);
  expect(result.missing).toEqual(["claim", "playback"]);
  expect(result.work).toHaveLength(1);
  expect(result.work[0]?.evidence).toHaveLength(2);
  expect(result.work[0]?.deliveryToNextSpeechMs).toBe(250);
  expect(result.work[0]?.playbackMs).toBeNull();
});

test("reports broken traces, missing anchors and errors safely, retaining unaligned speech", () => {
  const result = buildDesktopTimeline({
    report: {
      ...report,
      voiceStartMs: null,
      audioStartMs: null,
      recordingError: privateText,
      pageErrors: [privateText],
    },
    trace: line(1, "capture", "failed") + "\n" + privateText,
  });
  expect(result.missing).toContain("voice-start");
  expect(result.missing).toContain("audio-start");
  expect(result.failures).toContain("invalid-control-event");
  expect(result.failures).toContain("capture-failed");
  expect(result.failures).toContain("page-errors");
  expect(result.timeline.find((e) => e.kind === "user")).toMatchObject({
    atMs: null,
    relativeMs: 10,
    videoMs: null,
  });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

function fixture(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "overseer-desktop-eval-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("keeps the emitted correlation ID and respects an explicitly untrusted clock", () => {
  fixture((dir) => {
    const previous = process.env.OVERSEER_DESKTOP_EVAL_TRACE;
    const path = join(dir, "trace.jsonl");
    try {
      process.env.OVERSEER_DESKTOP_EVAL_TRACE = path;
      desktopTelemetry({ kind: "request", id: privateText });
      desktopTelemetry({ kind: "readback", status: "verified", id: privateText });
    } finally {
      if (previous === undefined) delete process.env.OVERSEER_DESKTOP_EVAL_TRACE;
      else process.env.OVERSEER_DESKTOP_EVAL_TRACE = previous;
    }
    const emitted = readFileSync(path, "utf8");
    const result = buildDesktopTimeline({ report, trace: emitted, audioStartMs: null });
    expect(result.work[0]?.id).toBe(JSON.parse(emitted.split("\n")[0]!).id);
    expect(result.work[0]?.verifiedMs).toBeGreaterThanOrEqual(0);
    expect(result.sync.audioStartMs).toBeNull();
    expect(result.missing).toContain("audio-start");
    expect(JSON.stringify(result)).not.toContain(privateText);
  });
});

test("CLI uses receipt seconds and signed guest offset, writes a private report once", () => {
  fixture((dir) => {
    const take = join(dir, "take.json");
    writeFileSync(
      take,
      JSON.stringify({
        started_at: 1.2,
        duration_s: 2,
        quality: { status: "pass" },
        video: privateText,
      }),
    );
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
    writeFileSync(join(dir, "desktop-trace.jsonl"), trace);
    const run = () =>
      Bun.spawnSync([
        process.execPath,
        "--no-env-file",
        join(import.meta.dir, "desktop-timeline.ts"),
        dir,
        "--take",
        take,
        "--guest-minus-host-ms",
        "-300",
        "--clock-uncertainty-ms",
        "10",
      ]);
    expect(run().exitCode).toBe(0);
    const path = join(dir, "desktop-timeline.json");
    const result = readFileSync(path, "utf8");
    expect(JSON.parse(result).sync).toMatchObject({
      videoStartMs: 900,
      videoDurationMs: 2000,
      offsetMs: 200,
      clockUncertaintyMs: 60,
    });
    expect(result).not.toContain(privateText);
    expect(run().exitCode).toBe(1);
    expect(readFileSync(path, "utf8")).toEqual(result);
  });
});

const ffmpeg = (...args: string[]) => {
  const result = Bun.spawnSync(["ffmpeg", "-v", "error", "-nostdin", ...args]);
  expect(result.success).toBeTrue();
  return result.stdout;
};

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "mux delays and trims test tones and leaves the original frames intact",
  () => {
    fixture((dir) => {
      const video = join(dir, "take.mp4");
      const audio = join(dir, "recording.m4a");
      ffmpeg("-f", "lavfi", "-i", "color=size=32x32:duration=1:rate=10", "-c:v", "mpeg4", video);
      ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "aac", audio);
      const original = readFileSync(video);
      for (const offsetMs of [-200, 200]) {
        const output = join(dir, `mux ${offsetMs}.mp4`);
        const input = { video, audio, output, videoStartMs: 1000, audioStartMs: 1000 + offsetMs };
        expect(muxDesktopVideo(input)).toEqual({ ok: true, offsetMs });
        const pcm = ffmpeg("-i", output, "-map", "0:a", "-ar", "8000", "-f", "s16le", "-");
        const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
        const loud = (ms: number) =>
          samples.slice(ms * 8, ms * 8 + 400).some((v) => Math.abs(v) > 500);
        expect(loud(40)).toBe(offsetMs < 0);
        expect(loud(260)).toBeTrue();
        expect(loud(550)).toBe(offsetMs > 0);
        expect(ffmpeg("-i", output, "-map", "0:v", "-c", "copy", "-f", "md5", "-")).toEqual(
          ffmpeg("-i", video, "-map", "0:v", "-c", "copy", "-f", "md5", "-"),
        );
        expect(muxDesktopVideo({ ...input, output: video }).ok).toBeFalse();
        expect(readFileSync(video)).toEqual(original);
      }
      const input = { video, audio, output: join(dir, "other.mp4"), videoStartMs: 0 };
      expect(muxDesktopVideo({ ...input, audioStartMs: null }).ok).toBeFalse();
      expect(muxDesktopVideo({ ...input, audioStartMs: 1200 }).error).toBe("no-media-overlap");
    });
  },
);
