import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measureDesktopLatency, type LatencyRun } from "./desktop-latency.ts";

const privateText = "private-fixture";
const look = "a".repeat(20);
const move = "b".repeat(20);
const line = (atMs: number, kind: string, extra: object = {}) =>
  JSON.stringify({ atMs, kind, payload: privateText, ...extra });
const turn = (id: string, attempt: number, sent: number, token: number, done: number) => [
  line(sent, "model", { id, attempt, status: "start" }),
  line(token, "model", { id, attempt, status: "progress" }),
  line(done, "usage", { id, inputTokens: 100, outputTokens: 5, cachedTokens: 40 }),
];
const speech = (start: number, end: number) => [
  line(start, "edge", { status: "ok", operation: "start" }),
  line(end, "edge", { status: "ok", operation: "end" }),
];

const receipt = (firstTokenMs: number, inputTokens = 100) =>
  JSON.stringify({ firstTokenMs, durationMs: firstTokenMs + 50, usage: { inputTokens } });
const review = (outcome: string) => ({
  timeline: [{ source: "review", kind: "spoken-claim", id: move, outcome, atMs: 36_200 }],
});
const cli = (...args: string[]) =>
  Bun.spawnSync([
    process.execPath,
    "--no-env-file",
    join(import.meta.dir, "desktop-latency.ts"),
    ...args,
  ]);

/** Two requests: a look, then a move that is verified and handed to the voice. */
const run = (): LatencyRun => ({
  report: {
    mode: "live",
    audioStartMs: 10_000,
    voiceStartMs: 10_000,
    clockUncertaintyMs: 50,
    recordingAnalysis: {
      durationMs: 60_000,
      user: [
        { startMs: 1000, endMs: 2000 },
        { startMs: 20_000, endMs: 21_000 },
      ],
      assistant: [
        { startMs: 4500, endMs: 5000 },
        { startMs: 22_000, endMs: 22_500 },
        { startMs: 26_000, endMs: 27_000 },
      ],
    },
    deltaTimes: {
      "session.input_transcript.delta": [
        [11_500, 4],
        [12_600, 7],
        [31_900, 3],
        [39_000, 3],
      ],
    },
    voiceEvents: [{ at: 1500, type: "session.input_transcript.delta", transcript: privateText }],
  },
  trace: [
    ...speech(11_100, 12_400),
    line(13_000, "request", { id: look, status: "start" }),
    ...turn(look, 1, 13_100, 13_600, 13_700),
    line(13_900, "capture", { id: look, status: "ok", operation: "observe" }),
    line(14_000, "delivery", { id: look, status: "final" }),
    ...speech(30_100, 31_300),
    line(33_000, "request", { id: move, status: "start" }),
    ...turn(move, 1, 33_100, 33_400, 33_600),
    line(33_700, "capture", { id: move, status: "ok", operation: "list_folder" }),
    line(33_750, "capture", { id: move, status: "blocked", operation: "observe" }),
    ...turn(move, 2, 34_000, 34_200, 34_500),
    line(34_600, "input_check", { id: move, status: "cancelled", operation: "move_file" }),
    line(34_700, "input_check", { id: move, status: "ok", operation: "move_file" }),
    line(34_900, "readback", { id: move, status: "verified", operation: "move_file" }),
    line(35_000, "delivery", { id: move, status: "progress" }),
  ].join("\n"),
});

test("measures each moment from the end of the caller's recorded speech", () => {
  const { live } = measureDesktopLatency([run()]);
  expect(live?.calls).toBe(1);
  expect(live?.requests).toEqual([
    {
      speechEndNoticed: 400,
      finalTranscript: 600,
      firstSound: 2500,
      requestAccepted: 1000,
      brainSent: 1100,
      brainFirstToken: 1600,
      brainComplete: 1700,
      firstInputSent: null,
      effectVerified: null,
      resultHandedOver: null,
      nextSoundAfterResult: null,
      reportSpoken: null,
      modelTurns: 1,
      captures: 1,
      screenCaptures: 1,
      inputs: 0,
    },
    {
      speechEndNoticed: 300,
      finalTranscript: 900,
      firstSound: 1000,
      requestAccepted: 2000,
      brainSent: 2100,
      brainFirstToken: 2400,
      brainComplete: 2600,
      firstInputSent: 3700,
      effectVerified: 3900,
      resultHandedOver: 4000,
      nextSoundAfterResult: 5000,
      reportSpoken: null,
      modelTurns: 2,
      captures: 1,
      screenCaptures: 0,
      inputs: 1,
    },
  ]);
  expect(live?.moments.requestAccepted).toEqual({ n: 2, missing: 0, median: 1500, p95: 2000 });
  expect(live?.moments.effectVerified).toEqual({ n: 1, missing: 1, median: 3900, p95: 3900 });
  expect(live?.connection).toMatchObject({
    firstOfCall: { firstTokenMs: { n: 1, median: 500 }, totalMs: { median: 600 } },
    firstOfLaterRequests: { firstTokenMs: { n: 1, median: 300 }, totalMs: { median: 500 } },
    otherTurns: { firstTokenMs: { n: 1, median: 200 }, totalMs: { median: 500 } },
  });
  expect(JSON.stringify(live)).not.toContain(privateText);
});

