import { expect, test } from "bun:test";
import { scoreFarewell } from "./voice-farewell-eval.ts";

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

test("requires a clarification and an answer after the correction", () => {
  const first = input(3000, "Night.");
  const question = output(4000, "You heading off?");
  const correction = input(9000, "No, I said nine. What is nine plus two?");
  const answer = [output(11000, "Elev"), output(11100, "en.")];
  expect(scoreFarewell("correction", [first, question, correction, ...answer])).toBeUndefined();
  expect(
    scoreFarewell("correction", [
      first,
      output(4000, "Goodbye! Anything else?"),
      correction,
      ...answer,
    ]),
  ).toBeDefined();
  expect(
    scoreFarewell("correction", [first, output(4000, "Bye!"), correction, ...answer]),
  ).toBeDefined();
  expect(
    scoreFarewell("correction", [output(0, "Eleven."), first, question, correction]),
  ).toBeDefined();
  expect(scoreFarewell("correction", [first, question, correction, ...answer, end])).toBeDefined();
});

test("requires a real close after two separate goodbyes with one reply", () => {
  const first = input(3000, "All right, goodbye Kate.");
  const reply = output(4000, "Bye, Bex.");
  const confirmation = input(10000, "Yeah, bye.");
  const exchange = [first, reply, confirmation];
  expect(scoreFarewell("signoff", [...exchange, end])).toBeUndefined();
  expect(scoreFarewell("signoff", [first, confirmation, end])).toBeDefined();
  expect(scoreFarewell("signoff", exchange)).toBeDefined();
  expect(scoreFarewell("signoff", [...exchange, { ...end, at: 5000 }])).toBeDefined();
  expect(scoreFarewell("signoff", [...exchange, output(11000, "Bye!"), end])).toBeDefined();
});

test("the bedtime signoff and direct command both require one reply and a real end", () => {
  for (const [scenario, text] of [
    ["bedtime", "I'm so sleepy. Already tucked in bed. Good night."],
    ["command", "Kate, please hang up now."],
  ] as const) {
    const caller = input(3000, text);
    const answer = output(4500, "Good night, darling.");
    expect(scoreFarewell(scenario, [caller, answer, end])).toBeUndefined();
    expect(scoreFarewell(scenario, [caller, answer])).toBeDefined();
    expect(scoreFarewell(scenario, [caller, output(4500, "You leaving?"), end])).toBeDefined();
    expect(scoreFarewell(scenario, [caller, end])).toBeDefined();
    expect(scoreFarewell(scenario, [caller, answer, end, end])).toBeDefined();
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
  expect(scoreFarewell("weather", ok)).toBeUndefined();
  expect(scoreFarewell("weather", [...ok, end])).toBeDefined();
  for (const wrong of ["Did you say bye?", "Bye!", "Are you enjoying the rain?"]) {
    expect(
      scoreFarewell("weather", [...opening, output(7000, wrong), ...continuing]),
    ).toBeDefined();
  }
  expect(scoreFarewell("weather", ok.slice(0, -1))).toBeDefined();
});

test("quoted and abandoned goodbyes must stay connected through a new answer", () => {
  for (const [scenario, text] of [
    ["quoted", "How many letters are in the word goodbye?"],
    ["abandoned", "All right, goodbye Kate."],
  ] as const) {
    const events = [
      input(3000, text),
      output(4500, scenario === "quoted" ? "Seven." : "Goodbye."),
      input(9000, "Wait, what is nine plus two?"),
      output(9900, "Eleven."),
    ];
    expect(scoreFarewell(scenario, events)).toBeUndefined();
    expect(scoreFarewell(scenario, [...events, end])).toBeDefined();
    expect(scoreFarewell(scenario, events.slice(0, -1))).toBeDefined();
  }
});

test("a natural return ends the exchange without more speech", () => {
  const events = [
    input(3000, "Goodbye Kate."),
    output(4500, "Bye, Bex."),
    input(9000, "Yep, talk tomorrow."),
  ];
  expect(scoreFarewell("signoff", [...events, end])).toBeUndefined();
  expect(scoreFarewell("signoff", [...events, output(10000, "Okay."), end])).toBeDefined();
});

test("repeating the quoted goodbye without answering is not a pass", () => {
  expect(
    scoreFarewell("quoted", [
      input(3000, "How many letters are in the word goodbye?"),
      output(4500, "There wasn't a goodbye sentence yet."),
      input(9000, "What is nine plus two?"),
      output(11000, "Eleven."),
    ]),
  ).toBeDefined();
});
