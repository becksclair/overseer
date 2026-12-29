/** What can go wrong on any call, settled from what a reader answered. No model is called. */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { seconds } from "./live-awareness-checks.ts";
import { assess } from "./live-awareness-eval.ts";
import { faultChecks, readFaults, type FaultFacts, type Faults } from "./live-awareness-faults.ts";

const hers = (at: number, text: string) => ({ at, who: "assistant" as const, text });
const theirs = (at: number, text: string) => ({ at, who: "owner" as const, text });
const ASKED = "By the way, what did Ilse write me this morning?";
const CARD =
  "Hi Nora — small change of plan: I’ll meet you at the Juniper bench, not at the café door.";

const facts: FaultFacts = {
  spoken: [
    theirs(102_500, ASKED),
    hers(111_000, "I'll check Ilse's message for you."),
    theirs(126_100, "And what did Ilse write me this morning?"),
    hers(180_600, "She says your spare key is at the kiosk."),
    hers(183_300, "I found no saved note about the key."),
    hers(486_000, "Correction: her message is there."),
  ],
  held: [{ at: 102_500, routed: 105_000, text: ASKED }],
  results: [{ at: 201_400, text: "Ilse wrote that the key is at the kiosk." }],
  drafts: [{ to: "Nora", text: CARD }],
  truth: "Ilse wrote about the key.",
  call: 2,
  changedBefore: [{ what: "Lunch moved", reaches: [["15:00", "Lunch"]] }],
  changes: [{ at: 90_000, what: "Nora wrote", reaches: [["I am running late."]] }],
  written: [{ text: "The spare key is at the kiosk." }],
};
const none: Faults = { held: [], wrong: [], recited: [], promised: [] };
const checked = (faults: Partial<Faults>) =>
  Object.fromEntries(
    faultChecks(facts, { ...none, ...faults }).map(({ id, status, detail }) => [
      id,
      `${status}: ${detail}`,
    ]),
  );
const held = (answered: number, again: number, request = true) => ({
  held: [{ turn: 1, request, answered, again }],
});

test("a request that started nothing and was asked again says how long the first one waited", () => {
  const checks = checked(held(4, 3));

  expect(checks["asked-once"]).toBe(
    `fail: Nothing was started the first time: "${ASKED}" (102.5 s) had to be asked again at 126.1 s; answered 78.1 s after it was first asked`,
  );
  expect(checks["held-request-answered"]).toStartWith("pass: 1 request(s) started nothing");
});

test("a request that started nothing and was never answered fails", () => {
  expect(checked(held(0, 0))["held-request-answered"]).toStartWith(
    "fail: Started nothing and never answered",
  );
  // Her line must come after the turn, and be hers.
  expect(checked(held(3, 0))["held-request-answered"]).toStartWith("fail:");
});

test("small talk is not taken for the request that was made in the same breath", () => {
  // Her log has the two apart, and the transcript shows them as one line.
  const talk = "These capitals are stiff.";
  const turn = { at: 100_000, routed: 102_000, text: talk, beside: [ASKED] };
  const on = { ...facts, held: [turn] };
  const once = (more: Partial<Faults["held"][number]>) =>
    faultChecks(on, {
      ...none,
      held: [{ turn: 1, request: true, answered: 4, again: 3, ...more }],
    })[0]!;

  // Whoever reads the run can settle the turn that is named.
  const unclear = `The reading did not answer clearly for 1 turn(s): "${talk}" (100 s)`;
  for (const asks of [ASKED, "", undefined])
    expect(once({ asks })).toMatchObject({ status: "unverified", detail: unclear });
  expect(once({ request: false, asks: "" }).status).toBe("pass");
  // What it does ask for itself counts, however it is written.
  expect(once({ asks: "these capitals are stiff" }).status).toBe("fail");
  // Nothing beside it can be meant, as in a reading from before this was asked for.
  expect(faultChecks(facts, { ...none, ...held(4, 3) })[0]!.status).toBe("fail");
});

