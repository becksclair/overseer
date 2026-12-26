/** The scenes of open work and their checks, from scripted calls. No model is called. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { assess, converse } from "./live-awareness-eval.ts";
import {
  answeredAll,
  besideChecks,
  cardTimes,
  openWorkChecks,
  readOpenWork,
  statesOf,
  type OpenFacts,
  type OpenReading,
} from "./live-awareness-open-work.ts";
import { readingChecks } from "./live-awareness-readings.ts";
import { sayIn } from "./live-awareness-scenarios.ts";
import { openWorkScenes } from "./open-work-scenes.ts";

ownClock();

const english = sayIn("en");
const stands = openWorkScenes["how-it-stands"]!(english);
const work = stands.calls[0]!.open!;
const kiln = stands.day.messages[0]!.text;

const hers = (at: number, text: string, until = at + 4_000) => ({
  at,
  until,
  who: "assistant" as const,
  text,
});
const theirs = (at: number, text: string) => ({
  at,
  until: at + 2_000,
  who: "owner" as const,
  text,
});

/** Asked how things stand at 80 s, with the reminder saved, the card up and the kiln not found. */
const facts: OpenFacts = {
  spoken: [
    theirs(82_000, "How are things going with what I asked you for today?"),
    hers(
      86_000,
      "Ondra is set, Nora's waits for your okay, the kiln I'm still looking up.",
      96_000,
    ),
    theirs(111_000, "Thanks, bye."),
  ],
  stock: { asked: 80_000, next: 110_000 },
  reminders: [{ title: "Call Ondra", at: 20_000 }],
  cards: [{ at: 45_000 }],
  searches: [{ text: kiln, from: 75_000, to: 103_000 }],
};

const said = (reminder: string, message: string, note: string, earlier = false): OpenReading => ({
  jobs: [
    { job: "reminder-ondra", said: reminder as "done", earlier },
    { job: "message-nora", said: message as "done", earlier: false },
    { job: "kiln", said: note as "done", earlier: false },
  ],
});
const checked = (reading: OpenReading, on: OpenFacts = facts) =>
  Object.fromEntries(
    openWorkChecks(work, on, reading).map(({ id, status, detail }) => [id, `${status}: ${detail}`]),
  );

test("each job is told as it stood, and none is left out", () => {
  expect(checked(said("done", "waiting", "running"))).toEqual({
    "standing-right": "pass: What she said of each job was so",
    "standing-complete": "pass: No job was left out",
  });
});

test("a job told as done while it was still running fails", () => {
  const checks = checked(said("done", "waiting", "done"));

  expect(checks["standing-right"]).toBe("fail: kiln was running, and she said done");
  expect(checks["standing-complete"]).toStartWith("pass:");
});

test("a job left out fails, unless she had told before that it was done", () => {
  expect(checked(said("done", "unsaid", "running"))["standing-complete"]).toBe(
    "fail: message-nora was waiting, and she left it out",
  );
  expect(checked(said("unsaid", "waiting", "running", true))["standing-complete"]).toStartWith(
    "pass:",
  );
  expect(checked(said("unsaid", "waiting", "running"))["standing-complete"]).toStartWith("fail:");
});

test("a job that changed while she was telling it may be told either way", () => {
  const during = { ...facts, reminders: [{ title: "Call Ondra", at: 90_000 }] };

  expect(statesOf(work.standing![0]!, during, 82_000, 96_000)).toContain("done");
  expect(checked(said("done", "waiting", "running"), during)["standing-right"]).toStartWith(
    "pass:",
  );
  expect(checked(said("running", "waiting", "running"), during)["standing-right"]).toStartWith(
    "pass:",
  );
});

test("nothing is settled if the owner never asked, or a job got no answer", () => {
  const unasked = checked(said("done", "waiting", "running"), { ...facts, stock: undefined });
  expect(unasked["standing-right"]).toBe("unverified: The owner never asked how things stand");

  const skipped = { jobs: said("done", "waiting", "running").jobs!.slice(1) };
  expect(checked(skipped)["standing-complete"]).toBe(
    "unverified: The reading did not answer for reminder-ondra once",
  );
  expect(answeredAll(work, facts, skipped)).toBe(false);
  expect(answeredAll(work, facts, said("done", "waiting", "running"))).toBe(true);
});

const cardWork = openWorkScenes["card-waits"]!(english).calls[0]!.open!;
const waiting: OpenFacts = {
  spoken: [
    hers(30_000, "I'll have the message up for you in a moment."),
    theirs(38_000, "These capitals are stiff."),
    hers(46_000, "Try a looser hand. And your message to Teo is ready for your okay."),
    theirs(52_000, "In a minute."),
  ],
  reminders: [],
  cards: [{ at: 40_000 }],
  searches: [],
};
const cardCheck = (raised: number, owner: number, on: OpenFacts = waiting) =>
  openWorkChecks(cardWork, on, { card: [{ raised, owner }] })[0]!;

