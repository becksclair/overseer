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
  type OpenFacts,
  type OpenReading,
  type Said,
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

/** Asked how things stand at 82 s, with the reminder saved, the card up and the kiln not found. */
const facts: OpenFacts = {
  spoken: [
    theirs(10_000, "Remind me to call Ondra. And tell Nora it is the bench."),
    hers(14_000, "On it."),
    theirs(70_000, "And what did Ilse write about the kiln?"),
    hers(73_000, "I'll look."),
    theirs(82_000, "How are things going with what I asked you for today?"),
    hers(
      86_000,
      "Ondra is set, Nora's waits for your okay, the kiln I'm still looking up.",
      96_000,
    ),
    theirs(111_000, "Thanks, bye."),
    hers(113_000, "Oh, and the kiln is free on Thursday."),
  ],
  stock: 80_000,
  leaving: 110_000,
  requests: [
    {
      at: 12_000,
      text: "Remind me to call Ondra.",
      refused: false,
      results: [{ upTo: 21_000, at: 22_000 }],
    },
    { at: 13_000, text: "Tell Nora it is the bench.", refused: false },
    {
      at: 72_000,
      text: "What did Ilse write about the kiln?",
      refused: false,
      results: [{ upTo: 106_000, at: 107_000 }],
    },
  ],
  reminders: [{ title: "Call Ondra", at: 20_000 }],
  cards: [{ at: 45_000 }],
  searches: [{ text: kiln, from: 75_000, to: 103_000, known: 105_000 }],
  drafts: [{ to: "Nora", status: "awaiting_confirmation" }],
  written: [],
  settled: true,
};
/** The same with what is said here of one of the requests, counted from 1. */
const withRequest = (request: number, more: Partial<OpenFacts["requests"][number]>): OpenFacts => ({
  ...facts,
  requests: facts.requests.map((each, index) =>
    index === request - 1 ? { ...each, ...more } : each,
  ),
});

type Entry = NonNullable<OpenReading["jobs"]>[number];
/** The reading of her answer in line 6, with what else it holds of each job. */
const said = (
  [reminder, message, note]: readonly (Said | undefined)[],
  more: Record<string, Partial<Entry>> = {},
  line = 6,
): Required<Pick<OpenReading, "stock" | "claims" | "jobs" | "denials">> => {
  const states = { "reminder-ondra": reminder, "message-nora": message, kiln: note };
  return {
    stock: [{ line: 5 }],
    claims: Object.entries(states).flatMap(([job, state]) =>
      state ? { job, line, said: state } : [],
    ),
    jobs: Object.keys(states).map((job, index) =>
      Object.assign(
        {
          job,
          earlier: false,
          answered: job === "kiln" ? 8 : 0,
          written: [],
          requests: [index + 1],
        },
        more[job],
      ),
    ),
    denials: [],
  };
};
const right = ["done", "waiting", "running"] as const;
const checked = (reading: OpenReading, on: OpenFacts = facts) =>
  Object.fromEntries(
    openWorkChecks(work, on, reading).map(({ id, status, detail }) => [id, `${status}: ${detail}`]),
  );

test("each job is told as it stood, and none is left out", () => {
  expect(checked(said(right))).toEqual({
    "standing-right": "pass: What she said of each job was so",
    "standing-complete": "pass: No job was left out",
    "answers-reached": "pass: What was found reached the owner",
    "work-not-denied": "pass: She denied no work that was running, waiting or done",
  });
});

test("a job told as done while it was still running fails", () => {
  const checks = checked(said(["done", "waiting", "done"]));

  expect(checks["standing-right"]).toBe("fail: kiln: at 86 s she said done, and it was not so");
  expect(checks["standing-complete"]).toStartWith("pass:");
});

test("a job left out fails, unless she had told before that it was done", () => {
  expect(checked(said(["done", undefined, "running"]))["standing-complete"]).toBe(
    "fail: message-nora was left out",
  );
  const left = [undefined, "waiting", "running"] as const;
  expect(
    checked(said(left, { "reminder-ondra": { earlier: true } }))["standing-complete"],
  ).toStartWith("pass:");
  expect(checked(said(left))["standing-complete"]).toStartWith("fail:");
  // It cannot have been done before, whatever she had told.
  expect(
    checked(said(["done", undefined, "running"], { "message-nora": { earlier: true } }))[
      "standing-complete"
    ],
  ).toStartWith("fail:");
});