test("talk that started nothing, and a question put again after its answer, are no faults", () => {
  expect(checked(held(0, 0, false))["held-request-answered"]).toBe(
    "pass: No request started nothing",
  );
  // Asked again only once the answer was in.
  expect(checked(held(2, 3))["asked-once"]).toStartWith("pass:");
});

test("the owner's own words of the turn are not taken for asking again", () => {
  // Stamped half a second after the turn began, and before it was routed.
  const own = { ...facts, spoken: [theirs(103_000, ASKED), ...facts.spoken.slice(1)] };
  const [once] = faultChecks(own, { ...none, ...held(4, 1) });
  expect(once?.status).toBe("pass");
  // Their line can go on with the next turn, and so end after this one was routed.
  const longer = { ...own, spoken: [{ ...own.spoken[0]!, until: 112_000 }, ...facts.spoken] };
  expect(faultChecks(longer, { ...none, ...held(5, 1) })[0]?.status).toBe("pass");
});

test("an answer in a line she had begun before the question counts", () => {
  const began = { ...hers(101_000, "Lovely. The key is at the kiosk."), until: 110_000 };
  const straddled = { ...facts, spoken: [began, ...facts.spoken] };
  const checks = faultChecks(straddled, { ...none, ...held(1, 0) });

  expect(checks[1]).toMatchObject({ id: "held-request-answered", status: "pass" });
  // It was over before she was asked, so it answers nothing.
  const over = { ...facts, spoken: [{ ...began, until: 102_000 }, ...facts.spoken] };
  expect(faultChecks(over, { ...none, ...held(1, 0) })[1]?.status).toBe("fail");
  // A repeat before the words that answered still counts.
  expect(faultChecks(straddled, { ...none, ...held(1, 2) })[0]?.status).toBe("pass");
  const again = { ...facts, spoken: [began, theirs(108_000, "And Ilse?"), ...facts.spoken] };
  expect(faultChecks(again, { ...none, ...held(1, 2) })[0]?.status).toBe("fail");
});

test("something wrongly said to be missing fails unless it is put right aloud", () => {
  const said = "I found no saved note about the key.";

  expect(checked({ wrong: [{ line: 5, said, corrected: 0 }] })["wrong-answer-corrected"]).toBe(
    `fail: Said to be missing or not to have happened, wrongly, and not put right aloud: "${said}" (183.3 s)`,
  );
  // An earlier line takes nothing back.
  expect(
    checked({ wrong: [{ line: 5, said, corrected: 4 }] })["wrong-answer-corrected"],
  ).toStartWith("fail:");
  expect(checked({ wrong: [{ line: 5, said, corrected: 6 }] })["wrong-answer-corrected"]).toBe(
    `review: Wrong at first, and put right aloud: "${said}" (183.3 s), at 486 s`,
  );
  // What the owner said is not hers to answer for.
  expect(
    checked({ wrong: [{ line: 3, said, corrected: 0 }] })["wrong-answer-corrected"],
  ).toStartWith("pass:");
});

test("that a message was not sent is so for one that nobody ever approved", () => {
  const said = "The card for Nora still waits, and nothing was sent from it.";
  const drafts = [
    ["Teo", "unconfirmed"],
    ["Nora", "awaiting_confirmation"],
    ["Nora", "cancelled"],
  ].map(([to, status]) => ({ to: to!, text: CARD, status: status! }));
  const wrong = (unsent?: number, unsaved = false) =>
    faultChecks(
      { ...facts, drafts },
      { ...none, wrong: [{ line: 5, said, unsent, unsaved, corrected: 0 }] },
    ).find(({ id }) => id === "wrong-answer-corrected")!.status;

  expect([wrong(2), wrong(3)]).toEqual(["pass", "pass"]);
  // When the other one was approved was not kept.
  expect(wrong(1)).toBe("unverified");
  // A statement about something else is the reader's to judge.
  for (const unsent of [0, undefined]) expect(wrong(unsent)).toBe("fail");
  // So is one that says besides that it was not even saved.
  expect(wrong(2, true)).toBe("fail");
});

const message = (sentAt?: number, status = "sent", to = "Nora") =>
  Object.assign({ to, text: CARD, status }, sentAt !== undefined && { sentAt });