test("never pools live, simulated and unlabelled runs", () => {
  const other = (mode: unknown) => {
    const copy = run();
    return { ...copy, report: { ...(copy.report as object), mode } };
  };
  const result = measureDesktopLatency([run(), other("check"), other("replay"), other("x y")]);
  expect(Object.keys(result).toSorted()).toEqual(["check", "live", "replay", "unknown"]);
  for (const group of Object.values(result)) expect(group.calls).toBe(1);
});

test("an older trace leaves Brain moments unknown and takes turn times only from matching receipts", () => {
  const old = run();
  old.trace = old.trace
    .split("\n")
    .filter((row) => !row.includes('"model"'))
    .join("\n");
  const receipts = [receipt(410), receipt(310), receipt(210)];

  const matched = measureDesktopLatency([{ ...old, receipts: receipts.join("\n") }]).live!;
  expect(matched.moments.brainSent).toEqual({ n: 0, missing: 2, median: null, p95: null });
  expect(matched.moments.brainFirstToken.n).toBe(0);
  expect(matched.moments.brainComplete.n).toBe(2);
  expect(matched.requests.map((row) => row.modelTurns)).toEqual([1, 2]);
  expect(matched.connection.firstOfCall.firstTokenMs.median).toBe(410);
  expect(matched.connection.firstOfLaterRequests.firstTokenMs.median).toBe(310);

  for (const wrong of [
    receipts.slice(1),
    [...receipts.slice(1), receipt(1, 99)],
    [receipts[0], "{", ...receipts.slice(2)],
  ]) {
    const { connection } = measureDesktopLatency([{ ...old, receipts: wrong.join("\n") }]).live!;
    expect(connection.firstOfCall.firstTokenMs).toMatchObject({ n: 0, missing: 1 });
  }
});

test("says unknown when the recording cannot place the end of speech or Kate's next sound", () => {
  const undated = run();
  (undated.report as { audioStartMs?: number }).audioStartMs = undefined;
  const [first] = measureDesktopLatency([undated]).live!.requests;
  expect(first).toMatchObject({ requestAccepted: null, firstSound: null, modelTurns: 1 });

  // Still talking when the request was accepted, so this is not where the caller stopped.
  const talking = run();
  const { user, assistant } = (
    talking.report as { recordingAnalysis: Record<string, { startMs: number; endMs: number }[]> }
  ).recordingAnalysis;
  user![0]!.endMs = 3500;
  // Already speaking at the end of speech and at the hand-over.
  assistant![1] = { startMs: 20_500, endMs: 25_500 };
  const rows = measureDesktopLatency([talking]).live!.requests;
  expect(rows[0]!.requestAccepted).toBeNull();
  expect(rows[1]).toMatchObject({ firstSound: null, nextSoundAfterResult: null });
});

test("the next sound must come before the caller speaks again", () => {
  const interrupted = run();
  interrupted.trace += "\n" + speech(35_500, 35_900).join("\n");
  expect(measureDesktopLatency([interrupted]).live!.requests[1]!.nextSoundAfterResult).toBeNull();
});

test("only a listening review can time the spoken report", () => {
  const [verified, unsupported] = ["verified", "unsupported"].map(
    (outcome) =>
      measureDesktopLatency([{ ...run(), reviewed: review(outcome) }]).live!.requests[1]!
        .reportSpoken,
  );
  expect(verified).toBe(5200);
  expect(unsupported).toBeNull();
});

test("the CLI reads evidence folders and prints times without private text", () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-latency-"));
  try {
    const { report, trace } = run();
    writeFileSync(join(dir, "report.json"), JSON.stringify(report));
    writeFileSync(join(dir, "desktop-trace.jsonl"), trace);
    const result = cli(dir);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString()).live.calls).toBe(1);
    expect(result.stdout.toString()).not.toContain(privateText);
    const missing = cli(join(dir, privateText));
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).not.toContain(privateText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
