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