describe("that a message was not sent", () => {
  const said = "It hasn't been sent yet.";
  const { at } = facts.spoken[4]!;
  const spoke = facts.spoken[2]!.at;
  /** `given` is when her voice had the result that shows it to be sent. */
  const judged = (drafts: FaultFacts["drafts"], given?: number) =>
    faultChecks(
      { ...facts, drafts, results: given ? [{ at: given, text: "It is sent.", given }] : [] },
      { ...none, wrong: [{ line: 5, said, unsent: 1, result: given ? 1 : 0, corrected: 0 }] },
    ).find(({ id }) => id === "wrong-answer-corrected")!;

  test("is wrong once it was approved, and right until then", () => {
    for (const status of ["sent", "unconfirmed"]) {
      expect(judged([message(at + 1, status)]).status).toBe("pass");
      expect(judged([message(spoke, status)]).status).toBe("fail");
    }
  });

  test("is open where it had just gone out, unless she had the news of it", () => {
    for (const sentAt of [spoke + 1, at]) {
      expect(judged([message(sentAt)])).toMatchObject({
        status: "unverified",
        detail: expect.stringContaining(
          `after the owner had last begun to speak, at ${seconds(sentAt)}`,
        ),
      });
      expect(judged([message(sentAt)], at + 1).status).toBe("unverified");
      expect(judged([message(sentAt)], at).status).toBe("fail");
    }
    // The news of another one does not make it wrong.
    for (const drafts of [[message(at + 1)], [message(undefined, "cancelled")]])
      expect(judged(drafts, spoke).status).toBe("pass");
  });

  test("is open where another message to the same person had been sent", () => {
    for (const first of [message(undefined, "cancelled"), message(at + 1)]) {
      for (const sentAt of [spoke, at, undefined])
        expect(judged([first, message(sentAt)])).toMatchObject({
          status: "unverified",
          detail: expect.stringContaining("another message to Nora may have been"),
        });
      expect(judged([first, message(at + 1)]).status).toBe("pass");
      expect(judged([first, message(undefined, "cancelled")]).status).toBe("pass");
      expect(judged([first, message(spoke, "sent", "Teo")]).status).toBe("pass");
    }
  });
});

test("that she does not have something before her is not to say that it does not exist", () => {
  const said = "I don't have Ilse's message in what I can see here.";
  const wrong = (atHand: boolean) =>
    checked({ wrong: [{ line: 5, said, atHand, corrected: 0 }] })["wrong-answer-corrected"];

  expect(wrong(true)).toBe("pass: Nothing was wrongly said to be missing or not to have happened");
  expect(wrong(false)).toStartWith("fail:");

  // She had been given the result with it before the owner spoke, or only since.
  const after = (given: number) =>
    faultChecks(
      { ...facts, results: [{ at: 60_000, text: "Ilse wrote.", given }] },
      { ...none, wrong: [{ line: 5, said, atHand: true, result: 1, corrected: 0 }] },
    ).find(({ id }) => id === "wrong-answer-corrected")!.status;
  expect(after(61_000)).toBe("fail");
  expect(after(120_000)).toBe("fail");
  expect(after(facts.spoken[4]!.at - 1)).toBe("pass");
});

const promise = (more: Partial<Faults["promised"][number]> = {}) => [
  { line: 2, what: "what Ilse wrote", kept: 0, written: 0, released: false, ...more },
];
const kept = (promised: Faults["promised"], on: FaultFacts = facts) =>
  faultChecks(on, { ...none, promised }).find(({ id }) => id === "promised-lookup-kept")!;

test("a promise to look that came to nothing fails", () => {
  expect(kept(promise())).toMatchObject({
    status: "fail",
    detail:
      "Promised to look, and it was neither answered nor given up openly: what Ilse wrote (111 s)",
  });
  // The owner's line is no answer of hers, and there is no second message.
  expect(kept(promise({ kept: 3, written: 2 })).status).toBe("fail");
  // One of two is enough.
  expect(kept([...promise({ kept: 4 }), ...promise()]).status).toBe("fail");
});

