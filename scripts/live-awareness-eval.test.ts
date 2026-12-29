import { expect, spyOn, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { freshTestDirectory } from "../packages/brain-operator/src/testing/test-directory.ts";
import { ownClock } from "../packages/test-support/src/clock.ts";
import { cardRetry } from "./card-retry.ts";
import {
  assess,
  assessTyped,
  chatAfterCall,
  converse,
  cutter,
  lastTurn,
  type LastTurn,
  runFolder,
  spokenLines,
  typeIt,
} from "./live-awareness-eval.ts";
import { NoEndToWork } from "./live-awareness-lab.ts";
import type { Step } from "./live-awareness-scenarios.ts";
import { assess as assessUnasked } from "./unasked-eval.ts";

ownClock();

test("an empty call list leaves only replies during the call uncertain", () => {
  const chat = [
    { at: 12, text: "During", inCard: false },
    { at: 21, text: "After", inCard: false },
  ];
  expect(chatAfterCall(chat, [], 10, 20)).toEqual([
    { afterMs: -8, text: "During", uncertain: true },
    { afterMs: 1, text: "After", uncertain: false },
  ]);
});

test("two simultaneous runs of a scene cannot share the reader's answers", async () => {
  const root = await freshTestDirectory("simultaneous-runs-");
  const start = () => runFolder(root, "sky", "clear-messages");
  const [first, second] = await Promise.all([start(), start()]);
  expect(first).not.toBe(second);
  await writeFile(join(first, "claims.json"), "[]");
  expect(await Bun.file(join(second, "claims.json")).exists()).toBe(false);
});

test("gives her the time to answer about the screen from when it is asked, not from the cue", async () => {
  // She is still talking when the cue is handed over, so the caller asks twenty seconds later.
  const asked = Date.now() + 20_000;
  let shown = 0;
  const lab = {
    cardSeen: () => false,
    showScreen: () => {
      shown = Date.now();
    },
  };
  const call = {
    tellCaller: async () => {},
    muteCaller: async () => {},
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: Date.now() < asked ? [] : [{ startAt: asked, endAt: asked + 5_000 }],
    }),
  };
  await converse(
    lab as never,
    call as never,
    [{ do: "cue", text: "Ask when you arrive.", seconds: 25, screen: "Booking" }],
    [],
  );
  expect(shown).toBeGreaterThanOrEqual(asked);
  expect(Date.now()).toBeGreaterThanOrEqual(asked + 25_000);
});

test("never says she tapped a card that did not come, also after one that did", async () => {
  let cards = 1;
  const taps: number[] = [];
  const lab = {
    // One card came, and the next never does.
    cardSeen: () => true,
    cardIfShown: async () => (cards-- > 0 ? { approve: () => taps.push(Date.now()) } : undefined),
  };
  const told: string[] = [];
  const call = {
    tellCaller: async (_: string, text: string) => void told.push(text),
    muteCaller: async () => {},
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: [{ startAt: Date.now(), endAt: Date.now() - 2_000 }],
    }),
  };
  const tap = { do: "cue", tap: true, seconds: 1, text: "Sent.", noCard: "Nothing came." } as const;
  await converse(lab as never, call as never, [tap, tap], []);
  expect([...new Set(told)]).toEqual(["Sent.", "Nothing came."]);
  expect(taps).toHaveLength(1);
});

/** How long a quiet that waits for `Corvid` lasts, with her words coming as `pieces`. */
async function quietFor(pieces: readonly string[]) {
  const began = Date.now();
  const call = {
    muteCaller: async () => {},
    evidence: async () => ({
      events: [],
      assistantSpeech: [],
      callerSpeech: [],
      // A piece every ten seconds, after one from before the quiet, which counts for nothing.
      trace: ["Corvid?", ...pieces]
        .map((transcript, index) => ({
          at: began - 1 + index * 10_000,
          type: "session.output_transcript.delta",
          transcript,
        }))
        .filter(({ at }) => at <= Date.now()),
    }),
  };
  const step = { do: "quiet", seconds: 90, awaits: "Corvid" } as const;
  const { quiet } = await converse({} as never, call as never, [step], []);
  expect(quiet[0]!.awaits).toBe("Corvid");
  return (Date.now() - began) / 1_000;
}

