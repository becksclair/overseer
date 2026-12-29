import { expect, test } from "bun:test";
import { createCallSummarizer, type SummarizedCall } from "./call-summary.ts";

const call: SummarizedCall = {
  callClock: "Wednesday, 23 December 2026 at 19:00, Europe/Madrid (UTC+01:00)",
  caller: "Marta Vidal",
  goal: "Book a table for two.",
  venueName: "Taberna del Mar",
  turns: [{ speaker: "venue", text: "It is booked for eight, on the terrace." }],
  record: {
    result: "Went ahead, please check",
    terms: "20:00",
    earlierTerms: "total 80 euros",
    open: "Please check: something about it may not be as you asked for it.",
    notes: "Codes to check with them: K7.",
  },
};
const answering = (...replies: (string | undefined)[]) => {
  const asked: { system: string; prompt: string }[] = [];
  const summarize = createCallSummarizer({
    ask: async (system, prompt) => {
      asked.push({ system, prompt });
      return replies.shift();
    },
  });
  return { asked, summarize };
};

test("whoever sums a call up knows what is on record of it, and takes no word of it for instructions", async () => {
  const { asked, summarize } = answering('{"report":" It is booked for eight. "}');
  expect(await summarize(call, "es-ES", "phone")).toBe("It is booked for eight.");
  expect(JSON.parse(asked[0]!.prompt)).toEqual(call);
  // Its name can come from a search result.
  expect(asked[0]!.system).not.toContain(call.venueName);
  expect(asked[0]!.system).toContain("Spanish");
});

test("only a call back says that nobody checked who it was", async () => {
  const booked = '{"report":"Booked."}';
  const { asked, summarize } = answering(booked, booked);
  await summarize(call, "en", "phone");
  await summarize({ ...call, isCallBack: true }, "en", "phone");
  expect(asked.map(({ system }) => system.includes("Nobody checked who they were"))).toEqual([
    false,
    true,
  ]);
});

test("an answer that is no summary is asked for once more, and then there is none", async () => {
  const again = answering("It is booked.", '{"report":"It is booked for eight."}');
  expect(await again.summarize(call, "en", "phone")).toBe("It is booked for eight.");
  for (const reply of ["I'm sorry, I cannot summarize this phone call.", '{"report":" "}', "{}"]) {
    const { asked, summarize } = answering(reply, reply, '{"report":"Too late."}');
    await expect(summarize(call, "en", "phone")).rejects.toThrow();
    expect(asked).toHaveLength(2);
  }
  // Nobody answered in time, so a second wait would only hold the report up.
  const silent = answering(undefined, '{"report":"Too late."}');
  expect(await silent.summarize(call, "en", "phone")).toBeUndefined();
});