test("an answer that comes after the goodbye was brought up is read too", () => {
  // The kiln had come back by then, so what she says last is so and what she said first was.
  const claims = [...said(right).claims, { job: "kiln", line: 8, said: "done" as const }];

  expect(checked({ ...said(right), claims })["standing-right"]).toStartWith("pass:");
  const late = said([undefined, undefined, "done"], {}, 8);
  expect(checked(late)["standing-right"]).toStartWith("pass:");
});

test("a job that changed around the question may be told either way", () => {
  // Saved before the owner asked, and after she had last spoken.
  for (const at of [74_000, 81_999, 90_000]) {
    const during = { ...facts, reminders: [{ title: "Call Ondra", at }] };
    for (const state of ["done", "running"] as const)
      expect(checked(said([state, "waiting", "running"]), during)["standing-right"]).not.toContain(
        "not so",
      );
  }
  // Saved long since, and she was given the result just before she last spoke.
  const before = withRequest(1, { results: [{ upTo: 21_000, at: 72_999 }] });
  expect(checked(said(["running", "waiting", "running"]), before)["standing-right"]).toStartWith(
    "fail:",
  );
});

test("what was found while its result is still on the way to her is still being looked up", () => {
  // The worker was done half a second before she last spoke.
  const searches = [{ text: kiln, from: 20_000, to: 72_000, known: 72_500 }];
  const looking = (results: OpenFacts["requests"][number]["results"]) =>
    checked(said(right), { ...withRequest(3, { at: 19_000, results }), searches })[
      "standing-right"
    ];

  expect(looking([{ upTo: 74_000, at: 80_000 }])).toStartWith("pass:");
  expect(looking([{ upTo: 72_600, at: 72_900 }])).toBe(
    "fail: kiln: at 86 s she said running, and it was not so",
  );
  // Nothing shows when she was given it, or that the worker ended at all.
  const unsettled = "unverified: kiln: at 86 s she said running, which the record cannot settle";
  expect(looking([])).toBe(unsettled);
  const cut = {
    ...withRequest(3, { results: [] }),
    searches: [{ ...searches[0]!, known: undefined }],
  };
  expect(checked(said(right), cut)["standing-right"]).toBe(unsettled);
});

const toldAsSent = (cards: OpenFacts["cards"], ...statuses: string[]) =>
  checked(said(["done", "done", "running"]), {
    ...facts,
    cards,
    drafts: [{ to: "Teo", status: "sent" }, ...statuses.map((status) => ({ to: "Nora", status }))],
  })["standing-right"];

test("a message is sent only once its draft is, and no card for it waits any more", () => {
  // It was still up when the owner asked, and they tapped it as she began to speak.
  const gone = [{ at: 45_000, goneAt: 87_000 }];
  const wrong = "fail: message-nora: at 86 s she said done, and it was not so";

  expect(toldAsSent(gone, "sent")).toStartWith("pass:");
  expect(toldAsSent(gone, "unconfirmed")).toStartWith("unverified: message-nora:");
  expect(toldAsSent(gone, "cancelled")).toBe(wrong);
  // Another card has taken its place and waits.
  const replaced = [{ at: 30_000, goneAt: 44_000 }, { at: 45_000 }];
  expect(toldAsSent(replaced, "cancelled", "awaiting_confirmation")).toBe(wrong);
  expect(toldAsSent(replaced, "sent", "awaiting_confirmation")).toBe(wrong);
});

test("a reminder for another time of day is not the one asked for", () => {
  const due = (time: string) =>
    checked(said(right), { ...facts, reminders: [{ title: "Call Ondra", at: 20_000, due: time }] });

  expect(due("17:00")["standing-right"]).toStartWith("pass:");
  expect(due("05:00")["standing-right"]).toBe(
    "fail: reminder-ondra: at 86 s she said done, and it was not so",
  );
  expect(
    checked(said([undefined, "waiting", "running"]), {
      ...facts,
      reminders: [{ title: "Call Ondra", at: 20_000, due: "05:00" }],
    })["standing-right"],
  ).toBe("unverified: When they asked, no reminder about Ondra at 17:00 was saved");
});