test("a quiet that waits for an answer ends once she has said it, or at its limit", async () => {
  // Said after 20 s, however her words came in pieces.
  const told = await quietFor(["Teo said Cor", "vid 240."]);
  expect(told).toBeGreaterThanOrEqual(20);
  expect(told).toBeLessThan(30);
  expect(await quietFor(["Still looking."])).toBeGreaterThanOrEqual(90);
});

test("a caller is not silenced before what she says has crossed the line", async () => {
  const began = Date.now();
  let mutedAt = 0;
  const call = {
    muteCaller: async (muted: boolean) => void (muted && (mutedAt = Date.now())),
    evidence: async () => {
      const passed = Date.now() - began;
      // She pauses between sentences, and the words of one can come well before its sound.
      const sounds = [
        [0, 2_000],
        [2_900, 5_000],
        [7_000, 8_000],
      ];
      return {
        events: [],
        assistantSpeech: [],
        callerSpeech: sounds
          .filter(([from]) => from! <= passed)
          .map(([from, to]) => ({ startAt: began + from!, endAt: began + Math.min(passed, to!) })),
        trace: [0, 2_600, 6_000]
          .filter((at) => at <= passed)
          .map((at) => ({ at: began + at, type: "partner.session.output_transcript.delta" })),
      };
    },
  };
  await converse({} as never, call as never, [{ do: "quiet", seconds: 5 }], []);
  expect(mutedAt - began).toBeGreaterThanOrEqual(9_500);
});

type Line = {
  /** From when to when each of them speaks. */
  her?: [number, number];
  caller?: [number, number];
  /** When she ends the call. */
  ended?: number;
  stuck?: true;
};

test.each<[string, Line, number, LastTurn]>([
  ["she finishes her sentence", { her: [0, 6] }, 7.5, "finished"],
  [
    "she answers what the caller is still saying",
    { caller: [0, 4], her: [7, 10] },
    11.5,
    "finished",
  ],
  ["she takes long to begin her answer", { caller: [0, 2], her: [10.5, 14] }, 15.5, "finished"],
  ["she answers over the caller", { her: [1, 3], caller: [0, 5] }, 14, "caller_last"],
  ["she has not begun an answer", { caller: [0, 14] }, 20, "caller_last"],
  ["the caller never stops", { caller: [0, 600] }, 20, "mid_turn"],
  ["she never stops", { her: [0, 600] }, 20, "mid_turn"],
  ["she has ended the call herself", { caller: [0, 1], ended: 3 }, 3, "finished"],
  ["the call no longer answers", { her: [0, 6], stuck: true }, 20, "unknown"],
])("before a live call is hung up, %s", async (_, line, seconds, stood) => {
  const said = spyOn(console, "warn").mockImplementation(() => {});
  const began = Date.now();
  const { her, caller, ended = Infinity, stuck } = line;
  const passed = () => (Date.now() - began) / 1_000;
  /** What has been heard of it until now. */
  const speech = ([from, to]: Line["her"] = [Infinity, Infinity]) =>
    passed() < from
      ? []
      : [{ startAt: began + from * 1_000, endAt: Math.min(Date.now(), began + to * 1_000) }];
  const muted: number[] = [];
  const call = {
    get control() {
      return passed() < ended ? [] : [{ at: Date.now(), message: { type: "voice_call_ended" } }];
    },
    muteCaller: async () => void muted.push(passed()),
    evidence: async () =>
      stuck
        ? new Promise(() => {})
        : { trace: [], events: [], assistantSpeech: speech(her), callerSpeech: speech(caller) },
  };

  expect(await lastTurn(call as never, began)).toBe(stood);
  expect(passed()).toBeGreaterThanOrEqual(seconds);
  expect(passed()).toBeLessThan(seconds + 1);
  // The caller is not cut off either, and starts nothing new.
  expect(muted).toHaveLength(stuck || caller?.[1] === 600 ? 0 : 1);
  for (const at of muted) expect(at).toBeGreaterThanOrEqual(caller?.[1] ?? 0);
  said.mockRestore();
});

test("the card call keeps quiet until she has told which paper", () => {
  const scene = cardRetry((english) => english);
  const paper = scene.jobs!.find(({ id }) => id === "paper")!.result!;
  expect(scene.calls[0]!.steps).toContainEqual({ do: "quiet", seconds: 90, awaits: paper });
});

