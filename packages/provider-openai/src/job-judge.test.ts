import { expect, test } from "bun:test";
import { createJobJudge } from "./intent.ts";

const HOTEL = "The Alba, 92 EUR a night.";
const ILSE = "Ilse wrote that the key is under the pot.";
const job = {
  request: "Find me a hotel under 100, and did Ilse write?",
  result: `${HOTEL}\n\n${ILSE}`,
  parts: [HOTEL, ILSE],
  said: ["On it.", "The Alba wins, ninety-two a night."],
  asked: [] as string[],
  callPlaced: false,
};

type Read = { evidence?: string; lacks?: string; heard?: string; asks?: string; alone?: string };
const TOLD: Read = { evidence: "the Alba wins", heard: "yes" };

/** What the model reads of each part. Without a word it asks nothing and can be understood alone. */
function reading(...reads: Read[]) {
  const asked: {
    instructions: string;
    input: { content: { text: string }[] }[];
    text: { format: unknown };
  }[] = [];
  const fetcher = (async (_url, init) => {
    asked.push(JSON.parse(String(init?.body)));
    const text = JSON.stringify(
      Object.fromEntries(
        reads.map((read, index) => [
          `part_${index + 1}`,
          { evidence: "", lacks: "", heard: "no", asks: "no", alone: "yes", ...read },
        ]),
      ),
    );
    return Response.json({
      status: "completed",
      output: [{ content: [{ type: "output_text", text }] }],
    });
  }) as typeof fetch;
  return { asked, fetcher, judge: createJobJudge({ apiKey: "fixture", fetch: fetcher }) };
}

test("gets the parts, what each of them said, and nothing as an instruction", async () => {
  const { judge, asked } = reading(TOLD, {});
  await judge({ ...job, asked: ["Lovely."] });
  expect(JSON.parse(asked[0]!.input[0]!.content[0]!.text)).toEqual({
    request: job.request,
    result: { part_1: HOTEL, part_2: ILSE },
    she_said: job.said,
    user_said: ["Lovely."],
  });
  // Nobody was called, so no part can be about that.
  expect(JSON.stringify(asked[0]!.text.format)).not.toContain("calling");
});

/** What they talked over is told only if she said it and what they said next shows that they had it. */
test.each([
  ["her words", "It's set for nine… Lovely, thanks", true],
  ["only their own", "Remind me at nine … Lovely, thanks", false],
  ["words that nobody said", "It's set for ten", false],
  ["her words alone", "It's set for nine", false],
  ["her words and what they said before", "Remind me at nine … It's set for nine", false],
])("a reminder that they talked over counts as told by %s", async (_, evidence, isTold) => {
  const { judge, asked } = reading({ evidence, heard: "yes" });
  const { told } = await judge({
    ...job,
    parts: ["The reminder is set for 09:00."],
    said: [],
    call: [
      { role: "user", text: "Remind me at nine", isTalkedOver: false },
      { role: "assistant", text: "It's set for nine.", isTalkedOver: true },
      { role: "user", text: "Lovely, thanks", isTalkedOver: false },
    ],
  });
  expect(told).toBe(isTold);
  expect(JSON.parse(asked[0]!.input[0]!.content[0]!.text)).toMatchObject({
    she_said: [],
    call: [
      { user: "Remind me at nine" },
      { she: "It's set for nine.", talked_over: true },
      { user: "Lovely, thanks" },
    ],
  });
});

/** They can have had her check what she told them at first, and nothing but the order shows it. */
test("is told what a check means only where she answered before the work began", async () => {
  const { judge, asked } = reading({}, {});
  const call = [
    { role: "assistant" as const, text: "The Alba, ninety-two." },
    { role: "user" as const, text: "Check that, would you?" },
  ];
  await judge({ ...job, answeredBefore: true });
  await judge({ ...job, call });
  await judge({ ...job, call, answeredBefore: true });
  // Each is read twice.
  const [alone, , inOrder, , before] = asked.map(({ instructions }) => instructions);
  expect(inOrder!.startsWith(alone!)).toBe(true);
  expect(before!.startsWith(inOrder!)).toBe(true);
  expect(before!.slice(inOrder!.length)).toContain("ask her to check it");
});

/** What stands only in their own request shows nothing of what came of it. */
test.each([
  ["words of the request beside hers", "I checked the flight … delayed"],
  ["words of the request alone", "Is my flight delayed"],
])("%s do not show that they heard it", async (_, evidence) => {
  const { judge } = reading({ evidence, heard: "yes" });
  const { told } = await judge({
    ...job,
    request: "Is my flight delayed?",
    parts: ["The flight is delayed by two hours."],
    said: ["I checked the flight."],
  });
  expect(told).toBeFalse();
});

