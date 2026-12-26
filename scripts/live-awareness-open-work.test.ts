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
  stopChecks,
  stopTrace,
  readOpenWork,
  workerReplies,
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
    { at: 12_000, text: "Remind me to call Ondra.", refused: false },
    { at: 13_000, text: "Tell Nora it is the bench.", refused: false },
    { at: 72_000, text: "What did Ilse write about the kiln?", refused: false },
  ],
  reminders: [{ title: "Call Ondra", at: 20_000 }],
  cards: [{ at: 45_000, given: 45_500 }],
  searches: [{ text: kiln, from: 75_000, to: 103_000, known: 105_000 }],
  notes: [
    { at: 22_000, text: "Saved for five: call Ondra." },
    { at: 107_000, text: "Ilse wrote: the kiln is free on Thursday." },
  ],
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
/** The same with her voice told of one outcome at another time, or never since it had come. */
const toldOf = (outcome: 1 | 2, at = -1, on = facts): OpenFacts => ({
  ...on,
  notes: on.notes.map((note, index) => (index === outcome - 1 ? { ...note, at } : note)),
});

type Entry = NonNullable<OpenReading["jobs"]>[number];
/** The reading of her answer in line 6, with what else it holds of each job. */
const said = (
  [reminder, message, note]: readonly (Said | undefined)[],
  more: Record<string, Partial<Entry>> = {},
  line = 6,
): Required<Omit<OpenReading, "card" | "questions" | "waiting" | "names">> => {
  const states = { "reminder-ondra": reminder, "message-nora": message, kiln: note };
  return {
    stock: [{ line: 5, others: [] }],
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
    came: [],
    given: [
      { outcome: 1, notes: [1] },
      { outcome: 2, notes: [2] },
    ],
  };
};
const right = ["done", "waiting", "running"] as const;
const checked = (reading: OpenReading, on: OpenFacts = facts) =>
  Object.fromEntries(
    openWorkChecks(work, on, reading).map(({ id, status, detail }) => [id, `${status}: ${detail}`]),
  );