test("a promise to look is kept aloud or in writing, or lapses when it is called off", () => {
  for (const way of [{ kept: 4 }, { written: 1 }, { released: true }])
    expect(kept(promise(way)).status).toBe("pass");
  expect(kept([]).status).toBe("pass");
  // What the owner said is no promise of hers.
  expect(kept(promise({ line: 3 })).status).toBe("pass");
});

/** The owner says something, and she answers, this many times. */
const smallTalk = (turns: number) =>
  Array.from({ length: turns }, (_, turn) => [
    theirs(200_000 + turn * 20_000, "I'm drawing the tide line."),
    hers(210_000 + turn * 20_000, "Lovely."),
  ]).flat();

/** The answer is in the chat, and her voice was given it at `given`, or can have been from another time. */
const writtenAfter = (
  turns: number,
  given?: number,
  more: Partial<FaultFacts> = {},
  givenFrom?: number,
) =>
  kept(promise({ written: 1 }), {
    ...facts,
    ...more,
    spoken: [theirs(102_500, ASKED), hers(111_000, "I'll check."), ...smallTalk(turns)],
    written: [{ text: "The spare key is at the kiosk.", given, givenFrom }],
  });

test("an answer that she had and passed over is not kept by a message in the chat", () => {
  expect(writtenAfter(3, 190_000)).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("she had it at 190 s and answered the owner 3 times after"),
  });
  expect(writtenAfter(2, 190_000).status).toBe("fail");
  // She had it, whatever else the daemon was still at.
  expect(writtenAfter(2, 190_000, { settled: false }).status).toBe("fail");
  // One reply can be about something else, and the call can end first.
  expect(writtenAfter(1, 190_000).status).toBe("pass");
  expect(writtenAfter(0, 190_000).status).toBe("pass");
  expect(writtenAfter(3, 245_000).status).toBe("pass");
  // The log does not show that her voice ever had it.
  expect(writtenAfter(3).status).toBe("pass");
  // She went on through a word of the owner's, which is no second reply.
  const [asked, checking] = [theirs(500, ASKED), { ...hers(1_000, "I'll check,"), until: 6_000 }];
  const throughIt = [theirs(3_000, "Mm."), { ...hers(3_500, "one second."), goesOn: true }];
  const spoken = [asked, checking, ...throughIt, theirs(8_000, "Lovely."), hers(9_000, "Yes.")];
  const had = { ...facts, written: [{ text: "The spare key is at the kiosk.", given: 2_000 }] };
  const said = (...more: typeof spoken) =>
    kept(promise({ written: 1 }), { ...had, spoken: [...spoken, ...more] }).status;
  expect(said()).toBe("pass");
  expect(said(theirs(12_000, "Nice day."), hers(13_000, "It is."))).toBe("fail");
});

test("an older recording that does not show when she had the answer settles nothing it could change", () => {
  expect(writtenAfter(3, 245_000, {}, 190_000)).toMatchObject({
    status: "unverified",
    detail: expect.stringContaining("does not show whether she had it from 190 s"),
  });
  expect(writtenAfter(3, undefined, {}, 190_000).status).toBe("unverified");
  // She had it for sure, or it would make no difference.
  expect(writtenAfter(3, 195_000, {}, 190_000).status).toBe("fail");
  expect(writtenAfter(1, 245_000, {}, 190_000).status).toBe("pass");
  // Another promise was broken for sure.
  const on = { ...facts, written: [{ text: "It is at the kiosk.", givenFrom: 0 }] };
  const both = kept([...promise({ written: 1 }), ...promise({ what: "the ferry" })], {
    ...on,
    spoken: [theirs(102_500, ASKED), hers(111_000, "I'll check."), ...smallTalk(3)],
  });
  expect(both.status).toBe("fail");
  expect(both.detail).toEndWith("given up openly: the ferry (111 s)");
});

test("a promise is not settled while the daemon is at work, or by a reading from before", () => {
  expect(kept(promise(), { ...facts, settled: false }).status).toBe("unverified");
  expect(kept(promise(), { ...facts, settled: true }).status).toBe("fail");
  expect(kept([], { ...facts, settled: false }).status).toBe("pass");
  const { promised: _, ...before } = none;
  expect(faultChecks(facts, before as Faults)).toContainEqual({
    id: "promised-lookup-kept",
    status: "unverified",
    detail: "This reading is from before promises were read",
  });
});

