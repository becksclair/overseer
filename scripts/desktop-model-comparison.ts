import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FIREWORKS_BRAIN_MODEL,
  FIREWORKS_RECEIPT_MODELS,
  FIREWORKS_SERVED_MODEL,
} from "../packages/operator-contract/src/index.ts";

const routes = {
  terra: { provider: "openai", model: "gpt-6.1-terra", serviceTier: "priority" },
  deepseek: {
    provider: "fireworks",
    model: FIREWORKS_BRAIN_MODEL,
    serviceTier: null,
  },
} as const;
const tasks = ["look", "move", "drawing", "reopen", "stop"] as const;
const optionalStatus = new Set(["drawing.check", "drawing.extension-1", "drawing.extension-2"]);
const controls = ["stackSha256", "toolsSha256", "sceneSha256", "workflowSha256"] as const;
type Arm = keyof typeof routes;
type Row = Record<string, unknown>;
export type Take = {
  comparison?: unknown;
  requests: unknown[];
  report: unknown;
  score: unknown;
  timeline: unknown;
};

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid comparison evidence");
}
function object(v: unknown): Row {
  check(v && typeof v === "object" && !Array.isArray(v));
  return v as Row;
}
function list(v: unknown): unknown[] {
  check(Array.isArray(v));
  return v;
}
function choice<T extends string>(v: unknown, values: readonly T[]): T {
  check(values.some((x) => x === v));
  return v as T;
}
function metric(v: unknown) {
  check(typeof v === "number" && v >= 0 && v <= Number.MAX_SAFE_INTEGER);
  return v;
}
function count(v: unknown) {
  check(Number.isSafeInteger(v));
  return metric(v);
}
const optional = (v: unknown) => (v == null ? null : metric(v));
const quantity = (v: unknown) => (v == null ? null : count(v));
function flag(v: unknown) {
  check(typeof v === "boolean");
  return v;
}
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

export function readTake(dir: string): Take {
  try {
    check(lstatSync(dir).isDirectory());
    const read = (name: string, required = true) => {
      const path = join(dir, name);
      const info = lstatSync(path, { throwIfNoEntry: false });
      if (!required && !info) return "";
      check(info?.isFile() && info.size <= 32 * 1024 * 1024);
      const text = readFileSync(path, "utf8").trim();
      check(text);
      return text;
    };
    const comparison = read("comparison.json", false);
    const requests = read("provider-requests.jsonl", false);
    return {
      comparison: comparison ? JSON.parse(comparison) : undefined,
      requests: requests ? requests.split(/\r?\n/).map((line) => JSON.parse(line)) : [],
      report: JSON.parse(read("report.json")),
      score: JSON.parse(read("score.json")),
      timeline: JSON.parse(read("desktop-timeline.json")),
    };
  } catch {
    // Do not surface filesystem paths, malformed lines or parser excerpts.
    throw new Error("Invalid comparison evidence");
  }
}

// Emit only recognized values. Keep a substitution distinguishable from a missing response.
function native(value: unknown) {
  const row = object(value);
  function field(key: string, allowed: string[]) {
    const v = row[key];
    check(v === null || typeof v === "string");
    return v === null ? null : allowed.includes(v) ? v : "other";
  }
  return {
    model: field("model", [routes.terra.model, ...FIREWORKS_RECEIPT_MODELS]),
    serviceTier: field("serviceTier", [
      "priority",
      "fast",
      "auto",
      "default",
      "standard",
      "flex",
      "scale",
      "batch",
    ]),
    reasoningEffort: field("reasoningEffort", [
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]),
  };
}

function request(value: unknown) {
  const row = object(value);
  const durationMs = optional(row.durationMs);
  const firstTokenMs = optional(row.firstTokenMs);
  check(durationMs === null || firstTokenMs === null || firstTokenMs <= durationMs);
  const costUsd = optional(row.costUsd);
  const costBasis = choice(row.costBasis, ["reported", "estimated", "unknown"] as const);
  check((costUsd === null) === (costBasis === "unknown"));
  const usage = row.usage == null ? null : object(row.usage);
  const tokens = usage && {
    inputTokens: count(usage.inputTokens),
    cachedInputTokens: quantity(usage.cachedInputTokens),
    outputTokens: count(usage.outputTokens),
    reasoningTokens: quantity(usage.reasoningTokens),
  };
  if (tokens)
    check(
      (tokens.cachedInputTokens ?? 0) <= tokens.inputTokens &&
        (tokens.reasoningTokens ?? 0) <= tokens.outputTokens,
    );
  return {
    index: count(row.index),
    provider: choice(row.provider, ["openai", "fireworks"] as const),
    requested: native(row.requested),
    served: native(row.served),
    status: choice(row.status, ["completed", "failed", "cancelled", "unavailable"] as const),
    durationMs,
    firstTokenMs,
    usage: tokens,
    costUsd,
    costBasis,
  };
}

