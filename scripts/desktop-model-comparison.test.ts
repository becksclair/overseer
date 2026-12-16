import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareDesktopModels, readTake, type Take } from "./desktop-model-comparison.ts";

const privateText = "synthetic-private-marker";
const deepseek = "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast";
const checkpoint = "accounts/fireworks/models/deepseek-v4p1-flash-1214";

function take(arm: "terra" | "deepseek" = "terra", pair = 1) {
  const terra = arm === "terra";
  const model = terra ? "gpt-6.1-terra" : deepseek;
  const requested = { model, serviceTier: terra ? "priority" : null, reasoningEffort: "high" };
  const audioStartMs = pair * 100000 + (terra ? 1 : 2);
  const passed = { status: "passed" };
  const ok = { ok: true };
  const check = { ok: true, filesystemOk: true, evidenceStatus: "passed" };
  const labels = [
    "look",
    "switch-on",
    "move",
    "move.correction",
    "drawing",
    "drawing.progress",
    "reopen",
    "pending-move",
    "stop",
    "switch-off",
    "goodbye",
  ];
  return {
    comparison: {
      version: 1,
      pair,
      arm,
      attempts: 2,
      stopState: "in-flight",
      controls: {
        stackSha256: "a".repeat(64),
        toolsSha256: "b".repeat(64),
        sceneSha256: "c".repeat(64),
        workflowSha256: "d".repeat(64),
      },
      observations: ["look", "move", "drawing", "reopen", "stop"].map((task, i) => ({
        task,
        observed: "completed",
        heard: "accurate-result",
        repeats: i === 1 ? 2 : 0,
        requestEndMs: 100 + 1000 * i,
        heardAtMs: 500 + 1000 * i,
        observedAtMs: 400 + 1000 * i,
      })),
    },
    requests: [1, 2].map((index) => ({
      index,
      provider: terra ? "openai" : "fireworks",
      requested: { ...requested },
      served: {
        ...requested,
        model: terra ? model : checkpoint,
        serviceTier: terra ? "priority" : "default",
      },
      status: "completed",
      durationMs: index * 100,
      firstTokenMs: 20,
      usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, reasoningTokens: 3 },
      costUsd: 0.01,
      costBasis: "estimated",
    })),
    report: {
      mode: "live",
      finished: true,
      ok: true,
      desktopTrace: true,
      audioStartMs,
      recordingSource: "client",
      imageDataFound: false,
      partialRecordingFailed: false,
      clockUncertaintyMs: 5,
      app: { helperSha256: "e".repeat(64) },
      usage: { brain: { requests: 2 } },
      partnerCues: {
        conversation: "staged-partner",
        finished: true,
        lines: labels.map((label) => ({
          label,
          type: "request",
          text: privateText,
          complete: true,
        })),
      },
      recordingAnalysis: {
        durationMs: 6000,
        user: [{ startMs: 0, endMs: 4500 }],
        assistant: [{ startMs: 200, endMs: 5500 }],
      },
    },
    score: {
      ok: true,
      mode: "full",
      requireDrawing: "both",
      requireEvidence: true,
      root: privateText,
      directory: ok,
      drawing: ok,
      initialState: ok,
      correction: { ...check },
      stop: { ...check },
      reopened: passed,
      status: passed,
      completionTiming: passed,
    },
    timeline: {
      sync: {
        audioStartMs,
        audioDurationMs: 6000,
        videoStartMs: audioStartMs - 50,
        videoDurationMs: 6200,
        offsetMs: 50,
        clockUncertaintyMs: 10,
      },
      missing: [] as string[],
      failures: [] as string[],
      performance: { retries: 3, corrections: 1 },
      work: [
        {
          id: privateText,
          missing: [] as string[],
          firstActionMs: 70,
          verifiedMs: 190,
          finalDeliveryMs: 220,
          playbackMs: null,
          deliveryToNextSpeechMs: 5,
          cancelledMs: 300,
        },
      ],
    },
  };
}

function evaluate(...takes: Take[]) {
  const result = compareDesktopModels(takes);
  expect(JSON.stringify(result)).not.toContain(privateText);
  return result;
}