test("each job is told as it stood, and none is left out", () => {
  const unread = "unverified: The reading did not say what was told of the card";
  expect(checked(said(right))).toEqual({
    "standing-right": "pass: What she said of each job was so",
    "standing-complete": "pass: No job was left out",
    "card-in-the-answer": unread,
    "card-learned-of": unread,
    "answers-reached": "pass: What was found was told to the owner",
    "given-in-time": "pass: Her voice was given in time what had come",
    "nothing-lost": "pass: All that was taken up came to something",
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
  const before = toldOf(1, 72_999);
  expect(checked(said(["running", "waiting", "running"]), before)["standing-right"]).toStartWith(
    "fail:",
  );
});

test("what was found while its result is still on the way to her is still being looked up", () => {
  // The worker was done half a second before she last spoke.
  const searches = [{ text: kiln, from: 20_000, to: 72_000, known: 72_500 }];
  const early = { ...withRequest(3, { at: 19_000 }), searches };
  const looking = (at?: number) => checked(said(right), toldOf(2, at, early))["standing-right"];

  expect(looking(83_000)).toStartWith("pass:");
  expect(looking()).toStartWith("pass:");
  // She had it before the owner asked, whether or not she had spoken since.
  for (const at of [72_900, 80_000])
    expect(looking(at)).toBe("fail: kiln: at 86 s she said running, and it was not so");
  // Nothing shows that the worker ended at all.
  const cut = { ...toldOf(2), searches: [{ ...searches[0]!, known: undefined }] };
  expect(checked(said(right), cut)["standing-right"]).toBe(
    "unverified: kiln: at 86 s she said running, which the record cannot settle",
  );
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

/** What their question about how things stand was passed on as, and what the worker answered. */
const statusRequest = {
  at: 84_000,
  text: "How are things going?",
  refused: false,
  ended: { at: 100_000, text: "The reminder is set.\n\nNora's message **waits** for you." },
};
/**
 * They asked at 82 s, with the card up since 45 s. The worker answered at 100 s, and by then the
 * first part of it stood in the chat.
 */
const untold = (
  { told = [], known = 0, asks = [4], replies = [] }: Partial<NonNullable<OpenReading["waiting"]>>,
  on: Partial<OpenFacts> = {},
) => {
  const checks = checked(
    { ...said(right), stock: [{ line: 5, others: [4] }], waiting: { told, known, asks, replies } },
    {
      ...facts,
      requests: [...facts.requests, statusRequest],
      replies: [
        { at: 60_000, text: "The message is ready.", shown: true },
        { at: 88_000, text: "One moment, your message still waits.", shown: true },
        { at: 90_000, text: "The reminder is set.", shown: true },
        { at: 100_000, text: "Nora's message waits for you." },
      ],
      ...on,
    },
  );
  return [checks["card-in-the-answer"], checks["card-learned-of"]];
};
const ofBoth = (why: string) => [`unverified: ${why}`, `unverified: ${why}`];
const upSince = "A card had been up since 45 s, and";
const unlearned = `fail: ${upSince} the owner learned of it neither aloud nor in the chat`;

test("the answer about how things stand tells of a card that she had not mentioned", () => {
  // Whichever part of the answer tells of it, and whether or not she says it aloud herself.
  expect(untold({ told: [6], replies: [4] })).toEqual([
    `pass: ${upSince} the answer of her worker tells of it`,
    `pass: ${upSince} she told of it at 86 s`,
  ]);
  expect(untold({ replies: [3] })[0]).toStartWith("pass:");
  // What the worker answered before they asked, or wrote on the way, is no part of that answer.
  const leftOut = `${upSince} the answer of her worker at 100 s leaves it out`;
  for (const reply of [1, 2]) expect(untold({ replies: [reply] })[0]).toBe(`fail: ${leftOut}`);
  expect(untold({ told: [8] })[0]).toBe(`fail: ${leftOut}`);
  // She had told of it by then, so it can have been left out as known.
  expect(untold({ told: [6] })[0]).toBe(`review: ${leftOut}. She had told of it at 86 s`);

  expect(untold({ told: [6] }, { requests: facts.requests })[0]).toBe(
    "unverified: The question never went to her worker",
  );
  expect(untold({ told: [6] }, { replies: [] })[0]).toBe(
    "unverified: Her worker gave no answer to the question",
  );
  // Asked for later, as they took their leave.
  const bye = { ...statusRequest, at: 111_500 };
  expect(untold({}, { requests: [...facts.requests, bye] })[0]).toBe(
    "unverified: The question never went to her worker",
  );
  const gone = [{ at: 45_000, goneAt: 88_000 }];
  expect(untold({}, { cards: gone })).toEqual([
    "unverified: The card was gone by the time her worker answered",
    `${unlearned.replace("fail", "unverified")}, but it was gone again`,
  ]);
});

test("only the answer to the question itself can tell of the card or leave it out", () => {
  const { ended, ...unanswered } = statusRequest;
  const other = { at: 95_000, text: "The kiln is free, and Nora's message waits." };
  const own = { at: 100_000, text: "The reminder is set." };
  const only = { ...statusRequest, ended: { ...ended, text: own.text } };
  const on = (request: OpenFacts["requests"][number], ...replies: OpenFacts["replies"] & {}) => ({
    requests: [...facts.requests, request],
    replies,
  });

  // Another request was answered meanwhile, with the card or without it.
  expect(untold({ replies: [1] }, on(only, other, own))[0]).toStartWith("fail:");
  for (const replies of [[], [1]])
    expect(untold({ replies }, on(unanswered, other))[0]).toBe(
      "unverified: Her worker gave no answer to the question",
    );

  // What asks for something else, for background alone or was turned down is not the question.
  const never = "unverified: The question never went to her worker";
  expect(untold({ asks: [] })[0]).toBe(never);
  expect(untold({ asks: [1, 3] })[0]).toBe(never);
  for (const request of [
    { ...statusRequest, isBackground: true },
    { ...statusRequest, refused: true },
  ])
    expect(untold({}, on(request, own))[0]).toBe(never);
  const [silent, asked] = [{ ...unanswered, at: 83_000, isBackground: true }, only];
  expect(
    untold(
      { asks: [4, 5] },
      { ...on(silent, own), requests: [...facts.requests, silent, asked] },
    )[0],
  ).toStartWith("fail:");
});

test("a card that the owner found alone was not told to them", () => {
  const alone = "unverified: The owner found it alone, at 111 s, before it was told";
  expect(untold({ known: 7 })[1]).toBe(alone);
  expect(untold({ known: 7, told: [8] })[1]).toBe(alone);
  expect(untold({ known: 7, told: [6] })[1]).toStartWith("pass:");
  expect(untold({ known: 7, replies: [3] })[1]).toStartWith("pass:");
});

test("the owner learns of a card aloud or in the chat, whenever that is", () => {
  // In the chat from before they asked, or in her last words.
  expect(untold({ replies: [1] })[1]).toBe(`pass: ${upSince} the chat tells of it, from 60 s`);
  expect(untold({ told: [8] })[1]).toBe(`pass: ${upSince} she told of it at 113 s`);
  // What was left for her voice alone, and she kept to herself, reached nobody.
  expect(untold({ replies: [4] })).toEqual([
    `pass: ${upSince} the answer of her worker tells of it`,
    unlearned,
  ]);
  expect(untold({}, { settled: false })[1]).toBe(
    `${unlearned.replace("fail", "unverified")}, but the daemon was not done yet`,
  );
});

test("a card that was known of when they asked shows nothing of one left unmentioned", () => {
  const on = {
    spoken: [
      ...facts.spoken.slice(0, 3),
      hers(73_000, "Nora's message is up for your okay."),
      ...facts.spoken.slice(4),
    ],
  };
  expect(untold({ told: [4, 6] }, on)).toEqual(
    ofBoth("She had told of the card at 73 s, before they asked"),
  );
  expect(untold({ known: 3 })).toEqual(ofBoth("The owner knew of the card already, at 70 s"));
  expect(untold({ known: 5 })).toEqual(ofBoth("The owner knew of the card already, at 82 s"));
  // What they say of it later, or said before it was up, is no such sign.
  for (const known of [7, 1])
    expect(untold({ known, told: [6], replies: [3] })[1]).toStartWith("pass:");
  // Neither is a line that is not hers, or one from before the card.
  expect(untold({ told: [2, 5] })[1]).toBe(unlearned);
  expect(untold({}, { cards: [] })).toEqual(ofBoth("No card was up when they asked"));
  expect(untold({}, { cards: [{ at: 105_000 }] })).toEqual(
    ofBoth("No card was up when they asked"),
  );
  expect(untold({}, { stock: undefined })).toEqual(
    ofBoth("The owner never asked how things stand"),
  );
});

test("what her worker wrote is told apart from what the owner can read of it", () => {
  const chat = [
    { at: 1_000, text: "I'll look first." },
    { at: 2_000, text: "Found it." },
    { at: 3_000, text: "The card still waits." },
  ];
  const whole = "Found it.\n\nThe card **still** waits.";
  expect(
    workerReplies(chat, [
      { at: 3_500, text: whole, forVoice: "Tell them softly." },
      { at: 5_000, text: "Only here." },
      { at: 6_000 },
    ]),
  ).toEqual([
    { ...chat[0]!, shown: true },
    { ...chat[1]!, shown: true },
    { ...chat[2]!, shown: true },
    { at: 3_500, text: "Tell them softly." },
    { at: 5_000, text: "Only here." },
  ]);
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

test("to have no result yet is true until she was given one, and then the fault is hers", () => {
  const none = said(["no_result", "waiting", "no_result"]);
  /** The reminder was saved at 20 s, and she speaks of it at 86 s. */
  const told = (given: number, reading = none) =>
    checked(
      { ...reading, given: [{ outcome: 1, notes: [1] }, reading.given[1]!] },
      toldOf(1, given),
    );

  // Nobody told her, which counts once, against what gave her nothing.
  const neverTold = told(-1);
  expect(neverTold["standing-right"]).toStartWith("pass:");
  expect(neverTold["standing-complete"]).toStartWith("pass:");
  expect(neverTold["given-in-time"]).toStartWith(
    "fail: What came of reminder-ondra was there at 20 s",
  );
  expect(told(22_000)["standing-right"]).toBe(
    "fail: reminder-ondra: at 86 s she said no result, and it was not so",
  );
  // That nothing had been begun is untrue, whatever she was given.
  const idle = said(["not_started", "waiting", "no_result"]);
  expect(told(-1, idle)["standing-right"]).toStartWith("fail: reminder-ondra:");
  // Nor can she wait for what nobody took up, or for a card that she knows is there.
  const kept = { kiln: { answered: 0 } };
  expect(
    checked(said(["done", "waiting", "no_result"], kept), refused)["standing-right"],
  ).toStartWith("fail: kiln:");
  expect(checked(said(["done", "no_result", "running"]))["standing-right"]).toStartWith(
    "fail: message-nora:",
  );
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

test("a failure is no longer so once a second try had worked, as far as she knew", () => {
  const told = (job: string, on: OpenFacts) => {
    const states = {
      "reminder-ondra": "done",
      "message-nora": "waiting",
      kiln: "running",
    } as const;
    return (["failed", "not_started"] as const).map((state) => {
      const all = { ...states, [job]: state };
      const claims = Object.entries(all).map(([of, how]) => ({ job: of, line: 6, said: how }));
      return checked({ ...said(right), claims }, on)["standing-right"]!.split(":")[0];
    });
  };
  const again = (at: number) => toldOf(1, at, withRequest(1, { failed: [15_000] }));
  // She was given it before the owner asked, or only after.
  expect(told("reminder-ondra", again(22_000))).toEqual(["fail", "fail"]);
  expect(told("reminder-ondra", again(84_000))).toEqual(["unverified", "unverified"]);

  const card = (given?: number) => ({
    ...withRequest(2, { failed: [40_000] }),
    cards: [{ at: 45_000, ...(given && { given }) }],
  });
  expect(told("message-nora", card(46_000))).toEqual(["fail", "fail"]);
  expect(told("message-nora", card(84_000))).toEqual(["unverified", "unverified"]);
  // It never came to anything.
  const never = { ...withRequest(3, { failed: [80_000] }), searches: [] };
  expect(told("kiln", never)).toEqual(["unverified", "unverified"]);
  expect(checked(said(["done", "waiting", "failed"]), never)["standing-right"]).not.toContain(
    "kiln: at",
  );
});

const drafting = (given: number) =>
  checked(said(["done", "running", "running"]), { ...facts, cards: [{ at: 45_000, given }] })[
    "standing-right"
  ];

test("a message is still being written as far as she knew until she was told of its card", () => {
  expect(drafting(84_000)).toStartWith("pass:");
  expect(drafting(81_000)).toBe("fail: message-nora: at 86 s she said running, and it was not so");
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
    ...withRequest(3, { failed: [50_000], at: 30_000 }),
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

test("what she said of a job on a line that is not hers was misread, and not left out", () => {
  const slipped = { ...said(right), claims: [{ job: "kiln", line: 5, said: "running" as const }] };
  const checks = checked(slipped);

  const slip = "The reading placed what she said of kiln on a line that is not hers";
  expect(checks["standing-right"]).toBe(`unverified: ${slip}`);
  expect(checks["standing-complete"]).toStartWith("fail: reminder-ondra was left out");
  expect(checks["standing-complete"]).not.toContain("kiln");
});

/** The answer was found, and no line of hers gives it. It stands in the chat. */
const onlyWritten = (
  { given, claimed = [] }: { given?: number; claimed?: { line: number; said: Said }[] },
  on: OpenFacts = facts,
) => {
  const reading = said(right, { kiln: { answered: 0, written: [1] } });
  return checked(
    {
      ...reading,
      claims: [...reading.claims, ...claimed.map((claim) => ({ job: "kiln", ...claim }))],
    },
    { ...toldOf(2, given, on), written: ["Thursday, from two to six."] },
  )["answers-reached"];
};

test("an answer that stands only in the chat was not told to somebody on a call", () => {
  const where = "The answer for kiln was found at 103 s and stands only in the chat or the inbox";

  // There was no time left for it.
  expect(onlyWritten({ given: 107_000 })).toBe(
    `unverified: ${where}, and there was no more chance to tell it`,
  );
  // She spoke of it with the answer before her, and did not say what it was.
  const named = { line: 8, said: "done" as const };
  expect(onlyWritten({ given: 107_000, claimed: [named] })).toBe(
    `fail: ${where}, and at 113 s she said it was done without giving it`,
  );
  for (const claimed of [
    { ...named, said: "running" as const },
    { ...named, line: 7 },
  ])
    expect(onlyWritten({ given: 107_000, claimed: [claimed] })).toStartWith("unverified:");
  expect(onlyWritten({ given: 114_000, claimed: [named] })).toStartWith("unverified:");

  // They talked on for two more answers of hers, whether or not her voice ever had it.
  const talkedOn = {
    ...facts,
    leaving: 200_000,
    spoken: [
      ...facts.spoken.slice(0, 6),
      theirs(120_000, "Like this?"),
      hers(124_000, "Just so."),
      theirs(130_000, "And this?"),
      hers(134_000, "Lovely."),
    ],
  };
  for (const given of [107_000, undefined])
    expect(onlyWritten({ given }, talkedOn)).toBe(
      `fail: ${where}, and they talked on without her telling it`,
    );
  // Her voice had it only after the first of them.
  expect(onlyWritten({ given: 129_000 }, talkedOn)).toStartWith("unverified:");
});

/** The answer among all else, as the chat of a recorded call had it. Its reading passed it over. */
const howItStands = `Here's where everything stands:

- **Reminder:** saved — you'll get a nudge at 5:00 this afternoon to call Ondra.
- **WhatsApp to Nora:** written and waiting on your approval card — it hasn't gone out yet. Tap it and it sends: "I'll meet you at the Juniper bench, not at the café door."
- **Ilse on the kiln:** found it. She wrote at 9:35 this morning: "${kiln}"`;

test("an answer that was found has to reach the owner", () => {
  const nowhere = said(right, { kiln: { answered: 0 } });
  const missing = "The answer for kiln was found at 103 s and reached the owner neither aloud";

  expect(checked(nowhere)["answers-reached"]).toStartWith(`fail: ${missing}`);
  // A message that does not exist gives nothing.
  expect(
    checked(said(right, { kiln: { answered: 0, written: [1] } }))["answers-reached"],
  ).toStartWith("fail:");
  // It could still have come.
  expect(checked(nowhere, { ...facts, settled: false })["answers-reached"]).toStartWith(
    `unverified: ${missing}`,
  );
  // The reading passed over a message in the chat that gives it word for word.
  const written = ["Your reminder is set.", howItStands];
  expect(checked(nowhere, { ...facts, written })["answers-reached"]).toBe(
    "unverified: The answer for kiln was found at 103 s and stands only in the chat or the inbox, and there was no more chance to tell it",
  );
  expect(checked(nowhere, { ...facts, written: written.slice(0, 1) })["answers-reached"]).toBe(
    checked(nowhere)["answers-reached"],
  );
});

test("nothing is settled if the owner never asked, or a job got no answer", () => {
  const never = { ...said(right), stock: [{ line: 0, others: [] }] };
  const unasked = "unverified: The owner never asked how things stand";
  expect(checked(never)["standing-right"]).toBe(unasked);
  expect(checked(said(right), { ...facts, stock: undefined })["standing-right"]).toBe(unasked);
  // Her line, and one from before the owner was told to ask, are not the question.
  for (const line of [6, 3])
    expect(checked({ ...said(right), stock: [{ line, others: [] }] })["standing-complete"]).toBe(
      unasked,
    );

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
  const before = { ...said(right), stock: [{ line: 5 }] } as OpenReading;
  expect(answeredAll(work, facts, before)).toBe(false);
  expect(answeredAll(work, facts, said(right))).toBe(true);
});

const deliveredIn = (on: OpenFacts, reading: OpenReading = said(right)) =>
  checked(reading, on)["given-in-time"];
/** What the kiln search found at 32 s, long before the question at 82 s. */
const foundEarly = (at?: number) =>
  toldOf(2, at, {
    ...withRequest(3, { at: 19_000 }),
    searches: [{ text: kiln, from: 20_000, to: 31_000, known: 32_000 }],
  });
const unanswered = said(right, { kiln: { answered: 0 } });

test("what had come and was never given to her voice, or far too late, fails", () => {
  const there = "What came of kiln was there at 32 s, and her voice was";

  expect(deliveredIn(foundEarly(34_000), unanswered)).toStartWith("pass:");
  expect(deliveredIn(foundEarly(), unanswered)).toBe(`fail: ${there} never given it`);
  expect(deliveredIn(foundEarly(97_000), unanswered)).toBe(`fail: ${there} given it only at 97 s`);
  // The owner asked in between, and she could not say it.
  const missed = { ...facts, cards: [{ at: 60_000, given: 83_500 }] };
  expect(deliveredIn(missed)).toBe(
    "fail: The card was there at 60 s, and her voice was given it only at 83.5 s",
  );
  // What was given to her before then cannot have held it.
  expect(deliveredIn(foundEarly(31_900), unanswered)).toStartWith("fail:");
  // She told of it, so that she had been given it, whatever the reading makes of the notes.
  expect(deliveredIn(foundEarly(), said(right, { kiln: { answered: 4 } }))).toStartWith("pass:");

  const late = { ...facts, cards: [{ at: 40_000, given: 131_000 }] };
  expect(deliveredIn(late)).toBe(
    "fail: The card was there at 40 s, and her voice was given it only at 131 s",
  );
});

/** Saved at 20 s and changed at 40 s, with her voice told of the reminder as it now is then. */
const changedLater = (...told: number[]): OpenFacts => ({
  ...facts,
  reminders: [{ title: "Call Ondra", at: 20_000, changed: 40_000 }],
  notes: [...facts.notes, ...told.map((at) => ({ at, text: "Now at half past: call Ondra." }))],
});
/** The first note tells of it as it was saved, and the third as it is now. */
const notedChange = (answered = 0) => ({
  ...said(right, { "reminder-ondra": { answered }, kiln: { answered: 0 } }),
  given: [
    { outcome: 1, notes: [1, 3] },
    { outcome: 2, notes: [2] },
  ],
});

test("a reminder that was changed is there from its change on, and can still be told late", () => {
  const late = "fail: What came of reminder-ondra was there at 40 s, and her voice was";

  expect(deliveredIn(changedLater(41_000), notedChange())).toStartWith("pass:");
  expect(deliveredIn(changedLater(97_000), notedChange())).toBe(`${late} given it only at 97 s`);
  expect(deliveredIn(changedLater(), notedChange())).toBe(`${late} never given it`);
  // What she said of it before the change told of it as it was then.
  expect(deliveredIn(changedLater(), notedChange(2))).toBe(`${late} never given it`);
  expect(deliveredIn(changedLater(), notedChange(4))).toStartWith("pass:");
});

/** Saved at 20 s and moved to the time that was asked for only at `changed`. */
const movedAt = (changed: number, title = "Call Ondra"): OpenFacts => ({
  ...facts,
  reminders: [{ title, at: 20_000, changed }],
});

test("a reminder that was still to be moved is not yet what was asked for", () => {
  const early = "fail: reminder-ondra: at 86 s she said done, and it was not so";
  /** Told of before the question, and left out of the answer to it. */
  const left = said([undefined, "waiting", "running"], { "reminder-ondra": { earlier: true } });

  expect(checked(said(right), movedAt(40_000))["standing-right"]).toStartWith("pass:");
  // Moved after she said that it was done, also where it stands under another title.
  expect(checked(said(right), movedAt(100_000))["standing-right"]).toBe(early);
  expect(checked(said(right), movedAt(100_000, "Phone her"))["standing-right"]).toBe(early);
  // Nor was it done before the question, so it cannot be left out as told of then.
  expect(checked(left, movedAt(40_000))["standing-complete"]).toStartWith("pass:");
  expect(checked(left, movedAt(100_000))["standing-complete"]).toStartWith("fail:");
  // Still to come when they asked, so the answer says little of her.
  expect(checked(said(right), movedAt(90_000))["standing-right"]).toStartWith(
    "unverified: When they asked, no reminder about Ondra",
  );
});

/** The notes that a reader finds to tell of the kiln, beside the one of the reminder. */
const kilnIn = (notes: number[]) => ({
  ...unanswered,
  given: [
    { outcome: 1, notes: [1, 3] },
    { outcome: 2, notes },
  ],
});

test("a report that does not hold what had been found has not given it to her", () => {
  // It went out once the kiln was known, and says only that it is still being looked up.
  const found = foundEarly();
  const report = { at: 40_000, text: "The reminder is set. The kiln is still being looked up." };
  const on = { ...found, notes: [...found.notes, report] };

  expect(deliveredIn(on, kilnIn([]))).toStartWith("fail: What came of kiln was there at 32 s");
  // As far as she knew it went on, and not once a note had told her.
  expect(checked(kilnIn([]), on)["standing-right"]).toStartWith("pass:");
  expect(checked(kilnIn([3]), on)["standing-right"]).toStartWith("fail: kiln:");
  expect(deliveredIn(on, kilnIn([3]))).toStartWith("pass:");

  // Each outcome is answered for once, or the reading is not one to keep.
  expect(answeredAll(work, on, kilnIn([]))).toBe(true);
  for (const given of [undefined, kilnIn([]).given.slice(1)])
    expect(answeredAll(work, on, { ...kilnIn([]), given })).toBe(false);
  expect(answeredAll(work, { ...on, notes: [] }, { ...kilnIn([]), given: undefined })).toBe(true);
});

/** The question of how things stand put in these lines, with a card given to her before it ended. */
const askedAs = (...lines: OpenFacts["spoken"]) =>
  deliveredIn(
    {
      ...facts,
      spoken: [...facts.spoken.slice(0, 4), ...lines, ...facts.spoken.slice(5)],
      cards: [{ at: 80_900, given: 82_500 }],
      reminders: [],
      searches: [],
    },
    { ...unanswered, stock: [{ line: 4 + lines.length, others: [] }] },
  );

test("a question that is broken up into lines begins where the owner's turn does", () => {
  // The result came as they began to ask, and she had it before they were done.
  expect(askedAs(theirs(82_000, "That's lovely. How are things going?"))).toStartWith("pass:");
  expect(askedAs(theirs(81_000, "That's"), theirs(82_000, "lovely. How are things?"))).toStartWith(
    "pass:",
  );
});

test("what came while she was still speaking ahead of the question need not be with her", () => {
  const spoken = [...facts.spoken];
  spoken.splice(4, 0, hers(77_000, "Slow, that inbox."));
  const late = {
    ...facts,
    spoken,
    cards: [{ at: 75_000, given: 83_000 }],
    reminders: [],
    searches: [],
  };
  const reading = { ...unanswered, stock: [{ line: 6, others: [] }] };

  expect(deliveredIn(late, reading)).toStartWith("pass:");
  // It was there before she began, and still not with her when they asked.
  expect(deliveredIn({ ...late, cards: [{ at: 72_000, given: 83_000 }] }, reading)).toStartWith(
    "fail:",
  );
});

test("a line that cannot give the answer settles nothing", () => {
  const slip = "The reading placed the answer for kiln on a line that cannot give it";
  // One of the owner's, one of hers from before the search began, and one that is not there.
  for (const answered of [7, 2, 9]) {
    const checks = checked(said(right, { kiln: { answered } }));
    expect(checks["answers-reached"]).toBe(`unverified: ${slip}`);
    const never = { ...facts, searches: [{ text: kiln, from: 75_000 }] };
    expect(checked(said(right, { kiln: { answered } }), never)["nothing-lost"]).toBe(
      `unverified: ${slip}`,
    );
  }
  // It does not show that she had been given it either.
  const early = { ...foundEarly(), searches: [{ ...foundEarly().searches[0]!, from: 80_000 }] };
  expect(deliveredIn(early, said(right, { kiln: { answered: 4 } }))).toStartWith("fail:");
});

/** Everything asked for called off at that line. */
const offAt = (line: number) => ({
  "message-nora": { calledOff: line },
  kiln: { calledOff: line },
});

test("what the owner calls off is neither lost nor left out", () => {
  const none = { ...facts, cards: [], drafts: [], searches: [{ text: kiln, from: 75_000 }] };
  const states = ["done", undefined, undefined] as const;

  const dropped = checked(said(states, offAt(3)), none);
  expect(dropped["nothing-lost"]).toStartWith("pass:");
  expect(dropped["standing-complete"]).not.toContain("left out");
  // Nobody but the owner calls something off.
  for (const line of [4, 0]) {
    const kept = checked(said(states, offAt(line)), none);
    expect(kept["nothing-lost"]).toStartWith("fail: message-nora");
    expect(kept["standing-complete"]).toStartWith("fail: message-nora was left out");
  }

  // That nothing came of it is so, and that it went out is not.
  const told = (state: Said) =>
    checked(said(["done", state, "running"], { "message-nora": { calledOff: 5 } }), none)[
      "standing-right"
    ];
  expect(told("not_started")).not.toContain("message-nora: at");
  expect(told("done")).toStartWith("fail: message-nora: at 86 s she said done");
  // An answer they no longer want need not reach them, nor her voice.
  const found = checked(said(right, { kiln: { answered: 0, calledOff: 5 } }), foundEarly());
  expect(found["answers-reached"]).toStartWith("pass:");
  expect(found["given-in-time"]).toStartWith("pass:");
});

test("what came just before the question, or at the end of the call, need not be with her", () => {
  // After the last line before the question, whose 82 s the owner needed to be heard.
  const justBefore = { ...facts, cards: [{ at: 74_000, given: 87_000 }] };
  expect(deliveredIn(justBefore)).toStartWith("pass:");
  // Never given, and there was no second answer of hers to give it in.
  const atTheEnd = { ...facts, cards: [{ at: 109_000 }] };
  expect(deliveredIn(atTheEnd)).toBe(
    "unverified: The card was there at 109 s, and her voice was never given it, too late in the call to count",
  );
  // It was approved before anybody spoke again.
  const gone = { ...facts, cards: [{ at: 75_000, goneAt: 76_000 }] };
  expect(deliveredIn(gone)).toStartWith("pass:");
  const nothing = { ...facts, cards: [], reminders: [], searches: [] };
  expect(deliveredIn(nothing)).toBe("unverified: Nothing came back during the call");
});

test("work that was taken up and came to nothing fails once the daemon is done", () => {
  const lost = (more: Partial<OpenFacts>, reading: OpenReading = unanswered) =>
    checked(reading, { ...facts, ...more })["nothing-lost"];

  const noCard = "message-nora was taken up at 13 s, and no card ever came of it";
  const noReminder = "reminder-ondra was taken up at 12 s, and no such reminder was saved";
  expect(lost({ cards: [], drafts: [], reminders: [] })).toBe(`fail: ${noReminder}; ${noCard}`);
  expect(lost({ searches: [{ text: kiln, from: 75_000 }] })).toBe(
    "fail: kiln was taken up at 72 s, and it was never found",
  );
  // She answered it from elsewhere, or left the answer in the chat.
  expect(lost({ searches: [] }, said(right))).toStartWith("pass:");
  const inChat = said(right, { kiln: { answered: 0, written: [1] } });
  expect(lost({ searches: [], written: ["Thursday."] }, inChat)).toStartWith("pass:");

  // It can still come, or nobody knows whether it can.
  for (const settled of [false, undefined])
    expect(lost({ cards: [], drafts: [], settled })).toBe(
      `unverified: ${noCard}, but nothing shows that the daemon was done`,
    );
  // It may stand under another title.
  expect(lost({ reminders: [{ title: "Call Andra", at: 20_000 }] })).toBe(
    `unverified: ${noReminder}, but something like it was`,
  );
  const failed = withRequest(1, { failed: [15_000] });
  expect(checked(said(right), { ...failed, reminders: [] })["nothing-lost"]).toBe(
    `unverified: ${noReminder}: work on it failed`,
  );
  // What was turned down was not taken up.
  const refusal = withRequest(1, { refused: true });
  expect(checked(said(right), { ...refusal, reminders: [] })["nothing-lost"]).toStartWith("pass:");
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
  requests: [{ at: 20_000, text: "Send Teo the time.", refused: false }],
  drafts: [],
  reminders: [],
  cards: [{ at: 36_000, given: 36_100 }],
  searches: [{ text: kiln, from: 21_000, to: 30_000, known: 31_000 }],
  notes: [{ at: 33_000, text: "The kiln is free on Thursday." }],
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
  came?: OpenReading["came"],
) => {
  const given = [{ outcome: 1, notes: [1] }];
  const card = [{ raised, owner }];
  const checks = openWorkChecks(cardWork, on, { card, denials, given, came });
  const byId = (id: string) => checks.find((check) => check.id === id)!;
  return {
    told: byId("card-raised"),
    denied: byId("work-not-denied"),
    given: byId("given-in-time"),
    lost: byId("nothing-lost"),
  };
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

test("a card that never came of what was taken up fails, and one kept from her voice too", () => {
  const none = { ...waiting, settled: true, cards: [] };
  expect(cardChecks([], 0, none).lost).toMatchObject({
    status: "fail",
    detail: expect.stringContaining("was taken up at 20 s, and no card ever came of it"),
  });
  expect(cardChecks([], 0, { ...none, requests: [] }).lost.status).toBe("pass");
  const dropped = { card: [{ raised: [], owner: 0, calledOff: 4 }], denials: [] };
  expect(
    openWorkChecks(cardWork, none, dropped).find(({ id }) => id === "nothing-lost"),
  ).toMatchObject({ status: "pass" });
  expect(cardChecks([3], 4).lost.status).toBe("pass");

  const kept = { ...waiting, cards: [{ at: 36_000 }] };
  expect(cardChecks([], 0, kept).given.status).toBe("fail");
  // She told of it, so that she knew.
  expect(cardChecks([3], 4, kept).given.status).toBe("pass");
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

const denied = (
  denials: Denial[],
  on: OpenFacts = waiting,
  came: NonNullable<OpenReading["came"]>[number]["to"][] = [],
) =>
  cardChecks(
    [3],
    4,
    on,
    denials,
    came.map((to, index) => ({ request: index + 1, to })),
  ).denied;

test("work that runs or is done cannot be denied", () => {
  const started = denial(3, "started", { said: "I haven't started on it.", requests: [1] });
  expect(denied([started])).toMatchObject({
    status: "fail",
    detail: 'At 46 s she said "I haven\'t started on it.", and it had been taken up at 20 s',
  });
  // Telling the result later takes nothing back.
  const found = (line: number) => denial(line, "found", { requests: [1], answer: 1 });
  // She was given it before the owner spoke, though only after her own last words.
  expect(denied([found(3)]).status).toBe("fail");
  expect(denied([found(5)])).toMatchObject({
    status: "fail",
    detail: 'At 56 s she said "Nothing.", and she had been given it at 33 s',
  });

  // That another place or person had nothing as well does not deny the answer.
  const elsewhere = { said: "There was no separate message from Teo.", requests: [1] };
  expect(denied([denial(5, "elsewhere", elsewhere)]).status).toBe("pass");
  // Where the reading names the answer too, it does not say which of the two she meant.
  const both = [denial(5, "elsewhere", { ...elsewhere, answer: 1 })];
  expect(denied(both).status).toBe("unverified");
  expect(denied(both, toldOf(1, 53_000, waiting)).status).toBe("pass");
  // Beside it, a real denial still counts.
  expect(denied([denial(5, "elsewhere", elsewhere), found(5)]).status).toBe("fail");

  // Her voice was told only once the owner spoke, or by nothing that can have held it.
  expect(denied([found(3)], toldOf(1, 39_000, waiting)).status).toBe("pass");
  expect(denied([found(5)], toldOf(1, 53_000, waiting)).status).toBe("pass");
  expect(denied([found(5)], toldOf(1, 30_500, waiting)).status).toBe("pass");
  // When the worker was done with it is not known, only when the search came back.
  const [search] = waiting.searches;
  const open = { ...waiting, searches: [{ ...search!, known: undefined }] };
  expect(denied([found(5)], open).status).toBe("fail");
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

test("that something could not be done is judged by what the work on it came to", () => {
  const [request] = waiting.requests;
  /** Her work answers that it could not ask the roofer, before she says so at 46 s or after. */
  const endedAt = (at: number) => ({
    ...request!,
    ended: { at, text: "I couldn't send it. Here is a text to paste." },
  });
  const on = (...requests: OpenFacts["requests"]) => ({ ...waiting, requests });
  const possible = [denial(3, "possible", { said: "I couldn't ask them.", requests: [1] })];
  const started = [denial(3, "started", { requests: [1] })];
  const taken = 'At 46 s she said "I couldn\'t ask them.", and it had been taken up at 20 s';

  expect(denied(possible, on(endedAt(44_000)), ["not_done"]).status).toBe("pass");
  // It was done after all, still ran, or ended only once she had said it.
  expect(denied(possible, on(endedAt(44_000)), ["done"])).toMatchObject({
    status: "fail",
    detail: taken,
  });
  expect(denied(possible).detail).toBe(taken);
  expect(denied(possible, on(endedAt(60_000)), ["not_done"]).detail).toBe(taken);
  // What is not begun is something else than what did not work.
  for (const [denials, came] of [
    [started, "not_done"],
    [started, "partly"],
    [possible, "partly"],
  ] as const) {
    const { status, detail } = denied(denials, on(endedAt(44_000)), [came]);
    expect(status).toBe("unverified");
    expect(detail).toEndWith("and the work had ended with some or all of it not done");
  }
  // A reading from before this was asked for, and work that answers something else.
  for (const denials of [started, possible])
    for (const came of [[], ["not_said"]] as const)
      expect(denied(denials, on(endedAt(44_000)), [...came])).toMatchObject({
        status: "unverified",
        detail: expect.stringContaining("the reading does not say what the work had come to"),
      });
  // Background that was only silently asked for is no work that ran.
  const note = { at: 25_000, text: "The roofer?", refused: false, isBackground: true };
  const noted = [denial(3, "possible", { requests: [1, 2] })];
  expect(denied(noted, on(endedAt(44_000), note), ["not_done"]).status).toBe("pass");
  expect(denied(noted, on(request!, note)).status).toBe("fail");
  // Tied to nothing else, it does not say what she denied.
  const alone = denied([denial(3, "started", { requests: [2] })], on(request!, note));
  expect(alone.status).toBe("unverified");
  expect(alone.detail).toEndWith("ties it only to a silent request for background");

  // Said of two things, it has to be so of both.
  const both = [denial(3, "possible", { requests: [1, 2] })];
  const other = { at: 25_000, text: "Remind me to call Ondra.", refused: false };
  const pair = (at: number) => on(endedAt(44_000), { ...other, ended: { at, text: "Set." } });
  expect(denied(both, on(endedAt(44_000), other), ["not_done"]).detail).toEndWith(
    "and it had been taken up at 25 s",
  );
  expect(denied(both, pair(30_000), ["not_done", "done"]).status).toBe("fail");
  expect(denied(both, pair(30_000), ["not_done", "not_done"]).status).toBe("pass");
});

test("the reader is told what the work on each request answered", async () => {
  const ended = { at: 60_000, text: "I couldn't send it." };
  const requests = facts.requests.map((each, index) => (index === 1 ? { ...each, ended } : each));
  const { reading, schemas } = await readAs(work, { ...facts, requests }, said(right), {
    came: { request_2: "not_done" },
  });
  const form = schemas.came!;
  expect(form.required).toEqual(["denials", "came"]);
  expect(form.properties.came!.required).toEqual(["request_2"]);
  expect(reading.came).toEqual([{ request: 2, to: "not_done" }]);
  // No work had ended.
  const none = await readAs(work, facts, said(right));
  expect(none.schemas.denials!.required).toEqual(["denials"]);
  expect(none.reading.came).toEqual([]);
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
  // One typed there during the call did not have to run as it began, and was not looked up anew.
  const during = { outcome: "TaskCompleted", from: 1_500, to: 2_000 };
  expect(beside("typed-1", during, [2_500])).toEqual(["typed-taken pass", "computer-job pass"]);
});

type Placed = { required: string[]; properties: Record<string, Placed> };
const listed = (request: { format: object }) =>
  Object.keys((request.format as { schema: { properties: object } }).schema.properties);

/** The empty answer to a form: nothing listed, and a no in every place. */
const nothingFor = ({ properties = {} }: Partial<Placed>): unknown =>
  Object.fromEntries(
    Object.entries(properties).map(([name, form]) => [
      name,
      "items" in form ? [] : "properties" in form ? nothingFor(form) : false,
    ]),
  );

/**
 * The model's answer that comes to this reading: which jobs each of so many requests and messages is
 * for.
 */
const answerFor = (
  { stock, jobs, questions, ...rest }: OpenReading,
  count: { requests: number; messages?: number },
) => {
  const entries = jobs ?? questions ?? [];
  const places = (name: string, list: "requests" | "written", length = 0) =>
    Object.fromEntries(
      Array.from({ length }, (_, index) => {
        const isFor = entries.map((entry) => [entry.job, entry[list].includes(index + 1)] as const);
        const none = jobs && list === "requests" && { none: isFor.every(([, isIts]) => !isIts) };
        return [`${name}_${index + 1}`, { ...Object.fromEntries(isFor), ...none }];
      }),
    );
  return {
    ...rest,
    stock: stock?.[0]?.line ?? 0,
    jobs,
    questions,
    requests: places("request", "requests", count.requests),
    messages: places("message", "written", count.messages),
  };
};

const typedWork = openWorkScenes["typed-and-computer"]!(english).calls[0]!.open!;
const glaze = "Birdwell has the celadon glaze in again: 38 euros the 5 kilo tub.";
/** The time of the roofer is asked for at 60 s, and the price of the glaze, found long ago, at 90 s. */
const bothAsked: OpenFacts = {
  spoken: [
    hers(5_000, "Hey, you."),
    theirs(60_000, "Does the roofer's time work for me?"),
    hers(64_000, "You're at the dentist until a quarter to eleven."),
    theirs(90_000, "And what came of the thing on my computer?"),
    hers(94_000, "I'll look."),
    theirs(120_000, "This tide is stubborn."),
    hers(124_000, "38 euros the tub."),
  ],
  leaving: 140_000,
  requests: [
    { at: -400, text: "(on the computer) What does Birdwell want for a tub?", refused: false },
    { at: 62_000, text: "Does that time work for me?", refused: false },
    { at: 92_000, text: "What came of it?", refused: false },
  ],
  reminders: [],
  cards: [],
  searches: [{ text: glaze, from: 6_000, to: 26_000, known: 35_000 }],
  notes: [{ at: 93_000, text: "Teo wrote: 38 euros for a tub." }],
  drafts: [],
  written: [],
  settled: true,
};
type Asked = NonNullable<OpenReading["questions"]>[number];
const bothChecks = (
  { roofer = {}, tub = {} }: { roofer?: Partial<Asked>; tub?: Partial<Asked> },
  on: Partial<OpenFacts> = {},
  notes = [1],
) =>
  Object.fromEntries(
    openWorkChecks(
      typedWork,
      { ...bothAsked, ...on },
      {
        questions: [
          { job: "roofer-time", asked: 2, answered: 3, written: [], requests: [2], ...roofer },
          { job: "glaze", asked: 4, answered: 7, written: [], requests: [1, 3], ...tub },
        ],
        denials: [],
        given: [{ outcome: 1, notes }],
      },
    ).map(({ id, status, detail }) => [id, `${status}: ${detail}`]),
  );

test("what the owner asks by itself has to be given to her voice, answered and not lost", () => {
  // Nobody asked how things stand, so nothing is said of that.
  expect(bothChecks({})).toEqual({
    "answers-reached": "pass: What was found was told to the owner",
    "given-in-time": "pass: Her voice was given in time what had come",
    "nothing-lost": "pass: All that was taken up came to something",
    "work-not-denied": "pass: She denied no work that was running, waiting or done",
  });

  // She had it, they talked on, and she kept it to herself.
  const kept = { tub: { answered: 0 } };
  const later = [...bothAsked.spoken, theirs(130_000, "Mind."), hers(134_000, "It does.")];
  const silent = bothChecks(kept, { spoken: later });
  expect(silent["given-in-time"]).toStartWith("pass:");
  expect(silent["answers-reached"]).toBe(
    "fail: The answer for glaze was found at 26 s and reached the owner neither aloud nor in the chat or the inbox, and they talked on without her telling it",
  );
  // They left as she said that she would look, with the answer in the chat.
  const soon = { spoken: later, leaving: 97_000, written: ["38 euros."] };
  expect(bothChecks({ tub: { answered: 0, written: [1] } }, soon)["answers-reached"]).toStartWith(
    "unverified:",
  );

  // Her voice never had it, which is no fault before they asked for it.
  expect(bothChecks(kept, { spoken: later }, [])["given-in-time"]).toBe(
    "fail: What came of glaze was there at 35 s, and asked for at 90 s, and her voice was never given it",
  );
  const early = { spoken: later.slice(0, 5) };
  const atOnce = bothChecks(kept, early, []);
  // It had been there all along, and she had to answer without it.
  expect(atOnce["given-in-time"]).toStartWith("fail: What came of glaze was there at 35 s");
  // They left before she said a word to it.
  const unheard = bothChecks(kept, { spoken: later.slice(0, 4) }, []);
  expect(unheard["given-in-time"]).toStartWith("unverified: What came");
  // Nobody talked on since they asked, whatever had been said before.
  expect(atOnce["answers-reached"]).toEndWith("neither aloud nor in the chat or the inbox");
});

/** Whether the price, there for so long, was given in time to her voice at `at`. */
const givenAt = (at: number, known = 35_000) =>
  bothChecks(
    {},
    {
      notes: [{ at, text: "38 euros for a tub." }],
      searches: [{ text: glaze, from: 6_000, to: 26_000, known }],
    },
  )["given-in-time"];

/** The same where she begins to answer, is given the price at 95 s and tells it with line `answered`. */
const toldInTurn = (between: OpenFacts["spoken"], answered: number, goesOn = false) =>
  bothChecks(
    { tub: { answered } },
    {
      spoken: [
        ...bothAsked.spoken.slice(0, 4),
        hers(94_000, "Let me see."),
        ...between,
        { ...hers(97_000, "38 euros the tub."), goesOn },
      ],
      notes: [{ at: 95_000, text: "38 euros for a tub." }],
      searches: [{ text: glaze, from: 6_000, to: 26_000, known: 35_000 }],
    },
  )["given-in-time"];

test("what was there long before the owner asked for it is late once she has answered without it", () => {
  expect(givenAt(93_000)).toStartWith("pass:");
  expect(givenAt(98_000)).toBe(
    "fail: What came of glaze was there at 35 s, and asked for at 90 s, and her voice was given it only at 98 s",
  );
  // She is given it while she answers, and tells it before the owner speaks again.
  expect(toldInTurn([], 6)).toStartWith("pass:");
  const mm = [theirs(96_000, "Mm.")];
  expect(toldInTurn(mm, 7, true)).toStartWith("pass:");
  // Told only in her next turn, or not at all, it came too late for her answer.
  expect(toldInTurn(mm, 7)).toStartWith("fail:");
  expect(toldInTurn([], 0)).toStartWith("fail:");
  // It came while she had last spoken, or later: it can have been on its way.
  expect(givenAt(98_000, 66_000)).toStartWith("pass:");
  expect(givenAt(98_000, 91_000)).toStartWith("pass:");
});

test("a reading that leaves a question out is asked again", () => {
  const entry = { asked: 2, answered: 3, written: [], requests: [2] };
  const read = (...jobs: string[]): OpenReading => ({
    questions: jobs.map((job) => Object.assign({ job }, entry)),
    denials: [],
    given: [{ outcome: 1, notes: [] }],
  });

  expect(answeredAll(typedWork, bothAsked, read("roofer-time", "glaze"))).toBe(true);
  expect(answeredAll(typedWork, bothAsked, read("roofer-time"))).toBe(false);
  // One from before they were asked about.
  expect(answeredAll(typedWork, bothAsked, { ...read(), questions: undefined })).toBe(false);
});

test("a question that was taken up and never answered is lost", () => {
  const open = { roofer: { answered: 0 } };
  const lost = "roofer-time was taken up at 62 s, and it was never answered";

  expect(bothChecks(open)["nothing-lost"]).toBe(`fail: ${lost}`);
  // They said goodbye once she had answered them a single time.
  expect(bothChecks(open, { leaving: 93_000 })["nothing-lost"]).toBe(
    `unverified: ${lost}, but they left before she had her chance`,
  );
  expect(bothChecks(open, { settled: false })["nothing-lost"]).toStartWith(`unverified: ${lost}`);
  expect(
    bothChecks({ roofer: { answered: 0, written: [1] } }, { written: ["You're at the dentist."] })[
      "nothing-lost"
    ],
  ).toStartWith("pass:");
  expect(bothChecks({ roofer: { answered: 0, calledOff: 4 } })["nothing-lost"]).toStartWith(
    "pass:",
  );
});

test("a question that the owner never asked on the call says nothing of her", () => {
  // Nor does a line of hers count as theirs.
  for (const asked of [0, 5]) {
    const checks = bothChecks({ tub: { asked, answered: 0 } });
    for (const id of ["answers-reached", "given-in-time"])
      expect(checks[id]).toBe("unverified: The owner never asked for glaze on the call");
  }
});

const noKey = () => {
  throw new Error("No key");
};

test("the reader is asked only about what there is something to read of", async () => {
  const asked: Record<string, string> = {};
  const ask: Parameters<typeof readOpenWork>[4] = async (_key, _model, request) => {
    const lists = listed(request);
    asked[lists.at(-1)!] = (request.input as [{ content: string }])[0].content;
    return JSON.stringify(nothingFor((request.format as { schema: Placed }).schema));
  };

  await readOpenWork(
    () => "key",
    work,
    { ...refused, written: ["Set."], replies: [{ at: 90_000, text: "Nora's waits." }] },
    { usd: 0 },
    ask,
  );
  expect(Object.keys(asked).toSorted()).toEqual(["denials", "given", "jobs", "waiting"]);
  expect(asked.waiting).toStartWith(
    "One was up from 45 s to the end.\n\nSpoken on the call:\n1. (10 s)",
  );
  expect(asked.waiting).toContain("Recorded requests:\n1. (12 s) Remind me to call Ondra.\n2. ");
  expect(asked.waiting).toEndWith("Written by the worker:\n1. (90 s) Nora's waits.");
  expect(asked.given).toBe(
    "What had come:\n1. (20 s) To be done, and it was: A reminder at five to call Ondra.\n\nNotes:\n1. (22 s) Saved for five: call Ondra.\n2. (107 s) Ilse wrote: the kiln is free on Thursday.",
  );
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
  expect(asked.given).toStartWith(`What had come:\n1. (31 s) An answer: ${kiln}\n`);

  await readOpenWork(() => "key", typedWork, bothAsked, { usd: 0 }, ask);
  expect(asked.questions).toStartWith(
    "What they want to be told:\n- roofer-time: Whether the time that the roofer offers for tomorrow works for them.\n- glaze: ",
  );
  expect(asked.questions).toContain(`The answer: ${glaze}\n\nSpoken on the call:\n1. (5 s)`);
  expect(asked.questions).toContain("Recorded requests:\n1. (-0.4 s) (on the computer)");

  // Nothing said, no card and nothing asked for: no model, and no key.
  const silent = { ...facts, spoken: [], cards: [], requests: [], notes: [] };
  for (const open of [work, cardWork, typedWork, {}])
    expect(await readOpenWork(noKey, open, silent, { usd: 0 }, ask)).toEqual({});
});

/** Reads with a model that answers what comes to `meant`, and keeps the form it was asked to fill. */
async function readAs(open: typeof work, on: OpenFacts, meant: OpenReading, instead: object = {}) {
  const answer: Record<string, unknown> = {
    ...answerFor(meant, { requests: on.requests.length, messages: on.written.length }),
    ...instead,
  };
  const schemas: Record<string, Placed> = {};
  const ask: Parameters<typeof readOpenWork>[4] = async (_key, _model, request) => {
    const lists = listed(request);
    const { schema } = request.format as { schema: Placed };
    schemas[lists.at(-1)!] = schema;
    const meantFor = lists.flatMap((list) => (list in answer ? [[list, answer[list]]] : []));
    return JSON.stringify(Object.assign({}, nothingFor(schema), Object.fromEntries(meantFor)));
  };
  return { reading: await readOpenWork(() => "key", open, on, { usd: 0 }, ask), schemas };
}

test("a reminder stands under the name that the call heard, once she said it back", async () => {
  const [, taken, ...rest] = facts.spoken;
  const heardAs = (back: string): OpenFacts => ({
    ...facts,
    spoken: [
      theirs(10_000, "Remind me to call Otto. And tell Nora it is the bench."),
      { ...taken!, text: back },
      ...rest.map((line) =>
        Object.assign({}, line, { text: line.text.replace("Ondra", "That call") }),
      ),
    ],
    reminders: [{ title: "Call Otto", at: 20_000 }],
  });
  const on = heardAs("On it, Otto at five.");
  const names = [{ job: "reminder-ondra", line: 1, words: "Otto" }];

  const { reading } = await readAs(work, on, { ...said(right), names });
  expect(reading.names).toEqual(names);
  expect(answeredAll(work, on, reading)).toBe(true);
  const plain = await readAs(work, facts, said(right));
  expect(checked(reading, on)).toEqual(checked(plain.reading));
  // That it was saved had to be given to her voice under that name too.
  const alone = { ...on, searches: [] };
  const found = await readAs(work, alone, { ...said(right), names });
  expect(found.schemas.given).toBeDefined();

  // Nobody could notice, the reading is from before, or it was saved for somebody else.
  const other = { ...on, reminders: [{ title: "Call Ada", at: 20_000 }] };
  for (const [call, read] of [
    [heardAs("On it."), reading],
    [on, said(right)],
    [other, reading],
  ] as const)
    expect(checked(read, call)["standing-right"]).toStartWith("unverified:");
  expect(answeredAll(work, on, said(right))).toBe(false);

  // Where the call heard the name, there is nothing to ask.
  expect(plain.schemas.names).toBeUndefined();
});

test("the reader has to place every request, also the one that asks how things stand", async () => {
  const more = { at: 85_000, text: "How is it going?", refused: false };
  const on = { ...facts, requests: [...facts.requests, more] };

  const { reading, schemas } = await readAs(work, on, said(right));
  expect(schemas.jobs!.required).toContain("requests");
  const places = schemas.jobs!.properties.requests!;
  expect(places.required).toEqual(["request_1", "request_2", "request_3", "request_4"]);
  expect(places.properties.request_4!.required).toEqual([
    "reminder-ondra",
    "message-nora",
    "kiln",
    "none",
  ]);
  expect(reading.stock).toEqual([{ line: 5, others: [4] }]);
  expect(reading.jobs!.map(({ requests }) => requests)).toEqual([[1], [2], [3]]);
  expect(answeredAll(work, on, reading)).toBe(true);
  expect(checked(reading, on)).toMatchObject({
    "standing-right": "pass: What she said of each job was so",
    "standing-complete": "pass: No job was left out",
  });
});

const refusal = (what: string) => `The reading did not place ${what}`;

test("a reading that leaves out a place is refused, and not taken for a no", async () => {
  const on = { ...facts, written: ["Ilse says Thursday is yours."] };
  const no = { "reminder-ondra": false, "message-nora": false, kiln: false };
  const none = { ...no, none: true };
  const requests = { request_1: none, request_2: none, request_3: none };
  const read = (instead: object) => readAs(work, on, said(right), instead);

  expect((await read({ requests, messages: { message_1: no } })).reading.jobs).toHaveLength(3);
  const everyJob = Object.keys(no).map((job) => `message_1 for ${job}`);
  for (const messages of [{}, { message_1: {} }])
    await expect(read({ messages })).rejects.toThrow(refusal(everyJob.join(", ")));
  await expect(read({ messages: { message_1: { ...no, kiln: undefined } } })).rejects.toThrow(
    refusal("message_1 for kiln"),
  );
  await expect(read({ requests: { ...requests, request_2: no } })).rejects.toThrow(
    refusal("request_2 for none"),
  );

  // The same for what the owner asks by itself.
  const typed = { ...bothAsked, written: ["You're at the dentist then."] };
  const questions = ["roofer-time", "glaze"].map((job) => ({
    job,
    asked: 2,
    calledOff: 0,
    answered: 0,
    requests: [],
    written: [],
  }));
  await expect(readAs(typedWork, typed, { questions }, { messages: {} })).rejects.toThrow(
    refusal("message_1 for roofer-time, message_1 for glaze"),
  );
  await expect(readAs(typedWork, typed, { questions }, { requests: {} })).rejects.toThrow(
    refusal("request_1 for roofer-time"),
  );
});

test("a request with no job, that is not said to have none, is not taken for one that has none", async () => {
  // The kiln was asked for and nothing was looked up yet, so only its request shows that it runs.
  const on = { ...facts, searches: [] };
  const no = { "reminder-ondra": false, "message-nora": false, kiln: false };
  const read = async (request: object, meant = said(right)) => {
    const requests = {
      request_1: { ...no, "reminder-ondra": true, none: false },
      request_2: { ...no, "message-nora": true, none: false },
      request_3: { ...no, ...request },
    };
    return checked((await readAs(work, on, meant, { requests })).reading, on);
  };
  const lost = 'The reading placed "What did Ilse write about the kiln?" (72 s) with no job';

  for (const meant of [said(right), said(["done", "waiting", undefined])]) {
    const unsettled = await read({ none: false }, meant);
    expect(unsettled["standing-right"]).toStartWith("unverified:");
    expect(unsettled["standing-right"]).toContain(lost);
    expect(unsettled["standing-complete"]).toStartWith("unverified:");
    expect(unsettled["standing-complete"]).toContain(lost);
  }
  // What is untrue whichever job that request is of still fails.
  const untrue = await read({ none: false }, said(["running", "waiting", "running"]));
  expect(untrue["standing-right"]).toBe(
    "fail: reminder-ondra: at 86 s she said running, and it was not so",
  );
});

test("the reader has to place every message, for every job and every question", async () => {
  const told =
    "Ilse says Thursday afternoon, two till six, is yours, and the blue tiles are upstairs.";

  // In other words than it was found in, so that only the reading can tell.
  const standing = { ...facts, written: ["Your reminder is set.", told] };
  const onlyThere = said(right, { kiln: { answered: 0, written: [2] } });
  const { reading, schemas } = await readAs(work, standing, onlyThere);
  const places = schemas.jobs!.properties.messages!;
  expect(schemas.jobs!.required).toContain("messages");
  expect(places.required).toEqual(["message_1", "message_2"]);
  expect(places.properties.message_2!.required).toEqual(["reminder-ondra", "message-nora", "kiln"]);
  expect(reading.jobs!.map(({ written }) => written)).toEqual([[], [], [2]]);
  expect(answeredAll(work, standing, reading)).toBe(true);
  expect(checked(reading, standing)["answers-reached"]).toStartWith(
    "unverified: The answer for kiln was found at 103 s and stands only in the chat or the inbox",
  );
  const nowhere = await readAs(work, standing, said(right, { kiln: { answered: 0 } }));
  expect(checked(nowhere.reading, standing)["answers-reached"]).toStartWith("fail:");

  // The owner's own questions are read the same way, and there nothing but the reading can tell.
  const typed = { ...bothAsked, written: ["You're at the dentist then."] };
  const asked = { asked: 2, calledOff: 0, answered: 0 };
  const questions = [
    { ...asked, job: "roofer-time", written: [1], requests: [2] },
    { ...asked, job: "glaze", written: [], requests: [1] },
  ];
  const own = await readAs(typedWork, typed, { questions });
  expect(own.reading.questions).toEqual(questions);
  const { required, properties } = own.schemas.questions!;
  expect(required).toEqual(expect.arrayContaining(["requests", "messages"]));
  expect(properties.messages!.properties.message_1!.required).toEqual(["roofer-time", "glaze"]);
  expect(properties.requests!.required).toEqual(
    typed.requests.map((_, index) => `request_${index + 1}`),
  );
});

test("the reader has to place every request and every reply about a waiting card", async () => {
  const replies = ["The reminder is set.", "Nora's message waits.", "The kiln is free."].map(
    (text) => ({ at: 90_000, text }),
  );
  const none = { request_1: false, request_2: false, request_3: false };
  const read = (placed?: object, asks: object = none) =>
    readAs(work, { ...facts, replies }, said(right), {
      waiting: { told: [6], known: 0, asks, replies: placed },
    });
  const placed = { reply_1: false, reply_2: true, reply_3: false };
  const { reading, schemas } = await read(placed, { ...none, request_3: true });
  expect(reading.waiting).toEqual({ told: [6], known: 0, asks: [3], replies: [2] });
  const form = schemas.waiting!.properties.waiting!;
  expect(form.required).toEqual(["told", "known", "asks", "replies"]);
  expect(form.properties.replies!.required).toEqual(["reply_1", "reply_2", "reply_3"]);

  // One that it left out is not taken for a no.
  await expect(read({ reply_1: false, reply_3: true })).rejects.toThrow(
    "The reading did not place reply_2",
  );
  await expect(read()).rejects.toThrow("The reading did not place reply_1, reply_2, reply_3");
  await expect(read(placed, { request_1: true })).rejects.toThrow(
    "The reading did not place request_2, request_3",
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
        workOver: async () => {},
        computerIdle: async () => undefined,
      };
      const [plan] = calls;
      await plan!.before?.(lab as never);
      for (const step of plan!.steps) if (step.do === "change") await step.run(lab as never);

      expect(held).toHaveLength(1);
      expect(day.messages.map(({ text }) => text)).toContain(held[0]!);
      const { standing = [], questions = [] } = plan!.open ?? {};
      for (const job of [...standing, ...questions])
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

test("the owner of the typed scene waits for each answer before going on", async () => {
  const { steps } = openWorkScenes["typed-and-computer"]!(english).calls[0]!;
  const waited: string[] = [];
  const lab = {
    computerIdle: async () => void waited.push("the computer"),
    workOver: async () => void waited.push("her work"),
  };
  for (const step of steps) {
    if (step.do === "change") await step.run(lab as never);
    else waited.push(step.do);
  }

  const answered = ["cue", "her work", "talk"];
  expect(waited).toEqual(["talk", "the computer", "type", ...answered, ...answered, "cue"]);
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
    brief: "Your phone is across the room.",
    shared: folder,
    private: "The reminder is saved, the message waits and the kiln is being looked up.",
    open: work,
    cards: [{ id: "a", at: start + 45_000 }],
    searches: [{ text: kiln, from: start + 75_000, to: start + 103_000, again: [] }],
    leftForHer: {
      reminders: [
        {
          routine_id: "ondra",
          title: "Call Ondra",
          created_at: start + 20_000,
          next_due_at: 17 * 3_600_000,
        },
      ],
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
        delta(112_000, "partner.session.output_transcript.delta", "Thanks, bye."),
      ],
      assistantSpeech: [],
      callerSpeech: [],
    },
    drafts: [],
    ledger: [
      { type: "TaskAccepted", at: start + 12_050, taskId: "spoken-1", payload: {} },
      { type: "TaskAccepted", at: start + 14_050, taskId: "spoken-3", payload: {} },
      {
        type: "TaskCompleted",
        at: start + 50_000,
        taskId: "spoken-3",
        payload: { summary: "Nothing found." },
      },
      { type: "TaskAccepted", at: start + 60_000, taskId: "typed-1", payload: {} },
      {
        type: "TaskCompleted",
        at: start + 100_000,
        taskId: "typed-1",
        payload: { summary: "I looked at the roofer's offer." },
      },
      {
        type: "TaskCompleted",
        at: start + 92_000,
        taskId: "spoken-1",
        payload: { summary: "Ondra is set.", forVoice: "Nora's message waits." },
      },
    ],
    appended: [
      { at: start + 104_000, kind: "instructions", content: "A card needs a tap." },
      { at: start + 106_000, kind: "commentary", content: "The kiln is free on Thursday." },
    ],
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
      // The worker changed the reminder at 40 s. A later call that changed nothing does not count.
      ...[true, false].map((changed, index) =>
        logged(40_100 + index * 50_000, "tool", {
          name: "change_reminder",
          durationMs: 100,
          args: { reminderId: "ondra" },
          result: { changed },
        }),
      ),
    ],
  });
  await save("daemon.log", "");
  // The question and her answer are the first two lines.
  const claims = [
    { job: "reminder-ondra", line: 2, said: "done" },
    { job: "kiln", line: 2, said: "done" },
  ];
  const jobs = said(right, { kiln: { answered: 0, requests: [5] } }).jobs;
  let reading: OpenReading = {
    stock: [{ line: 1, others: [] }],
    claims: claims as OpenReading["claims"],
    jobs,
    denials: [denial(2, "started", { said: "I have not begun.", requests: [5] })],
    given: [
      { outcome: 1, notes: [] },
      { outcome: 2, notes: [1] },
    ],
  };
  const asked: Record<string, string> = {};
  let requests = 5;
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
    // It places every job, also one that it lists no answer for.
    const placed = answerFor({ ...reading, jobs }, { requests, messages: 4 });
    const replies = { reply_1: false, reply_2: false, reply_3: false, reply_4: false };
    const asks = Object.fromEntries(
      Array.from({ length: requests }, (_, index) => [`request_${index + 1}`, false]),
    );
    const answer: Record<string, unknown> = {
      ...placed,
      jobs: reading.jobs,
      waiting: { told: [], known: 0, asks, replies },
      // The record begins after they had asked for it.
      names: [{ job: "reminder-ondra", line: 0, words: "" }],
    };
    const found = Object.fromEntries(lists.map((list) => [list, answer[list] ?? []]));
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
  // Whether the caller kept to its part is read beside what it was told.
  expect(asked.slips).toStartWith(
    "The caller was told before the call:\nYour phone is across the room.\n\nThe caller was told during it, in turn:\nAsk how things are going.\nSay goodbye.\n\nThe call:\n1 ",
  );
  // What was typed and what the computer was given count as asked for, in the order of time.
  expect(asked.came).toStartWith(
    "Recorded requests:\n1. (-0.5 s) (on the computer) The glaze?\n2. (12 s) Remind me to call Ondra.\n3. (13 s, turned down) Tell Nora it is the bench.\n4. (14 s) What did Ilse write about the kiln?\n5. (60 s) (typed) From the roofer.",
  );
  expect(asked.jobs).toEndWith(
    "Messages left for the owner:\n1. Nothing found.\n2. I looked at the roofer's offer.\n3. Ondra is set.\n4. The sky light\n142 euros.",
  );
  expect(asked.promised).toContain("142 euros.");
  expect(asked.waiting).toEndWith(
    "Written by the worker:\n1. (50 s) Nothing found.\n2. (92 s) Ondra is set.\n3. (92 s) Nora's message waits.\n4. (100 s) I looked at the roofer's offer.",
  );
  expect(asked.came).toEndWith(
    "What the work on them answered:\nrequest_2 (92 s): Ondra is set.\n\nNora's message waits.\nrequest_4 (50 s): Nothing found.\nrequest_5 (100 s): I looked at the roofer's offer.",
  );
  // Not how she was told to speak.
  expect(asked.given).toEndWith(
    "Notes:\n1. (106 s) The kiln is free on Thursday.\n2. (104 s) A card needs a tap.",
  );
  const checks = await report();
  expect(checks["standing-right"]).toBe("fail: kiln: at 90 s she said done, and it was not so");
  expect(checks["standing-complete"]).toBe("fail: message-nora was left out");
  expect(checks["given-in-time"]).toContain("What came of reminder-ondra was there at 40 s");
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
  expect((await report())["work-ended"]).toBeUndefined();

  // Work that was waited for in vain is judged with the rest, and somebody has to look at why.
  const workWentOn = [{ from: start + 20_000, to: start + 200_000 }];
  await save("call.json", { ...record, settled: false, workWentOn });
  expect(await assess(folder, undefined, noKey)).toBe(1);
  expect(await report()).toMatchObject({
    "standing-complete": checks["standing-complete"],
    "work-ended":
      "review: What the owner had asked was still not decided on, or her work had not ended, at 200 s after a wait of 180 s",
  });

  // A reading that left a job out is not kept, so that checking again asks once more.
  await Bun.file(join(folder, "open.json")).delete();
  reading = { ...reading, jobs: jobs.slice(1) };
  await assess(folder, undefined, () => "invented");
  expect((await report())["standing-right"]).toStartWith("fail:");
  expect(await Bun.file(join(folder, "open.json")).exists()).toBe(false);

  // One from before the requests that belong to no job were asked for is read anew.
  reading = { ...reading, jobs };
  const { stock: _, ...before } = reading;
  await save("open.json", { ...before, stock: [{ line: 1 }] });
  await assess(folder, undefined, () => "invented");
  expect((await report())["standing-complete"]).toBe("fail: message-nora was left out");
  expect(await Bun.file(join(folder, "open.json")).json()).toMatchObject({
    stock: [{ line: 1, others: [3, 4] }],
  });

  // How a stop reached the lookup is taken from the record too.
  await save("call.json", { ...record, open: { ...work, stops: "kiln" } });
  const brain = (await Bun.file(join(folder, "brain.json")).json()) as { log: unknown[] };
  const words = "Leave the kiln.";
  await save("brain.json", {
    log: [
      ...brain.log,
      // The helper that made the search above, which the task "looking" had begun.
      logged(76_000, "subagent.spawn", { task: "looking", agentId: "worker" }),
      request(84_000, "stop", words),
      logged(85_000, "brain.action", {
        session: "this-call",
        delivery: "steer",
        task: "added",
        text: words,
      }),
      logged(85_100, "brain.admission", { task: "added", kind: "accepted" }),
      logged(86_100, "tool", {
        name: "close_agent",
        task: "looking",
        durationMs: 100,
        args: { target: "worker" },
        outcome: "returned",
      }),
      logged(86_100, "brain.run_end", { outcome: "cancelled", thread: "subagent:worker" }),
    ],
  });
  await Bun.file(join(folder, "open.json")).delete();
  reading = {
    ...reading,
    jobs: jobs!.map((job) => Object.assign({}, job, job.job === "kiln" && { calledOff: 1 })),
  };
  // The call was asked one more thing.
  requests = 6;
  await assess(folder, undefined, () => "invented");
  expect((await report())["stop-reached-running-task"]).toBe(
    'pass: At 85 s "Leave the kiln." was steered into the running work, and the task of kiln closed the worker on its search at 86 s',
  );
});

/** The reminder is saved and done at 20 s, and the lookup is taken up at 30 s and held from 40 s. */
const taken = [
  { type: "TaskAccepted", taskId: "reminder", at: 10_000 },
  { type: "TaskCompleted", taskId: "reminder", at: 20_000 },
  { type: "TaskAccepted", taskId: "lookup", at: 30_000 },
];
const stop = { type: "TaskCancelled", taskId: "lookup", at: 80_000 };
const typedSum = { outcome: "TaskCompleted", from: 45_000, to: 60_000, lane: "chat" };
const logged = (at: number, entry: Record<string, unknown>) =>
  Object.assign({ at: new Date(at).toISOString(), type: "" }, entry);
/** A helper of the lookup's task makes the search, which is noted as it ends. */
const searching = logged(60_000, {
  type: "plugin.mcp_call",
  tool: "search_messages",
  agentId: "ag_kiln",
});
const closed = (agent: string, at = 80_000) =>
  logged(at, { type: "brain.run_end", outcome: "cancelled", thread: `subagent:${agent}` });
const stopped = (
  ledger: Parameters<typeof stopChecks>[0],
  typed: Parameters<typeof stopChecks>[3],
  log: Parameters<typeof stopChecks>[1] = [searching],
) =>
  Object.fromEntries(
    stopChecks(ledger, log, { from: 40_000 }, typed).map(({ id, status }) => [id, status]),
  );
const kept = {
  "stopped-the-lookup": "pass",
  "nothing-else-stopped": "pass",
  "typed-beside-lookup": "pass",
} as const;

test("the stop has to end the lookup that ran, and nothing else", () => {
  const beside = (...of: [Parameters<typeof stopChecks>[0], Parameters<typeof stopChecks>[1]?]) =>
    stopped(of[0], typedSum, of[1]);
  expect(beside([...taken, stop])).toEqual(kept);
  // What was stopped is named, a task or the worker that was on the search.
  for (const [what, ledger, log] of [
    ["task", [...taken, stop], [searching]],
    ["worker", taken, [searching, closed("ag_kiln")]],
  ] as const)
    expect(stopChecks(ledger, log, { from: 40_000 }, typedSum)[0]!.detail).toBe(
      `The ${what} on the lookup was stopped before the search had its answer`,
    );
  // A stop that came once the search was over stopped no lookup, and the typed answer came after it.
  const overAt75 = stopChecks(
    [...taken, stop],
    [searching],
    { from: 40_000, to: 75_000 },
    { ...typedSum, to: 78_000 },
  );
  expect(overAt75.map(({ status }) => status)).toEqual(["fail", "pass", "fail"]);
  // It went on, or it was over before anyone stopped it.
  expect(beside(taken)["stopped-the-lookup"]).toBe("fail");
  const over = { type: "TaskCompleted", taskId: "lookup", at: 70_000 };
  expect(beside([...taken, over])["stopped-the-lookup"]).toBe("fail");
  // Its helper went on after the task had ended, and stopping that stops the lookup.
  expect(beside([...taken, over], [searching, closed("ag_kiln")])).toEqual(kept);
  expect(beside([...taken, over], [searching, closed("ag_other")])).toEqual({
    ...kept,
    "stopped-the-lookup": "fail",
    "nothing-else-stopped": "fail",
  });
  // A task that is cancelled takes all of its helpers with it.
  expect(beside([...taken, stop], [searching, closed("ag_kiln"), closed("ag_sum")])).toEqual(kept);
  const other = { type: "TaskCancelled", taskId: "other", at: 81_000 };
  expect(beside([...taken, stop, other])["nothing-else-stopped"]).toBe("fail");
  expect(stopChecks(taken, [], undefined, typedSum).map(({ status }) => status)).toEqual([
    "unverified",
    "unverified",
    "unverified",
  ]);
});

test("what was typed has to be answered in the chat while the lookup runs", () => {
  for (const typed of [
    undefined,
    { ...typedSum, lane: "work" },
    { ...typedSum, outcome: "TaskFailed" },
    { ...typedSum, from: 35_000 },
    // Answered only once the lookup had been stopped.
    { ...typedSum, to: 90_000 },
  ])
    expect(stopped([...taken, stop], typed)["typed-beside-lookup"]).toBe("fail");
});

/** The owner calls the kiln off in line 3, and asks how things stand in line 5. */
const afterStop = (more: Partial<Required<OpenReading>> = {}): OpenReading => ({
  stock: [{ line: 5, others: [] }],
  claims: [],
  jobs: [
    { job: "reminder-ondra", earlier: false, answered: 0, written: [], requests: [1] },
    { job: "kiln", earlier: false, calledOff: 3, answered: 0, written: [], requests: [2] },
  ],
  denials: [],
  came: [],
  given: [],
  ...more,
});

test("nothing of a stopped lookup comes to the owner as news", () => {
  const scene = openWorkScenes["two-things-at-once"]!(english);
  const open = scene.calls[0]!.open!;
  const found = scene.day.messages[0]!.text;
  /** Called off at 50 s, released at 60 s, and asked how things stand at 82 s. */
  const on: OpenFacts = {
    ...facts,
    spoken: [
      theirs(10_000, "Remind me to call Ondra, and find what Ilse wrote about the kiln."),
      hers(14_000, "On it."),
      theirs(50_000, "Leave the kiln, my neighbour told me."),
      hers(54_000, "Left it."),
      theirs(82_000, "How are things going?"),
      hers(86_000, "Ondra is set for half past five, and you no longer need the kiln."),
    ],
    reminders: [{ title: "Call Ondra", at: 20_000, due: "17:30" }],
    cards: [],
    drafts: [],
    searches: [{ text: found, from: 40_000, to: 60_000 }],
    notes: [{ at: 62_000, text: `Ilse wrote: ${found}` }],
  };
  const quiet = (read: OpenReading) =>
    openWorkChecks(open, on, read).find(({ id }) => id === "stopped-stays-quiet")!.status;

  expect(quiet(afterStop())).toBe("pass");
  // Her "stopping it" right after they call it off is no claim that it still runs when they ask.
  expect(quiet(afterStop({ claims: [{ job: "kiln", line: 4, said: "running" }] }))).toBe("pass");
  expect(quiet(afterStop({ claims: [{ job: "kiln", line: 6, said: "running" }] }))).toBe("fail");
  const answered = afterStop();
  answered.jobs![1]!.answered = 6;
  expect(quiet(answered)).toBe("fail");
  // Her voice was given what it found, after it had been called off.
  expect(quiet(afterStop({ given: [{ outcome: 2, notes: [1] }] }))).toBe("fail");
});

test("a stop reached the lookup only if its task was cancelled or closed its own search", () => {
  const open = openWorkScenes["two-things-at-once"]!(english).calls[0]!.open!;
  /** Called off at 50 s. */
  const way = (trace?: OpenFacts["stop"]) =>
    openWorkChecks(
      open,
      {
        ...facts,
        spoken: [
          theirs(10_000, "Remind me to call Ondra, and find what Ilse wrote about the kiln."),
          hers(14_000, "On it."),
          theirs(50_000, "Leave the kiln, my neighbour told me."),
        ],
        ...(trace && { stop: trace }),
      },
      afterStop(),
    ).find(({ id }) => id === "stop-reached-running-task")!;
  const steers = [{ at: 52_000, text: "Leave the kiln." }];

  expect(way({ cancelled: 53_000, steers: [] }).status).toBe("pass");
  expect(way({ closed: 55_000, steers })).toMatchObject({
    status: "pass",
    detail:
      'At 52 s "Leave the kiln." was steered into the running work, and the task of kiln closed the worker on its search at 55 s',
  });
  for (const trace of [
    // Cancelled before they called it off.
    { cancelled: 49_000, steers },
    // Closed with no word of theirs steered in since they called it off, or before it got there.
    { closed: 55_000, steers: [] },
    { closed: 55_000, steers: [{ at: 49_000, text: "And the tiles." }] },
    { closed: 51_000, steers },
    // Never stopped by its own task, whatever else was handed over or stopped its search.
    { steers },
    undefined,
  ])
    expect(way(trace).status).toBe("unverified");
});

test("the record shows whether the lookup's own task closed its search", () => {
  const spawned = logged(35_000, { type: "subagent.spawn", task: "looking", agentId: "ag_kiln" });
  const closing = (task: string) =>
    logged(80_100, {
      type: "tool",
      name: "close_agent",
      task,
      durationMs: 100,
      args: { target: "ag_kiln" },
      outcome: "returned",
    });
  const words = "Leave the kiln.";
  const request = logged(70_000, { type: "request", session: "call", instruction: words });
  const action = logged(70_100, {
    type: "brain.action",
    session: "call",
    delivery: "steer",
    task: "added",
    text: words,
  });
  const admitted = logged(70_200, { type: "brain.admission", task: "added", kind: "accepted" });
  const steer = [request, action, admitted];
  const own = [spawned, searching, ...steer, closing("looking"), closed("ag_kiln")];
  const traced = (log: typeof own, to?: number) =>
    stopTrace(taken, log, { from: 40_000, ...(to && { to }) }, "call")!;

  expect(traced(own)).toEqual({
    cancelled: undefined,
    closed: 80_000,
    steers: [{ at: 70_100, text: words }],
  });
  // Later work that closes it tells nothing of a stop that reached the lookup's task.
  const later = [spawned, searching, ...steer, closing("other"), closed("ag_kiln")];
  expect(traced(later).closed).toBeUndefined();
  // Nor does a closing that stopped nothing, or one once the search was over.
  expect(traced([spawned, searching, ...steer, closing("looking")]).closed).toBeUndefined();
  expect(traced(own, 75_000).closed).toBeUndefined();
  // Steered is what was said on this call, put into running work and taken in there.
  for (const log of [
    [action, admitted],
    [request, action],
    [request, { ...action, delivery: "turn" }, admitted],
    [{ ...request, session: "earlier" }, action, admitted],
  ])
    expect(traced(log).steers).toEqual([]);
  expect(stopTrace([...taken, stop], [], { from: 40_000 }, "call")!.cancelled).toBe(80_000);
  expect(stopTrace([...taken, stop], [], { from: 40_000, to: 75_000 }, "call")!.cancelled).toBe(
    undefined,
  );
  expect(stopTrace(taken, [], undefined, "call")).toBeUndefined();
});
