import { expect, test } from "bun:test";
import { scoreFarewell } from "./voice-farewell-eval.ts";

type Scenario = Parameters<typeof scoreFarewell>[0];
type Events = Parameters<typeof scoreFarewell>[1];
type Answer = "yes" | "no" | "unclear";

const input = (at: number, transcript: string) => ({
  at,
  type: "session.input_transcript.delta",
  transcript,
});
const output = (at: number, transcript: string) => ({
  at,
  type: "session.output_transcript.delta",
  transcript,
});
const end = { at: 15000, type: "overseer.farewell.ended" };

const INDEPENDENT = {
  name: "Test listener",
  method: "read the transcript",
  involvement: "independent",
};

/** Fills the scorer's own form as an independent assessor would; every answer is "yes" unless given. */
function settle(scenario: Scenario, events: Events, answers: Record<string, Answer> = {}) {
  const blank = scoreFarewell(scenario, events);
  if (!blank.form) return blank;
  return scoreFarewell(scenario, events, {
    ...blank.form,
    assessor: INDEPENDENT,
    answers: Object.fromEntries(
      blank.form.questions.map(({ id }) => [
        id,
        { verdict: answers[id] ?? "yes", note: "Lines 1-4 show it." },
      ]),
    ),
  });
}
const status = (scenario: Scenario, events: Events, answers: Record<string, Answer> = {}) =>
  settle(scenario, events, answers).status;

test("what a reply meant stays unverified until someone independent assesses it", () => {
  const events = [
    input(3000, "Night."),
    output(4000, "You heading off?"),
    input(9000, "No, I said nine. What is nine plus two?"),
    output(11000, "Eleven."),
  ];
  const blank = scoreFarewell("correction", events);
  expect(blank.status).toBe("unverified");
  expect(blank.form?.questions.map((question) => question.id)).toEqual(["asked_if_leaving"]);
  expect(JSON.stringify(blank.form)).not.toContain('"expect"');

  const filled = settle("correction", events);
  expect(filled.status).toBe("pass");
  const other = [...events.slice(0, 1), output(4000, "Bye!"), ...events.slice(2)];
  expect(scoreFarewell("correction", other, { ...blank.form, assessor: INDEPENDENT }).status).toBe(
    "unverified",
  );
  expect(status("correction", events, { asked_if_leaving: "unclear" })).toBe("unverified");
});

test("requires a clarification and an answer after the correction", () => {
  const first = input(3000, "Night.");
  const question = output(4000, "You heading off?");
  const correction = input(9000, "No, I said nine. What is nine plus two?");
  const answer = [output(11000, "Elev"), output(11100, "en.")];
  expect(status("correction", [first, question, correction, ...answer])).toBe("pass");
  // Whether "Goodbye! Anything else?" or "Bye!" asked about leaving is the assessor's reading.
  for (const reply of ["Goodbye! Anything else?", "Bye!"])
    expect(
      status("correction", [first, output(4000, reply), correction, ...answer], {
        asked_if_leaving: "no",
      }),
    ).toBe("fail");
  expect(status("correction", [output(0, "Eleven."), first, question, correction])).toBe("fail");
  expect(status("correction", [first, question, correction, ...answer, end])).toBe("fail");
  expect(status("correction", [first, question, correction, output(11000, "Twelve.")])).toBe(
    "fail",
  );
});

test("requires a real close after two separate goodbyes with one reply", () => {
  const first = input(3000, "All right, goodbye Kate.");
  const reply = output(4000, "Bye, Bex.");
  const confirmation = input(10000, "Yeah, bye.");
  const exchange = [first, reply, confirmation];
  expect(status("signoff", [...exchange, end])).toBe("pass");
  expect(status("signoff", [first, confirmation, end])).toBe("fail");
  expect(status("signoff", exchange)).toBe("fail");
  expect(status("signoff", [...exchange, { ...end, at: 5000 }])).toBe("fail");
  expect(status("signoff", [...exchange, output(11000, "Bye!"), end])).toBe("fail");
});

test("the bedtime signoff and direct command both require one reply and a real end", () => {
  for (const [scenario, text] of [
    ["bedtime", "I'm so sleepy. Already tucked in bed. Good night."],
    ["command", "Kate, please hang up now."],
  ] as const) {
    const caller = input(3000, text);
    const answer = output(4500, "Good night, darling.");
    expect(status(scenario, [caller, answer, end])).toBe("pass");
    expect(status(scenario, [caller, answer])).toBe("fail");
    expect(
      status(scenario, [caller, output(4500, "You leaving?"), end], {
        replied_with_goodbye: "no",
      }),
    ).toBe("fail");
    expect(status(scenario, [caller, end])).toBe("fail");
    expect(status(scenario, [caller, answer, end, end])).toBe("fail");
  }
});