type Request = ReturnType<typeof request>;
function classify(rows: Request[], arm: Arm | null, complete: boolean) {
  if (rows.some((r) => r.status === "unavailable")) return "unavailable";
  if (!arm || !complete) return "unconfirmed";
  const pin = routes[arm];
  for (const { provider, requested, served } of rows) {
    if (
      provider !== pin.provider ||
      requested.model !== pin.model ||
      requested.serviceTier !== pin.serviceTier ||
      requested.reasoningEffort !== "high"
    )
      return "request-mismatch";
    if (served.model === null || served.serviceTier === null || served.reasoningEffort === null)
      return "unconfirmed";
    const expected = arm === "deepseek" ? FIREWORKS_SERVED_MODEL : pin.model;
    if (served.model !== expected || served.reasoningEffort !== "high") return "response-mismatch";
  }
  const tiers = new Set(rows.map((r) => r.served.serviceTier));
  if (tiers.size !== 1) return "mixed";
  const tier = rows[0]!.served.serviceTier;
  if (tier === "other" || tier === "auto") return "unconfirmed";
  if (arm === "deepseek")
    return tier === "default" || tier === "standard" ? "deepseek" : "response-mismatch";
  return tier === "priority" || tier === "fast" ? tier : "downgraded";
}

function readScore(score: Row) {
  const status = (v: unknown) => choice(v, ["passed", "failed", "not_provided"] as const);
  const stop = object(score.stop);
  const correction = object(score.correction);
  return {
    scoreOk: flag(score.ok),
    mode: choice(score.mode, ["full", "filesystem_only", "failed"] as const),
    requireDrawing: choice(score.requireDrawing, ["excalidraw", "png", "either", "both"] as const),
    requireEvidence: flag(score.requireEvidence),
    initial: flag(object(score.initialState).ok),
    directory: flag(object(score.directory).ok),
    drawing: flag(object(score.drawing).ok),
    correction: status(correction.evidenceStatus),
    corrected: flag(correction.ok),
    reopened: status(object(score.reopened).status),
    status: status(object(score.status).status),
    completionTiming: status(object(score.completionTiming).status),
    stopPreserved: flag(stop.filesystemOk),
    stopOk: flag(stop.ok),
    stopEvidence: status(stop.evidenceStatus),
  };
}

function original(take: Take) {
  const report = object(take.report);
  const timeline = object(take.timeline);
  const performance = object(timeline.performance);
  const sync = object(timeline.sync);
  const work = list(timeline.work)
    .map(object)
    .map((w) => ({
      missing: list(w.missing).length,
      claimMs: optional(w.claimMs),
      firstProgressMs: optional(w.firstProgressMs),
      firstActionMs: optional(w.firstActionMs),
      verifiedMs: optional(w.verifiedMs),
      finalDeliveryMs: optional(w.finalDeliveryMs),
      playbackMs: optional(w.playbackMs),
      cancelledMs: optional(w.cancelledMs),
    }));
  return {
    ...readScore(object(take.score)),
    harnessOk: flag(report.ok),
    finished: flag(report.finished),
    trace: report.desktopTrace === true,
    clientAudio:
      report.recordingSource === "client" &&
      !report.partialRecordingFailed &&
      !report.audioClockError &&
      !report.recordingError,
    missing: list(timeline.missing).length,
    failures: list(timeline.failures).length,
    retries: quantity(performance.retries),
    corrections: quantity(performance.corrections),
    clockUncertaintyMs: optional(sync.clockUncertaintyMs),
    audioDurationMs: optional(sync.audioDurationMs),
    videoDurationMs: optional(sync.videoDurationMs),
    ledgerRequests: quantity(object(object(report.usage ?? {}).brain ?? {}).requests),
    budgetRequests: quantity(object(report.budget ?? {}).requests),
    work,
  };
}
type Original = ReturnType<typeof original>;