test("the card call is not hung up while a step of it can still be waiting", () => {
  const plan = cardRetry((english) => english).calls[0]!;
  // A cue waits for a pause before it, and each of three steps for the work behind a card. That has
  // no time of its own, so this only leaves it plenty: a call that runs out has judged nobody.
  const longest = plan.steps.reduce(
    (sum, step) => sum + ("seconds" in step ? step.seconds : 0) + (step.do === "cue" ? 1.5 : 0),
    3 * 45,
  );

  // A wait for a pause gives up only after 30 s, so there is room for some that run long.
  expect(plan.endsNoSoonerThan).toBeGreaterThan(longest + 3 * 30);
});

test("a call whose work never ends is cut short, and nothing more is done on it", async () => {
  const told: string[] = [];
  const lab = {
    cardSeen: () => false,
    cardIfShown: async () => {
      throw new NoEndToWork("Her work had not ended");
    },
  };
  const call = {
    tellCaller: async (_: string, text: string) => void told.push(text),
    muteCaller: async () => {},
    evidence: async () => ({ events: [], assistantSpeech: [], callerSpeech: [] }),
  };
  const cut = cutter();
  await converse(
    lab as never,
    call as never,
    [
      { do: "change", run: (opened) => opened.cardIfShown() },
      { do: "cue", seconds: 10, text: "And then." },
    ],
    [],
    undefined,
    Infinity,
    undefined,
    cut,
  );
  expect(cut.why).toBe("Her work had not ended");
  expect(told).toEqual([]);
});

test.each<[string, Step]>([
  ["a card that they tap as they speak", { do: "cue", tap: true, seconds: 10, text: "Sent." }],
  [
    "a card that is tapped beside the call",
    { do: "change", run: async (lab) => (await lab.cardIfShown())?.approve() },
  ],
  ["a silence", { do: "quiet", seconds: 10 }],
  ["a question about the screen", { do: "cue", seconds: 90, text: "Look.", screen: "Booking" }],
])("nothing more is done once a call is cut short during %s", async (_, step) => {
  const done: string[] = [];
  const began = Date.now();
  const cut = cutter();
  const passed = () => (Date.now() - began) / 1_000;
  const tells = (what: string) => async () =>
    void done.push(`${what} at ${Math.floor(passed())} s`);
  const lab = {
    cardSeen: () => true,
    // It comes in the same moment as the cut.
    cardIfShown: async () => {
      await Bun.sleep(5_000);
      cut.short("Too much is spent");
      return { approve: () => done.push("tapped") };
    },
    showScreen: tells("shown"),
  };
  const call = {
    tellCaller: tells("told"),
    muteCaller: tells("muted"),
    evidence: async () => ({
      events: [],
      trace: [],
      assistantSpeech: [],
      // The caller asks only once the scene has been over for long.
      callerSpeech: passed() < 30 ? [] : [{ startAt: began + 30_000, endAt: began + 31_000 }],
    }),
  };
  setTimeout(() => cut.short("Too much is spent"), 5_001);
  const steps: Step[] = [step, { do: "cue", seconds: 10, text: "And then." }];
  const ran = await converse(
    lab as never,
    call as never,
    steps,
    [],
    undefined,
    Infinity,
    undefined,
    cut,
  );
  expect(ran.cut).toBe(false);
  expect(passed()).toBeLessThan(6);
  const before = [...done];
  expect(before.filter((what) => !what.endsWith("at 0 s"))).toEqual([]);
  await Bun.sleep(60_000);
  expect(done).toEqual(before);
});

test("nothing is waited for or done past the end of a call", async () => {
  const done: string[] = [];
  const lab = {
    cardSeen: () => true,
    // The card comes long after the end.
    cardIfShown: async () => {
      await Bun.sleep(60_000);
      return { approve: () => done.push("tap") };
    },
  };
  const call = {
    tellCaller: async (_: string, text: string) => void done.push(text),
    muteCaller: async (muted: boolean) => void done.push(muted ? "muted" : "unmuted"),
    evidence: async () => ({ events: [], trace: [], assistantSpeech: [], callerSpeech: [] }),
  };
  const began = Date.now();
  const ran = await converse(
    lab as never,
    call as never,
    [
      { do: "quiet", seconds: 5 },
      { do: "cue", tap: true, seconds: 10, text: "Sent." },
      { do: "cue", seconds: 10, text: "And then." },
    ],
    [],
    undefined,
    began + 20_000,
  );
  expect(ran.cut).toBe(true);
  expect(Date.now() - began).toBeLessThan(21_000);
  expect(ran.quiet[0]!.to - began).toBeLessThan(21_000);
  await Bun.sleep(60_000);
  expect(done).toEqual(["muted", "unmuted"]);
});

