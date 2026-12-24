import { expect, test } from "bun:test";
import { join } from "node:path";
import { contextSnapshotSchema, type ContextSnapshot } from "../packages/protocol/src/index.ts";
import { answersSince } from "./live-awareness-eval.ts";
import { sayIn, scenarios } from "./live-awareness-scenarios.ts";
import {
  afterOpening,
  fits,
  saidOn,
  snapshotWith,
  takeFrom,
  type CallTake,
} from "./voice-takes.ts";
import { partnerSessionPayload } from "./voice-selftest.ts";

const plan = {
  brief: "You are drawing.",
  steps: [
    { do: "talk", seconds: 25 },
    { do: "change" },
    { do: "cue", text: "Ask for the time" },
    { do: "cue", text: "Say goodbye" },
  ],
};
const said = [
  { at: 1, role: "assistant" as const, text: "Hi." },
  { at: 2, role: "user" as const, text: "Hello, Kate." },
  { at: 11, role: "assistant" as const, text: "Anything else?" },
  { at: 21, role: "user" as const, text: "What time is it?" },
  { at: 22, role: "assistant" as const, text: "Noon." },
  { at: 31, role: "user" as const, text: "Bye." },
];
const moments = [
  { at: 0, step: "talk 25 s" },
  { at: 10, step: "change" },
  { at: 20, step: "cue: Ask for the time" },
  { at: 30, step: "cue: Say goodbye" },
];

test("a take keeps the small talk, and leaves the lines nobody wrote empty", () => {
  const take = takeFrom(plan, said, moments);
  expect(take.opening).toEqual([
    { role: "assistant", text: "Hi." },
    { role: "user", text: "Hello, Kate." },
  ]);
  expect(take.cues).toEqual(["", ""]);
  expect(afterOpening(plan.steps).map((step) => step.do)).toEqual(["change", "cue", "cue"]);
  expect(takeFrom({ ...plan, fromTheTop: true }, said, moments).opening).toEqual([]);
});

test("the lines of an earlier take carry over", () => {
  const given = moments.map((moment) =>
    moment.step.endsWith("time") ? { ...moment, words: "Have you got the time?" } : moment,
  );
  expect(takeFrom(plan, said, given).cues).toEqual(["Have you got the time?", ""]);
});

const delta = (at: number, type: string, transcript: string) => ({ at, type, transcript });

test("what was said comes from each side's own words, not from what the other heard", () => {
  expect(
    saidOn([
      delta(1_000, "session.output_transcript.delta", "Hi."),
      delta(4_000, "partner.session.output_transcript.delta", "Hey, "),
      delta(4_100, "session.input_transcript.delta", "Hay "),
      delta(4_300, "partner.session.output_transcript.delta", "Kate."),
    ]),
  ).toEqual([
    { at: 1_000, role: "assistant", text: "Hi." },
    { at: 4_000, role: "user", text: "Hey, Kate." },
  ]);
});

test("a take stops fitting when its scenario is rewritten", () => {
  const take = takeFrom(plan, said, moments);
  expect(fits(take, plan)).toBe(true);
  expect(fits(take, { ...plan, brief: "You are cooking." })).toBe(false);
  expect(fits(take, { ...plan, steps: plan.steps.slice(1) })).toBe(false);
});

test("the daemon accepts an opening as what was said before the line dropped", () => {
  const budget = { includedItems: 0, includedUtf8Bytes: 0, truncatedItems: 0 };
  const empty = {
    schemaVersion: 1,
    snapshotId: "snapshot",
    voiceSessionId: "voice",
    threadGeneration: 1,
    contextEpoch: 1,
    capturedThroughSequence: 0,
    tag: "overseer_context_snapshot",
    possiblyStale: true,
    dialogue: [],
    tasks: [],
    metrics: {
      dialogue: { ...budget, maxItems: 40, maxUtf8Bytes: 1 },
      tasks: { ...budget, maxItems: 20, maxUtf8Bytes: 1 },
    },
  } as unknown as ContextSnapshot;
  const { dialogue, metrics } = snapshotWith(empty, [
    { role: "assistant", text: "¿Sí?" },
    { role: "user", text: "Hola" },
  ]);
  // Newest first, as the ledger lists them.
  expect(dialogue.map(({ text }) => text)).toEqual(["Hola", "¿Sí?"]);
  const issues = contextSnapshotSchema.safeParse(snapshotWith(empty, said)).error?.issues ?? [];
  expect(issues.filter(({ path }) => String(path.at(-1)).startsWith("included"))).toEqual([]);
  expect(metrics.dialogue.includedUtf8Bytes).toBe(10);
});

test("a caller who starts in the middle knows which words were hers", () => {
  const { input } = partnerSessionPayload({
    brief: "You are drawing.",
    voice: "willow",
    opening: [
      { role: "assistant", text: "Hi." },
      { role: "user", text: "Hello, Kate." },
    ],
  }).session;
  expect(input.map(({ role }) => role)).toEqual(["user", "assistant", "developer"]);
  expect(input[1]!.content).toEqual([{ type: "output_text", text: "Hello, Kate." }]);
  expect(input[2]!.content[0]!.text).toContain("dropped");
});

const span = (startAt: number) => ({ startAt, endAt: startAt + 1 });

test("only an answer to the caller moves a subject on", () => {
  const evidence = {
    callerSpeech: [span(10), span(12), span(30)],
    assistantSpeech: [span(5), span(20), span(22), span(40)],
  };
  expect(answersSince(evidence, 0)).toBe(2);
  expect(answersSince(evidence, 25)).toBe(1);
  // She was already speaking when the subject changed.
  expect(answersSince({ ...evidence, callerSpeech: [] }, 0)).toBe(0);
});

test("every take kept in the repository fits its scenario", async () => {
  const directory = join(import.meta.dir, "voice-takes");
  for (const file of new Bun.Glob("*.json").scanSync(directory)) {
    const [, persona, id] = /^([a-z]+)-(.+)\.json$/u.exec(file)!;
    const { calls } = scenarios[id!]!(sayIn(persona === "marta" ? "es-ES" : "en"));
    const takes = (await Bun.file(join(directory, file)).json()) as CallTake[];
    expect(takes).toHaveLength(calls.length);
    for (const [index, take] of takes.entries()) {
      const call = calls[index]!;
      expect([file, fits(take, call)]).toEqual([file, true]);
      expect(take.cues).toHaveLength(call.steps.filter((step) => step.do === "cue").length);
      expect(take.cues.filter((words) => !words.trim())).toEqual([]);
      if (call.fromTheTop) expect(take.opening).toEqual([]);
    }
  }
});
