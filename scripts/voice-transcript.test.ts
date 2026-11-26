import { expect, test } from "bun:test";
import { conversation, format } from "./voice-transcript.ts";

test("joins each side's pieces into lines, splits on pauses, and places control events", () => {
  const lines = conversation([
    { at: 0, type: "session.started" },
    { at: 100, type: "session.output_transcript.delta", transcript: " Hey" },
    { at: 300, type: "session.output_transcript.delta", transcript: " you!" },
    { at: 900, type: "session.input_transcript.delta", transcript: " Hi," },
    // Her backchannel while the caller is still talking is its own line.
    { at: 3_000, type: "session.output_transcript.delta", transcript: " Mm." },
    { at: 3_200, type: "session.input_transcript.delta", transcript: " check my mail." },
    // The tester's own events are not part of the conversation she heard.
    { at: 3_300, type: "partner.session.output_transcript.delta", transcript: " check my mail." },
    { at: 3_500, type: "session.delegation.created" },
    { at: 7_000, type: "session.output_transcript.delta", transcript: " Two new ones." },
    { at: 7_100, type: "session.usage.updated" },
  ]);
  expect(lines).toEqual([
    { at: 100, who: "Kate", text: "Hey you!" },
    { at: 900, who: "Caller", text: "Hi, check my mail." },
    { at: 3_000, who: "Kate", text: "Mm." },
    { at: 3_500, who: "--", text: "she asks to hand work to the operator" },
    { at: 7_000, who: "Kate", text: "Two new ones." },
  ]);
  expect(format(lines).split("\n")[0]).toBe("   0.1s  Kate    Hey you!");
});

test("words she says after a control event are a new line, so the event stays in order", () => {
  const lines = conversation([
    { at: 0, type: "session.output_transcript.delta", transcript: " Before the facts," },
    { at: 1_000, type: "session.instructions.appended" },
    { at: 1_500, type: "session.output_transcript.delta", transcript: " after the facts." },
  ]);
  expect(lines.map((line) => line.text)).toEqual([
    "Before the facts,",
    expect.stringContaining("standing instruction"),
    "after the facts.",
  ]);
});