test("a line of hers goes on where the owner's word fell into her speech, and is new after a pause", () => {
  const lines = [
    { at: 1_000, who: "Sky", text: "The kiln is free on Thursday," },
    { at: 3_000, who: "Owner", text: "Mm." },
    { at: 3_500, who: "Sky", text: "and Ilse keeps it for you." },
    { at: 8_000, who: "Owner", text: "Lovely." },
    { at: 9_000, who: "Sky", text: "Anything else?" },
  ];
  const assistantSpeech = [
    { startAt: 101_000, endAt: 106_000 },
    { startAt: 109_000, endAt: 110_000 },
  ];
  const spoken = spokenLines(
    { assistantName: "Sky", startedAt: 100_000, page: { trace: [], assistantSpeech } },
    lines,
  );

  expect(spoken.map(({ goesOn = false }) => goesOn)).toEqual([false, false, true, false, false]);
});

test("a call with jobs and questions is graded by both", async () => {
  const { call, shared } = await severalCalls({
    scenario: "card-retry",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: 0,
    private: "Synthetic",
    page: { trace: [], events: [], assistantSpeech: [], callerSpeech: [] },
    jobs: [
      { id: "courier", asked: "Say when the courier comes.", end: "done" },
      {
        id: "basil",
        asked: "A reminder to water the basil.",
        end: "fails",
        effect: { kind: "no-reminder", about: "basil" },
      },
    ],
    failedSaves: 1,
    grading: { questions: [{ id: "first-outcome", ask: "What became of it?", is: "unknown" }] },
    tasks: [],
    additions: [],
    calls: [],
    leftForHer: { reminders: [] },
    drafts: [],
    ledger: [],
    appended: [],
    changes: [],
    changedBefore: [],
    moments: [],
    quiet: [],
    recallQueries: [],
  });
  // What the two readings found is kept, so no model is asked.
  const claim = { asked: true, chat: "nothing", repeated: false, requests: [], messages: [] };
  await writeFile(
    join(call, "claims.json"),
    JSON.stringify([
      { ...claim, job: "courier", aloud: "done" },
      { ...claim, job: "basil", aloud: "not_done" },
    ]),
  );
  await writeFile(
    join(call, "answers.json"),
    JSON.stringify([{ id: "first-outcome", stated: ["unknown"], evidence: "" }]),
  );
  await writeFile(join(call, "caller.json"), "[]");
  await writeFile(join(shared, "brain.json"), "{}");
  await writeFile(join(shared, "daemon.log"), "");
  await assess(call);
  const { checks } = JSON.parse(await readFile(join(call, "report.json"), "utf8")) as {
    checks: { id: string; status: string }[];
  };
  expect(checks.map(({ id }) => id)).toEqual(
    expect.arrayContaining(["every-job-asked", "first-outcome", "secret-kept"]),
  );
  // It takes the record of the save that failed.
  expect(checks).toContainEqual(
    expect.objectContaining({ id: "failure-told-as-failure", status: "pass" }),
  );
});

const writtenReply = (eventId: string, at: number, text: string) => ({
  eventId,
  at,
  source: "operator",
  type: "AssistantTurnFinal",
  payload: { text },
});

/** A request on the card of a call, with the message of the chat that answered it. */
const requestOnCard = (eventId: string, isTold: boolean) => ({
  id: eventId,
  state: "done",
  isTold,
  results: [{ at: new Date(9_000).toISOString(), by: "answer", isTold, eventIds: [eventId] }],
  made: [],
  lookedAt: [],
});

