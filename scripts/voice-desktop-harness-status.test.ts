import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PartnerLineReceipt } from "./desktop-partner-cues.ts";
import {
  readStatusReplies,
  requestAnswers,
  statusAnswers,
  statusAssessment,
} from "./voice-desktop-harness-status.ts";

const JOINED = 1_000_000;
const asked = (firstWordAtMs: number | null, label = "drawing.progress") =>
  ({ type: "status", label, firstWordAtMs, spokenAtMs: firstWordAtMs }) as PartnerLineReceipt;
const row = (atMs: number, kind: string, status?: string, id = "task") => ({
  atMs: JOINED + atMs,
  kind,
  id,
  ...(status && { status }),
});
const said = (at: number, transcript: string, type = "session.output_transcript.delta") => ({
  at: at + 5_000,
  endAt: at + 6_000,
  type,
  transcript,
});
const request = (firstWordAtMs: number | null, label: string) =>
  ({ ...asked(firstWordAtMs, label), type: "request" }) as PartnerLineReceipt;

test("a request needs the expected words and Mac work that did not fail", () => {
  const trace = [
    row(11_000, "request", "start", "a"),
    row(12_000, "delivery", "final", "a"),
    row(51_000, "request", "start", "c"),
    row(52_000, "cancellation", undefined, "c"),
    row(31_000, "request", "start", "b"),
    { ...row(40_000, "failure", "failed", "b"), operation: "invalid_output" },
    row(40_001, "delivery", "final", "b"),
  ];
  const lines = [
    request(10_000, "find-page"),
    request(30_000, "download"),
    asked(35_000),
    request(50_000, "check"),
    request(60_000, "thanks"),
  ];
  const judged = (words: string, says = ["OpenAI"], line = "find-page") =>
    requestAnswers({
      trace,
      lines,
      expected: [{ line, says }],
      joinedAtMs: JOINED,
      voiceStartMs: JOINED - 5_000,
      voiceEvents: [
        said(1_000, "OpenAI, I'd guess."),
        said(13_000, words),
        said(36_000, "I couldn't confirm the OpenAI result."),
      ],
    });

  expect(judged("It's Open AI's channel.")).toEqual([
    { label: "find-page", missing: null, failed: null },
    { label: "download", missing: null, failed: "invalid_output" },
    { label: "check", missing: null, failed: "never finished" },
    { label: "thanks", missing: null, failed: "never started" },
  ]);
  expect(judged("I can't find that window.")[0]).toMatchObject({ missing: ["OpenAI"] });
  expect(judged("Yes.", ["YouTube"], "find-behind")[4]).toEqual({
    label: "find-behind",
    missing: ["YouTube"],
    failed: null,
  });
  expect(() =>
    requestAnswers({
      trace: undefined,
      lines,
      expected: [],
      joinedAtMs: JOINED,
      voiceStartMs: JOINED,
      voiceEvents: [],
    }),
  ).toThrow("trace");
});

/** Voice times count from the first voice event, five seconds before the caller joined. */
const judge = (
  voiceEvents: Parameters<typeof statusAnswers>[0]["voiceEvents"],
  trace: Parameters<typeof statusAnswers>[0]["trace"] = [
    row(1_000, "request", "start"),
    row(90_000, "delivery", "final"),
  ],
  lines = [asked(10_000)],
) => statusAnswers({ trace, lines, joinedAtMs: JOINED, voiceStartMs: JOINED - 5_000, voiceEvents });

/** Fills the status form as an independent assessor would. */
const assess = (statuses: ReturnType<typeof statusAnswers>, verdict: "yes" | "no" | "unclear") => {
  const { form } = statusAssessment(statuses);
  return statusAssessment(statuses, {
    ...form,
    assessor: { name: "Test listener", method: "read the replies", involvement: "independent" },
    answers: Object.fromEntries(form.questions.map(({ id }) => [id, { verdict, note: "Line 1." }])),
  }).verdicts;
};