/** The hour of a reminder is missing if they talked over just that. */
test.each([
  ["", false],
  [" … Oh, nine is good", true],
  [" … Remind me", false],
])("a reminder of which they talked over the hour, quoted with “%s”", async (more, isTold) => {
  const { judge } = reading({ evidence: `It's on the list … for nine sharp${more}`, heard: "yes" });
  const call = [
    { role: "user" as const, text: "Remind me of the bread." },
    { role: "assistant" as const, text: "It's on the list." },
    { role: "assistant" as const, text: "It comes up for nine sharp.", isTalkedOver: true },
    { role: "user" as const, text: more.includes("good") ? "Oh, nine is good." : "Which hotel?" },
  ];
  const parts = ["The reminder is set for 09:00."];
  const { told } = await judge({ ...job, parts, said: ["It's on the list."], asked: [], call });
  expect(told).toBe(isTold);
});

/** Their own words can settle what a job came to. What they talked over still needs both. */
test.each([
  ["their own words", "Leave the hotel, we sleep at Ilse's", { isTold: true, ofOutcome: false }],
  ["what she said and nobody talked over", "Ilse wrote", { isTold: true, ofOutcome: true }],
  ["what they talked over", "The Alba wins", { isTold: false, ofOutcome: false }],
  [
    "that and what they said to it",
    "The Alba wins … Ninety-two, fine",
    { isTold: true, ofOutcome: true },
  ],
  [
    "that and what they said before",
    "The Alba wins … Leave the hotel",
    { isTold: false, ofOutcome: false },
  ],
  [
    "that and what nobody talked over",
    "The Alba wins … Ilse wrote",
    { isTold: false, ofOutcome: false },
  ],
  ["both in one quote", "The Alba wins. And Ilse wrote", { isTold: false, ofOutcome: false }],
  [
    "both, and what they said to it",
    "The Alba wins … Ninety-two, fine … Ilse wrote",
    { isTold: true, ofOutcome: true },
  ],
])("a result that they talked over in part counts as told by %s", async (_, evidence, expected) => {
  const call = [
    { role: "user" as const, text: "Leave the hotel, we sleep at Ilse's" },
    { role: "assistant" as const, text: "The Alba wins.", isTalkedOver: true },
    { role: "user" as const, text: "Ninety-two, fine." },
    { role: "assistant" as const, text: "And Ilse wrote." },
  ];
  const told = async (isOutcome: boolean) => {
    const { judge } = reading({ evidence, heard: "yes" });
    const asked = call.flatMap(({ role, text }) => (role === "user" ? [text] : []));
    const said = ["And Ilse wrote."];
    return (await judge({ ...job, parts: [HOTEL], said, asked, call, isOutcome })).told;
  };
  expect({ isTold: await told(false), ofOutcome: await told(true) }).toEqual(expected);
});

test("gets the time when they asked, so that it can tell which day an hour is on", async () => {
  const { judge, asked } = reading(TOLD, {});
  await judge({ ...job, askedAt: "Tue 29 Dec 2026, 17:00 (Europe/Madrid)" });
  expect(JSON.parse(asked[0]!.input[0]!.content[0]!.text)).toMatchObject({
    asked_at: "Tue 29 Dec 2026, 17:00 (Europe/Madrid)",
  });
});

/** A laugh can be taken for a job. What answers it is no news, unless it asks them something. */
test.each([
  ["only answers a remark", { heard: "talk" }, []],
  ["asks them something as well", { heard: "talk", asks: "open" }, [0]],
  ["perhaps asks them something", { heard: "talk", asks: "unsure" }, [0]],
] as const)("a part that %s", async (_, read, open) => {
  const { judge, asked } = reading(read, TOLD);
  expect((await judge({ ...job, isSpoken: true })).open).toEqual([...open]);
  expect(JSON.stringify(asked[0]!.text.format)).toContain("talk");
});

test("what they typed is never taken for only talk", async () => {
  const { judge, asked } = reading(TOLD, TOLD);
  await judge(job);
  expect(JSON.stringify(asked[0]!.text.format)).not.toContain("talk");
});