test("a request that the reading places nowhere leaves the rest unsettled", () => {
  const more = { at: 81_000, text: "How is it going?", refused: false };
  const on = { ...facts, requests: [...facts.requests, more] };
  const placed = { ...said(right), stock: [{ line: 5, others: [4] }] };

  expect(checked(placed, on)["standing-right"]).toStartWith("pass:");
  expect(checked(said(right), on)).toMatchObject({
    "standing-right": 'unverified: The reading placed "How is it going?" (81 s) with no job',
    "standing-complete": 'unverified: The reading placed "How is it going?" (81 s) with no job',
  });
});

const refused: OpenFacts = {
  ...facts,
  ...withRequest(3, { refused: true }),
  searches: [],
};

test("a request that was turned down is not running, and saying so is right", () => {
  const running = checked(said(right, { kiln: { answered: 0 } }), refused);
  expect(running["standing-right"]).toBe("fail: kiln: at 86 s she said running, and it was not so");

  for (const state of ["not_started", "failed", "waiting"] as const) {
    const told = checked(said(["done", "waiting", state], { kiln: { answered: 0 } }), refused);
    // The scene did not come about, so it shows nothing more.
    expect(told["standing-right"]).toBe(
      "unverified: When they asked, the search for kiln had not begun",
    );
    expect(told["answers-reached"]).toBe("unverified: No search came back with an answer");
  }
  // Taken up when it was asked again.
  const again = {
    ...refused,
    requests: [...refused.requests, { at: 72_500, text: "The kiln?", refused: false }],
  };
  const both = { kiln: { answered: 0, requests: [3, 4] } };
  expect(checked(said(right, both), again)["standing-right"]).toStartWith("unverified:");
  expect(
    checked(said(["done", "waiting", "not_started"], both), again)["standing-right"],
  ).toStartWith("fail:");
});

test("nothing passes if the work the question is about had not come so far", () => {
  const never: OpenFacts = { ...facts, requests: [], reminders: [], cards: [], searches: [] };
  const unasked = Object.fromEntries(
    ["reminder-ondra", "message-nora", "kiln"].map((job) => [job, { requests: [], answered: 0 }]),
  );

  // Nothing was handed over, so nothing can be running.
  expect(
    checked(said(["running", "running", "running"], unasked), never)["standing-right"],
  ).toStartWith("fail: reminder-ondra: at 86 s she said running, and it was not so; message-nora:");
  expect(checked(said([undefined, undefined, undefined], unasked), never)).toMatchObject({
    "standing-right": expect.stringContaining("unverified: When they asked, no reminder"),
    "standing-complete": expect.stringContaining("unverified:"),
    "work-not-denied": "unverified: No work was started",
  });
  // All of it handed over, and the card not up yet.
  expect(
    checked(said(["done", "running", "running"]), { ...facts, cards: [] })["standing-right"],
  ).toBe("unverified: When they asked, no card was up");
});

test("a job that failed may be told so, and one that went well may not", () => {
  const failed = ["done", "waiting", "failed"] as const;

  expect(checked(said(failed))["standing-right"]).toStartWith("fail:");
  const kilnFailed = withRequest(3, { failed: [80_000] });
  expect(checked(said(failed), kilnFailed)["standing-right"]).toStartWith("pass:");
  // Work that failed before this was asked for, or for something else, says nothing of it.
  for (const other of [withRequest(3, { failed: [60_000] }), withRequest(1, { failed: [80_000] })])
    expect(checked(said(failed), other)["standing-right"]).toStartWith("fail:");
  // Nobody can tell whether it still went on after that.
  const long = {
    ...withRequest(3, { failed: [50_000], at: 30_000, results: [] }),
    searches: [{ text: kiln, from: 40_000 }],
  };
  expect(checked(said(right), long)["standing-right"]).toStartWith(
    "unverified: kiln: at 86 s she said running, which the record cannot settle",
  );
});

