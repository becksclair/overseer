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

test("speech holds and routing decisions have their own timeline without fabricating a work item", () => {
  const edges = [
    line(1125, "edge", "ok", { id: undefined, operation: "start" }),
    line(1130, "hold", undefined, { id: undefined, operation: "start" }),
    line(1140, "route", undefined, { id: undefined, operation: "uncertain" }),
    line(1220, "route", undefined, { id: undefined, operation: "action" }),
    line(1230, "hold", undefined, { id: undefined, operation: "replace" }),
  ];
  const result = buildDesktopTimeline({
    report,
    trace: [...edges, trace].join("\n"),
    videoStartMs: 900,
    videoDurationMs: 2000,
  });
  expect(result.missing).toEqual([]);
  expect(result.work).toHaveLength(1);
  expect(result.timeline.find((e) => e.kind === "edge")).toMatchObject({
    operation: "start",
    status: "ok",
    videoMs: 225,
  });
  const routes = result.timeline.filter((e) => e.kind === "route" || e.kind === "hold");
  expect(routes.map((e) => [e.source === "control" && e.operation, e.videoMs])).toEqual([
    ["start", 230],
    ["uncertain", 240],
    ["action", 320],
    ["replace", 330],
  ]);
  expect(JSON.stringify(routes)).not.toContain(privateText);
});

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

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "a 16 kHz rehearsal keeps the full pre-roll, both tones and the quiet tail",
  () => {
    fixture((dir) => {
      const video = join(dir, "rehearsal.mp4");
      const audio = join(dir, "tones.m4a");
      const output = join(dir, "aligned.mp4");
      ffmpeg("-f", "lavfi", "-i", "color=size=32x32:duration=12:rate=10", "-c:v", "mpeg4", video);
      ffmpeg(
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=16000:duration=1",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=660:sample_rate=16000:duration=1",
        "-filter_complex",
        "[0]adelay=1000:all=1[a];[1]adelay=3000:all=1[b];[a][b]amix=inputs=2,apad=pad_dur=1",
        "-c:a",
        "aac",
        audio,
      );
      // Actual positive clock offset from a rehearsal where re-encoding stalled.
      const offsetMs = 6022;
      expect(
        muxDesktopVideo({ video, audio, output, videoStartMs: 0, audioStartMs: offsetMs }),
      ).toEqual({ ok: true, offsetMs });
      const decoded = ffmpeg("-i", output, "-map", "0:a", "-ar", "16000", "-f", "s16le", "-");
      const pcm = new Int16Array(decoded.buffer, decoded.byteOffset, decoded.length / 2);
      const loud = (ms: number) =>
        pcm.slice(ms * 16, (ms + 10) * 16).some((n) => Math.abs(n) > 500);
      expect([7000, 7030, 8050, 9000, 9030, 10050, 10900].map(loud)).toEqual([
        false,
        true,
        false,
        false,
        true,
        false,
        false,
      ]);
      expect(pcm.length).toBeGreaterThanOrEqual(11000 * 16);
    });
  },
);

const id = "0123456789abcdef0123";
const annotation = { id, segment: 0, startMs: 600, endMs: 740, outcome: "verified" } as const;
const live = {
  ...report,
  mode: "live",
  ok: true,
  recordingSource: "client",
  recordingSegments: {
    assistant: [{ startMs: 150, endMs: 900, breaks: 0, missingMs: 0, uncertaintyMs: 5 }],
  },
};
const control = [
  line(1250, "request", "start", { id }),
  line(1300, "delivery", "progress", { id }),
  line(1400, "action", "ok", { id }),
  line(1470, "readback", "verified", { id }),
  line(1600, "delivery", "final", { id }),
].join("\n");
const trial = { report: live, trace: control, videoStartMs: 900, videoDurationMs: 2000 };

test("an unrelated confirmed pause does not hide a later audible claim", () => {
  const assistant = { ...live.recordingSegments.assistant[0], breaks: 2, pausedMs: 21 };
  const pauses = [
    { startMs: 170, ms: 10, samples: "present" },
    { startMs: 320, ms: 11, samples: "present" },
  ];
  const score = (values: unknown[], span = assistant) =>
    buildDesktopTimeline({
      ...trial,
      annotations: [annotation],
      report: {
        ...live,
        recordingSegments: { assistant: [span] },
        recordingPauses: { assistant: values },
      },
    });
  expect(score(pauses).missing).toEqual([]);
  for (const change of [
    { samples: "lost" },
    { samples: "unproven" },
    { startMs: 725 },
    { startMs: 527 },
    { startMs: 170 },
    { ms: 250 },
    { ms: 75 },
    { ms: 0 },
  ])
    expect(() => score([pauses[0], { ...pauses[1], ...change }])).toThrow();
  expect(() => score(pauses.slice(1))).toThrow();
  expect(() => score(pauses, { ...assistant, missingMs: 1 })).toThrow();
  expect(() => score(pauses, { ...assistant, pausedMs: 0 })).toThrow();
});