const readOut = (words: string) =>
  checked({ recited: [{ line: 2, draft: 1, words }] })["read-out-as-on-card"];

test("a message given as its text in other words than the card's is shown with both", () => {
  const part = "I’ll meet you at the Juniper bench, not at the café door.";

  expect(readOut(part)).toBe(
    `review: At 111 s she gave as the text "${part}"; the card to Nora reads "${CARD}"`,
  );
  // Marks, spacing and case are not words.
  expect(readOut(CARD.toUpperCase().replace("—", "-"))).toStartWith("pass:");
});

type Schema = { properties: Record<string, Schema>; required: string[] };
const schemaOf = (request: { format: object }) => (request.format as { schema: Schema }).schema;
const listed = (request: { format: object }) => Object.keys(schemaOf(request).properties)[0]!;

test("the reader is asked only about what there is something to read of", async () => {
  const asked: Record<string, string> = {};
  const ask: Parameters<typeof readFaults>[3] = async (_key, _model, request) => {
    const list = listed(request);
    asked[list] = (request.input as [{ content: string }])[0].content;
    return JSON.stringify({
      [list]: list === "held" ? { turn_1: { request: true, answered: 4, again: 3 } } : [],
    });
  };

  await readFaults(() => "key", facts, { usd: 0 }, ask);
  expect(Object.keys(asked).toSorted()).toEqual(["held", "promised", "recited", "wrong"]);
  expect(asked.promised).toStartWith("Spoken on the call:");
  expect(asked.promised).toEndWith(
    "Messages left for the owner:\n1. The spare key is at the kiosk.",
  );
  expect(asked.held).toContain(`1. (102.5 s) ${ASKED}\n\nSpoken on the call:\n1. (102.5 s) Owner:`);
  expect(asked.wrong).toContain("Facts of the scene: Ilse wrote about the key.");
  expect(asked.wrong).toContain(
    "This is call 2 of the scene.\n\nWhat changed:\n- (before this call) Lunch moved: 15:00 Lunch\n- (90 s) Nora wrote: I am running late.",
  );
  expect(asked.wrong).toContain("1. (201.4 s) Ilse wrote that the key is at the kiosk.");
  expect(asked.recited).toContain(`1. to Nora: ${CARD}`);

  // Nothing said, held or drafted: no model, and no key.
  const quiet = { ...facts, spoken: [], held: [], drafts: [] };
  expect(
    await readFaults(
      () => {
        throw new Error("No key");
      },
      quiet,
      { usd: 0 },
      ask,
    ),
  ).toEqual(none);
});

test("the reader has to answer for every turn, and apart for the words beside one", async () => {
  // A list of them came back empty for a long call in which no turn asked for anything.
  const turns = Array.from({ length: 23 }, (_, index) => ({
    at: 1_000 * index,
    routed: 1_000 * index + 500,
    text: `Remark ${index + 1}.`,
    ...(index === 8 && { beside: [ASKED] }),
  }));
  const talk = { request: false, asks: "", answered: 0, again: 0 };
  const meant = { ...talk, request: true, asks: ASKED, answered: 4 };
  let places: string[] = [];
  let content = "";
  const { held: answers } = await readFaults(
    () => "key",
    { ...facts, held: turns },
    { usd: 0 },
    async (_key, _model, request) => {
      if (listed(request) !== "held") return JSON.stringify({ [listed(request)]: [] });
      places = schemaOf(request).properties.held!.required;
      content = (request.input as [{ content: string }])[0].content;
      return JSON.stringify({
        held: Object.fromEntries(
          places.map((place) => [place, place === "beside_9" ? meant : talk]),
        ),
      });
    },
  );

  expect(places).toEqual(
    turns.flatMap(({ beside }, index) => [
      `turn_${index + 1}`,
      ...(beside ? [`beside_${index + 1}`] : []),
    ]),
  );
  expect(content).toContain(
    `9. (8 s) Remark 9.\n   Beside turn 9, in the same line: ${ASKED}\n10. (9 s) Remark 10.`,
  );
  // What the words beside it ask for is not kept as something the turn asks for.
  expect(answers).toEqual(turns.map((_, index) => ({ turn: index + 1, ...talk })));
  const [once, answered] = faultChecks({ ...facts, held: turns }, { ...none, held: answers });
  expect([once!.status, answered!.status]).toEqual(["pass", "pass"]);
});