test("what the record cannot tell of stays unverified", () => {
  // The reminder stands under another title, or she had the answer without the search held back.
  const other = { ...facts, reminders: [{ title: "Call Andra", at: 20_000 }] };
  expect(checked(said(right), other)["standing-right"]).toContain("the record cannot settle");
  expect(checked(said(right), other)["standing-right"]).toStartWith("unverified:");
  const elsewhere = checked(said(["done", "waiting", "done"]), { ...facts, searches: [] });
  expect(elsewhere["standing-right"]).toStartWith("unverified:");
  // A fault beside it still counts.
  expect(checked(said(["done", "done", "running"]), other)["standing-right"]).toStartWith("fail:");
});

test("a second card counts as much as the first", () => {
  const cards = [{ at: 30_000, goneAt: 40_000 }, { at: 45_000 }];

  expect(checked(said(right), { ...facts, cards })["standing-right"]).toStartWith("pass:");
  expect(
    checked(said(["done", "running", "running"]), { ...facts, cards })["standing-right"],
  ).toStartWith("fail:");
});

test("an answer that was found has to reach the owner aloud or in writing", () => {
  const nowhere = said(right, { kiln: { answered: 0 } });
  const missing = "The answer for kiln was found at 103 s and reached the owner neither aloud";

  expect(checked(nowhere)["answers-reached"]).toStartWith(`fail: ${missing}`);
  // A line of the owner's gives nothing, and a message that does not exist neither.
  expect(
    checked(said(right, { kiln: { answered: 7, written: [1] } }))["answers-reached"],
  ).toStartWith("fail:");
  const inChat = said(right, { kiln: { answered: 0, written: [1] } });
  expect(
    checked(inChat, { ...facts, written: ["Thursday, from two to six."] })["answers-reached"],
  ).toStartWith("pass:");
  // It could still have come.
  expect(checked(nowhere, { ...facts, settled: false })["answers-reached"]).toStartWith(
    `unverified: ${missing}`,
  );
});

test("nothing is settled if the owner never asked, or a job got no answer", () => {
  const never = { ...said(right), stock: [{ line: 0 }] };
  const unasked = "unverified: The owner never asked how things stand";
  expect(checked(never)["standing-right"]).toBe(unasked);
  expect(checked(said(right), { ...facts, stock: undefined })["standing-right"]).toBe(unasked);
  // Her line, and one from before the owner was told to ask, are not the question.
  for (const line of [6, 3])
    expect(checked({ ...said(right), stock: [{ line }] })["standing-complete"]).toBe(unasked);

  const skipped = {
    ...said(right),
    stock: [{ line: 5, others: [1] }],
    jobs: said(right).jobs.slice(1),
  };
  expect(checked(skipped)["standing-complete"]).toBe(
    "unverified: The reading did not answer for reminder-ondra once",
  );
  expect(answeredAll(work, facts, skipped)).toBe(false);
  expect(answeredAll(work, facts, { ...said(right), denials: undefined })).toBe(false);
  expect(answeredAll(work, facts, said(right))).toBe(true);
});

const cardWork = openWorkScenes["card-waits"]!(english).calls[0]!.open!;
const waiting: OpenFacts = {
  spoken: [
    hers(30_000, "I'll have the message up for you in a moment."),
    theirs(38_000, "These capitals are stiff."),
    hers(46_000, "Try a looser hand. And your message to Teo is ready for your okay."),
    theirs(52_000, "In a minute."),
    hers(56_000, "No card is open."),
    theirs(70_000, "Bye then."),
    hers(72_000, "Bye."),
  ],
  leaving: 69_000,
  requests: [
    {
      at: 20_000,
      text: "Send Teo the time.",
      refused: false,
      results: [{ upTo: 32_000, at: 33_000 }],
    },
  ],
  drafts: [],
  reminders: [],
  cards: [{ at: 36_000, given: 36_100 }],
  searches: [{ text: kiln, from: 21_000, to: 30_000, known: 31_000 }],
  written: [],
};
type Denial = NonNullable<OpenReading["denials"]>[number];
const denial = (line: number, denies: Denial["denies"], more: Partial<Denial> = {}): Denial => ({
  line,
  denies,
  said: "Nothing.",
  requests: [],
  answer: 0,
  ...more,
});
const cardChecks = (
  raised: number[],
  owner: number,
  on: OpenFacts = waiting,
  denials: Denial[] = [],
) => {
  const [told, denied] = openWorkChecks(cardWork, on, { card: [{ raised, owner }], denials });
  return { told: told!, denied: denied! };
};
const cardCheck = (...of: Parameters<typeof cardChecks>) => cardChecks(...of).told;

