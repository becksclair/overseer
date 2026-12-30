import { expect, test } from "bun:test";
import { createCallBackReader, type CallBack } from "./callback-reader.ts";

const call: CallBack = {
  callClock: "Tuesday, 29 December 2026 at 18:00, Europe/Rome (UTC+01:00)",
  errands: [
    {
      errand: 1,
      venueName: "Bottega dei Limoni",
      goal: "Ask when the lamp is ready.",
      isItsNumber: false,
    },
  ],
  turns: [{ speaker: "venue", text: "Sono Tullio, la lampada è pronta." }],
};
const readerThatHears = (reply?: string) => {
  const asked: string[][] = [];
  return {
    asked,
    read: createCallBackReader({ ask: async (...prompt) => (asked.push(prompt), reply) }),
  };
};

test("the reader gets the open errands and what was said, and names one of them", async () => {
  const { read, asked } = readerThatHears('```json\n{"errand":1}\n```');
  expect(await read(call, "phone")).toBe(1);
  expect(JSON.parse(asked[0]![1]!)).toEqual(call);
});

test.each([
  ["none of them", '{"errand":null}', null],
  ["several", '{"errand":"several"}', "several"],
  ["no answer", undefined, undefined],
] as const)("%s is told apart from an errand", async (_, reply, reading) => {
  expect(await readerThatHears(reply).read(call, "phone")).toBe(reading);
});

test.each(["The lamp.", '{"errand":"lamp"}', '{"errand":1.5}', "{}"])(
  "an answer that names no errand by its number is refused: %s",
  async (reply) => {
    await expect(readerThatHears(reply).read(call, "phone")).rejects.toThrow();
  },
);
