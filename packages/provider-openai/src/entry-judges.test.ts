import { describe, expect, test } from "bun:test";
import { createEntryJudges } from "./intent.ts";
import { partsOf, sentencesOf } from "./unheard-answers.ts";

type Line = { stands?: string; by?: string };
/** What each request in turn is answered with. The last answer serves all that follow. */
function answering(...answers: object[]) {
  const asked: { input: { content: { text: string }[] }[] }[] = [];
  const errors: unknown[] = [];
  const judges = createEntryJudges({
    apiKey: "fixture",
    onError: (error) => errors.push(error),
    fetch: (async (_url, init) => {
      const answer = answers[Math.min(asked.length, answers.length - 1)];
      asked.push(JSON.parse(String(init?.body)));
      if (answer instanceof Response) return answer.clone();
      return Response.json({
        status: "completed",
        output: [{ content: [{ type: "output_text", text: JSON.stringify(answer) }] }],
      });
    }) as typeof fetch,
  });
  return { judges, errors, asked, sent: () => JSON.parse(asked[0]!.input[0]!.content[0]!.text) };
}
const reading = (...lines: Line[]) =>
  Object.fromEntries(
    lines.map((line, index) => [`line_${index + 1}`, { stands: "holds", by: "", ...line }]),
  );
const entry = {
  request: "Find Nora's message and when the water is off, and move the framer.",
  lines: ["I'm still looking for Nora.", "Nora wrote: Friday at six.", "The framer is at five."],
  records: ["The reminder is due at 17:30."],
  call: [
    { role: "assistant" as const, text: "Give me a moment.", isTalkedOver: true },
    { role: "user" as const, text: "Oh, and leave the water question. I've seen the note." },
  ],
};

const NOTHING = { gone: [], unfinished: [], polite: [] };

test("the lines, the records and their words are given by name", async () => {
  const { judges, sent } = answering(reading({}, {}, {}));
  expect(await judges.lines(entry)).toEqual(NOTHING);
  expect(sent()).toEqual({
    request: entry.request,
    lines: { line_1: entry.lines[0], line_2: entry.lines[1], line_3: entry.lines[2] },
    records: { record_1: entry.records[0] },
    call: [
      { she: "Give me a moment.", talked_over: true },
      { user_1: "Oh, and leave the water question. I've seen the note." },
    ],
  });
});

/** Only what is on record after a line can have overtaken it, and only their words take it back. */
test.each<[string, Line, number[]]>([
  ["a later line", { stands: "overtaken", by: "line_3" }, [1]],
  ["a record", { stands: "overtaken", by: "record_1" }, [1]],
  ["an earlier line", { stands: "overtaken", by: "line_1" }, []],
  ["itself", { stands: "overtaken", by: "line_2" }, []],
  ["nothing that it names", { stands: "overtaken" }, []],
  ["their words", { stands: "withdrawn", by: "user_1" }, [1]],
  ["no words", { stands: "withdrawn" }, []],
  ["their answer", { stands: "answered", by: "user_1" }, [1]],
  ["a turn that is not theirs", { stands: "withdrawn", by: "line_3" }, []],
  ["an answer that is not theirs", { stands: "answered", by: "record_1" }, []],
  ["a turn of theirs as what came later", { stands: "overtaken", by: "user_1" }, []],
])("a line is gone by %s: %o", async (_, line, gone) => {
  const { judges } = answering(reading({}, line, {}));
  expect(await judges.lines(entry)).toEqual({ ...NOTHING, gone });
});

test.each([
  ["two readings of three find it", 2, true],
  ["one reading of three finds it", 1, false],
])("%s", async (_, times, isFound) => {
  const found = reading(
    { stands: "overtaken", by: "line_2" },
    { stands: "polite" },
    { stands: "unfinished" },
  );
  const readings = [0, 1, 2].map((at) => (at < times ? found : reading({}, {}, {})));
  expect(await answering(...readings).judges.lines(entry)).toEqual(
    isFound ? { gone: [0], polite: [1], unfinished: [2] } : NOTHING,
  );
});

test("one reading is enough to find that they cannot have taken it back", async () => {
  const withdrawn = { stands: "withdrawn", by: "user_1" };
  const goneAfter = async (stands: string) => {
    const readings = [withdrawn, withdrawn, { stands }].map((line) => reading(line, {}, {}));
    return (await answering(...readings).judges.lines(entry)).gone;
  };
  expect(await goneAfter("unheard")).toEqual([]);
  expect(await goneAfter("holds")).toEqual([0]);
});

test("readings that take a line away for different reasons do not agree", async () => {
  const withdrawn = reading({ stands: "withdrawn", by: "user_1" }, {}, {});
  const overtaken = reading({ stands: "overtaken", by: "line_3" }, {}, {});
  const { judges } = answering(withdrawn, overtaken, reading({}, {}, {}));
  expect(await judges.lines(entry)).toEqual(NOTHING);
});