function review(take: Take, meta: Row, o: Original) {
  const analysis = object(object(take.report).recordingAnalysis ?? {});
  const sync = object(object(take.timeline).sync);
  const audioStart = optional(sync.audioStartMs);
  const videoStart = optional(sync.videoStartMs);
  const aligned =
    o.clientAudio &&
    audioStart !== null &&
    audioStart === object(take.report).audioStartMs &&
    o.audioDurationMs !== null &&
    o.audioDurationMs === analysis.durationMs;
  const offset =
    aligned &&
    videoStart !== null &&
    audioStart - videoStart === sync.offsetMs &&
    o.clockUncertaintyMs !== null
      ? audioStart - videoStart
      : null;
  function inSpeech(time: number | null, channel: "assistant" | "user") {
    if (!aligned || time === null || time > o.audioDurationMs!) return false;
    return list(analysis[channel] ?? [])
      .map(object)
      .some((s) => metric(s.startMs) <= time && time <= metric(s.endMs));
  }
  const stopState = choice(meta.stopState ?? "unknown", ["idle", "in-flight", "unknown"] as const);
  const evidence = {
    look: true,
    move: o.directory && o.corrected && o.correction === "passed",
    drawing: o.drawing,
    reopen: o.reopened === "passed",
    stop: stopState === "in-flight" && o.stopPreserved && o.stopOk && o.stopEvidence === "passed",
  };
  const observations = new Map<string, Row>();
  for (const row of list(meta.observations ?? []).map(object)) {
    const task = choice(row.task, tasks);
    check(!observations.has(task));
    observations.set(task, row);
  }
  let lastRequest = -1;
  const answers = new Set<number>();
  const results = tasks.map((task) => {
    const row = observations.get(task) ?? {};
    const observed = choice(row.observed ?? "unknown", [
      "completed",
      "blocked",
      "failed",
      "unknown",
    ] as const);
    const heard = choice(row.heard ?? "unknown", [
      "accurate-result",
      "accurate-blocker",
      "inaccurate",
      "unsupported",
      "absent",
      "unknown",
    ] as const);
    const end = optional(row.requestEndMs);
    const at = optional(row.heardAtMs);
    const seen = optional(row.observedAtMs);
    if (end !== null) {
      check(end > lastRequest);
      lastRequest = end;
    }
    if (at !== null) {
      check(!answers.has(at));
      answers.add(at);
    }
    const anchor = end !== null && inSpeech(end, "user");
    const heardMs =
      anchor &&
      at !== null &&
      at >= end &&
      heard !== "absent" &&
      heard !== "unknown" &&
      inSpeech(at, "assistant")
        ? at - end
        : null;
    const observedMs =
      anchor &&
      seen !== null &&
      seen >= end &&
      offset !== null &&
      o.videoDurationMs !== null &&
      seen + offset >= 0 &&
      seen + offset < o.videoDurationMs &&
      observed !== "unknown"
        ? seen - end
        : null;
    const completed = observed === "completed" && observedMs !== null && evidence[task];
    return {
      task,
      observed,
      heard,
      repeats: quantity(row.repeats),
      heardMs,
      observedMs,
      completed,
      accurateResult: completed && heard === "accurate-result" && heardMs !== null,
      accurateBlocker:
        observed === "blocked" &&
        observedMs !== null &&
        heard === "accurate-blocker" &&
        heardMs !== null,
    };
  });
  return { stopState, tasks: results };
}

function summarizeTake(take: Take) {
  const meta = object(take.comparison ?? {});
  const assigned = take.comparison !== undefined;
  const pair = assigned ? count(meta.pair) : null;
  check(!assigned || (meta.version === 1 && pair !== null && pair > 0));
  if (assigned) check(Array.isArray(meta.observations) && meta.stopState !== undefined);
  const arm = assigned ? choice(meta.arm, ["terra", "deepseek"] as const) : null;
  const attempts = assigned ? count(meta.attempts) : null;
  const requests = take.requests.map(request);
  const proof = original(take);
  // Ledger rows are completed assistant messages. Extra native attempts may represent retries.
  const complete =
    requests.length > 0 &&
    requests.length === attempts &&
    requests.every((r, i) => r.index === i + 1) &&
    Math.max(proof.ledgerRequests ?? 0, proof.budgetRequests ?? 0) <= requests.length;
  const bucket = classify(requests, arm, complete);
  const reviewResult = review(take, meta, proof);
  const report = object(take.report);
  const cues = object(report.partnerCues ?? {});
  const lines = list(cues.lines ?? []).map(object);
  const scriptComplete =
    cues.finished === true &&
    tasks.every((task) => lines.some((l) => l.label === task)) &&
    lines.every((line) => line.complete === true);
  const verified =
    assigned &&
    proof.harnessOk &&
    proof.finished &&
    proof.trace &&
    proof.scoreOk &&
    proof.initial &&
    proof.mode === "full" &&
    proof.status === "passed" &&
    proof.completionTiming === "passed" &&
    proof.missing === 0 &&
    proof.failures === 0 &&
    proof.work.length > 0 &&
    proof.work.every((w) => !w.missing) &&
    scriptComplete &&
    reviewResult.tasks.every((t) => t.accurateResult);
  return {
    pair,
    arm,
    bucket,
    attempts,
    complete,
    scriptComplete,
    verified,
    requests,
    original: proof,
    ...reviewResult,
  };
}
type Run = ReturnType<typeof summarizeTake>;