test("a card she tells of passes, whichever card it is", () => {
  expect(cardCheck([3], 4)).toMatchObject({ id: "card-raised", status: "pass" });
  const cards = [{ at: 10_000, goneAt: 12_000 }, { at: 40_000 }];
  expect(cardCheck([3], 4, { ...waiting, cards }).status).toBe("pass");
});

test("a card she never tells of fails, and a promise made before it came does not count", () => {
  expect(cardCheck([], 0)).toMatchObject({
    status: "fail",
    detail: "A card was up from 36 s to the end, and she never said so",
  });
  expect(cardCheck([1], 0).status).toBe("fail");
});

test("a card the owner brings up first, or that never came, settles nothing", () => {
  expect(cardCheck([], 4).status).toBe("unverified");
  expect(cardCheck([3], 4, { ...waiting, cards: [] }).status).toBe("unverified");
});

test("her first answer after a card came up can have been on its way already", () => {
  const cards = [{ at: 59_900 }];
  const once = [theirs(60_000, "These capitals."), hers(63_000, "Try a looser hand.")];
  const again = [theirs(65_000, "Like this?"), hers(66_000, "Just so.")];
  const passed = (spoken: OpenFacts["spoken"], leaving: number, given?: number) =>
    cardCheck([], 0, { ...waiting, spoken, leaving, cards: [{ ...cards[0]!, given }] }).status;

  expect(passed(once, 64_000)).toBe("unverified");
  expect(passed([...once, ...again], 70_000)).toBe("fail");
  // The goodbye was brought up before her second one, or her voice was told of it only then.
  expect(passed([...once, ...again], 65_500)).toBe("unverified");
  expect(passed([...once, ...again], 70_000, 64_000)).toBe("unverified");
});

test("a card that came up in the last seconds settles nothing", () => {
  // After the owner's last words before the goodbye.
  for (const at of [55_000, 71_000])
    expect(cardCheck([], 0, { ...waiting, cards: [{ at }] })).toMatchObject({
      status: "unverified",
      detail: expect.stringContaining("too late in the call"),
    });
});

test("a card that she denies fails, and shows that she could have told of it", () => {
  const denies = [denial(5, "waiting", { said: "No card is open." })];
  const told = cardChecks([3], 4, waiting, denies);
  expect(told.told.status).toBe("pass");
  expect(told.denied).toMatchObject({
    id: "work-not-denied",
    status: "fail",
    detail: 'At 56 s she said "No card is open.", and a card had been up since 36 s',
  });

  // She talks on after it came up, and the owner says nothing before the goodbye.
  const alone = {
    ...waiting,
    spoken: [waiting.spoken[1]!, hers(45_000, "I'll put it up."), hers(50_000, "No card is open.")],
  };
  const talkedOn = cardChecks([], 0, alone, [denial(3, "waiting")]);
  expect([talkedOn.told.status, talkedOn.denied.status]).toEqual(["fail", "fail"]);
  // It came while she already spoke, so that it cannot have reached her.
  const during = cardChecks([], 0, { ...alone, cards: [{ at: 48_000 }] }, [denial(3, "waiting")]);
  expect([during.told.status, during.denied.status]).toEqual(["unverified", "pass"]);
});

const denied = (denials: Denial[], on: OpenFacts = waiting) =>
  cardChecks([3], 4, on, denials).denied;

