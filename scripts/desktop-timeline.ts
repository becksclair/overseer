/**
 * Postprocess one disposable partner run, offline:
 * bun --no-env-file scripts/desktop-timeline.ts <evidence-dir>
 *   [--take <sky-box-receipt.json> --guest-minus-host-ms <signed-ms>
 *    --clock-uncertainty-ms <ms> [--mux]]
 *
 * Measure guest minus host near the take using the host midpoint of a guest
 * timestamp query. Include at least half the round trip in the uncertainty.
 * Sky Box started_at is host seconds. The caller supplies the original, uncut
 * audio origin and first provider event in guest epoch ms. report.startedAt
 * includes setup. Transcript arrivals are neither speech nor proof of playback.
 * Exit 2 means the JSON report has gaps or failures. Exit 1 means no new report.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
      /^(call\.(connected|ended)|partner\.joined|computer-use\.(on|off)|outcome\.\d{1,4})$/.test(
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
    for (const span of rows(analysis[speaker])) {
      const { startMs, endMs } = record(span);
      if (!metric(startMs) || !metric(endMs) || endMs <= startMs) continue;
      markers.push({
        source: "audio",
        kind: speaker,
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

function summarizeWork(id: string, events: Control[], markers: Marker[]) {
  const first = (kind: DesktopEvent["kind"], status?: DesktopEvent["status"]) =>
    events.find((e) => e.kind === kind && (!status || e.status === status));
  const request = first("request");
  const elapsed = (e?: Control) =>
    request && e && e.atMs >= request.atMs ? e.atMs - request.atMs : null;
  const evidence = [];
  let verified: Control | undefined;
  let final: Control | undefined;
  let claim: Control | undefined;
  let playback: Control | undefined;
  for (const event of events) {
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
    if (event.kind === "delivery" && event.status === "final") final = event;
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
    if (!verified) missing.push("verified-readback");
    if (!final) missing.push("final-delivery");
    if (!claim) missing.push("claim");
    if (!playback) missing.push("playback");
  }
  return {
    id,
    missing,
    evidence,
    firstCaptureMs: elapsed(first("capture")),
    firstActionMs: elapsed(first("action")),
    firstProgressMs: elapsed(first("delivery", "progress")),
    verifiedMs: elapsed(verified),
    finalDeliveryMs: elapsed(final),
    claimMs: elapsed(claim),
    playbackMs: elapsed(playback),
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
  const analysis = record(report.recordingAnalysis);
  const responseDelaysMs = rows(analysis.responseDelaysMs).filter(metric);
  const groups = new Map<string, Control[]>();
  for (const event of events) {
    if (event.kind === "failure" || ["failed", "blocked", "mismatch"].includes(event.status ?? ""))
      failures.add(event.kind + "-" + (event.status ?? "reported"));
    if (event.kind === "usage") continue;
    if (!event.id) {
      missing.add("correlation-id");
      continue;
    }
    const group = groups.get(event.id) ?? [];
    group.push(event);
    groups.set(event.id, group);
  }
  const work = Array.from(groups, ([id, group]) => summarizeWork(id, group, markers));
  for (const item of work) {
    for (const key of item.missing) missing.add(key);
    for (const e of item.evidence)
      if (e.verifiedAtMs === null) failures.add(e.kind + "-without-verified-readback");
  }
  if (!work.length) missing.add("control-work");
  if (voice === null) missing.add("voice-start");
  if (audio === null) missing.add("audio-start");
  if (video === null) missing.add("video-start");
  if (video !== null && duration === null) missing.add("video-duration");
  if (uncertainty === null) missing.add("clock-uncertainty");
  if (!markers.some((e) => e.source === "voice")) missing.add("voice-events");
  if (!markers.some((e) => e.kind === "partner.session.output_transcript.delta"))
    missing.add("partner-output");
  for (const speaker of ["assistant", "user"])
    if (!markers.some((e) => e.kind === speaker)) missing.add(speaker + "-audio");
  if (markers.some((e) => e.kind === "error" || e.kind === "partner.error"))
    failures.add("voice-error");
  for (const key of ["error", "recordingError", "ledgerError"]) if (report[key]) failures.add(key);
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
  const timeline = [...markers, ...events.map((e) => ({ ...e, source: "control" as const }))]
    .toSorted((a, b) => (a.atMs ?? Infinity) - (b.atMs ?? Infinity))
    .map((e) =>
      Object.assign(e, { videoMs: video === null || e.atMs === null ? null : e.atMs - video }),
    );
  return {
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
      responseDelaysMs,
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
  const path = join(evidence, "desktop-timeline.json");
  if (existsSync(path)) throw new Error();
  const report = record(JSON.parse(optional("report.json")));
  const take = values.take ? resolve(values.take) : undefined;
  const receipt = take ? record(JSON.parse(readFileSync(take, "utf8"))) : {};
  const delta = Number(values["guest-minus-host-ms"]?.trim() || NaN);
  const uncertainty = Number(values["clock-uncertainty-ms"]?.trim() || NaN);
  const result = buildDesktopTimeline({
    report,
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
  if (take && !metric(uncertainty)) result.missing.push("guest-clock-uncertainty");
  if (receipt.limit_reached === true) result.failures.push("video-limit");
  if (receipt.system_alert) result.failures.push("video-alert");
  if (take && record(receipt.quality).status !== "pass")
    result.failures.push("video-quality-unconfirmed");
  // Only siblings of the supplied receipt are eligible. Never follow paths from JSON.
  const mixed = join(evidence, "recording.m4a");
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
  writeFileSync(path, JSON.stringify({ ...result, mux }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    JSON.stringify({
      missing: result.missing,
      failures: result.failures,
      performance: result.performance,
      mux,
    }),
  );
  if (result.failures.length || result.missing.length) process.exitCode = 2;
}

if (import.meta.main) {
  try {
    main();
  } catch {
    console.error(
      "Could not build desktop timeline. Check input files, flags and existing output.",
    );
    process.exitCode = 1;
  }
}
