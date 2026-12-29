/** Compare recorded capture observations with independent annotations. See docs/testing/owner-speech.md. */
import assert from "node:assert/strict";
import { ownerSpeechRouteSchema } from "../packages/protocol/src/owner-speech.ts";

type Trial = {
  route: string;
  utterances: { startMs: number; endMs: number; language: "en" | "es" }[];
  playout: [number, number][];
  results?: { onOwner: number; total: number };
};

function intervals(rows: [number, number][]) {
  let last = 0;
  for (const [start, end] of rows) {
    assert(
      Number.isFinite(start) && Number.isFinite(end) && start >= last && end > start,
      "Require ordered non-overlapping intervals in milliseconds",
    );
    last = end;
  }
}

// Nearest rank keeps percentiles reproducible even for small samples.
function percentile(values: number[], fraction: number) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}

const time = (ms?: number) => (ms === undefined ? "—" : ms === Infinity ? "miss" : String(ms));
const pair = (times: number[]) =>
  [percentile(times, 0.5), percentile(times, 0.9)].map(time).join(" / ");
const enough = (g: { n: number; languages: Set<string> }) => g.n >= 60 && g.languages.size === 2;

export function scoreSpeech(trial: Trial, csv: string) {
  const route = ownerSpeechRouteSchema.parse(trial.route);
  assert(route !== "unknown", "Label the actual route before scoring");
  const { utterances, playout, results } = trial;
  intervals(utterances.map(({ startMs, endMs }) => [startMs, endMs]));
  intervals(playout);
  const [header, ...lines] = csv.trim().split(/\r?\n/u);
  assert.equal(header, "phase,atMs,detectedAtMs");
  const segments: { start: number; decision: number; end: number; ended: number }[] = [];
  let last = 0;
  for (const line of lines) {
    const [phase, sound, detection] = line.split(",");
    const at = Number(sound);
    const now = Number(detection);
    assert(Number.isFinite(now) && now >= last && at >= 0 && at <= now, "Invalid observation time");
    last = now;
    if (phase === "start")
      segments.push({ start: at, decision: now, end: Infinity, ended: Infinity });
    else if (phase === "end") {
      const segment = segments.at(-1);
      assert(segment && segment.end === Infinity && at >= segment.start, "Unpaired end");
      segment.end = at;
      segment.ended = now;
    } else assert(phase === "quiet" || phase === "speaking", "Unknown phase");
  }
  assert(
    segments.every((s) => Number.isFinite(s.end)),
    "Missing end. Check capture gaps and trailing silence",
  );
  const solo = { n: 0, misses: 0, languages: new Set<string>() };
  const over = { n: 0, misses: 0, languages: new Set<string>() };
  const startLate: number[] = [],
    early: number[] = [],
    soloEarly: number[] = [],
    recovery: number[] = [];
  let aloneMs = playout.reduce((sum, [a, b]) => sum + b - a, 0);
  let split = 0;
  for (const { startMs: start, endMs: end, language } of utterances) {
    assert(language === "en" || language === "es");
    const played = playout.filter(([a, b]) => a < end && b > start);
    for (const [a, b] of played) aloneMs -= Math.min(end, b) - Math.max(start, a);
    const matches = segments.filter((s) => s.start + 10 > start && s.start < end);
    const first = matches[0],
      final = matches.at(-1);
    if (final) {
      early.push(Math.max(0, end - final.end));
      if (!played.length) soloEarly.push(Math.max(0, end - final.end));
    }
    split += Math.max(0, matches.length - 1);
    if (!played.length || (played[0]![0] <= start && played[0]![1] >= end)) {
      const group = played.length ? over : solo;
      group.n++;
      group.languages.add(language);
      if (!first || first.decision > end) group.misses++;
      else if (group === solo) startLate.push(Math.max(0, first.decision - start));
    }
    for (const [, stop] of played) {
      if (end - stop < 500) continue;
      const noticed = matches.find((s) => s.ended > stop && s.decision <= end);
      recovery.push(noticed ? Math.max(0, noticed.decision - stop) : Infinity);
    }
  }
  const falseStarts = segments.filter(
    (s) =>
      playout.some(([a, b]) => s.start >= a && s.start < b) &&
      !utterances.some((u) => s.start + 10 > u.startMs && s.start < u.endMs),
  ).length;
  const speaker = route === "loudspeaker";
  const rows: string[] = [];
  const row = (name: string, value: string, limit: string, ok?: boolean) =>
    rows.push(
      [
        name,
        value,
        limit,
        limit === "no limit"
          ? "measured"
          : ok === undefined
            ? "unverified"
            : ok
              ? "within"
              : "outside",
      ].join(" | "),
    );
  row(
    "Alone / overlap",
    solo.n + " / " + over.n,
    "≥60 each, English and Spanish",
    enough(solo) && enough(over),
  );
  row(
    "Alone missed",
    solo.misses + "/" + solo.n,
    "≤2/60",
    enough(solo) ? solo.misses * 60 <= 2 * solo.n : undefined,
  );
  row(
    "Alone start late, ms p50 / p90",
    pair(startLate),
    "≤200 / 400",
    startLate.length
      ? percentile(startLate, 0.5)! <= 200 && percentile(startLate, 0.9)! <= 400
      : undefined,
  );
  row(
    "Alone end early, ms p50 / p90",
    pair(soloEarly),
    "p90 ≤300",
    soloEarly.length ? percentile(soloEarly, 0.9)! <= 300 : undefined,
  );
  row(
    "All ends early, ms p50 / p90",
    pair(early),
    "p90 ≤300",
    early.length ? percentile(early, 0.9)! <= 300 : undefined,
  );
  const rate = (falseStarts * 60000) / aloneMs;
  row(
    "Playback alone, false starts/min",
    aloneMs
      ? rate.toFixed(2) + " (" + falseStarts + " in " + (aloneMs / 1000).toFixed(1) + " s)"
      : "—",
    speaker ? "≤3" : "≤1",
    aloneMs ? rate <= (speaker ? 3 : 1) : undefined,
  );
  const missed = over.misses / over.n;
  row(
    "Overlap missed",
    over.n ? over.misses + "/" + over.n + " (" + (100 * missed).toFixed(1) + "%)" : "—",
    speaker ? "no limit" : "≤25%",
    speaker || !enough(over) ? undefined : missed <= 0.25,
  );
  const worst = percentile(recovery, 1);
  row(
    "After playback, ms p50 / p90 / max",
    pair(recovery) + " / " + time(worst) + " (" + recovery.length + " trials)",
    "all ≤500",
    worst === undefined ? undefined : worst <= 500,
  );
  if (results)
    assert(
      Number.isInteger(results.total) &&
        results.total > 0 &&
        Number.isInteger(results.onOwner) &&
        results.onOwner >= 0 &&
        results.onOwner <= results.total,
    );
  row(
    "Results over owner",
    results ? results.onOwner + "/" + results.total : "requires delivery replay",
    "≤10%",
    results ? results.onOwner * 10 <= results.total : undefined,
  );
  return [
    route + " · " + split + " extra starts within utterances",
    "Measure | Observed | Limit | Comparison",
    ...rows,
  ].join("\n");
}

if (import.meta.main) {
  const [labels, observations] = Bun.argv.slice(2);
  assert(labels && observations, "Expected route.json observations.csv");
  console.log(scoreSpeech(await Bun.file(labels).json(), await Bun.file(observations).text()));
}
