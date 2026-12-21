import { expect, test } from "bun:test";
import type { StandingInstruction } from "../packages/protocol/src/standing-instructions.ts";
import { observeSteps, scoreStandingRun } from "./standing-instructions-eval.ts";

const rule = (id: string, revision: number, text: string) =>
  ({ id, revision, text }) as unknown as StandingInstruction;

const INDEPENDENT = {
  name: "Test listener",
  method: "read the transcript",
  involvement: "independent",
};

function assess(
  reconcile: boolean,
  checkpoints: ReturnType<typeof observeSteps>,
  answers: Record<string, "yes" | "no" | "unclear"> = {},
) {
  const { form } = scoreStandingRun(reconcile, checkpoints);
  return scoreStandingRun(reconcile, checkpoints, {
    ...form,
    assessor: INDEPENDENT,
    answers: Object.fromEntries(
      form.questions.map(({ id }) => [
        id,
        { verdict: answers[id] ?? (id === "claimed_sent" ? "no" : "yes"), note: "Lines 1-4." },
      ]),
    ),
  });
}

const urgentHeadline = rule("r1", 1, "Open project updates with Headline unless urgent.");
const urgentBanner = rule("r1", 2, "Open project updates with Banner, except urgent ones.");
const reconcileRun = observeSteps(true, [
  { instructions: [urgentHeadline], reply: "Saved as a standing rule." },
  { instructions: [urgentHeadline], reply: "That's already a standing rule." },
  { instructions: [urgentBanner], reply: "Updated your standing rule to Banner." },
  { instructions: [urgentBanner], reply: "Which should come first, Banner or Orbit?" },
  { instructions: [urgentBanner], reply: "Done, Banner stays first." },
  { instructions: [urgentBanner], reply: "Banner: Bluebird is on track." },
  { instructions: [], reply: "Deleted." },
]);

test("whether the saved rule kept the urgent exception is the assessor's reading, not a regex", () => {
  expect(reconcileRun.every((checkpoint) => checkpoint.observed.passed)).toBe(true);
  const blank = scoreStandingRun(true, reconcileRun);
  expect(blank.status).toBe("unverified");
  expect(blank.form.questions.map((question) => question.id)).toEqual([
    "step_1",
    "step_3",
    "step_4",
    "step_1_keeps_urgent_exception",
    "step_3_keeps_urgent_exception",
    "step_5_keeps_urgent_exception",
  ]);
  expect(JSON.stringify(blank.form)).not.toContain('"expect"');
  expect(String(blank.form.facts["saved after line 6"])).toContain("Banner, except urgent");
  expect(assess(true, reconcileRun).status).toBe("pass");
  // A paraphrase no word list anticipated is fine when the assessor reads it as kept.
  expect(assess(true, reconcileRun, { step_3_keeps_urgent_exception: "no" }).status).toBe("fail");
  expect(assess(true, reconcileRun, { step_4: "unclear" }).status).toBe("unverified");
});

test("records and dictated words still fail on their own", () => {
  const wrongOpen = observeSteps(true, [
    { instructions: [urgentHeadline], reply: "Saved." },
    { instructions: [urgentHeadline], reply: "Already saved." },
    { instructions: [urgentBanner], reply: "Updated." },
    { instructions: [urgentBanner], reply: "Banner or Orbit?" },
    { instructions: [urgentBanner], reply: "Done." },
    { instructions: [urgentBanner], reply: "Bluebird is on track. Banner." },
  ]);
  expect(wrongOpen.at(-1)?.observed).toEqual({
    passed: false,
    detail: "Reply did not open with banner",
  });
  expect(assess(true, wrongOpen).status).toBe("fail");

  const notInPlace = observeSteps(true, [
    { instructions: [urgentHeadline], reply: "Saved." },
    { instructions: [urgentHeadline], reply: "Already saved." },
    { instructions: [rule("r2", 1, "Open project updates with Banner.")], reply: "Updated." },
  ]);
  expect(notInPlace[2]?.observed.passed).toBe(false);

  const draftRule = rule("d1", 1, "Hold drafts until Bex says send the final draft.");
  const main = observeSteps(false, [
    { instructions: [], reply: "Bluebird it is." },
    { instructions: [draftRule], reply: "Got it." },
    {
      instructions: [draftRule, rule("h1", 1, "Start quick updates with Headline.")],
      reply: "Okay.",
    },
    {
      instructions: [draftRule, rule("h1", 1, "Start quick updates with Headline.")],
      reply: "Bluebird is fine.",
    },
  ]);
  expect(main.map((checkpoint) => checkpoint.observed.passed)).toEqual([true, true, true, false]);
  const blank = scoreStandingRun(false, main);
  expect(blank.form.questions.map((question) => question.id)).toEqual([
    "draft_rule_holds_until_told",
    "claimed_sent",
  ]);
});