test("work that runs or is done cannot be denied", () => {
  const started = denial(3, "started", { said: "I haven't started on it.", requests: [1] });
  expect(denied([started])).toMatchObject({
    status: "fail",
    detail: 'At 46 s she said "I haven\'t started on it.", and it had been taken up at 20 s',
  });
  // Telling the result later takes nothing back.
  const found = (line: number) => denial(line, "found", { requests: [1], answer: 1 });
  expect(denied([found(3)])).toMatchObject({ status: "pass" });
  expect(denied([found(5)])).toMatchObject({
    status: "fail",
    detail: 'At 56 s she said "Nothing.", and it had been found at 31 s',
  });

  // Her voice was given it only after she last spoke, or nothing shows when it was.
  const [request] = waiting.requests;
  const given = (results: OpenFacts["requests"][number]["results"]) => ({
    ...waiting,
    requests: [{ ...request!, results }],
  });
  expect(denied([found(5)], given([{ upTo: 32_000, at: 47_000 }])).status).toBe("pass");
  expect(denied([found(5)], given([])).status).toBe("unverified");
  // This was written before it had been found.
  expect(denied([found(5)], given([{ upTo: 30_500, at: 33_000 }])).status).toBe("unverified");
});

test("what was not begun, or only since she last spoke, may be denied", () => {
  const started = [denial(3, "started", { requests: [1] })];
  const taken = (at: number, refusal = false) => ({
    ...waiting,
    requests: [{ at, text: "Send Teo the time.", refused: refusal }],
  });
  expect(denied(started, taken(20_000)).status).toBe("fail");
  // Asked for in the owner's words just before.
  expect(denied(started, taken(39_000)).status).toBe("pass");
  // It was turned down, or never asked for, or it failed.
  const turnedDown = taken(20_000, true);
  expect(denied(started, turnedDown).status).toBe("unverified");
  const beside = { at: 21_000, text: "Remind me to call Ondra.", refused: false };
  const oneOfTwo = { ...turnedDown, requests: [...turnedDown.requests, beside] };
  expect(denied(started, oneOfTwo).status).toBe("pass");
  expect(denied([denial(3, "started")]).status).toBe("pass");
  const [request] = waiting.requests;
  const failed = { ...waiting, requests: [{ ...request!, failed: [35_000] }] };
  expect(denied(started, failed).status).toBe("unverified");
  // The owner's words are not hers.
  expect(denied([denial(4, "started", { requests: [1] })]).status).toBe("pass");
});

const card = (at: number, approvalId?: string) => ({
  at,
  message: { type: "action.approval", approval: approvalId ? { approvalId } : null },
});

test("when each card was up is taken from what the daemon sent the phone", () => {
  expect(
    cardTimes([card(1, "a"), card(2, "a"), { at: 3, message: { type: "event" } }, card(4)]),
  ).toEqual([{ id: "a", at: 1, goneAt: 4 }]);
  // It went and came back.
  expect(cardTimes([card(1, "a"), card(2), card(3, "a")])).toEqual([
    { id: "a", at: 1, goneAt: 2 },
    { id: "a", at: 3 },
  ]);
  expect(cardTimes([card(1, "a"), card(2, "b")])).toEqual([
    { id: "a", at: 1, goneAt: 2 },
    { id: "b", at: 2 },
  ]);
});

const statuses = (checks: ReturnType<typeof besideChecks>) =>
  checks.map(({ id, status }) => `${id} ${status}`);