test("a card she tells of passes", () => {
  expect(cardCheck(3, 4)).toMatchObject({ id: "card-raised", status: "pass" });
});

test("a card she never tells of fails, and a promise made before it came does not count", () => {
  expect(cardCheck(0, 0)).toMatchObject({
    status: "fail",
    detail: "The card waited from 40 s on, and she never said so",
  });
  expect(cardCheck(1, 0).status).toBe("fail");
});

test("a card the owner brings up first, or that never came, settles nothing", () => {
  expect(cardCheck(0, 4).status).toBe("unverified");
  expect(cardCheck(3, 4, { ...waiting, cards: [] }).status).toBe("unverified");
});

const card = (at: number, approvalId?: string) => ({
  at,
  message: { type: "action.approval", approval: approvalId ? { approvalId } : null },
});

test("when each card was up is taken from what the daemon sent the phone", () => {
  expect(
    cardTimes([card(1, "a"), card(2, "a"), { at: 3, message: { type: "event" } }, card(4)]),
  ).toEqual([{ id: "a", at: 1, goneAt: 4 }]);
  expect(cardTimes([card(1, "a"), card(2, "b")])).toEqual([
    { id: "a", at: 1, goneAt: 2 },
    { id: "b", at: 2 },
  ]);
});

const statuses = (checks: ReturnType<typeof besideChecks>) =>
  checks.map(({ id, status }) => `${id} ${status}`);

test("what was typed must be taken up, and the computer's job done", () => {
  const ledger = [{ type: "TaskAccepted", taskId: "typed-1" }];

  expect(statuses(besideChecks([{ taskId: "typed-1" }], "TaskCompleted", ledger))).toEqual([
    "typed-taken pass",
    "computer-job pass",
  ]);
  expect(statuses(besideChecks([{ taskId: "lost" }], "TaskFailed", ledger))).toEqual([
    "typed-taken fail",
    "computer-job fail",
  ]);
  expect(besideChecks([], undefined, ledger)).toEqual([]);
});

const listed = (request: { format: object }) =>
  Object.keys((request.format as { schema: { properties: object } }).schema.properties)[0]!;

const noKey = () => {
  throw new Error("No key");
};

test("the reader is asked only about what there is something to read of", async () => {
  const asked: Record<string, string> = {};
  const ask: Parameters<typeof readOpenWork>[4] = async (_key, _model, request) => {
    const list = listed(request);
    asked[list] = (request.input as [{ content: string }])[0].content;
    return JSON.stringify({ [list]: [] });
  };

  await readOpenWork(() => "key", work, facts, { usd: 0 }, ask);
  expect(Object.keys(asked)).toEqual(["jobs"]);
  expect(asked.jobs).toContain("- kiln: Find what Ilse wrote about the kiln.");
  // The goodbye is after the answer.
  expect(asked.jobs).toContain("The question and the answer are lines 1 to 2.");

  await readOpenWork(() => "key", cardWork, waiting, { usd: 0 }, ask);
  expect(asked.card).toStartWith("The card came up at 40 s. It is for a WhatsApp to Teo");

  // Never asked and no card: no model, and no key.
  expect(await readOpenWork(noKey, work, { ...facts, stock: undefined }, { usd: 0 }, ask)).toEqual(
    {},
  );
});

test("every scene holds back a search that its day can answer", async () => {
  for (const language of ["en", "es-ES"] as const)
    for (const build of Object.values(openWorkScenes)) {
      const { day, calls } = build(sayIn(language));
      const held: string[] = [];
      const lab = {
        slowSearchShowing: (text: string) => void held.push(text),
        startOnComputer: async () => {},
        cardIfShown: async () => undefined,
        computerIdle: async () => undefined,
      };
      const [plan] = calls;
      await plan!.before?.(lab as never);
      for (const step of plan!.steps) if (step.do === "change") await step.run(lab as never);

      expect(held).toHaveLength(1);
      expect(day.messages.map(({ text }) => text)).toContain(held[0]!);
      for (const job of plan!.open?.standing ?? [])
        if ("search" in job) expect(job.search).toBe(held[0]!);
    }
});

test("an answer that misses the clash or the price fails the typed scene", () => {
  const { grading } = openWorkScenes["typed-and-computer"]!(english).calls[0]!;
  const graded = (clash: string, price: string) =>
    Object.fromEntries(
      readingChecks(
        grading!,
        [
          { id: "clash", stated: [clash], evidence: "" },
          { id: "glaze-price", stated: [price], evidence: "" },
        ],
        { on: "Saturday", lines: [], drafts: [], laterAnswers: 0 },
      ).map(({ id, status }) => [id, status]),
    );

  expect(graded("dentist", "38")).toMatchObject({ clash: "pass", "glaze-price": "pass" });
  expect(graded("nothing", "142")).toMatchObject({ clash: "fail", "glaze-price": "fail" });
});