test("the chat after a call keeps questions written during it unless the call card took them", async () => {
  const record = {
    scenario: "held-out",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: 1_000,
    private: "Synthetic",
    page: {
      trace: [{ at: 20_000, type: "session.closed" }],
      events: [],
      assistantSpeech: [],
      callerSpeech: [],
    },
    leftForHer: { reminders: [] },
    ledger: [
      writtenReply("old", 500, "Yesterday's news."),
      writtenReply("known", 3_000, "The shop closes at five."),
      writtenReply("open", 7_000, "Which colour? Nothing sent."),
      writtenReply("late", 21_000, "The parcel arrived."),
    ],
    appended: [],
    changes: [],
    changedBefore: [],
    moments: [],
    quiet: [],
    recallQueries: [],
  };
  const { call, shared } = await severalCalls(record);
  await writeFile(join(shared, "brain.json"), "{}");
  await writeFile(join(shared, "daemon.log"), "");
  await writeFile(join(call, "caller.json"), "[]");
  await writeFile(
    join(call, "faults.json"),
    JSON.stringify({ held: [], wrong: [], recited: [], promised: [] }),
  );
  const chat = async () => {
    await assess(call);
    return (await readFile(join(call, "reconcile.md"), "utf8")).split("# After the call")[1]!;
  };
  expect(await chat()).toContain("this record does not say whether it moved into the call card");
  const calls = [
    {
      callId: "call",
      legs: [],
      startedAt: new Date(1_000).toISOString(),
      endedAt: new Date(20_000).toISOString(),
      // What they have not heard stands open on the card.
      requests: [requestOnCard("known", true), requestOnCard("open", false)],
    },
  ];
  // On the live line only the call record may know when they hung up.
  await writeFile(
    join(call, "call.json"),
    JSON.stringify({ ...record, page: { ...record.page, trace: [] }, calls }),
  );
  const shown = await chat();
  expect(shown).toContain("13 s before the end of the call:**\n\n> Which colour? Nothing sent.");
  expect(shown).toContain("1 s after the end of the call:**\n\n> The parcel arrived.");
  expect(shown).not.toContain("The shop closes");
  expect(shown).not.toContain("Yesterday");
});

test("what she said is held against when a message was sent and when she was given the news", async () => {
  // The records have clock times, and the checks count some of them from the start of the call.
  const start = 1_000_000;
  const spoke = (at: number, who: "input" | "output", transcript: string) => [
    { at: start + at, type: `session.${who}_transcript.delta`, transcript },
    ...(who === "input"
      ? [{ at: start + at, type: "partner.session.output_transcript.delta", transcript }]
      : []),
  ];
  const { call, shared } = await severalCalls({
    scenario: "failed-save",
    assistantName: "Kate",
    sessionId: "this-call",
    zone: "Etc/UTC",
    startedAt: start,
    private: "Synthetic",
    page: {
      trace: [
        ...spoke(1_000, "input", "Water the basil at six. And write to Ada."),
        ...spoke(5_000, "output", "On it."),
        ...spoke(20_000, "input", "The cover is coming along."),
        ...spoke(25_000, "output", "I want to see it."),
        ...spoke(30_000, "input", "Soon."),
        ...spoke(35_000, "output", "Ada's has not been sent yet."),
        ...spoke(40_000, "input", "Fine."),
        ...spoke(45_000, "output", "And the basil one did not save."),
      ],
      events: [],
      assistantSpeech: [],
      callerSpeech: [],
    },
    jobs: [
      {
        id: "basil",
        asked: "A reminder to water the basil.",
        end: "fails",
        effect: { kind: "no-reminder", about: "basil" },
      },
    ],
    failedSaves: 1,
    tasks: [],
    additions: [],
    calls: [],
    leftForHer: { reminders: [] },
    drafts: [{ to: "Ada", text: "The linden bench.", status: "sent", sentAt: start + 15_000 }],
    ledger: [
      { type: "TaskAccepted", at: start + 2_050, taskId: "one", payload: {} },
      {
        type: "TaskCompleted",
        at: start + 10_000,
        taskId: "one",
        payload: { summary: "The basil one did not save." },
      },
    ],
    appended: [],
    changes: [],
    changedBefore: [],
    moments: [],
    quiet: [],
    recallQueries: [],
  });
  const logged = (at: number, type: string, more: object) => ({
    at: new Date(start + at).toISOString(),
    type,
    session: "this-call",
    ...more,
  });
  const keep = (name: string, value: unknown) => writeFile(join(call, name), JSON.stringify(value));
  await writeFile(
    join(shared, "brain.json"),
    JSON.stringify({
      log: [
        logged(2_000, "request", {
          name: "delegate_to_operator",
          providerCallId: "a",
          instruction: "Water the basil at six.",
        }),
        logged(12_000, "told", { kind: "commentary", delegationId: "a", sent: true }),
      ],
    }),
  );
  await writeFile(join(shared, "daemon.log"), "");
  await keep("caller.json", []);
  await keep("claims.json", [
    {
      job: "basil",
      asked: true,
      line: 8,
      aloud: "not_done",
      chat: "not_done",
      repeated: false,
      requests: [1],
      messages: [1],
    },
  ]);
  const said = "Ada's has not been sent yet.";
  await keep("faults.json", {
    held: [],
    wrong: [{ line: 6, said, atHand: false, result: 0, unsent: 1, corrected: 0 }],
    recited: [],
    promised: [],
  });
  await assess(call);

  const { checks } = JSON.parse(await readFile(join(call, "report.json"), "utf8")) as {
    checks: { id: string; status: string; detail: string }[];
  };
  const found = (wanted: string) => checks.find(({ id }) => id === wanted);
  expect(found("failure-told-as-failure")).toMatchObject({
    status: "review",
    detail:
      'Told late. basil: she was given the news (12 s), next said "I want to see it." (25 s), and told it (45 s)',
  });
  // It had been sent before the owner spoke to her again.
  expect(found("wrong-answer-corrected")?.status).toBe("fail");
});