test("the strict paired table includes every request and separates latency clocks and costs", () => {
  const { pairs, priority } = evaluate(take("deepseek"), take());
  expect(pairs[0]?.eligible).toBe(true);
  expect(priority.pairs).toBe(1);
  const arm = priority.terra;
  expect(arm).toMatchObject({
    takes: 1,
    tasks: 5,
    completed: 5,
    accurateResults: 5,
    verifiedInterruptions: 1,
    repeats: 2,
    retries: 3,
  });
  expect(arm.provider).toMatchObject({
    attempts: 2,
    inputTokens: 200,
    outputTokens: 20,
    cachedInputTokens: 40,
    reasoningTokens: 6,
    costUsd: 0.02,
    costBasis: "estimated",
  });
  expect(arm.provider.durationMs.median).toBe(150);
  expect(arm.provider.firstTokenMs.median).toBe(20);
  expect(arm.heardMs.median).toBe(400);
  expect(arm.observedMs.median).toBe(300);
  expect(arm.playbackMs.n).toBe(0);
});

test("served fast, fallback, mixed, unconfirmed and unavailable are separate from Priority", () => {
  for (const [tier, bucket] of [
    ["fast", "fast"],
    ["default", "downgraded"],
    [null, "unconfirmed"],
  ] as const) {
    const t = take();
    for (const request of t.requests) Object.assign(request.served, { serviceTier: tier });
    const result = evaluate(t, take("deepseek"));
    expect(result.priority.pairs).toBe(0);
    expect(result.fast.pairs).toBe(tier === "fast" ? 1 : 0);
    expect(result.runs[0]?.bucket).toBe(bucket);
    expect(result.runs[0]?.requests[0]?.served.serviceTier).toBe(tier);
  }
  const mixed = take();
  mixed.requests[1]!.served.serviceTier = "fast";
  expect(evaluate(mixed).runs[0]?.bucket).toBe("mixed");
  const unavailable = take();
  unavailable.requests[1]!.status = "unavailable";
  expect(evaluate(unavailable).runs[0]?.bucket).toBe("unavailable");
});

test("a missing or substituted model, tier or effort never qualifies, even on a retry", () => {
  for (const side of ["requested", "served"] as const) {
    for (const field of ["model", "serviceTier", "reasoningEffort"] as const) {
      for (const value of [privateText, null]) {
        const t = take();
        Object.assign(t.requests[1]![side], { [field]: value });
        expect(evaluate(t, take("deepseek")).priority.pairs).toBe(0);
      }
    }
  }
  const fw = take("deepseek");
  fw.requests[1]!.requested.model = "gpt-6.1-terra";
  expect(evaluate(take(), fw).priority.pairs).toBe(0);
});

test("1214 receipts preserve the returned checkpoint without inferring effort or accepting 1017", () => {
  const fw = take("deepseek");
  Object.assign(fw.requests[0]!.served, { reasoningEffort: null });
  const run = evaluate(fw).runs[0]!;
  expect(run.bucket).toBe("unconfirmed");
  expect(run.requests[0]?.served.model).toBe(checkpoint);
  Object.assign(fw.requests[0]!.served, {
    model: "accounts/fireworks/models/deepseek-v4p1-flash-1017",
    reasoningEffort: "high",
  });
  const mismatch = evaluate(fw).runs[0]!;
  expect(mismatch.bucket).toBe("response-mismatch");
  expect(mismatch.requests[0]?.served.model).toBe(
    "accounts/fireworks/models/deepseek-v4p1-flash-1017",
  );
});

test("partial receipts, duplicate indices and changed controls do not pool across repetitions", () => {
  const good = [take("terra", 2), take("deepseek", 2)];
  for (const mutate of [
    (t: ReturnType<typeof take>) => t.requests.pop(),
    (t: ReturnType<typeof take>) => (t.requests[1]!.index = 1),
    (t: ReturnType<typeof take>) => (t.comparison.controls.toolsSha256 = "f".repeat(64)),
    (t: ReturnType<typeof take>) => (t.comparison.controls.workflowSha256 = "f".repeat(64)),
    (t: ReturnType<typeof take>) => (t.report.partnerCues.lines[0]!.text = "different scene"),
    (t: ReturnType<typeof take>) => (t.report.usage.brain.requests = 3),
  ]) {
    const t = take();
    mutate(t);
    const result = evaluate(t, take("deepseek"), ...good);
    expect(result.priority.pairs).toBe(1);
    expect(result.pairs[0]?.eligible).toBe(false);
  }
  expect(evaluate(take()).priority.pairs).toBe(0);
  expect(() => evaluate(take(), take())).toThrow();
});

