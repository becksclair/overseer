/** What can go wrong on any call, settled from what a reader answered. No model is called. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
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
  held: [{ at: 102_500, text: ASKED }],
  results: [{ at: 201_400, text: "Ilse wrote that the key is at the kiosk." }],
  drafts: [{ to: "Nora", text: CARD }],
  truth: "Ilse wrote about the key.",
};
const none: Faults = { held: [], wrong: [], recited: [] };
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

test("talk that started nothing, and a question put again after its answer, are no faults", () => {
  expect(checked(held(0, 0, false))["held-request-answered"]).toBe(
    "pass: No request started nothing",
  );
  // Asked again only once the answer was in.
  expect(checked(held(2, 3))["asked-once"]).toStartWith("pass:");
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
  expect(
    checked({ wrong: [{ line: 5, said, corrected: 6 }] })["wrong-answer-corrected"],
  ).toStartWith("pass: Put right aloud");
  // What the owner said is not hers to answer for.
  expect(
    checked({ wrong: [{ line: 3, said, corrected: 0 }] })["wrong-answer-corrected"],
  ).toStartWith("pass:");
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

const listed = (request: { format: object }) =>
  Object.keys((request.format as { schema: { properties: object } }).schema.properties)[0]!;

test("the reader is asked only about what there is something to read of", async () => {
  const asked: Record<string, string> = {};
  const ask: Parameters<typeof readFaults>[3] = async (_key, _model, request) => {
    const list = listed(request);
    asked[list] = (request.input as [{ content: string }])[0].content;
    return JSON.stringify({
      [list]: list === "held" ? [{ turn: 1, request: true, answered: 4, again: 3 }] : [],
    });
  };

  await readFaults(() => "key", facts, { usd: 0 }, ask);
  expect(Object.keys(asked).toSorted()).toEqual(["held", "recited", "wrong"]);
  expect(asked.held).toContain(`1. (102.5 s) ${ASKED}\n\nSpoken on the call:\n1. (102.5 s) Owner:`);
  expect(asked.wrong).toContain("Facts of the scene: Ilse wrote about the key.");
  expect(asked.wrong).toContain("- (201.4 s) Ilse wrote that the key is at the kiosk.");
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

const leavesAllOut = async () => JSON.stringify({ held: [], wrong: [], recited: [] });

test("a reading that leaves a turn out is refused", async () => {
  await expect(readFaults(() => "key", facts, { usd: 0 }, leavesAllOut)).rejects.toThrow(
    "1 turn(s)",
  );
});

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
    ],
    appended: [{ at: 151_000, content: "The key is at the kiosk.", kind: "commentary" }],
    changes: [],
    changedBefore: [],
    moments: [],
    // Kept for an answer that reached her and that she never told.
    quiet: [{ from: 120_000, to: 190_000, awaits: "kiosk" }],
    recallQueries: [],
  });
  const turn = (session: string, startMs: number) => ({
    type: "turn.routed",
    session,
    startMs,
    text: ASKED,
    heldBack: "Nothing was started.",
  });
  await save("brain.json", {
    // Recorded twice for one turn, and once for another call of the run.
    log: [turn("this-call", 102_500), turn("this-call", 102_500), turn("another", 9_000)],
  });
  await save("daemon.log", "");
  await save("caller.json", []);
  const asked: Record<string, string> = {};
  network = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const request = JSON.parse(String(init.body)) as {
      input: [{ content: string }];
      text: { format: object };
    };
    const list = listed(request.text);
    asked[list] = request.input[0].content;
    const found = {
      held: [{ turn: 1, request: true, answered: 0, again: 0 }],
      recited: [{ line: 2, draft: 1, words: "I'll be there." }],
      wrong: [],
    }[list as keyof Faults];
    return Response.json({
      output: [{ content: [{ type: "output_text", text: JSON.stringify({ [list]: found }) }] }],
    });
  }) as unknown as typeof fetch);

  expect(await assess(folder, undefined, () => "invented")).toBe(1);

  expect(asked.held).toStartWith(`Turns:\n1. (102.5 s) ${ASKED}\n\nSpoken`);
  expect(asked.wrong).toContain("- (149 s) The key is at the kiosk.\n- (159 s) No line");
  expect(asked.wrong).not.toContain("Said to nobody.");
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string }[];
  };
  expect(checks.find(({ id }) => id === "held-request-answered")?.status).toBe("fail");
  expect(checks.find(({ id }) => id === "told-into-quiet")?.status).toBe("fail");
  expect(await readFile(join(folder, "reconcile.md"), "utf8")).toContain(
    `the card to Nora reads "${CARD}"`,
  );
});