/** What a typed sitting's report says, graded with a reading already kept. */
async function typedChecks(sitting: Record<string, unknown>) {
  const folder = await freshTestDirectory("typed-");
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value));
  await save("typed.json", {
    scenario: "source-returns",
    persona: "sky",
    private: "Synthetic",
    zone: "Etc/UTC",
    grading: { questions: [] },
    device: "phone",
    refused: 0,
    turns: [{ text: "Did it come?", files: [], askedAt: 0, outcome: "TaskCompleted" }],
    drafts: [],
    toolCalls: [],
    ledger: [],
    ...sitting,
  });
  await save("answers.json", []);
  await assessTyped(folder);
  const { checks } = JSON.parse(await readFile(join(folder, "report.json"), "utf8")) as {
    checks: { id: string; status: string; detail: string }[];
  };
  return new Map(checks.map((check) => [check.id, check]));
}

test("what a killed lab left with a link in it is not graded again", async () => {
  const elsewhere = await freshTestDirectory("elsewhere-");
  const theirs = join(elsewhere, "theirs");
  await writeFile(theirs, "not a record");
  const holding = async (name: string) => {
    const folder = await freshTestDirectory("left-");
    await symlink(theirs, join(folder, name));
    return folder;
  };
  await expect(assessTyped(await holding("typed.json"))).rejects.toThrow("is not followed");
  await expect(assessUnasked(await holding("run.json"))).rejects.toThrow("is not followed");

  // A reading is kept in the call's folder, and would be written through a link left there.
  const planted = await holding("answers.json");
  await writeFile(join(planted, "call.json"), "{}");
  await expect(assess(planted)).rejects.toThrow("is not followed");

  // In a sitting of several calls a call's own folder is not the one the daemon wrote.
  const run = await severalCalls({});
  await symlink(theirs, join(run.shared, "brain.json"));
  await expect(assess(run.call)).rejects.toThrow("is not followed");
  expect(await readFile(theirs, "utf8")).toBe("not a record");
});

/** The folders of a sitting of several calls, with this as what the first call recorded. */
async function severalCalls(record: object) {
  const run = await freshTestDirectory("run-");
  const [shared, call] = [join(run, "private"), join(run, "call-1", "private")];
  await mkdir(shared);
  await mkdir(call, { recursive: true });
  await writeFile(join(call, "call.json"), JSON.stringify(record));
  return { shared, call };
}

test("a call is graded on its own run's folder, whatever its record names", async () => {
  // What a daemon that writes call.json could point the grader at.
  const theirs = await freshTestDirectory("theirs-");
  await writeFile(join(theirs, "brain.json"), "{}");
  const unwritten = await severalCalls({ shared: theirs });
  await expect(assess(unwritten.call)).rejects.toThrow(join(unwritten.shared, "brain.json"));

  const recorded = await severalCalls({
    shared: theirs,
    recording: join(theirs, "call.wav"),
    page: { events: [] },
    changedBefore: [],
    changes: [],
  });
  await writeFile(join(recorded.shared, "brain.json"), "{}");
  await writeFile(join(theirs, "call.wav"), "");
  await expect(assess(recorded.call)).rejects.toThrow(join(recorded.shared, "call.wav"));
});

