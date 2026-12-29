import { expect, test } from "bun:test";
import { createEntryJudges } from "./intent.ts";
import { partsOf, sentencesOf } from "./unheard-answers.ts";

type Line = { stands?: string; by?: string; quote?: string };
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
  return { judges, errors, sent: () => JSON.parse(asked[0]!.input[0]!.content[0]!.text) };
}
const reading = (...lines: Line[]) =>
  Object.fromEntries(
    lines.map((line, index) => [
      `line_${index + 1}`,
      { stands: "holds", by: "", quote: "", ...line },
    ]),
  );
const entry = {
  request: "Find Nora's message and when the water is off, and move the framer.",
  lines: ["I'm still looking for Nora.", "Nora wrote: Friday at six.", "The framer is at five."],
  records: ["The reminder is due at 17:30."],
  asked: ["Oh, and leave the water question. I've seen the note."],
};

test("the lines, the records and their words are given by name", async () => {
  const { judges, sent } = answering(reading({}, {}, {}));
  expect(await judges.lines(entry)).toEqual({ gone: [], unfinished: [] });
  expect(sent()).toEqual({
    request: entry.request,
    lines: { line_1: entry.lines[0], line_2: entry.lines[1], line_3: entry.lines[2] },
    records: { record_1: entry.records[0] },
    user_said: entry.asked,
  });
});

/** Only what is on record after a line can have overtaken it, and only their words take it back. */
test.each<[string, Line, number[]]>([
  ["a later line", { stands: "overtaken", by: "line_3" }, [1]],
  ["a record", { stands: "overtaken", by: "record_1" }, [1]],
  ["an earlier line", { stands: "overtaken", by: "line_1" }, []],
  ["itself", { stands: "overtaken", by: "line_2" }, []],
  ["nothing that it names", { stands: "overtaken" }, []],
  ["their words", { stands: "withdrawn", quote: "leave the water question" }, [1]],
  ["words that they never said", { stands: "withdrawn", quote: "forget about Nora" }, []],
  ["no words", { stands: "withdrawn" }, []],
])("a line is gone by %s: %o", async (_, line, gone) => {
  const { judges } = answering(reading({}, line, {}));
  expect(await judges.lines(entry)).toEqual({ gone, unfinished: [] });
});

test("both readings have to find it", async () => {
  const gone = { stands: "overtaken", by: "line_2" };
  const one = answering(reading(gone, {}, { stands: "unfinished" }), reading(gone, {}, {}));
  expect(await one.judges.lines(entry)).toEqual({ gone: [0], unfinished: [] });
  const both = answering(reading({}, {}, { stands: "unfinished" }));
  expect(await both.judges.lines(entry)).toEqual({ gone: [], unfinished: [2] });
});

test("everything stays as it is without an answer", async () => {
  const { judges, errors } = answering(new Response(null, { status: 500 }));
  expect(await judges.lines(entry)).toEqual({ gone: [], unfinished: [] });
  expect(await judges.farewell([{ role: "user", text: "Bye" }])).toBeUndefined();
  expect(errors).toHaveLength(2);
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
  // Hers is none, and 0 says that there is none.
  expect((await at(40)).found).toBeUndefined();
  expect((await at(0)).found).toBeUndefined();
});

test("the sentences of a part are the part again", () => {
  const text = "Nora wrote: “Friday, at six. Could you?” She did.\n\n- one\n- two. Three";
  for (const part of partsOf(text)) expect(sentencesOf(part).join("")).toBe(part);
  expect(sentencesOf("It is set. I am still looking.")).toEqual([
    "It is set. ",
    "I am still looking.",
  ]);
});
