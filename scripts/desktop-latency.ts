/**
 * Time from the end of the caller's speech to each step of a desktop request, offline:
 * bun --no-env-file scripts/desktop-latency.ts <evidence-dir>...
 *
 * Reads report.json and desktop-trace.jsonl, plus provider-requests.jsonl for older traces and
 * desktop-timeline-reviewed.json for the spoken report, if present. Changes nothing.
 * Live, simulated and replayed runs are reported apart. Times are in ms. A moment the evidence
 * does not show is null in its request and counted as missing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { distribution } from "./desktop-model-comparison.ts";
import { buildDesktopTimeline } from "./desktop-timeline.ts";

export type LatencyRun = {
  report: unknown;
  trace: string;
  /** Rows of provider-requests.jsonl. Their durations have no date of their own. */
  receipts?: string;
  /** Output of a desktop-timeline listening review. */
  reviewed?: unknown;
};
type Turn = { firstTokenMs: number | null; totalMs: number | null };

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const rows = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const metric = (value: unknown): value is number =>
  typeof value === "number" && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const modes = new Set(["live", "check", "rehearsal", "remote", "replay"]);
const at = (found?: { atMs: number | null }) => found?.atMs ?? null;

/** Receipts are matched to turns by order, so every row has to agree with the trace. */
function receiptTurns(text: string | undefined, usage: { inputTokens?: number }[]) {
  const lines = text?.trim().split("\n") ?? [];
  if (lines.length !== usage.length) return;
  const turns: Turn[] = [];
  for (const [index, line] of lines.entries()) {
    try {
      const { firstTokenMs, durationMs, usage: tokens } = record(JSON.parse(line));
      if (record(tokens).inputTokens !== usage[index]!.inputTokens) return;
      turns.push({
        firstTokenMs: metric(firstTokenMs) ? firstTokenMs : null,
        totalMs: metric(durationMs) ? durationMs : null,
      });
    } catch {
      return;
    }
  }
  return turns;
}

function measureCall({ report, trace, receipts, reviewed }: LatencyRun) {
  const { timeline } = buildDesktopTimeline({ report, trace });
  const events = timeline.filter((e) => e.source === "control");
  const sounds = timeline.flatMap((e) =>
    e.source === "audio" && e.atMs !== null
      ? [{ speaker: e.kind, startMs: e.atMs, endMs: e.atMs + (e.durationMs ?? 0) }]
      : [],
  );
  const pieces = rows(record(record(report).deltaTimes)["session.input_transcript.delta"])
    .map((piece) => rows(piece)[0])
    .filter(metric);
  const edges = events.filter((e) => e.kind === "edge");
  const usage = events.filter((e) => e.kind === "usage");
  const fallback = receiptTurns(receipts, usage);
  const requests = events.filter((e) => e.kind === "request");

  return requests.map((request, index) => {
    const own = events.filter((e) => e.id === request.id);
    const next = requests[index + 1]?.atMs ?? Infinity;

    // The speech that led to this request. Its recorded end is the start of every time below.
    const before = edges.filter((e) => e.atMs <= request.atMs);
    const started = before.findLast((e) => e.operation === "start");
    const last = before.at(-1);
    const noticed = last?.operation === "end" ? last.atMs : null;
    const spoken = sounds.findLast((s) => s.speaker === "user" && s.startMs < request.atMs);
    const stopped =
      started && spoken && spoken.endMs >= started.atMs && spoken.endMs <= request.atMs
        ? spoken.endMs
        : null;

    /** Kate's next sound. Unknown while she is already speaking or once the caller speaks again. */
    const soundAfter = (from: number | null) => {
      if (from === null) return null;
      const hers = sounds.filter((s) => s.speaker === "assistant");
      if (hers.some((s) => s.startMs < from && s.endMs > from)) return null;
      const sound = hers.find((s) => s.startMs >= from)?.startMs ?? Infinity;
      const again = edges.find((e) => e.operation === "start" && e.atMs > from)?.atMs ?? Infinity;
      return sound < Math.min(next, again) ? sound : null;
    };

    const sent = own.filter((e) => e.kind === "model" && e.status === "start");
    const tokens = own.filter((e) => e.kind === "model" && e.status === "progress");
    const done = own.filter((e) => e.kind === "usage");
    const turns: Turn[] = sent.length
      ? sent.map((start, i) => {
          const until = sent[i + 1]?.atMs ?? Infinity;
          const token = tokens.find((e) => e.attempt === start.attempt)?.atMs;
          const end = done.find((e) => e.atMs >= start.atMs && e.atMs <= until)?.atMs;
          return {
            firstTokenMs: token === undefined ? null : token - start.atMs,
            totalMs: end === undefined ? null : end - start.atMs,
          };
        })
      : done.map((e) => fallback?.[usage.indexOf(e)] ?? { firstTokenMs: null, totalMs: null });

    const inputs = own.filter((e) => e.kind === "input_check" && e.status === "ok");
    const verified = at(own.find((e) => e.kind === "readback" && e.status === "verified"));
    const handed =
      verified === null
        ? null
        : at(
            own.find((e) => e.kind === "delivery" && e.status !== "blocked" && e.atMs >= verified),
          );
    const claim = rows(record(reviewed).timeline)
      .map(record)
      .find((e) => e.kind === "spoken-claim" && e.id === request.id && e.outcome === "verified");
    const captures = own.filter((e) => e.kind === "capture" && e.status === "ok");

    const moments = {
      speechEndNoticed: noticed,
      finalTranscript:
        pieces.findLast((t) => t <= request.atMs && t >= (started?.atMs ?? Infinity)) ?? null,
      firstSound: soundAfter(stopped),
      requestAccepted: request.atMs,
      brainSent: at(sent[0]),
      brainFirstToken: at(tokens[0]),
      brainComplete: at(done[0]),
      firstInputSent: at(inputs[0]),
      effectVerified: verified,
      resultHandedOver: handed,
      /** May be about something else. Only a listening review can time the report. */
      nextSoundAfterResult: soundAfter(handed),
      reportSpoken: metric(claim?.atMs) ? claim.atMs : null,
    };
    return {
      turns,
      row: {
        ...(Object.fromEntries(
          Object.entries(moments).map(([name, time]) => [
            name,
            time === null || stopped === null ? null : time - stopped,
          ]),
        ) as Record<keyof typeof moments, number | null>),
        modelTurns: turns.length,
        captures: captures.length,
        screenCaptures: captures.filter((e) => e.operation === "observe").length,
        inputs: inputs.length,
      },
    };
  });
}