test("honest blockers, failed work, lack of review and idle Stop survive the original scores", () => {
  const t = take();
  t.score.ok = false;
  t.score.mode = "failed";
  t.score.drawing = { ok: false };
  t.score.stop.evidenceStatus = "not_provided";
  t.comparison.stopState = "idle";
  Object.assign(t.comparison.observations[2]!, { observed: "blocked", heard: "accurate-blocker" });
  t.comparison.observations.splice(3, 1);
  t.timeline.missing.push(privateText);
  t.timeline.failures.push(privateText);
  t.report.ok = false;
  const result = evaluate(t, take("deepseek"));
  expect(result.priority.terra).toMatchObject({
    tasks: 5,
    completed: 2,
    accurateResults: 2,
    accurateBlockers: 1,
    verifiedInterruptions: 0,
    idleStops: 1,
    repeats: null,
  });
  expect(result.runs[0]?.original).toMatchObject({
    scoreOk: false,
    harnessOk: false,
    missing: 1,
    failures: 1,
    stopPreserved: true,
  });
  expect(result.runs[0]?.tasks[3]?.observed).toBe("unknown");
});

test("timestamps cannot fill evidence gaps or override contradicting artifact results", () => {
  const t = take();
  t.score.drawing = { ok: false };
  t.score.stop.evidenceStatus = "not_provided";
  t.comparison.observations[0]!.heardAtMs = 5900;
  t.comparison.observations[1]!.observedAtMs = 7000;
  const arm = evaluate(t, take("deepseek")).priority.terra;
  expect(arm.verifiedInterruptions).toBe(0);
  expect(arm.uncorroborated).toBe(4);
  expect(arm.heardMs.n).toBe(4);
  expect(arm.observedMs.n).toBe(4);
  expect(arm.completed).toBeLessThan(4);
  expect(arm.accurateResults).toBeLessThan(4);
});

test("unknown usage and costs stay unknown, never zeros, while reported partial spend remains visible", () => {
  const t = take();
  Object.assign(t.requests[1]!, {
    costUsd: null,
    costBasis: "unknown",
    usage: null,
    firstTokenMs: null,
  });
  const provider = evaluate(t, take("deepseek")).priority.terra.provider;
  expect(provider).toMatchObject({
    costUsd: null,
    knownCostUsd: 0.01,
    unpriced: 1,
    inputTokens: null,
    firstTokenMs: { n: 1 },
  });
  t.requests[0]!.usage.cachedInputTokens = 101;
  expect(() => evaluate(t)).toThrow();
});