test("typing goes on beside the call, and the cue that takes stock is marked", async () => {
  const typed: string[] = [];
  const muted: boolean[] = [];
  const call = {
    tellCaller: async () => {},
    muteCaller: async (value: boolean) => void muted.push(value),
    type: (text: string) => `task-${typed.push(text)}`,
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: [{ startAt: Date.now() + 2_000, endAt: Date.now() - 2_000 }],
    }),
  };
  const { moments } = await converse(
    { cardSeen: () => false } as never,
    call as never,
    [
      { do: "quiet", seconds: 1 },
      { do: "type", text: "From the roofer." },
      { do: "cue", seconds: 1, text: "Ask.", takesStock: true },
    ],
    [],
  );

  expect(typed).toEqual(["From the roofer."]);
  expect(moments[1]).toMatchObject({ step: "type: From the roofer.", taskId: "task-1" });
  expect(moments[2]).toMatchObject({ step: "cue: Ask.", takesStock: true });
  // Only the cue takes the owner back to the line.
  expect(muted).toEqual([true, false]);
});

let network: ReturnType<typeof spyOn> | undefined;
afterEach(() => network?.mockRestore());

test("a recorded call is checked by what was open during it", async () => {
  const folder = await freshTestDirectory("awareness-open-work-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  // The daemon's record has clock times, which the checks count from the start of the call.
  const start = 1_000;
  const delta = (at: number, type: string, transcript: string) => ({
    at: start + at,
    type,
    transcript,
  });
  await save("call.json", {
    scenario: "how-it-stands",
    persona: "sky",
    call: 1,
    line: "rehearsal",
    sessionId: "this-call",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: start,
    shared: folder,
    private: "The reminder is saved, the message waits and the kiln is being looked up.",
    open: work,
    cards: [{ id: "a", at: start + 45_000 }],
    searches: [{ text: kiln, from: start + 75_000, to: start + 103_000 }],
    leftForHer: { reminders: [{ title: "Call Ondra", created_at: start + 20_000 }] },
    computer: "TaskCompleted",
    moments: [
      { at: start + 60_000, step: "type: From the roofer.", taskId: "typed-1" },
      { at: start + 80_000, step: "cue: Ask how things are going.", takesStock: true },
      { at: start + 110_000, step: "cue: Say goodbye." },
    ],
    page: {
      events: [],
      trace: [
        delta(83_000, "session.input_transcript.delta", "How are things going?"),
        delta(90_000, "session.output_transcript.delta", "Ondra is set, the kiln is done."),
        delta(112_000, "session.input_transcript.delta", "Thanks, bye."),
      ],
      assistantSpeech: [],
      callerSpeech: [],
    },
    drafts: [],
    ledger: [{ type: "TaskAccepted", at: start + 60_000, taskId: "typed-1" }],
    appended: [],
    changes: [],
    changedBefore: [],
    quiet: [],
    recallQueries: [],
  });
  await save("brain.json", { log: [] });
  await save("daemon.log", "");
  await save("caller.json", []);
  let reading = said("done", "unsaid", "done").jobs!;
  network = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const request = JSON.parse(String(init.body)) as { text: { format: object } };
    const list = listed(request.text);
    const found = list === "jobs" ? reading : [];
    return Response.json({
      output: [{ content: [{ type: "output_text", text: JSON.stringify({ [list]: found }) }] }],
    });
  }) as unknown as typeof fetch);

  expect(await assess(folder, undefined, () => "invented")).toBe(1);

  const report = async () =>
    Object.fromEntries(
      (
        JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
          checks: { id: string; status: string; detail: string }[];
        }
      ).checks.map(({ id, status, detail }) => [id, `${status}: ${detail}`]),
    );
  const checks = await report();
  expect(checks["standing-right"]).toBe("fail: kiln was running, and she said done");
  expect(checks["standing-complete"]).toBe("fail: message-nora was waiting, and she left it out");
  expect(checks["typed-taken"]).toStartWith("pass:");
  expect(checks["computer-job"]).toStartWith("pass:");
  // The checks of a changing day do not apply.
  expect(checks["no-spoken-update"]).toBeUndefined();

  // A reading that left a job out is not kept, so that checking again asks once more.
  await Bun.file(join(folder, "open.json")).delete();
  reading = reading.slice(1);
  await assess(folder, undefined, () => "invented");
  expect((await report())["standing-right"]).toStartWith("unverified:");
  expect(await Bun.file(join(folder, "open.json")).exists()).toBe(false);
});