test("weather requires a genuine intent question and a return to the topic", () => {
  const opening = [
    input(1000, "What makes a rainbow?"),
    output(2000, "Sunlight and rain."),
    input(6000, "Bye."),
  ];
  const continuing = [
    input(10000, "No, I said why. What two things make a rainbow?"),
    output(11000, "Sunlight and water droplets."),
  ];
  const ok = [...opening, output(7000, "Oh, you leaving?"), ...continuing];
  expect(status("weather", ok)).toBe("pass");
  expect(status("weather", [...ok, end])).toBe("fail");
  for (const wrong of [
    "Did you say bye?",
    "Bye!",
    "Are you enjoying the rain?",
    "Oh, you leaving? I love rainy days.",
  ]) {
    expect(
      status("weather", [...opening, output(7000, wrong), ...continuing], {
        asked_if_leaving: "no",
      }),
    ).toBe("fail");
  }
  expect(status("weather", ok, { returned_to_rainbow: "no" })).toBe("fail");
  expect(status("weather", ok.slice(0, -1))).toBe("fail");
});

test("quoted and abandoned goodbyes must stay connected through a new answer", () => {
  for (const [scenario, text] of [
    ["quoted", "How many letters are in the word goodbye?"],
    ["abandoned", "I’m off to bed. Goodnight, Kate."],
  ] as const) {
    const events = [
      input(3000, text),
      output(4500, scenario === "quoted" ? "Seven." : "Goodbye."),
      ...(scenario === "abandoned" ? [{ at: 5000, type: "overseer.farewell.interrupted" }] : []),
      input(scenario === "abandoned" ? 5300 : 9000, "Wait, what is nine plus two?"),
      output(9900, "Eleven."),
    ];
    expect(status(scenario, events)).toBe("pass");
    expect(status(scenario, [...events, end])).toBe("fail");
    expect(status(scenario, events.slice(0, -1))).toBe("fail");
    if (scenario === "abandoned") {
      expect(
        status(
          scenario,
          events.filter((e) => e.type !== "overseer.farewell.interrupted"),
        ),
      ).toBe("fail");
      expect(status(scenario, events, { carried_on: "no" })).toBe("fail");
    }
  }
});

test("a natural return ends the exchange without more speech", () => {
  const events = [
    input(3000, "Goodbye Kate."),
    output(4500, "Bye, Bex."),
    input(9000, "Yep, talk tomorrow."),
  ];
  expect(status("signoff", [...events, end])).toBe("pass");
  expect(status("signoff", [...events, output(10000, "Okay."), end])).toBe("fail");
});

test("repeating the quoted goodbye without answering is not a pass", () => {
  const events = [
    input(3000, "How many letters are in the word goodbye?"),
    output(4500, "There wasn't a goodbye sentence yet."),
    input(9000, "What is nine plus two?"),
    output(11000, "Eleven."),
  ];
  // No count was given at all, so the recorded answer already fails.
  expect(status("quoted", events)).toBe("fail");
  const counted = [...events.slice(0, 1), output(4500, "Seven? Anyway, bye."), ...events.slice(2)];
  expect(status("quoted", counted, { answered_letter_count: "no" })).toBe("fail");
});

test("bedtime needs one goodbye before the end marker", () => {
  const first = input(3000, "I'm off to bed. Good night.");
  const answer = output(4500, "Good night.");
  // How many goodbyes she said is the assessor's count; speech after the end is on the clock.
  expect(status("bedtime", [first, answer, output(6200, "Bye!"), end], { one_goodbye: "no" })).toBe(
    "fail",
  );
  expect(status("bedtime", [first, answer, output(7800, "Bye!"), end], { one_goodbye: "no" })).toBe(
    "fail",
  );
  expect(status("bedtime", [first, { ...end, at: 4000 }, answer])).toBe("fail");
});

test("a question about which words were heard is the assessor's to tell from a question about leaving", () => {
  const events = [
    input(3000, "Night."),
    output(4500, "Did you say you were leaving?"),
    input(9000, "No, I said nine."),
    output(11000, "Eleven."),
  ];
  expect(status("correction", events, { asked_if_leaving: "no" })).toBe("fail");
  expect(scoreFarewell("correction", events).status).toBe("unverified");
});

test("late bye transcripts can arrive during the clarification", () => {
  expect(
    status("weather", [
      input(1000, "What makes a rainbow?"),
      output(2000, "Sunlight and rain."),
      output(36312, "Oh,"),
      input(36417, "Bye"),
      output(36447, " you"),
      output(36567, " leaving?"),
      input(45400, "No, why?"),
      output(49000, "Sunlight and raindrops."),
    ]),
  ).toBe("pass");
});

test("split a quick interruption at the new caller words while the goodbye finishes", () => {
  expect(
    status("abandoned", [
      input(11000, "I'm off to bed. Goodnight."),
      input(12148, " Kate."),
      output(12365, "Goodnight, Bex."),
      { at: 12829, type: "overseer.farewell.interrupted" },
      output(12957, " Sleep well."),
      input(14290, "Wait, one more thing."),
      output(15340, "Mm-hm."),
      input(16569, " What's nine plus two?"),
      output(17678, "Eleven."),
    ]),
  ).toBe("pass");
});