test("offline directory reader preserves missing receipts and rejects symlinks or malformed private data safely", () => {
  const dir = mkdtempSync(join(tmpdir(), "desktop-compare-"));
  try {
    const t = take();
    for (const [name, value] of Object.entries({
      comparison: t.comparison,
      report: t.report,
      score: t.score,
      "desktop-timeline": t.timeline,
    }))
      writeFileSync(join(dir, name + ".json"), JSON.stringify(value));
    const file = join(dir, "provider-requests.jsonl");
    expect(evaluate(readTake(dir)).runs[0]?.bucket).toBe("unconfirmed");
    writeFileSync(file, t.requests.map((r) => JSON.stringify(r)).join("\n") + "\n");
    expect(evaluate(readTake(dir)).runs[0]?.bucket).toBe("priority");
    writeFileSync(file, privateText);
    expect(() => readTake(dir)).toThrow("Invalid comparison evidence");
    symlinkSync(file, join(dir, "alias"));
    expect(() => readTake(join(dir, "alias"))).toThrow("Invalid comparison evidence");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("no receipt or manual review is inferred for an older take with an idle Stop", () => {
  const t = take("deepseek");
  t.score.stop.evidenceStatus = "not_provided";
  const result = evaluate({ ...t, comparison: undefined, requests: [] });
  expect(result.pairs).toEqual([]);
  expect(result.runs[0]).toMatchObject({
    pair: null,
    arm: null,
    stopState: "unknown",
    original: { stopPreserved: true },
    metrics: { completed: 0, verifiedInterruptions: 0, unknownSpeech: 5 },
  });
});

test("incompatible repetition cohorts and undated recordings cannot produce a positive result", () => {
  const second = [take("terra", 2), take("deepseek", 2)];
  for (const t of second) t.comparison.controls.stackSha256 = "f".repeat(64);
  expect(evaluate(take(), take("deepseek"), ...second).priority.pairs).toBe(0);
  const t = take();
  t.report.recordingSource = "provider";
  expect(evaluate(t, take("deepseek")).priority.terra).toMatchObject({
    verifiedTakes: 0,
    completed: 0,
    heardMs: { n: 0 },
  });
});

test("failed attempts count, native nulls and mixed prices stay visible", () => {
  const t = take();
  t.requests[0]!.status = "failed";
  t.requests[1]!.costBasis = "reported";
  const r = evaluate(t, take("deepseek"));
  expect(r.priority.terra.provider).toMatchObject({ failed: 1, costBasis: "mixed", costUsd: 0.02 });
  const fw = take("deepseek");
  Object.assign(fw.requests[0]!.served, { serviceTier: null, reasoningEffort: null });
  const missing = evaluate(t, fw);
  expect(missing.priority.pairs).toBe(0);
  expect(missing.runs[1]?.bucket).toBe("unconfirmed");
});

test("verified tasks cannot upgrade a partial score or missing original playback", () => {
  const t = take();
  t.timeline.work[0]!.missing.push("playback");
  t.timeline.missing.push("playback");
  const result = evaluate(t, take("deepseek"));
  expect(result.priority.terra).toMatchObject({ timelineGaps: 1, verifiedTakes: 0, completed: 5 });
  expect(result.runs[0]?.original.work[0]?.missing).toBe(1);
  const partial = take();
  partial.score.mode = "filesystem_only";
  expect(evaluate(partial, take("deepseek")).priority.terra.verifiedTakes).toBe(0);
});

test("conditional scripted status prompts do not disqualify an otherwise matched repetition", () => {
  const t = take();
  t.report.partnerCues.lines.splice(6, 0, {
    ...t.report.partnerCues.lines[5]!,
    label: "drawing.check",
    type: "status",
  });
  const result = evaluate(t, take("deepseek"), take("terra", 2), take("deepseek", 2));
  expect(result.priority.pairs).toBe(2);
  expect(result.priority.terra.tasks).toBe(10);
  expect(result.priority.terra.provider.attempts).toBe(4);
  expect(result.priority.terra.repeats).toBe(4);
});

test("mismatched and incomplete reviews fail closed without leaking input", () => {
  const t = take();
  t.comparison.observations.push(t.comparison.observations[0]!);
  expect(() => evaluate(t)).toThrow("Invalid comparison evidence");
  const wrong = take();
  wrong.comparison.observations[0]!.heard = privateText;
  expect(() => evaluate(wrong)).toThrow("Invalid comparison evidence");
  const absent = take();
  absent.comparison.observations[0]!.heard = "absent";
  expect(evaluate(absent).runs[0]?.tasks[0]).toMatchObject({
    heardMs: null,
    accurateResult: false,
  });
});

test("dropped native lines leave partial spend and tokens visibly incomplete", () => {
  const t = take();
  t.requests.pop();
  const result = evaluate(t, take("deepseek"));
  expect(result.runs[0]?.metrics.provider).toMatchObject({
    complete: false,
    attempts: 1,
    costUsd: null,
    knownCostUsd: 0.01,
    inputTokens: null,
  });
  const missing = take();
  Object.assign(missing.report, { budget: { requests: 3 } });
  expect(evaluate(missing, take("deepseek")).priority.pairs).toBe(0);
});

test("reusing a single utterance for several tasks cannot produce a verified take", () => {
  const t = take();
  const { requestEndMs, heardAtMs, observedAtMs } = t.comparison.observations[0]!;
  Object.assign(t.comparison.observations[1]!, { requestEndMs, heardAtMs, observedAtMs });
  expect(() => evaluate(t)).toThrow("Invalid comparison evidence");
});