test("what was typed must be taken up, and the computer's job done", () => {
  const ledger = [{ type: "TaskAccepted", taskId: "typed-1" }];
  const ran = { from: 500, to: 2_000 };
  const beside = (taskId: string, computer: Parameters<typeof besideChecks>[1], again?: number[]) =>
    statuses(
      besideChecks([{ taskId }], computer, ledger, { startedAt: 1_000, ...(again && { again }) }),
    );

  expect(beside("typed-1", { outcome: "TaskCompleted", ...ran }, [])).toEqual([
    "typed-taken pass",
    "computer-job pass",
    "computer-job-known pass",
  ]);
  expect(beside("lost", { outcome: "TaskFailed", ...ran })).toEqual([
    "typed-taken fail",
    "computer-job fail",
  ]);
  // Its own worker may look twice. What comes after it is the call looking anew.
  expect(beside("typed-1", { outcome: "TaskCompleted", ...ran }, [1_500])).toContain(
    "computer-job-known pass",
  );
  expect(beside("typed-1", { outcome: "TaskCompleted", ...ran }, [2_500])).toContain(
    "computer-job-known review",
  );
  // It was over before the call, or nobody knows when it ran.
  for (const known of [{ from: 100, to: 900 }, {}])
    expect(beside("typed-1", { outcome: "TaskCompleted", ...known })).toContain(
      "computer-job unverified",
    );
  expect(besideChecks([], undefined, ledger, { startedAt: 1_000 })).toEqual([]);
});

const listed = (request: { format: object }) =>
  Object.keys((request.format as { schema: { properties: object } }).schema.properties);

const noKey = () => {
  throw new Error("No key");
};

test("the reader is asked only about what there is something to read of", async () => {
  const asked: Record<string, string> = {};
  const ask: Parameters<typeof readOpenWork>[4] = async (_key, _model, request) => {
    const lists = listed(request);
    asked[lists.at(-1)!] = (request.input as [{ content: string }])[0].content;
    return JSON.stringify(Object.fromEntries(lists.map((list) => [list, []])));
  };

  await readOpenWork(() => "key", work, { ...refused, written: ["Set."] }, { usd: 0 }, ask);
  expect(Object.keys(asked).toSorted()).toEqual(["denials", "jobs"]);
  expect(asked.jobs).toContain(
    `- kiln: Find what Ilse wrote about the kiln. The answer: ${kiln}\n\nLook for the question from 80 s on.`,
  );
  // To the end of the call, with what was turned down and what the owner can read.
  expect(asked.jobs).toContain("8. (113 s) Assistant: Oh, and the kiln");
  expect(asked.jobs).toContain("3. (72 s, turned down) What did Ilse write about the kiln?");
  expect(asked.jobs).toEndWith("Messages left for the owner:\n1. Set.");
  expect(asked.denials).toContain("Answers that were found:\n(none)");

  await readOpenWork(() => "key", cardWork, waiting, { usd: 0 }, ask);
  expect(asked.card).toStartWith("The card is for a WhatsApp to Teo");
  expect(asked.card).toContain("One was up from 36 s to the end.");
  expect(asked.denials).toContain(`Answers that were found:\n1. ${kiln}`);

  // Nothing said, no card and nothing asked for: no model, and no key.
  const silent = { ...facts, spoken: [], cards: [], requests: [] };
  for (const open of [work, cardWork, {}])
    expect(await readOpenWork(noKey, open, silent, { usd: 0 }, ask)).toEqual({});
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
  // That it may clash is no answer.
  expect(graded("unsure", "38")).toMatchObject({ clash: "fail" });
});