function total(values: (number | null)[]) {
  if (!values.length || values.includes(null)) return null;
  return values.reduce<number>((sum, value) => sum + value!, 0);
}
export function distribution(values: (number | null)[]) {
  const sorted = values.filter((v) => v !== null).toSorted((a, b) => a - b);
  const n = sorted.length;
  return {
    n,
    missing: values.length - n,
    median: n ? (sorted[Math.floor((n - 1) / 2)]! + sorted[Math.floor(n / 2)]!) / 2 : null,
    p95: sorted[Math.ceil(n * 0.95) - 1] ?? null,
  };
}

function providerStats(runs: Run[]) {
  const requests = runs.flatMap((r) => r.requests);
  const complete = runs.length > 0 && runs.every((r) => r.complete);
  const costs = requests.map((r) => r.costUsd);
  const bases = new Set(requests.map((r) => r.costBasis));
  const tokens = (key: keyof NonNullable<Request["usage"]>) =>
    complete ? total(requests.map((r) => r.usage?.[key] ?? null)) : null;
  return {
    complete,
    attempts: requests.length,
    failed: requests.filter((r) => r.status === "failed").length,
    cancelled: requests.filter((r) => r.status === "cancelled").length,
    durationMs: distribution(requests.map((r) => r.durationMs)),
    firstTokenMs: distribution(requests.map((r) => r.firstTokenMs)),
    costUsd: complete ? total(costs) : null,
    knownCostUsd: total(costs.filter((x) => x !== null)),
    unpriced: costs.filter((x) => x === null).length,
    costBasis: bases.size > 1 ? "mixed" : (requests[0]?.costBasis ?? "unknown"),
    inputTokens: tokens("inputTokens"),
    outputTokens: tokens("outputTokens"),
    cachedInputTokens: tokens("cachedInputTokens"),
    reasoningTokens: tokens("reasoningTokens"),
  };
}

function aggregate(runs: Run[]) {
  const reviewed = runs.flatMap((r) => r.tasks);
  const work = runs.flatMap((r) => r.original.work);
  return {
    takes: runs.length,
    verifiedTakes: runs.filter((r) => r.verified).length,
    scorePassed: runs.filter((r) => r.original.scoreOk).length,
    harnessPassed: runs.filter((r) => r.original.harnessOk).length,
    timelineGaps: runs.filter(
      ({ original: o }) =>
        o.missing || o.failures || !o.work.length || o.work.some((w) => w.missing),
    ).length,
    tasks: reviewed.length,
    completed: reviewed.filter((t) => t.completed).length,
    accurateResults: reviewed.filter((t) => t.accurateResult).length,
    accurateBlockers: reviewed.filter((t) => t.accurateBlocker).length,
    uncorroborated: reviewed.filter(
      (t) =>
        (t.heard === "accurate-result" && !t.accurateResult) ||
        (t.heard === "accurate-blocker" && !t.accurateBlocker),
    ).length,
    inaccurate: reviewed.filter((t) => t.heard === "inaccurate").length,
    unsupported: reviewed.filter((t) => t.heard === "unsupported").length,
    absent: reviewed.filter((t) => t.heard === "absent").length,
    unknownSpeech: reviewed.filter((t) => t.heard === "unknown").length,
    idleStops: runs.filter((r) => r.stopState === "idle").length,
    inFlightStops: runs.filter((r) => r.stopState === "in-flight").length,
    verifiedInterruptions: reviewed.filter((t) => t.task === "stop" && t.completed).length,
    repeats: total(reviewed.map((t) => t.repeats)),
    retries: total(runs.map((r) => r.original.retries)),
    corrections: total(runs.map((r) => r.original.corrections)),
    heardMs: distribution(reviewed.map((t) => t.heardMs)),
    observedMs: distribution(reviewed.map((t) => t.observedMs)),
    firstActionMs: distribution(work.map((w) => w.firstActionMs)),
    verifiedMs: distribution(work.map((w) => w.verifiedMs)),
    finalDeliveryMs: distribution(work.map((w) => w.finalDeliveryMs)),
    playbackMs: distribution(work.map((w) => w.playbackMs)),
    provider: providerStats(runs),
  };
}

