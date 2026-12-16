/**
 * Postprocess one disposable partner run, offline:
 * bun --no-env-file scripts/desktop-timeline.ts <evidence-dir>
 *   [--take <sky-box-receipt.json> --guest-minus-host-ms <signed-ms>
 *    --clock-uncertainty-ms <ms> [--mux | --annotations <review.json>]]
 *
 * Listen to recording.m4a. Mark only the audible result claim, in milliseconds
 * from the start of that uncut mix. Copy work.id and the zero-based assistant
 * segment from the first timeline. One example review file:
 * [{"id":"0123456789abcdef0123","segment":2,"startMs":8200,"endMs":9350,"outcome":"verified"}]
 * Use inaccurate or unsupported for a wrong or unsubstantiated result.
 * The reviewed timeline is separate. A review cannot verify a desktop action.
 *
 * Measure guest minus host near the take using the host midpoint of a guest
 * timestamp query. Include at least half the round trip in the uncertainty.
 * Sky Box started_at is host seconds. The caller supplies the original, uncut
 * audio origin and first provider event in guest epoch ms. report.startedAt
 * includes setup. Transcript arrivals are neither speech nor proof of playback.
 * Exit 2 indicates gaps, failures or a clock-only rehearsal. Exit 1 means no new report.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  desktopTraceLimit,
  projectDesktopEvent,
  type DesktopEvent,
} from "../apps/control/src/desktop-telemetry.ts";
import { muxDesktopVideo } from "./desktop-timeline-mux.ts";
export { muxDesktopVideo };

type Control = DesktopEvent & { atMs: number };
type Marker = {
  source: "voice" | "audio" | "harness";
  kind: string;
  atMs: number | null;
  relativeMs?: number;
  durationMs?: number;
  segment?: number;
};
type Input = {
  report: unknown;
  trace: string;
  daemonLog?: string;
  voiceStartMs?: number | null;
  audioStartMs?: number | null;
  videoStartMs?: number | null;
  videoDurationMs?: number;
  clockUncertaintyMs?: number;
  annotations?: unknown;
};

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const metric = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const origin = (value: unknown) => (metric(value) ? value : null);

const voiceTypes = new Set([
  "session.started",
  "session.closed",
  "session.input_transcript.delta",
  "session.output_transcript.delta",
  "session.delegation.created",
  "session.commentary.appended",
  "session.usage.updated",
  "session.paused",
  "session.resumed",
  "overseer.farewell.ended",
  "overseer.desktop-speech.start.heard",
  "overseer.desktop-speech.start.sent",
  "overseer.desktop-speech.start.refused",
  "overseer.desktop-speech.end.heard",
  "overseer.desktop-speech.end.sent",
  "overseer.desktop-speech.end.refused",
  "error",
]);

function controls(trace: string, failures: Set<string>) {
  const events: Control[] = [];
  if (trace.length > desktopTraceLimit - 512) failures.add("trace-possibly-truncated");
  for (const line of trace.slice(0, desktopTraceLimit).split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      const event = projectDesktopEvent(row, true);
      if (event && metric(row.atMs)) {
        events.push({ ...event, atMs: row.atMs });
        continue;
      }
    } catch {
      // A torn final line is evidence of a partial trace. Never echo it.
    }
    failures.add("invalid-control-event");
  }
  return events.toSorted((a, b) => a.atMs - b.atMs);
}

function speechAndVoice(
  report: Record<string, unknown>,
  voice: number | null,
  audio: number | null,
) {
  const markers: Marker[] = [];
  for (const item of rows(report.markers)) {
    const { at, name } = record(item);
    if (
      metric(at) &&
      typeof name === "string" &&
      /^(call\.(connected|ended)|partner\.joined|computer-use\.(on|off)|outcome\.((moved|created)\.)?\d{1,4})$/.test(
        name,
      )
    )
      markers.push({ source: "harness", kind: name, atMs: at });
  }
  for (const item of rows(report.voiceEvents)) {
    const { at, type, endAt } = record(item);
    if (typeof type !== "string" || !voiceTypes.has(type.replace(/^partner\./, "")) || !metric(at))
      continue;
    markers.push({
      source: "voice",
      kind: type,
      atMs: voice === null ? null : voice + at,
      relativeMs: at,
      ...(metric(endAt) && endAt >= at ? { durationMs: endAt - at } : {}),
    });
  }
  const analysis = record(report.recordingAnalysis);
  for (const speaker of ["user", "assistant"]) {
    for (const [segment, span] of rows(analysis[speaker]).entries()) {
      const { startMs, endMs } = record(span);
      if (!metric(startMs) || !metric(endMs) || endMs <= startMs) continue;
      markers.push({
        source: "audio",
        kind: speaker,
        segment,
        atMs: audio === null ? null : audio + startMs,
        relativeMs: startMs,
        durationMs: endMs - startMs,
      });
    }
  }
  return markers;
}

function usage(events: Control[], log: string) {
  const totals: Partial<
    Record<"inputTokens" | "outputTokens" | "cachedTokens" | "costUsd", number>
  > = {};
  for (const event of events) {
    if (event.kind !== "usage") continue;
    for (const key of ["inputTokens", "outputTokens", "cachedTokens", "costUsd"] as const) {
      const value = event[key];
      if (value !== undefined) totals[key] = (totals[key] ?? 0) + value;
    }
  }
  // Live usage snapshots are cumulative. Unlike per-inference token deltas, never sum them.
  const snapshot = Array.from(
    log.matchAll(/Live usage: ([\d.?]+) billable s \(active ([\d.?]+), standby ([\d.?]+)\)/g),
  ).at(-1);
  return {
    ...totals,
    liveSeconds: origin(Number(snapshot?.[1])),
    activeSeconds: origin(Number(snapshot?.[2])),
    standbySeconds: origin(Number(snapshot?.[3])),
  };
}

// A loopback tone check exercises the clock only. Keep failed and missed tones
// visible without classifying the sounds as a partner conversation.
function clockRehearsal(report: Record<string, unknown>, failures: Set<string>) {
  const tones = rows(report.tones).map((item) => {
    const { side, at, lateMs, lengthMs, ok } = record(item);
    return {
      side: side === "assistant" || side === "caller" ? side : null,
      atMs: origin(at),
      lateMs: typeof lateMs === "number" && Number.isFinite(lateMs) ? lateMs : null,
      lengthMs: origin(lengthMs),
      ok: ok === true,
    };
  });
  if (
    !tones.some((t) => t.side === "assistant") ||
    !tones.some((t) => t.side === "caller") ||
    tones.some((t) => !t.ok || !t.side || t.atMs === null || t.lateMs === null || !t.lengthMs)
  )
    failures.add("rehearsal-tones");
  return { desktopQA: "not-evaluated", tones };
}

type Review = {
  source: "review";
  kind: "spoken-claim";
  id: string;
  outcome: "verified" | "inaccurate" | "unsupported";
  segment: number;
  startMs: number;
  endMs: number;
  atMs: number;
  durationMs: number;
  deliveryAtMs: number;
};

// Only these fixed diagnostics can be printed. JSON, file and process errors can contain private text.
class ReviewError extends Error {}

// A long healthy capture can include short, fully accounted-for playback pauses.
// Only judge uninterrupted speech. A missing pause list or missing samples still fails.
function continuousSpeech(
  report: Record<string, unknown>,
  start: number,
  end: number,
  uncertainty: number,
) {
  const segments = rows(record(report.recordingSegments).assistant);
  if (segments.length !== 1) return false;
  const { startMs, endMs, breaks, pausedMs, missingMs } = record(segments[0]);
  if (!metric(startMs) || !metric(endMs) || startMs > start || end > endMs || missingMs !== 0)
    return false;
  const pauses = rows(record(report.recordingPauses).assistant);
  if (pauses.length !== breaks) return false;
  if (!pauses.length) return pausedMs === undefined || pausedMs === 0;
  let previous = startMs;
  let total = 0;
  for (const pause of pauses) {
    const { startMs: at, ms, samples } = record(pause);
    if (
      !metric(at) ||
      !metric(ms) ||
      !ms ||
      ms >= 250 ||
      samples !== "present" ||
      at < previous ||
      at + ms > endMs ||
      (at <= end + uncertainty && at + ms >= start - uncertainty)
    )
      return false;
    previous = at + ms;
    total += ms;
  }
  // The recorder rounds individual lengths and the sum separately.
  return metric(pausedMs) && Math.abs(pausedMs - total) <= (pauses.length + 1) / 2;
}

// Accept an explicit listening judgment only. Never assign a result from transcript
// text, speech proximity or a progress handoff. Reject the entire file on ambiguity.
function reviewedClaims(
  annotations: unknown,
  report: Record<string, unknown>,
  events: Control[],
  markers: Marker[],
  audio: number | null,
): Review[] {
  if (annotations === undefined) return [];
  const analysis = record(report.recordingAnalysis);
  const uncertainty = report.clockUncertaintyMs;
  if (
    !Array.isArray(annotations) ||
    !annotations.length ||
    annotations.length > 500 ||
    report.mode !== "live" ||
    report.recordingSource !== "client" ||
    audio === null ||
    audio !== report.audioStartMs ||
    !metric(uncertainty) ||
    !metric(analysis.durationMs) ||
    report.audioClockError ||
    report.recordingError
  )
    throw new ReviewError("Review requires a dated, uninterrupted client recording");

  const reviews: Review[] = [];
  for (const [index, item] of annotations.entries()) {
    const row = record(item);
    const { id, outcome, segment, startMs, endMs } = row;
    const invalid = new ReviewError(`Invalid or ambiguous audio annotation ${index + 1}`);
    if (
      Object.keys(row).length !== 5 ||
      typeof id !== "string" ||
      !/^[a-f0-9]{20}$/.test(id) ||
      (outcome !== "verified" && outcome !== "inaccurate" && outcome !== "unsupported") ||
      !metric(segment) ||
      !metric(startMs) ||
      !metric(endMs) ||
      ![segment, startMs, endMs].every(Number.isSafeInteger) ||
      startMs >= endMs ||
      endMs > analysis.durationMs ||
      reviews.some((r) => startMs < r.endMs && r.startMs < endMs)
    )
      throw invalid;
    const contains = (span: unknown) => {
      const bounds = record(span);
      return (
        metric(bounds.startMs) &&
        metric(bounds.endMs) &&
        bounds.startMs <= startMs &&
        endMs <= bounds.endMs
      );
    };
    const speech = record(rows(analysis.assistant)[segment]);
    if (
      !contains(speech) ||
      !metric(speech.startMs) ||
      !metric(speech.endMs) ||
      !continuousSpeech(report, speech.startMs, speech.endMs, uncertainty)
    )
      throw invalid;

    // Both timestamps use the guest clock. Include the recording's uncertainty
    // at both edges, not the host offset error used only for the video.
    const atMs = audio + startMs;
    const until = audio + endMs + uncertainty;
    const request = events.find((e) => e.id === id && e.kind === "request");
    const finalIndex = events.findLastIndex(
      (e) => e.id === id && e.kind === "delivery" && e.status === "final",
    );
    const final = events[finalIndex];
    if (
      !request ||
      !final ||
      final.atMs < request.atMs ||
      audio + speech.startMs - uncertainty < final.atMs
    )
      throw invalid;
    const superseded = events.some((e, i) => {
      if (e.atMs >= until) return false;
      if (e.kind === "request") return e !== request && e.atMs >= request.atMs;
      if (e.id === id && (e.kind === "cancellation" || e.kind === "correction")) return true;
      return i > finalIndex && !["usage", "claim", "playback"].includes(e.kind);
    });
    const interrupted = markers.some((e) => {
      if (e.atMs === null) return false;
      if (e.kind === "user")
        return e.atMs < audio + endMs && e.atMs + (e.durationMs ?? 0) > final.atMs;
      return (
        (e.kind === "call.ended" || e.kind === "computer-use.off") &&
        e.atMs >= request.atMs &&
        e.atMs < until
      );
    });
    if (superseded || interrupted) throw invalid;
    reviews.push({
      source: "review",
      kind: "spoken-claim",
      id,
      outcome,
      segment,
      startMs,
      endMs,
      atMs,
      durationMs: endMs - startMs,
      deliveryAtMs: final.atMs,
    });
  }
  return reviews.toSorted((a, b) => a.atMs - b.atMs);
}

function summarizeWork(id: string, events: Control[], markers: Marker[], reviews: Review[]) {
  const first = (kind: DesktopEvent["kind"], status?: DesktopEvent["status"]) =>
    events.find((e) => e.kind === kind && (!status || e.status === status));
  const request = first("request");
  const elapsed = (e?: Control | Review) =>
    request && e && e.atMs >= request.atMs ? e.atMs - request.atMs : null;
  const evidence = [];
  let verified: Control | undefined;
  let actionStep: string | undefined;
  let verifiedAtDelivery: Control | undefined;
  let final: Control | undefined;
  let claim: Control | undefined;
  let playback: Control | undefined;
  for (const event of events) {
    if (event.kind === "action") actionStep = event.stepId;
    // A previous step's result cannot justify a later action, even within the same request.
    if (
      ["action", "request", "retry", "correction", "cancellation", "failure"].includes(
        event.kind,
      ) ||
      ["failed", "cancelled", "blocked", "mismatch"].includes(event.status ?? "")
    ) {
      verified = claim = playback = final = undefined;
      continue;
    }
    if (event.kind === "readback") verified = event.status === "verified" ? event : undefined;
    if (event.kind === "delivery" && event.status === "final") {
      final = event;
      verifiedAtDelivery = !actionStep || actionStep === verified?.stepId ? verified : undefined;
    }
    if (event.kind !== "claim" && event.kind !== "playback") continue;
    if (event.status === "start" || event.status === "progress") continue;
    if (event.kind === "claim") claim = event;
    else playback = event;
    evidence.push({
      kind: event.kind,
      atMs: event.atMs,
      stepId: event.stepId,
      verifiedAtMs:
        verified && (!event.stepId || event.stepId === verified.stepId) ? verified.atMs : null,
    });
  }
  // The next audible segment may be unrelated. Keep this timing separate from confirmed playback.
  const delivered = final?.atMs;
  const review = reviews.find((r) => r.id === id && r.deliveryAtMs === delivered);
  const supportingReadback = review && verified ? verifiedAtDelivery : verified;
  const speech =
    delivered === undefined
      ? null
      : markers.find(
          (e) =>
            e.source === "audio" &&
            e.kind === "assistant" &&
            e.atMs !== null &&
            e.atMs >= delivered,
        )?.atMs;
  const missing = [];
  if (!request) missing.push("request");
  if (!first("cancellation")) {
    if (!supportingReadback) missing.push("verified-readback");
    if (!final) missing.push("final-delivery");
    if (!claim && !review) missing.push("claim");
    if (!playback && !review) missing.push("playback");
  }
  return {
    id,
    missing,
    evidence,
    ...(review && { reviewedReadbackAtMs: verifiedAtDelivery?.atMs ?? null }),
    firstCaptureMs: elapsed(first("capture")),
    firstActionMs: elapsed(first("action")),
    firstProgressMs: elapsed(first("delivery", "progress")),
    verifiedMs: elapsed(supportingReadback),
    finalDeliveryMs: elapsed(final),
    claimMs: elapsed(claim ?? review),
    playbackMs: elapsed(playback ?? review),
    deliveryToNextSpeechMs: delivered !== undefined && speech != null ? speech - delivered : null,
    cancelledMs: elapsed(first("cancellation")),
  };
}

export function buildDesktopTimeline(input: Input) {
  const report = record(input.report);
  const { voiceStartMs = report.voiceStartMs, audioStartMs = report.audioStartMs } = input;
  const voice = origin(voiceStartMs);
  const audio = origin(audioStartMs);
  const uncertainty = origin(input.clockUncertaintyMs ?? report.clockUncertaintyMs);
  const video = origin(input.videoStartMs);
  const duration = origin(input.videoDurationMs);
  const failures = new Set<string>();
  const missing = new Set<string>();
  const events = controls(input.trace, failures);
  const markers = speechAndVoice(report, voice, audio);
  const reviews = reviewedClaims(input.annotations, report, events, markers, audio);
  for (const review of reviews) {
    if (review.outcome !== "verified") failures.add("review-" + review.outcome);
    if (
      video !== null &&
      duration !== null &&
      (review.atMs < video || review.atMs + review.durationMs > video + duration)
    )
      failures.add("review-outside-video");
  }
  const analysis = record(report.recordingAnalysis);
  const groups = new Map<string, Control[]>();
  for (const event of events) {
    if (event.kind === "failure" || ["failed", "blocked", "mismatch"].includes(event.status ?? ""))
      failures.add(event.kind + "-" + (event.status ?? "reported"));
    // Speech and routing precede admission. They belong on the timeline even when no run starts.
    if (
      event.kind === "usage" ||
      event.kind === "route" ||
      event.kind === "hold" ||
      event.kind === "edge"
    )
      continue;
    if (!event.id) {
      missing.add("correlation-id");
      continue;
    }
    const group = groups.get(event.id) ?? [];
    group.push(event);
    groups.set(event.id, group);
  }
  const work = Array.from(groups, ([id, group]) => summarizeWork(id, group, markers, reviews));
  for (const item of work) {
    for (const key of item.missing) missing.add(key);
    for (const e of item.evidence)
      if (e.verifiedAtMs === null) failures.add(e.kind + "-without-verified-readback");
  }
  const rehearsal = report.mode === "rehearsal";
  if (!rehearsal) {
    if (!work.length) missing.add("control-work");
    if (voice === null) missing.add("voice-start");
    if (!markers.some((e) => e.source === "voice")) missing.add("voice-events");
    if (!markers.some((e) => e.kind === "partner.session.output_transcript.delta"))
      missing.add("partner-output");
  }
  if (audio === null) missing.add("audio-start");
  if (video === null) missing.add("video-start");
  if (video !== null && duration === null) missing.add("video-duration");
  if (uncertainty === null) missing.add("clock-uncertainty");
  for (const speaker of ["assistant", "user"])
    if (!markers.some((e) => e.kind === speaker)) missing.add(speaker + "-audio");
  if (markers.some((e) => e.kind === "error" || e.kind === "partner.error"))
    failures.add("voice-error");
  for (const key of ["error", "recordingError", "audioClockError", "ledgerError", "imageDataFound"])
    if (report[key]) failures.add(key);
  if (
    (rehearsal ? report.ok !== true : report.ok === false) ||
    rows(report.collectionErrors).length
  )
    failures.add("harness-failed");
  if (report.recordingSource === "provider") failures.add("undated-provider-copy");
  if (rows(report.pageErrors).length || rows(record(report.lastSnapshot).errors).length)
    failures.add("page-errors");
  const offsetMs = audio !== null && video !== null ? audio - video : null;
  const audioDurationMs = origin(analysis.durationMs);
  if (audioDurationMs === null) missing.add("audio-duration");
  if (
    video !== null &&
    duration !== null &&
    events.some((e) => e.kind !== "usage" && (e.atMs < video || e.atMs >= video + duration))
  )
    failures.add("work-outside-video");
  if (
    offsetMs !== null &&
    ((duration !== null && offsetMs >= duration) ||
      (audioDurationMs !== null && offsetMs + audioDurationMs <= 0))
  )
    failures.add("no-media-overlap");
  const clock = rehearsal ? clockRehearsal(report, failures) : undefined;
  const timeline = [
    ...markers,
    ...reviews,
    ...events.map((e) => ({ ...e, source: "control" as const })),
  ]
    .toSorted((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity))
    .map((e) =>
      Object.assign(e, { videoMs: video === null || e.atMs === null ? null : e.atMs - video }),
    );
  return {
    rehearsal: clock,
    sync: {
      voiceStartMs: voice,
      audioStartMs: audio,
      videoStartMs: video,
      videoDurationMs: duration,
      audioDurationMs,
      offsetMs,
      clockUncertaintyMs: uncertainty,
    },
    missing: [...missing],
    failures: [...failures],
    performance: {
      responseDelaysMs: rehearsal ? [] : rows(analysis.responseDelaysMs).filter(metric),
      retries: events.filter((e) => e.kind === "retry").length,
      corrections: events.filter((e) => e.kind === "correction").length,
      usage: usage(events, input.daemonLog ?? ""),
    },
    work,
    timeline,
  };
}

function main() {
  // parseArgs otherwise treats the sign of a negative offset as an option.
  const args = process.argv.slice(2);
  const index = args.indexOf("--guest-minus-host-ms");
  if (index >= 0 && args[index + 1]?.startsWith("-") && Number.isFinite(Number(args[index + 1])))
    args.splice(index, 2, `--guest-minus-host-ms=${args[index + 1]}`);
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      take: { type: "string" },
      annotations: { type: "string" },
      "guest-minus-host-ms": { type: "string" },
      "clock-uncertainty-ms": { type: "string" },
      mux: { type: "boolean" },
    },
  });
  const dir = positionals[0];
  if (!dir || positionals.length !== 1) throw new Error();
  const evidence = resolve(dir);
  const optional = (name: string) => {
    const path = join(evidence, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  const reviewing = values.annotations !== undefined;
  if (reviewing && values.mux) throw new Error();
  const path = join(
    evidence,
    reviewing ? "desktop-timeline-reviewed.json" : "desktop-timeline.json",
  );
  if (existsSync(path)) throw new Error();
  const mixed = join(evidence, "recording.m4a");
  const report = record(JSON.parse(optional("report.json")));
  const take = values.take ? resolve(values.take) : undefined;
  const receipt = take ? record(JSON.parse(readFileSync(take, "utf8"))) : {};
  const delta = Number(values["guest-minus-host-ms"]?.trim() || NaN);
  const uncertainty = Number(values["clock-uncertainty-ms"]?.trim() || NaN);
  const result = buildDesktopTimeline({
    report,
    annotations: reviewing ? JSON.parse(readFileSync(values.annotations!, "utf8")) : undefined,
    trace: optional("desktop-trace.jsonl"),
    daemonLog: optional("daemon.log"),
    videoStartMs:
      metric(receipt.started_at) && Number.isFinite(delta)
        ? Math.round(receipt.started_at * 1000 + delta)
        : null,
    videoDurationMs: metric(receipt.duration_s) ? Math.round(receipt.duration_s * 1000) : undefined,
    clockUncertaintyMs:
      metric(uncertainty) && metric(report.clockUncertaintyMs)
        ? report.clockUncertaintyMs + uncertainty
        : undefined,
  });
  let mixSha256: string | undefined;
  if (reviewing) {
    if (!lstatSync(mixed).isFile()) throw new ReviewError("Missing mixed recording");
    const probe = Bun.spawnSync(
      [
        "ffprobe",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-select_streams",
        "a:0",
        "-show_entries",
        "stream=duration",
        "-of",
        "default=nw=1:nk=1",
        mixed,
      ],
      { timeout: 10_000 },
    );
    const lengthMs = Number(probe.stdout.toString()) * 1000;
    if (
      !probe.success ||
      !metric(lengthMs) ||
      result.timeline.some((e) => e.source === "review" && e.endMs > lengthMs)
    )
      throw new ReviewError("Cannot confirm reviewed intervals in recording.m4a with ffprobe");
    mixSha256 = createHash("sha256").update(readFileSync(mixed)).digest("hex");
  }
  if (take && !metric(uncertainty)) result.missing.push("guest-clock-uncertainty");
  if (receipt.limit_reached === true) result.failures.push("video-limit");
  if (receipt.system_alert) result.failures.push("video-alert");
  if (take && record(receipt.quality).status !== "pass")
    result.failures.push("video-quality-unconfirmed");
  // Only siblings of the supplied receipt are eligible. Never follow paths from JSON.
  const mux = values.mux
    ? muxDesktopVideo({
        video: take?.replace(/\.json$/, ".mp4") ?? "",
        audio: existsSync(mixed) ? mixed : join(evidence, "recording.wav"),
        output: join(evidence, "desktop-mux.mp4"),
        videoStartMs: result.sync.videoStartMs,
        audioStartMs: result.sync.audioStartMs,
      })
    : undefined;
  if (mux && !mux.ok) result.failures.push("mux-failed");
  writeFileSync(path, JSON.stringify({ ...result, mux, mixSha256 }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      missing: result.missing,
      failures: result.failures,
      performance: result.performance,
      rehearsal: result.rehearsal,
      mux,
    }),
  );
  if (result.rehearsal || result.failures.length || result.missing.length) process.exitCode = 2;
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(
      error instanceof ReviewError
        ? error.message
        : "Could not build desktop timeline. Check input files, flags and existing output.",
    );
    process.exitCode = 1;
  }
}
