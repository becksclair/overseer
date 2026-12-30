import { expect, test } from "bun:test";
import { createCallSummarizer, createCallWorkWriter, type SummarizedCall } from "./call-summary.ts";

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
  expect(asked[0]!.system).toContain("what the place asked and got no answer to");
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

test("what was looked up on the call goes before what was known earlier", async () => {
  const code = {
    ...call,
    details: "The code is 7164.",
    foundOnCall: [{ at: "Wednesday, 23 December 2026 at 19:01", text: "The new code is 5930." }],
  };
  const { asked, summarize } = answering('{"report":"Moved."}', '{"report":"Moved."}');
  await summarize(call, "en", "phone");
  await summarize(code, "en", "phone");
  expect(asked.map(({ system }) => system.includes("foundOnCall"))).toEqual([false, true]);
  const { details, ...rest } = code;
  expect(JSON.parse(asked[1]!.prompt)).toEqual({ ...rest, notesBeforeCall: details });
});

test("the venue's requests on a callback stay separate from the errand's earlier notes", async () => {
  const details = "Porta le lenti a contatto.";
  const turns = [{ speaker: "venue", text: "Porti la tessera, per favore." }] as const;
  const { asked, summarize } = answering('{"report":"Bring your card."}');
  await summarize({ ...call, isCallBack: true, details, turns }, "en", "phone");
  const input = JSON.parse(asked[0]!.prompt);
  expect(input.notesBeforeCall).toBe(details);
  expect(input.details).toBeUndefined();
  expect(input.turns).toEqual(turns);
  expect(asked[0]!.system).not.toContain(details);
});

test("an answer that is no summary is asked for once more, and then there is none", async () => {
  const again = answering("It is booked.", '{"report":"It is booked for eight."}');
  expect(await again.summarize(call, "en", "phone")).toBe("It is booked for eight.");
  // It gets its own words back, as there is nothing wrong with those. They can have come from the venue.
  expect(JSON.parse(again.asked[1]!.prompt)).toEqual({ ...call, earlierAnswer: "It is booked." });
  expect(again.asked[1]!.system).not.toContain("It is booked.");
  expect(again.asked.map(({ system }) => system.includes('"earlierAnswer"'))).toEqual([
    false,
    true,
  ]);
  for (const reply of ["I'm sorry, I cannot summarize this phone call.", '{"report":" "}', "{}"]) {
    const { asked, summarize } = answering(reply, reply, '{"report":"Too late."}');
    await expect(summarize(call, "en", "phone")).rejects.toThrow();
    expect(asked).toHaveLength(2);
  }
  // Nobody answered in time, so a second wait would only hold the report up.
  const silent = answering(undefined, '{"report":"Too late."}');
  expect(await silent.summarize(call, "en", "phone")).toBeUndefined();
});

test("a request that fails is made once more as it was", async () => {
  const asked: string[] = [];
  const summarize = createCallSummarizer({
    ask: async (system) => {
      if (asked.push(system) === 1) throw new Error("The model is busy.");
      return '{"report":"It is booked for eight."}';
    },
  });
  expect(await summarize(call, "en", "phone")).toBe("It is booked for eight.");
  expect(asked[1]).toBe(asked[0]!);
  expect(asked).toHaveLength(2);
});

test("the answer to a question is not mixed with what earlier calls had come to", async () => {
  const { asked, summarize } = answering('{"report":"Open."}', '{"report":"Open."}');
  await summarize(call, "en", "phone");
  await summarize({ ...call, isAnswered: true }, "en", "phone");
  expect(asked.map(({ system }) => system.includes("only what this call changed"))).toEqual([
    false,
    true,
  ]);
});

test("a report never sends the owner to ring where their yes has it done for them", async () => {
  const { asked, summarize } = answering('{"report":"Open."}', '{"report":"Open."}');
  const write = createCallWorkWriter({
    ask: async (system, prompt) => {
      asked.push({ system, prompt });
      return '{"report":"Open."}';
    },
  });
  const work = {
    isPlaced: true,
    findings: [{ outcome: "uncertain", text: "A deposit." }],
  } as const;
  for (const isAsked of [false, true]) {
    await summarize({ ...call, isAsked }, "en", "phone");
    await write({ ...work, isAsked }, "en", "phone");
  }
  expect(asked.map(({ system }) => system.includes("they need not ring themselves"))).toEqual([
    false,
    false,
    true,
    true,
  ]);
});