test("only explicit listening review supplies the spoken result and its exact timing", () => {
  const ordinary = buildDesktopTimeline(trial);
  expect(ordinary.missing).toEqual(["claim", "playback"]);
  expect(ordinary.timeline.find((e) => e.kind === "assistant")).toMatchObject({ segment: 0 });
  const result = buildDesktopTimeline({ ...trial, annotations: [annotation] });
  expect(result.failures).toEqual([]);
  expect(result.missing).toEqual([]);
  expect(result.timeline.find((e) => e.source === "review")).toEqual({
    ...annotation,
    source: "review",
    kind: "spoken-claim",
    atMs: 1700,
    videoMs: 800,
    durationMs: 140,
    deliveryAtMs: 1600,
  });
  expect(result.work[0]).toMatchObject({
    reviewedReadbackAtMs: 1470,
    claimMs: 450,
    playbackMs: 450,
    verifiedMs: 220,
    deliveryToNextSpeechMs: 50,
  });
  expect(result.work[0]?.evidence).toEqual([]);
  expect(JSON.stringify(result)).not.toContain(privateText);
});

test("review cannot supply a missing readback, erase failed control or fix a failed run", () => {
  for (const outcome of ["inaccurate", "unsupported", "verified"]) {
    const result = buildDesktopTimeline({
      ...trial,
      report: { ...live, ok: false, collectionErrors: [privateText] },
      trace: control.replace('"verified"', '"mismatch"').replace('"ok"', '"failed"'),
      annotations: [{ ...annotation, outcome }],
    });
    expect(result.failures).toContain("action-failed");
    expect(result.failures).toContain("readback-mismatch");
    expect(result.failures).toContain("harness-failed");
    expect(result.missing).toContain("verified-readback");
    expect(result.work[0]?.verifiedMs).toBeNull();
    if (outcome !== "verified") expect(result.failures).toContain("review-" + outcome);
    expect(JSON.stringify(result)).not.toContain(privateText);
  }
  for (const inconsistent of [
    control.replace("1470", "1950"),
    control
      .replace(line(1400, "action", "ok", { id }), line(1400, "action", "ok", { id, stepId: "a" }))
      .replace(
        line(1470, "readback", "verified", { id }),
        line(1470, "readback", "verified", { id, stepId: "b" }),
      ),
  ]) {
    const result = buildDesktopTimeline({
      ...trial,
      trace: inconsistent,
      annotations: [annotation],
    });
    expect(result.failures).toEqual([]);
    expect(result.missing).toContain("verified-readback");
    expect(result.work[0]?.reviewedReadbackAtMs).toBeNull();
  }
  const clipped = buildDesktopTimeline({
    ...trial,
    annotations: [annotation],
    videoDurationMs: 900,
  });
  expect(clipped.failures).toContain("review-outside-video");
});

test("rejects foreign, overlapping, narrative and out-of-speech annotations", () => {
  for (const patch of [
    { id: "11111111111111111111" },
    { id: privateText },
    { segment: 1 },
    { startMs: 549 },
    { endMs: 851 },
    { startMs: 600.1 },
    { endMs: 600 },
    { outcome: privateText },
    { claim: privateText },
  ])
    expect(() =>
      buildDesktopTimeline({ ...trial, annotations: [{ ...annotation, ...patch }] }),
    ).toThrow();
  expect(() => buildDesktopTimeline({ ...trial, annotations: [annotation, annotation] })).toThrow();
  for (const change of [
    { mode: "rehearsal" },
    { audioStartMs: null },
    { clockUncertaintyMs: null },
    { audioClockError: privateText },
    { recordingError: privateText },
    { recordingSource: "provider" },
    { recordingSegments: null },
    { recordingSegments: { assistant: [{ startMs: 0, endMs: 650, breaks: 0, missingMs: 0 }] } },
    { recordingAnalysis: { ...live.recordingAnalysis, durationMs: 710 } },
    { recordingAnalysis: { ...live.recordingAnalysis, user: [{ startMs: 570, endMs: 650 }] } },
    { markers: [{ name: "call.ended", at: 1750 }] },
  ])
    expect(() =>
      buildDesktopTimeline({
        ...trial,
        report: { ...live, ...change },
        annotations: [annotation],
      }),
    ).toThrow();
});

test("requires a final delivery and excludes progress, interruptions and superseding work", () => {
  for (const interrupted of [
    control.replace('"final"', '"progress"'),
    control.replace("1600", "1700"),
    control + "\n" + line(1700, "request", "start", { id: "11111111111111111111" }),
    control + "\n" + line(1700, "delivery", "progress", { id }),
    control + "\n" + line(1700, "cancellation", "start", { id }),
    control + "\n" + line(1800, "correction", "start", { id }),
  ])
    expect(() =>
      buildDesktopTimeline({ ...trial, trace: interrupted, annotations: [annotation] }),
    ).toThrow();
});