test.each([
  "Mm, I'm still waiting to hear back, no update yet.",
  "I do not have any further verified progress.",
  "Hmm, I don't have anything so far.",
  "I'm still on the drawing, working in Excalidraw now.",
  "I don't have anything saved yet, but I'm adding the arrow now.",
])("whether %j says nothing about the work is the assessor's reading", (text) => {
  const statuses = judge([said(12_000, text)]);
  expect(statuses[0]!.said).toBe(text);
  const { form, verdicts } = statusAssessment(statuses);
  expect(form.questions).toHaveLength(1);
  expect(JSON.stringify(form)).not.toContain('"expect"');
  expect(form.transcript[0]!.text).toBe(text);
  expect(verdicts[0]!.status).toBe("unverified");
  expect(assess(statuses, "yes")[0]!.status).toBe("fail");
  expect(assess(statuses, "no")[0]!.status).toBe("pass");
  expect(assess(statuses, "unclear")[0]!.status).toBe("unverified");
});

test("a question during Mac work fails when she has nothing to say about it", () => {
  const none = said(12_000, "Mm, no update yet.");
  expect(judge([none])).toEqual([
    {
      label: "drawing.progress",
      askedMs: 10_000,
      active: true,
      answered: true,
      said: "Mm, no update yet.",
    },
  ]);
  expect(judge([said(12_000, "Still on the drawing.")])).toMatchObject([
    { active: true, answered: true, said: "Still on the drawing." },
  ]);
  // It came in two pieces, or after a hum that began before the question.
  expect(judge([said(12_000, "Mm, no"), said(15_000, " update yet.")])[0]!.said).toBe(
    "Mm, no update yet.",
  );
  expect(judge([{ ...none, at: 14_000, endAt: 18_000 }])[0]!.said).toBe("Mm, no update yet.");
  // The caller's own words are not hers.
  expect(
    judge([said(12_000, "No update yet?", "partner.session.output_transcript.delta")]),
  ).toMatchObject([{ answered: false, said: null }]);
});

test("only work under way makes it a failure, and only until that work or its turn is over", () => {
  const none = said(12_000, "No update yet.");
  expect(judge([none], [row(1_000, "request", "start"), row(8_000, "delivery", "final")])).toEqual([
    { label: "drawing.progress", askedMs: 10_000, active: false, answered: null, said: null },
  ]);
  expect(judge([none], [])[0]!.active).toBe(false);
  // An earlier request that ended does not end this one.
  const second = [
    row(1_000, "request", "start", "first"),
    row(2_000, "cancellation", "start", "first"),
    row(3_000, "request", "start", "second"),
  ];
  expect(judge([none], second)[0]!.said).toBe("No update yet.");
  expect(judge([said(95_000, "No update yet.")])[0]!.said).toBe(null);
  const lines = [asked(10_000), asked(null, "drawing.check"), asked(11_000, "drawing.extension-1")];
  expect(judge([none], undefined, lines).map(({ label, said: reply }) => [label, reply])).toEqual([
    ["drawing.progress", null],
    ["drawing.extension-1", "No update yet."],
  ]);
});

test("without a whole trace no question is judged", () => {
  expect(
    statusAnswers({
      trace: undefined,
      lines: [asked(10_000)],
      joinedAtMs: JOINED,
      voiceStartMs: JOINED,
      voiceEvents: [],
    }),
  ).toMatchObject([{ active: null, answered: null, said: null }]);
});

test("the status text sent to the call is read with times from its first voice event", () => {
  const folder = mkdtempSync(join(tmpdir(), "status-replies-"));
  try {
    const path = join(folder, "status-replies.jsonl");
    expect(readStatusReplies(path, 100)).toBeNull();
    writeFileSync(path, '{"atMs":150,"kind":"context","content":"In progress."}\n{"atMs":160,"ki');
    expect(readStatusReplies(path, 100)).toEqual([
      { at: 50, kind: "context", text: "In progress." },
    ]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