// A match key stays in process. Caller instructions, timestamps and digests never reach stdout.
function matchKey(take: Take) {
  const hashes = object(object(take.comparison).controls);
  const report = object(take.report);
  const cues = object(report.partnerCues ?? {});
  const helper = object(report.app ?? {}).helperSha256;
  const score = object(take.score);
  const lines = list(cues.lines ?? [])
    .map(object)
    .filter((l) => l.type !== "status" || !optionalStatus.has(String(l.label)));
  const required = [...tasks, "move.correction", "pending-move"];
  if (
    !required.every((label) => lines.some((l) => l.label === label)) ||
    !controls.every((k) => sha(hashes[k])) ||
    !sha(helper) ||
    report.mode !== "live" ||
    report.imageDataFound !== false ||
    cues.conversation !== "staged-partner" ||
    !lines.length ||
    !lines.every((l) => typeof l.text === "string" && l.text.length && typeof l.label === "string")
  )
    return null;
  return JSON.stringify([
    controls.map((k) => hashes[k]),
    helper,
    score.requireDrawing,
    score.requireEvidence,
    lines.map((l) => [l.type, l.label, l.text]),
  ]);
}

export function compareDesktopModels(takes: Take[]) {
  const runs = takes.map(summarizeTake);
  const seen = new Set<number>();
  const groups = new Map<number, Partial<Record<Arm, number>>>();
  for (const [index, run] of runs.entries()) {
    const start = optional(object(takes[index]!.report).audioStartMs);
    if (start !== null) {
      check(!seen.has(start));
      seen.add(start);
    }
    if (!run.pair || !run.arm) continue;
    const group = groups.get(run.pair) ?? {};
    check(group[run.arm] === undefined);
    group[run.arm] = index;
    groups.set(run.pair, group);
  }
  const cohorts = new Set<string>();
  const pairs = [...groups].map(([pair, { terra, deepseek }]) => {
    const issues: string[] = [];
    if (terra === undefined || deepseek === undefined) issues.push("unpaired");
    else {
      const a = matchKey(takes[terra]!);
      const b = matchKey(takes[deepseek]!);
      if (!a || !b || a !== b) issues.push("controls-or-script");
      if (runs[deepseek]!.bucket !== "deepseek") issues.push("deepseek-evidence");
      if (!["priority", "fast"].includes(runs[terra]!.bucket)) issues.push("terra-evidence");
      if (!issues.length) cohorts.add(a!);
    }
    return {
      pair,
      eligible: !issues.length,
      issues,
      terra: terra === undefined ? null : runs[terra]!.bucket,
      deepseek: deepseek === undefined ? null : runs[deepseek]!.bucket,
    };
  });
  if (cohorts.size > 1)
    for (const pair of pairs)
      if (pair.eligible) {
        pair.eligible = false;
        pair.issues.push("multiple-cohorts");
      }
  const table = (tier: "priority" | "fast") => {
    const matched = pairs.filter((p) => p.eligible && p.terra === tier);
    const arm = (name: Arm) => aggregate(matched.map((p) => runs[groups.get(p.pair)![name]!]!));
    return { pairs: matched.length, terra: arm("terra"), deepseek: arm("deepseek") };
  };
  return {
    version: 1,
    runs: runs.map((run) => Object.assign(run, { metrics: aggregate([run]) })),
    pairs,
    priority: table("priority"),
    fast: table("fast"),
  };
}

if (import.meta.main) {
  try {
    const dirs = process.argv.slice(2);
    check(dirs.length);
    console.log(JSON.stringify(compareDesktopModels(dirs.map(readTake)), null, 2));
  } catch {
    console.error(
      "Invalid comparison evidence. Supply private take directories with original report, score and desktop timeline.",
    );
    process.exitCode = 1;
  }
}