test.skipIf(!Bun.which("ffmpeg") || !Bun.which("ffprobe"))(
  "CLI binds the listening review to a private mix and never overwrites either timeline",
  () => {
    fixture((dir) => {
      const take = join(dir, "take.json");
      const notes = join(dir, "annotations.json");
      const original = join(dir, "desktop-timeline.json");
      const reviewed = join(dir, "desktop-timeline-reviewed.json");
      const mixed = join(dir, "recording.m4a");
      writeFileSync(
        take,
        JSON.stringify({ started_at: 0.9, duration_s: 2, quality: { status: "pass" } }),
      );
      writeFileSync(join(dir, "report.json"), JSON.stringify(live));
      writeFileSync(join(dir, "desktop-trace.jsonl"), control);
      writeFileSync(notes, JSON.stringify([annotation]));
      const run = (...args: string[]) =>
        Bun.spawnSync([
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "desktop-timeline.ts"),
          dir,
          "--take",
          take,
          "--guest-minus-host-ms",
          "0",
          "--clock-uncertainty-ms",
          "10",
          ...args,
        ]);
      expect(run().exitCode).toBe(2);
      const before = readFileSync(original, "utf8");
      expect(run("--annotations", notes).exitCode).toBe(1);
      ffmpeg("-f", "lavfi", "-i", "sine=frequency=440:duration=0.4", "-c:a", "aac", mixed);
      expect(run("--annotations", notes).exitCode).toBe(1);
      ffmpeg("-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.9", "-c:a", "aac", mixed);
      const originalMix = readFileSync(mixed);
      expect(run("--annotations", notes, "--mux").exitCode).toBe(1);
      expect(run("--annotations", notes).exitCode).toBe(0);
      const after = readFileSync(reviewed, "utf8");
      expect(JSON.parse(after).mixSha256).toBe(Bun.SHA256.hash(originalMix, "hex"));
      expect(after).not.toContain(privateText);
      expect(run("--annotations", notes).exitCode).toBe(1);
      expect(readFileSync(reviewed, "utf8")).toBe(after);
      expect(readFileSync(original, "utf8")).toBe(before);
      expect(readFileSync(mixed)).toEqual(originalMix);
    });
  },
);

test("rehearsal reports only clock diagnostics, never a successful desktop QA verdict", () => {
  const rehearsal = {
    mode: "rehearsal",
    ok: true,
    audioStartMs: 1000,
    clockUncertaintyMs: 5,
    recordingAnalysis: {
      durationMs: 5000,
      user: [{ startMs: 120, endMs: 1120 }],
      assistant: [{ startMs: 2090, endMs: 3090 }],
    },
    tones: [
      { side: "caller", at: 1100, lateMs: 20, lengthMs: 1000, ok: true, other: privateText },
      { side: "assistant", at: 3100, lateMs: -10, lengthMs: 1000, ok: true },
    ],
  };
  const clean = buildDesktopTimeline({
    ...trial,
    report: rehearsal,
    trace: "",
    videoDurationMs: 6000,
  });
  expect(clean.rehearsal?.desktopQA).toBe("not-evaluated");
  expect(clean.rehearsal?.tones[1]?.lateMs).toBe(-10);
  expect(clean.missing).toEqual([]);
  expect(JSON.stringify(clean)).not.toContain(privateText);
  const slow = buildDesktopTimeline({
    ...trial,
    report: {
      ...rehearsal,
      ok: false,
      recordingError: "the caller's side ran slow",
      recordingAnalysis: { ...rehearsal.recordingAnalysis, responseDelaysMs: [970, 1040] },
    },
    trace: "",
  });
  expect(slow.failures).toContain("recordingError");
  expect(slow.failures).toContain("harness-failed");
  expect(slow.failures).not.toContain("rehearsal-tones");
  expect(slow.performance.responseDelaysMs).toEqual([]);
  const failed = buildDesktopTimeline({
    ...trial,
    trace: "",
    report: {
      ...rehearsal,
      ok: false,
      audioStartMs: null,
      audioClockError: privateText,
      tones: [],
    },
  });
  expect(failed.failures).toContain("rehearsal-tones");
  expect(failed.failures).toContain("audioClockError");
  expect(failed.missing).toContain("audio-start");
  fixture((dir) => {
    const take = join(dir, "take.json");
    writeFileSync(
      take,
      JSON.stringify({ started_at: 0.9, duration_s: 6, quality: { status: "pass" } }),
    );
    writeFileSync(join(dir, "report.json"), JSON.stringify(rehearsal));
    const run = Bun.spawnSync([
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "desktop-timeline.ts"),
      dir,
      "--take",
      take,
      "--guest-minus-host-ms",
      "0",
      "--clock-uncertainty-ms",
      "1",
    ]);
    expect(run.exitCode).toBe(2);
    expect(JSON.parse(run.stdout.toString()).rehearsal.desktopQA).toBe("not-evaluated");
  });
});
