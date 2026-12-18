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

test("uses custom persona and partner names while keeping the default labels", () => {
  const events = [
    { at: 100, type: "session.output_transcript.delta", transcript: " Hola." },
    { at: 900, type: "session.input_transcript.delta", transcript: " Soy Dani." },
  ];
  expect(conversation(events, { assistant: "Marta", caller: "Dani" })).toEqual([
    { at: 100, who: "Marta", text: "Hola." },
    { at: 900, who: "Dani", text: "Soy Dani." },
  ]);
  expect(format(conversation(events, { assistant: "Marta", caller: "Dani" }))).toBe(
    "   0.1s  Marta   Hola.\n   0.9s  Dani    Soy Dani.",
  );
  expect(conversation(events)).toEqual([
    { at: 100, who: "Kate", text: "Hola." },
    { at: 900, who: "Caller", text: "Soy Dani." },
  ]);
});

test("pads the speaker column to the longest label", () => {
  const formatted = format([
    { at: 0, who: "Alejandro", text: "Hola." },
    { at: 1_000, who: "Dani", text: "¿Qué tal?" },
  ]);
  expect(formatted).toBe("   0.0s  Alejandro  Hola.\n   1.0s  Dani       ¿Qué tal?");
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