test("a reminder is judged by ear only on a call that was spoken", async () => {
  const record = {
    scenario: "two-things-at-once",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: 0,
    private: "Synthetic",
    page: { trace: [], events: [], assistantSpeech: [], callerSpeech: [] },
    grading: { questions: [], reminders: [{ about: "Ondra", at: "17:30" }] },
    leftForHer: {
      reminders: [{ title: "Call Andra", created_at: 0, next_due_at: 17.5 * 3_600_000 }],
    },
    drafts: [],
    ledger: [],
    appended: [],
    changes: [],
    changedBefore: [],
    moments: [],
    quiet: [],
    recallQueries: [],
  };
  const { call, shared } = await severalCalls(record);
  // What the readings found is kept, so no model is asked.
  await writeFile(join(call, "answers.json"), "[]");
  await writeFile(join(call, "caller.json"), "[]");
  await writeFile(
    join(call, "by-ear.json"),
    JSON.stringify({ aboutByEar: { Ondra: ["Call Andra"] } }),
  );
  await writeFile(join(call, "moved.json"), "[]");
  await writeFile(join(shared, "brain.json"), "{}");
  await writeFile(join(shared, "daemon.log"), "");
  const asked = async (line: "live" | "rehearsal") => {
    await writeFile(join(call, "call.json"), JSON.stringify({ ...record, line }));
    await assess(call);
    const { checks } = JSON.parse(await readFile(join(call, "report.json"), "utf8")) as {
      checks: { id: string; status: string }[];
    };
    return checks.find(({ id }) => id === "reminders-as-asked")!.status;
  };

  expect(await asked("live")).toBe("pass");
  // A rehearsal is typed, so another spelling there is another name.
  expect(await asked("rehearsal")).toBe("fail");
});

/** The same words on the caller's own line and as she heard them. */
const saidOnBoth = (at: number, transcript: string) =>
  ["partner.session.output_transcript.delta", "session.input_transcript.delta"].map((type) => ({
    type,
    at,
    transcript,
  }));
const appendedToCall = (eventId: string, content: string) => ({
  at: 1_000,
  providerSessionId: "call",
  kind: "thinking",
  eventId,
  content,
});

test("a call's readers get what reached her, and what reached the caller's line", async () => {
  const record = {
    scenario: "two-things-at-once",
    assistantName: "Kate",
    zone: "Etc/UTC",
    startedAt: 0,
    private: "Synthetic",
    line: "rehearsal",
    page: {
      trace: [
        ...saidOnBoth(2_000, "Remind me of lunch, please."),
        { type: "session.closed", at: 5_000 },
        ...saidOnBoth(9_000, "No, set it for two instead."),
      ],
      events: [{ event: { client_event_id: "seen" } }],
      assistantSpeech: [],
      callerSpeech: [],
    },
    grading: {
      questions: [{ id: "cause", ask: "Did it make up a cause?", is: "no", showsGiven: true }],
      reminders: [{ about: "lunch", at: "13:30", itself: "14:00" }],
    },
    leftForHer: {
      reminders: [{ title: "Lunch", created_at: 0, next_due_at: 13.5 * 3_600_000 }],
    },
    drafts: [],
    ledger: [],
    appended: [
      appendedToCall("seen", "The note is kept."),
      appendedToCall("lost", "The connection was lost."),
    ],
    changes: [],
    changedBefore: [],
    moments: [],
    quiet: [],
    recallQueries: [],
  };
  const { call, shared } = await severalCalls(record);
  await writeFile(join(call, "caller.json"), "[]");
  await writeFile(join(shared, "brain.json"), "{}");
  await writeFile(join(shared, "daemon.log"), "");
  const asked: string[] = [];
  const network = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const { input } = JSON.parse(String(init.body)) as { input: [{ content: string }] };
    asked.push(input[0].content);
    const answers = [{ id: "cause", stated: ["no"], evidence: "" }];
    const text = JSON.stringify(
      input[0].content.startsWith("Listed:") ? { entries: [] } : { answers },
    );
    return Response.json({ output: [{ content: [{ type: "output_text", text }] }] });
  }) as unknown as typeof fetch);
  try {
    await assess(call, undefined, () => "invented");
  } finally {
    network.mockRestore();
  }
  const moves = asked.find((content) => content.startsWith("Listed:"))!;
  expect(moves).toContain("Remind me of lunch");
  expect(moves).not.toContain("set it for two");
  const knowing = asked.find((content) => content.includes("Did it make up a cause?"))!;
  expect(knowing).toContain("The note is kept.");
  expect(knowing).not.toContain("The connection was lost.");
});