const turnStats = (turns: Turn[]) => ({
  firstTokenMs: distribution(turns.map((t) => t.firstTokenMs)),
  totalMs: distribution(turns.map((t) => t.totalMs)),
});

function summarize(calls: ReturnType<typeof measureCall>[]) {
  const requests = calls.flat().map(({ row }) => row);
  const keys = Object.keys(requests[0] ?? {}) as (keyof (typeof requests)[number])[];
  return {
    calls: calls.length,
    moments: Object.fromEntries(
      keys.map((key) => [key, distribution(requests.map((row) => row[key]))]),
    ) as Record<(typeof keys)[number], ReturnType<typeof distribution>>,
    connection: {
      firstOfCall: turnStats(calls.flatMap(([first]) => first?.turns.slice(0, 1) ?? [])),
      firstOfLaterRequests: turnStats(
        calls.flatMap((call) => call.slice(1).flatMap(({ turns }) => turns.slice(0, 1))),
      ),
      otherTurns: turnStats(calls.flatMap((call) => call.flatMap(({ turns }) => turns.slice(1)))),
    },
    requests,
  };
}

export function measureDesktopLatency(runs: LatencyRun[]) {
  const groups = new Map<string, ReturnType<typeof measureCall>[]>();
  for (const run of runs) {
    const { mode } = record(run.report);
    const name = typeof mode === "string" && modes.has(mode) ? mode : "unknown";
    groups.set(name, [...(groups.get(name) ?? []), measureCall(run)]);
  }
  const summaries: Record<string, ReturnType<typeof summarize>> = {};
  for (const [name, calls] of groups) summaries[name] = summarize(calls);
  return summaries;
}

if (import.meta.main) {
  try {
    const dirs = process.argv.slice(2);
    if (!dirs.length) throw new Error();
    const runs = dirs.map((dir): LatencyRun => {
      const optional = (name: string) => {
        const path = join(dir, name);
        return existsSync(path) ? readFileSync(path, "utf8") : undefined;
      };
      const reviewed = optional("desktop-timeline-reviewed.json");
      return {
        report: JSON.parse(readFileSync(join(dir, "report.json"), "utf8")),
        trace: readFileSync(join(dir, "desktop-trace.jsonl"), "utf8"),
        receipts: optional("provider-requests.jsonl"),
        reviewed: reviewed && JSON.parse(reviewed),
      };
    });
    console.log(JSON.stringify(measureDesktopLatency(runs), null, 2));
  } catch {
    // Paths and JSON errors can contain private text.
    console.error("Could not measure. Supply evidence folders with report.json and a trace.");
    process.exitCode = 1;
  }
}