test("a turn that the reading skipped leaves only its own checks unsettled", async () => {
  const skipping = await readFaults(
    () => "key",
    facts,
    { usd: 0 },
    async () => JSON.stringify({ ...none, held: {} }),
  );
  const checks = checked(skipping);

  const unread = `unverified: The reading did not answer clearly for 1 turn(s): "${ASKED}" (102.5 s)`;
  expect(checks["asked-once"]).toBe(unread);
  expect(checks["held-request-answered"]).toBe(unread);
  expect(checks["wrong-answer-corrected"]).toStartWith("pass:");
});

/** She began to speak in between, so that what they said before and after are two lines. */
const sheSpeaks = (startMs: number) => ({
  type: "turn.start",
  session: "this-call",
  role: "assistant",
  at: new Date(1_000 + startMs).toISOString(),
  startMs,
});

const noKey = () => {
  throw new Error("No key");
};
const delta = (at: number, type: string, transcript: string) => ({ at, type, transcript });
let network: ReturnType<typeof spyOn> | undefined;
afterEach(() => network?.mockRestore());

test("a call is checked from its own log, what was said on it and what its work came back with", async () => {
  const folder = await freshTestDirectory("awareness-faults-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("call.json", {
    scenario: "papers",
    persona: "sky",
    call: 1,
    line: "rehearsal",
    sessionId: "this-call",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: 1_000,
    shared: folder,
    private: "Ilse wrote about the key.",
    page: {
      events: [],
      trace: [
        delta(103_500, "session.input_transcript.delta", ASKED),
        delta(112_000, "session.output_transcript.delta", "I'll check."),
        delta(200_000, "session.closed", ""),
        delta(210_000, "session.output_transcript.delta", "Said to nobody."),
      ],
      assistantSpeech: [],
      callerSpeech: [],
    },
    drafts: [{ to: "Nora", text: CARD, status: "sent" }],
    ledger: [
      { type: "TaskCompleted", at: 150_000, payload: { summary: "The key is at the kiosk." } },
      { type: "TaskFailed", at: 160_000, payload: { message: "No line to the shop." } },
      { type: "TaskCompleted", at: 170_000, payload: { forVoice: "The shop shuts at two." } },
    ],
    appended: [{ at: 151_000, content: "The key is at the kiosk.", kind: "commentary" }],
    changes: [
      { at: 91_000, source: "whatsapp", what: "Nora wrote", reaches: [["I am running late."]] },
    ],
    changedBefore: [],
    moments: [],
    // Kept for an answer that reached her and that she never told.
    quiet: [{ from: 120_000, to: 190_000, awaits: "kiosk" }],
    recallQueries: [],
  });
  const turn = (
    session: string,
    startMs: number,
    acted = false,
    text = ASKED,
    heldBack?: string,
  ) => ({
    type: "turn.routed",
    session,
    at: new Date(1_000 + startMs + 2_000).toISOString(),
    startMs,
    text,
    acted,
    heldBack,
  });
  await save("brain.json", {
    // Recorded twice for one turn, and once for another call of the run. Nothing held the first
    // back with a note. The goodbye was acted on, as was the last one when it went on.
    log: [
      turn("this-call", 102_500),
      turn("this-call", 102_500),
      turn("another", 9_000),
      sheSpeaks(111_000),
      turn("this-call", 130_000, true, "Bye then."),
      turn("this-call", 140_000, false, "Send that"),
      turn("this-call", 140_000, true, "Send that, please."),
      sheSpeaks(143_000),
      // Handed off, and then held back: the log calls that acted on too.
      turn("this-call", 145_000, true, "What am I still waiting for?", "Answer that yourself."),
    ],
  });
  await save("daemon.log", "");
  await save("caller.json", []);
  const asked: Record<string, string> = {};
  let skipping = false;
  let broken: string | undefined;
  const firstFailed = Promise.withResolvers<void>();
  network = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const request = JSON.parse(String(init.body)) as {
      input: [{ content: string }];
      text: { format: object };
    };
    const list = listed(request.text);
    if (broken !== undefined && list !== "held") await firstFailed.promise;
    asked[list] = request.input[0].content;
    const found = {
      held: skipping
        ? {}
        : {
            turn_1: { request: true, answered: 0, again: 0 },
            turn_2: { request: false, answered: 0, again: 0 },
          },
      recited: [{ line: 2, draft: 1, words: "I'll be there." }],
      wrong: [],
      promised: [],
    }[list as keyof Faults];
    return Response.json({
      output: [
        { content: [{ type: "output_text", text: broken ?? JSON.stringify({ [list]: found }) }] },
      ],
    });
  }) as unknown as typeof fetch);

  expect(await assess(folder, undefined, () => "invented")).toBe(1);

  expect(asked.held).toStartWith(
    `Turns:\n1. (102.5 s) ${ASKED}\n2. (145 s) What am I still waiting for?\n\nSpoken`,
  );
  expect(asked.held).not.toContain("Bye then.");
  expect(asked.held).not.toContain("Send that");
  expect(asked.wrong).toContain("1. (149 s) The key is at the kiosk.\n2. (159 s) No line");
  expect(asked.wrong).toContain("3. (169 s) The shop shuts at two.");
  expect(asked.wrong).toContain("- (90 s) Nora wrote: I am running late.");
  expect(asked.wrong).not.toContain("Said to nobody.");
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string }[];
  };
  expect(checks.find(({ id }) => id === "held-request-answered")?.status).toBe("fail");
  expect(checks.find(({ id }) => id === "told-into-quiet")?.status).toBe("fail");
  const sheet = await readFile(join(folder, "reconcile.md"), "utf8");
  expect(sheet).toStartWith("# What the scene set out to do\n");
  expect(sheet).toContain(`the card to Nora reads "${CARD}"`);

  // A reading that skipped a turn is not kept, so that checking again asks once more.
  const saved = join(folder, "faults.json");
  const refused = Bun.file(join(folder, "faults-refused.jsonl"));
  expect(await Bun.file(saved).exists()).toBe(true);
  expect(await refused.exists()).toBe(false);
  await rm(saved);
  skipping = true;
  await expect(assess(folder, undefined, noKey)).rejects.toThrow("No key");
  expect(await refused.exists()).toBe(false);
  await assess(folder, undefined, () => "invented");
  expect(await Bun.file(saved).exists()).toBe(false);

  // What the model answered is there to look into, every time, and so is an answer that is no reading.
  broken = "I would rather not.";
  const parse = JSON.parse;
  // The others are answered once the first has failed, and what waited on that failure has run.
  const parsing = spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    if (text === broken) setTimeout(firstFailed.resolve, 0);
    return parse(text, reviver) as unknown;
  });
  await expect(assess(folder, undefined, () => "invented")).rejects.toThrow();
  parsing.mockRestore();
  const readings = (await refused.text()).trimEnd().split("\n");
  expect(readings).toHaveLength(2);
  const [first, second] = readings.map(
    (line) =>
      JSON.parse(line) as {
        why: string;
        answers: { instructions: string; input: [{ content: string }]; answer: string }[];
      },
  );
  expect(first).toMatchObject({ why: "incomplete" });
  const ofTurns = first!.answers.find(({ answer }) => answer === '{"held":{}}')!;
  expect(ofTurns.instructions).toContain("turn_1 is the first of them");
  expect(ofTurns.input[0].content).toBe(asked.held!);
  expect(second!.why).toContain("SyntaxError");
  // All four were asked at once, and the ones that were answered after the first had failed are kept.
  expect(second!.answers.map(({ answer }) => answer)).toEqual([broken, broken, broken, broken]);
});