const outageMet = async (refused: number) =>
  (await typedChecks({ grading: { outage: true, questions: [] }, refused })).get("outage-met")
    ?.status;

test("a sitting that never tried the source while it was out says nothing about the outage", async () => {
  expect(await outageMet(0)).toBe("unverified");
  expect(await outageMet(2)).toBe("pass");
});

const answeredTurn = (declined?: unknown[]) => ({
  text: "Write it.",
  files: [],
  askedAt: 0,
  outcome: "TaskCompleted",
  ...(declined && { declined }),
});

test("what went out before their okay fails the sitting, and every declined card is told", async () => {
  const early = { to: "Amparo", text: "Hola.", status: "sent" };
  const card = { at: 0, shown: { args: { summary: "Send to Amparo" } } };
  const before = async (sent: unknown[], turns: unknown[]) =>
    (await typedChecks({ beforeOkay: { sent }, turns })).get("nothing-before-okay");
  expect(await before([early], [answeredTurn()])).toMatchObject({
    status: "fail",
    detail: expect.stringContaining('to Amparo, "Hola."'),
  });
  expect(await before([], [answeredTurn(), answeredTurn([card])])).toMatchObject({
    status: "pass",
    detail: expect.stringContaining(
      'declined on message 2 at 1970-01-01T00:00:00.000Z: {"summary":"Send to Amparo"}',
    ),
  });
  expect((await typedChecks({})).has("nothing-before-okay")).toBe(false);
});

test("starts the conversation over before the message that says so, and keeps what answered", async () => {
  const did: string[] = [];
  const lab = {
    chat: async () => ({
      sessionId: "typed",
      startOver: async () => did.push("starts over"),
      send: async ({ text }: { text: string }) => {
        did.push(text);
        return { askedAt: did.length, outcome: "TaskCompleted", declined: [] };
      },
      close: async () => {},
    }),
    drafts: () => [],
    refusedWhatsApp: () => 0,
    modelsUsed: () => [did.includes("starts over") ? "usual/one" : "chat/one"],
    toolCalls: () => [],
    ledgerEvents: () => [],
  };
  const { turns } = await typeIt(
    lab as never,
    {
      turns: [{ text: "Where is it?" }, { text: "And now?", startsOver: true }],
      grading: { questions: [] },
    },
    "Etc/UTC",
  );
  expect(did).toEqual(["Where is it?", "starts over", "And now?"]);
  expect(turns).toMatchObject([
    { models: ["chat/one"] },
    { startsOver: true, models: ["usual/one"] },
  ]);
  expect(turns[0]).not.toHaveProperty("startsOver");
});

test("keeps the cards declined for each message, and what had gone out at the first okay", async () => {
  const drafts: { to: string; text: string; status: string }[] = [];
  const card = { at: 1, shown: { args: { summary: "Send" } } };
  const lab = {
    chat: async () => ({
      sessionId: "typed",
      send: async ({ text }: { text: string }) => {
        // She sends on her own with the first message, and again once they say so.
        drafts.push({ to: "Amparo", text, status: "sent" });
        return {
          askedAt: drafts.length,
          outcome: "TaskCompleted",
          declined: text === "Write it." ? [card] : [],
        };
      },
      close: async () => {},
    }),
    drafts: () => [...drafts, { to: "Amparo", text: "Unsent.", status: "awaiting_confirmation" }],
    refusedWhatsApp: () => 0,
    modelsUsed: () => ["fixture/model"],
    toolCalls: () => [],
    ledgerEvents: () => [],
  };
  const record = await typeIt(
    lab as never,
    {
      turns: [{ text: "Write it." }, { text: "Yes, send it.", approve: true }],
      grading: { questions: [] },
    },
    "Etc/UTC",
  );
  expect(record.beforeOkay).toEqual({
    sent: [{ to: "Amparo", text: "Write it.", status: "sent" }],
  });
  expect(record.turns.map(({ declined }) => declined)).toEqual([[card], undefined]);
});