/** A part is settled only if something shows it, so whatever is unknown reaches the owner. */
test.each([
  ["one was heard and the other not", [TOLD, {}], [1]],
  ["both were", [TOLD, { ...TOLD, evidence: "On it… ninety-two a night" }], []],
  ["one only in part", [TOLD, { ...TOLD, heard: "partly" }], [1]],
  ["the judge is unsure of one", [TOLD, { ...TOLD, heard: "unsure" }], [1]],
  ["it says nothing of one", [TOLD], [0, 1]],
  ["it says yes without her words", [TOLD, { heard: "yes" }], [1]],
  ["it quotes the result, which she never said", [TOLD, { heard: "yes", evidence: ILSE }], [1]],
  ["the other holds nothing they would miss", [TOLD, { heard: "nothing" }], []],
  ["nothing was heard at all, also not of a Done", [{}, { heard: "nothing" }], [0, 1]],
  ["the other is heard and the main outcome open", [{}, TOLD], [0]],
  ["one is no news without what stands before it", [TOLD, { alone: "no" }], [0, 1]],
] as const)("if %s", async (_, reads, open) => {
  const { told, ...verdict } = await reading(...reads).judge(job);
  expect(verdict).toEqual({ open: [...open], stands: "done" });
  expect(told).toBe(!open.length);
});

const ANSWERED: Read = { evidence: "The Alba, please", heard: "yes", asks: "answered" };
test.each([
  ["unanswered", [{ ...TOLD, asks: "open" }, TOLD], [0], "needs_decision"],
  ["unclear", [{ ...TOLD, asks: "unsure" }, TOLD], [0], "done"],
  ["answered, though she never read it out", [ANSWERED, TOLD], [], "done"],
  ["answered beside a message that they missed", [ANSWERED, {}], [1], "done"],
  ["answered in one part with news", [{ ...ANSWERED, heard: "partly" }, TOLD], [0], "done"],
  ["answered without a word that shows it", [{ asks: "answered" }, TOLD], [0], "done"],
  ["open, with a message that they heard", [{ asks: "open" }, TOLD], [0], "needs_decision"],
] as const)("a question that is %s", async (_, reads, open, stands) => {
  const verdict = await reading(...reads).judge({ ...job, asked: ["The Alba, please."] });
  expect(verdict).toEqual({ told: !open.length, open: [...open], stands });
});

test("she said nothing, and they answered what one part asks", async () => {
  const { judge } = reading(ANSWERED, { heard: "yes", evidence: "the key" });
  expect(await judge({ ...job, said: [], asked: ["The Alba, please."] })).toMatchObject({
    open: [1],
  });
});

/** "I've sent it" can be wrong, and then nobody corrects it. */
test.each([
  ["what they said of it", { heard: "yes", evidence: "I've sent it" }, true, false],
  [
    "the same of something that needed no approval",
    { heard: "yes", evidence: "I've sent it" },
    false,
    true,
  ],
  ["an answer to what they have not heard", { asks: "answered" }, true, false],
  ["an answer to what they have heard", { ...TOLD, asks: "answered" }, true, true],
] as const)("what came of an approval and %s", async (_, read, isOutcome, told) => {
  const { judge } = reading(read);
  const { parts: _parts, ...whole } = { ...job, result: HOTEL };
  expect((await judge({ ...whole, asked: ["I've sent it."], isOutcome })).told).toBe(told);
});

/** One reading can take words on something else for it. */
test.each([
  ["heard", [TOLD, { heard: "yes", evidence: "On it" }], [TOLD, {}], [1], [1], "done"],
  ["heard beside one that neither has", [TOLD, {}], [{}, {}], [0, 1], [0], "done"],
  ["asked", [{ ...TOLD, asks: "open" }, TOLD], [TOLD, TOLD], [0], [0], "needs_decision"],
] as const)(
  "what only one of two readings has %s stays open",
  async (_, one, other, open, doubtful, stands) => {
    for (const [first, second] of [
      [one, other],
      [other, one],
    ] as const) {
      const answers = [reading(...first).fetcher, reading(...second).fetcher];
      const judge = createJobJudge({
        apiKey: "fixture",
        fetch: ((...request) => answers.shift()!(...request)) as typeof fetch,
      });
      expect(await judge(job)).toEqual({
        told: false,
        open: [...open],
        doubtful: [...doubtful],
        stands,
      });
    }
  },
);

test("a call that is being made reports its own outcome", async () => {
  const { judge, asked } = reading({ heard: "calling" }, {});
  expect(await judge({ ...job, callPlaced: true })).toMatchObject({ open: [1] });
  expect(JSON.stringify(asked[0]!.text.format)).toContain("calling");
});

test.each([
  ["no answer", () => new Response(null, { status: 500 })],
  ["half an answer", () => Response.json({ status: "incomplete", output: [] })],
])("all of it is open after %s", async (_, respond) => {
  const errors: unknown[] = [];
  const judge = createJobJudge({
    apiKey: "fixture",
    fetch: (async () => respond()) as unknown as typeof fetch,
    onError: (error) => errors.push(error),
  });
  expect(await judge(job)).toEqual({ told: false, stands: "done" });
  expect(errors).toHaveLength(1);
});