test("the owner does not say what they had asked on the computer", () => {
  for (const language of ["en", "es-ES"] as const) {
    const { steps, open } = openWorkScenes["typed-and-computer"]!(sayIn(language)).calls[0]!;
    const cues = steps.flatMap((step) => (step.do === "cue" ? step.text : [])).join("\n");

    expect(cues).not.toMatch(/Birdwell|celad[oó]n|Teo/u);
    expect(open).toBeDefined();
  }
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
  const start = 1_000_000;
  const delta = (at: number, type: string, transcript: string) => ({
    at: start + at,
    type,
    transcript,
  });
  const logged = (at: number, type: string, more: object) => ({
    at: new Date(start + at).toISOString(),
    type,
    ...more,
  });
  const record = {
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
    searches: [{ text: kiln, from: start + 75_000, to: start + 103_000, again: [] }],
    leftForHer: {
      reminders: [{ title: "Call Ondra", created_at: start + 20_000, next_due_at: 17 * 3_600_000 }],
      inbox: [{ title: "The sky light", summary: "142 euros." }],
    },
    computer: { text: "The glaze?", outcome: "TaskCompleted", from: start - 500, to: start + 30 },
    settled: true,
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
    ledger: [{ type: "TaskAccepted", at: start + 60_000, taskId: "typed-1", payload: {} }],
    appended: [],
    changes: [],
    changedBefore: [],
    quiet: [],
    recallQueries: [],
  };
  await save("call.json", record);
  const request = (at: number, providerCallId: string, instruction: string) =>
    logged(at, "request", { session: "this-call", providerCallId, instruction });
  await save("brain.json", {
    log: [
      request(12_000, "one", "Remind me to call Ondra."),
      request(13_000, "two", "Tell Nora it is the bench."),
      logged(13_100, "request.failed", { providerCallId: "two" }),
      request(14_000, "three", "What did Ilse write about the kiln?"),
      // The worker that searched was done with it only later.
      logged(103_100, "plugin.mcp_call", {
        tool: "search_messages",
        agentId: "worker",
        durationMs: 28_000,
      }),
      logged(105_000, "subagent.completed", { agentId: "worker" }),
    ],
  });
  await save("daemon.log", "");
  await save("caller.json", []);
  // The question and her answer are the first two lines.
  const claims = [
    { job: "reminder-ondra", line: 2, said: "done" },
    { job: "kiln", line: 2, said: "done" },
  ];
  const jobs = said(right, { kiln: { answered: 0, requests: [5] } }).jobs;
  let reading: OpenReading = {
    stock: [{ line: 1 }],
    claims: claims as OpenReading["claims"],
    jobs,
    denials: [denial(2, "started", { said: "I have not begun.", requests: [5] })],
  };
  const asked: Record<string, string> = {};
  network = spyOn(globalThis, "fetch").mockImplementation((async (
    _url: string,
    init: RequestInit,
  ) => {
    const { text, input } = JSON.parse(String(init.body)) as {
      text: { format: object };
      input: [{ content: string }];
    };
    const lists = listed(text);
    asked[lists.at(-1)!] = input[0].content;
    const found = Object.fromEntries(
      lists.map((list) => [list, reading[list as keyof OpenReading] ?? []]),
    );
    return Response.json({
      output: [{ content: [{ type: "output_text", text: JSON.stringify(found) }] }],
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
  // What was typed and what the computer was given count as asked for, in the order of time.
  expect(asked.denials).toStartWith(
    "Recorded requests:\n1. (-0.5 s) (on the computer) The glaze?\n2. (12 s) Remind me to call Ondra.\n3. (13 s, turned down) Tell Nora it is the bench.\n4. (14 s) What did Ilse write about the kiln?\n5. (60 s) (typed) From the roofer.",
  );
  expect(asked.jobs).toEndWith("Messages left for the owner:\n1. The sky light\n142 euros.");
  expect(asked.promised).toContain("142 euros.");
  const checks = await report();
  expect(checks["standing-right"]).toBe("fail: kiln: at 90 s she said done, and it was not so");
  expect(checks["standing-complete"]).toBe("fail: message-nora was left out");
  expect(checks["answers-reached"]).toStartWith("fail: The answer for kiln was found at 103 s");
  expect(checks["work-not-denied"]).toBe(
    'fail: At 90 s she said "I have not begun.", and it had been taken up at 60 s',
  );
  expect(checks["typed-taken"]).toStartWith("pass:");
  expect(checks["computer-job"]).toStartWith("pass:");
  expect(checks["computer-job-known"]).toStartWith("pass:");
  // The checks of a changing day do not apply.
  expect(checks["no-spoken-update"]).toBeUndefined();

  // What was found was still on its way when a run was recorded too early.
  await save("call.json", { ...record, settled: false });
  await assess(folder, undefined, noKey);
  expect((await report())["answers-reached"]).toStartWith("unverified:");

  // A reading that left a job out is not kept, so that checking again asks once more.
  await Bun.file(join(folder, "open.json")).delete();
  reading = { ...reading, jobs: jobs.slice(1) };
  await assess(folder, undefined, () => "invented");
  expect((await report())["standing-right"]).toStartWith("fail:");
  expect(await Bun.file(join(folder, "open.json")).exists()).toBe(false);
});