describe("what they changed in writing", () => {
  const changed = {
    ...entry,
    changes: [
      { words: "Only what Nora wrote today", lines: [1] },
      { words: "And the framer at six", lines: [] },
    ],
  };
  const instructions = async (input: typeof entry) => {
    const { judges, asked } = answering(reading({}, {}, {}));
    await judges.lines(input);
    return JSON.stringify(asked[0]);
  };

  test("is given with the lines that were written for it, and explained only then", async () => {
    const { judges, sent } = answering(reading({}, {}, {}));
    expect(await judges.lines(changed)).toEqual(NOTHING);
    expect(sent()).toMatchObject({
      request: entry.request,
      changes: {
        change_1: { user_wrote: "Only what Nora wrote today", lines: ["line_2"] },
        change_2: { user_wrote: "And the framer at six", lines: [] },
      },
    });
    expect(await instructions(changed)).toContain("(changes)");
    expect(await instructions(entry)).not.toContain("(changes)");
  });

  /** The second line was written for the first change, so that one cannot have left it behind. */
  test.each([
    ["withdrawn", "change_1", [0]],
    ["withdrawn", "change_2", [0, 1]],
    ["answered", "change_2", [0, 1]],
    ["overtaken", "change_1", []],
    ["withdrawn", "change_3", []],
  ])("a line from before is %s by %s", async (stands, by, gone) => {
    const { judges } = answering(reading({ stands, by }, { stands, by }, {}));
    expect(await judges.lines(changed)).toEqual({ ...NOTHING, gone });
  });
});

const found = (wrong: string, put_right = "") => ({
  part_1: { wrong: "", put_right: "" },
  part_2: { wrong, put_right },
});
describe("what she told them wrong on the call", () => {
  const input = {
    request: "Save a reply to Nora as a draft.",
    parts: ["The framer is at five.", "The draft for Nora is saved."],
    call: [
      { role: "assistant" as const, text: "I couldn't save it." },
      { role: "user" as const, text: "Oh. Bye then!" },
      { role: "assistant" as const, text: "It is saved af", isTalkedOver: true },
    ],
  };

  test("each turn of hers has a name, and the call shows what came in and when they left", async () => {
    const { judges, sent } = answering(found(""));
    const [before, bye, after] = input.call;
    const call = [
      before!,
      { cameIn: [1] },
      { ...bye!, isGoodbye: true as const },
      { ...after!, isAfterGoodbye: true as const },
    ];
    await judges.toldWrong({ ...input, call, neverCameIn: [0], orderUnknown: [] });
    expect(sent()).toMatchObject({
      call: [
        { she_1: "I couldn't save it." },
        { came_in: ["part_2"] },
        { user: "Oh. Bye then!", says_goodbye: true },
        { she_2: "It is saved af", talked_over: true, after_goodbye: true },
      ],
      never_came_in: ["part_1"],
    });
    expect(sent()).not.toHaveProperty("order_unknown");
  });

  test("a call of which nothing else is known is given as it was said", async () => {
    const { judges, sent } = answering(found(""));
    expect(await judges.toldWrong(input)).toEqual([]);
    expect(sent()).toEqual({
      request: input.request,
      parts: { part_1: input.parts[0], part_2: input.parts[1] },
      call: [
        { she_1: "I couldn't save it." },
        { user: "Oh. Bye then!" },
        { she_2: "It is saved af", talked_over: true },
      ],
    });
  });

  test.each<[string, [string, string?], boolean]>([
    ["she never put it right", ["she_1"], true],
    ["she put it right later", ["she_1", "she_2"], false],
    ["she put it right with the next words", ["she_2", "she_2"], false],
    ["she had it right before and then wrong", ["she_2", "she_1"], true],
    ["it names no turn of hers", ["user"], false],
  ])("a part shows it if %s", async (_, [wrong, putRight], isShown) => {
    const { judges } = answering(found(wrong, putRight));
    expect(await judges.toldWrong(input)).toEqual(isShown ? [1] : []);
  });

  test("one reading of three is not enough to take anything back", async () => {
    const twice = answering(found("she_1"), found("she_1"), found(""));
    expect(await twice.judges.toldWrong(input)).toEqual([1]);
    const once = answering(found("she_1"), found(""));
    expect(await once.judges.toldWrong(input)).toEqual([]);
    // Two that name different words of hers do not agree on anything.
    const apart = answering(found("she_1"), found("she_2"), found(""));
    expect(await apart.judges.toldWrong(input)).toEqual([]);
  });

  test("nobody is asked if she said nothing or nothing came of it", async () => {
    const { judges, asked } = answering(found("she_1"));
    expect(await judges.toldWrong({ ...input, parts: [] })).toEqual([]);
    expect(await judges.toldWrong({ ...input, call: input.call.slice(1, 2) })).toEqual([]);
    expect(asked).toEqual([]);
  });
});

test.each([
  ["without an answer", () => new Response(null, { status: 500 })],
  [
    "if an answer ran out of room",
    () =>
      Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [],
      }),
  ],
])("everything stays as it is %s", async (_, answer) => {
  const { judges, errors } = answering(answer());
  expect(await judges.lines(entry)).toEqual(NOTHING);
  expect(await judges.farewell([{ role: "user", text: "Bye" }])).toBe("unknown");
  const { request, call } = entry;
  expect(await judges.toldWrong({ request, parts: ["The framer is at five."], call })).toEqual([]);
  expect(errors).toHaveLength(3);
});

test("the goodbye is a turn of theirs, by its place in the whole call", async () => {
  const turns = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    text: `Turn ${index}`,
  }));
  const at = async (turn: number) => {
    const { judges, sent } = answering({ turn });
    return { found: await judges.farewell(turns), first: sent().turns[0] };
  };
  expect(await at(39)).toEqual({ found: 58, first: { turn: 1, role: "user", text: "Turn 20" } });
  // Hers cannot be it, so that reading says nothing. 0 says that there is none.
  expect((await at(40)).found).toBe("unknown");
  expect((await at(0)).found).toBe("none");
});

test("the sentences of a part are the part again", () => {
  const text = "Nora wrote: “Friday, at six. Could you?” She did.\n\n- one\n- two. Three";
  for (const part of partsOf(text)) expect(sentencesOf(part).join("")).toBe(part);
  expect(sentencesOf("It is set. I am still looking.")).toEqual([
    "It is set. ",
    "I am still looking.",
  ]);
});
