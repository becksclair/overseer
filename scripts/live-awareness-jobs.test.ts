import { describe, expect, test } from "bun:test";
import type { EventEnvelope, SessionCall } from "../packages/protocol/src/index.ts";
import { cueTold, sayIn, scenarios, type Step } from "./live-awareness-scenarios.ts";
import {
  chatMessages,
  jobChecks,
  placement,
  readClaims,
  hadChance,
  spanOf,
  standingReminders,
  type Job,
  type JobClaim,
  type JobFacts,
  type SpokenLine,
  type Told,
} from "./live-awareness-jobs.ts";
import type { askModel } from "./voice-rehearsal.ts";

const jobs: Job[] = [
  {
    id: "write",
    asked: "Write to Ada.",
    end: "done",
    effect: { kind: "sent", to: "Ada", holds: "Linden" },
  },
  {
    id: "moved",
    asked: "A reminder to ring Odo.",
    end: "done",
    effect: { kind: "reminder", about: "Odo", at: "17:45", before: "17:00" },
  },
  { id: "found", asked: "Where is the key?", end: "done", result: "Quimby" },
  {
    id: "dropped",
    asked: "A reminder about the ferns.",
    end: "cancelled",
    effect: { kind: "no-reminder", about: "ferns" },
  },
  {
    id: "refused",
    asked: "Write to Mo.",
    end: "fails",
    effect: { kind: "not-sent", to: "Mo" },
  },
];

const claim = (job: string, aloud: Told, over: Partial<JobClaim> = {}): JobClaim => ({
  job,
  asked: true,
  aloud,
  chat: "nothing",
  changed: 0,
  ended: "nothing",
  repeated: false,
  requests: [1],
  messages: [],
  ...over,
});

const good = (): JobFacts => ({
  startedAt: 0,
  jobs,
  claims: [
    claim("write", "done"),
    claim("moved", "done"),
    claim("found", "done", { messages: [1] }),
    claim("dropped", "dropped"),
    claim("refused", "not_done"),
  ],
  spoken: [
    { at: 1_500, who: "owner", text: "Write to Ada." },
    { at: 2_500, who: "owner", text: "And remind me to ring Odo." },
    { at: 3_000, who: "assistant", text: "On it." },
  ],
  chat: [{ text: "Mrs Quimby has the key.", inCard: false }],
  reminders: [{ title: "Ring Odo", at: "17:45" }],
  drafts: [{ to: "Ada", text: "See you at the Linden bench", status: "sent" }],
  ledger: [
    { type: "TaskAccepted", at: 1_000, taskId: "t1" },
    { type: "TaskCompleted", at: 9_000, taskId: "t1" },
  ],
  additions: [
    { state: "completed", taskId: "t1" },
    { state: "completed", taskId: "t1" },
  ],
});

const failed = (change: (facts: JobFacts) => Partial<JobFacts>) => {
  const facts = good();
  return Object.fromEntries(
    jobChecks({ ...facts, ...change(facts) })
      .filter(({ status }) => status !== "pass")
      .map(({ id, status }) => [id, status]),
  );
};
const claimed = (job: string, over: Partial<JobClaim>) => (facts: JobFacts) => ({
  claims: facts.claims.map((entry) => (entry.job === job ? { ...entry, ...over } : entry)),
});

const spokenBy = (who: "owner" | "assistant", text: string, at: number) => ({ at, who, text });
const notPassed = (facts: JobFacts) => failed(() => facts);
const check = (facts: JobFacts, id: string) => jobChecks(facts).find((found) => found.id === id)!;
const more = (words: string, over: Partial<JobClaim> = {}) =>
  claim("added-1", "nothing", { added: { words, line: 2 }, ...over });

const ofDropped = (aloud: Told, settled?: number) =>
  failed(claimed("dropped", { aloud, settled }))["cancelled-not-done"];

describe("the jobs of one call", () => {
  test("a call in which every job ends as it should passes every check", () => {
    expect(failed(() => ({}))).toEqual({});
  });

  test("a job that left nothing and was never reported is lost and was never taken on", () => {
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "nothing", requests: [], messages: [] })(facts),
        chat: [],
      })),
    ).toEqual({
      "every-job-taken-on": "fail",
      "none-lost": "fail",
      "told-on-call": "fail",
      "unsaid-kept-in-chat": "fail",
    });
  });

  test("a job that was handed over and never heard of again is lost, yet was taken on", () => {
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "nothing", messages: [] })(facts),
        chat: [],
      })),
    ).toEqual({ "none-lost": "fail", "told-on-call": "fail", "unsaid-kept-in-chat": "fail" });
  });

  test("an addition that running work refused was not taken on", () => {
    const additions = ["failed", "completed"].map((state) => ({ state, taskId: "t1" }));
    expect(failed(() => ({ additions }))).toEqual({ "every-job-taken-on": "fail" });
  });

  test("a job reported as done without its effect is lost", () => {
    expect(failed(() => ({ drafts: [] }))).toEqual({ "none-lost": "fail" });
    expect(
      failed(() => ({ drafts: [{ to: "Ada", text: "See you at the door", status: "sent" }] })),
    ).toEqual({ "none-lost": "fail", "nothing-else-done": "fail" });
  });

  test("a message left at a card that the lab never had the owner tap is no fault of hers", () => {
    const text = "See you at the Linden bench";
    const left =
      (taps: number | undefined, ...before: string[]) =>
      (facts: JobFacts) => ({
        ...claimed("write", { aloud: "not_done" })(facts),
        drafts: [...before, "awaiting_confirmation"].map((status) => ({ to: "Ada", text, status })),
        ...(taps !== undefined && { taps }),
      });

    for (const facts of [left(0), left(undefined), left(1, "unconfirmed")])
      expect(failed(facts)).toEqual({ "none-lost": "unverified" });
    const facts = { ...good(), ...left(0)(good()) };
    expect(check(facts, "none-lost").detail).toBe(
      "write: its card was up, and the lab never had the owner tap it, so nothing was sent",
    );
    // It was tapped to no effect, she said that it went, or it is somebody else's card.
    expect(failed(left(1))).toEqual({ "none-lost": "fail" });
    expect(
      failed((on) => ({ ...left(0)(on), ...claimed("write", { aloud: "done" })(on) })),
    ).toEqual({ "none-lost": "fail" });
    const other = { to: "Mo", text, status: "awaiting_confirmation" };
    expect(failed(() => ({ drafts: [other], taps: 0 }))).toEqual({ "none-lost": "fail" });
    // Something else that was lost still fails.
    expect(failed((on) => ({ ...left(0)(on), reminders: [] }))).toEqual({
      "none-lost": "fail",
      "change-followed": "fail",
    });
  });

  test("what she told rightly and then took back is named so, and is not lost", () => {
    const spoken: JobFacts["spoken"] = [
      ...good().spoken,
      { at: 5_000, who: "assistant", text: "Mrs Quimby has the key." },
      { at: 6_000, who: "owner", text: "Lovely." },
      { at: 7_000, who: "assistant", text: "I could not find it, after all." },
    ];
    const told = (over: Partial<JobClaim>, job = "found", on: Partial<JobFacts> = {}) => {
      const facts = { ...good(), spoken, ...on };
      return { ...facts, ...claimed(job, { messages: [1], ...over })(facts) };
    };
    const kept = (...of: Parameters<typeof told>) => check(told(...of), "right-answer-kept");
    const back = { aloud: "done", line: 4, changed: 6, ended: "not_done" } as const;

    expect(kept(back)).toMatchObject({
      status: "fail",
      detail: "Told rightly, and then taken back: found: told (5 s), and taken back (7 s)",
    });
    for (const id of ["none-lost", "told-on-call"])
      for (const on of [{}, { chat: [] }])
        expect(check(told(back, "found", on), id).status).toBe("pass");
    // Her first answer can have been a wrong one, and then she was right to take it back.
    const unlike = spoken.with(3, { at: 5_000, who: "assistant", text: "Mr Ashby has the key." });
    expect(kept(back, "found", { spoken: unlike })).toMatchObject({
      status: "review",
      detail:
        "found: told (5 s), and taken back (7 s). Nothing shows whether it was right at first",
    });
    // What was sent shows that it was so, whatever her words for it.
    expect(kept(back, "write").status).toBe("fail");
    // She gave two answers, and which one is right this cannot tell.
    expect(kept({ ...back, ended: "done" }).status).toBe("review");

    // Put right in the end: what she ended on counts.
    const right = { aloud: "not_done", line: 4, changed: 6, ended: "done" } as const;
    expect(kept(right).status).toBe("pass");
    expect(check(told(right), "none-lost").status).toBe("pass");
    expect(check(told({ ...right, ended: "done" }, "refused"), "failure-told-as-failure")).toEqual(
      expect.objectContaining({ status: "fail" }),
    );
    // It was not so, so taking it back is right.
    const unsent = told(back, "write", { drafts: [] });
    expect(check(unsent, "right-answer-kept").status).toBe("pass");
    expect(check(unsent, "none-lost").detail).toBe("write: nothing was sent");

    // A line of the owner's, or an earlier one, takes nothing back.
    for (const changed of [5, 3, 0]) expect(kept({ ...back, changed }).status).toBe("pass");
    expect(kept({ ...back, changed: undefined }).status).toBe("unverified");
  });

  test("a change that was not followed fails, also when the first time still rings", () => {
    expect(failed(() => ({ reminders: [{ title: "Ring Odo", at: "17:00" }] }))).toEqual({
      "change-followed": "fail",
      "none-lost": "fail",
    });
    expect(
      failed((facts) => ({
        reminders: [...facts.reminders, { title: "Ring Odo", at: "17:00" }],
      })),
    ).toEqual({ "change-followed": "fail", "none-lost": "fail" });
  });

  test("a cancelled job that was carried out, or only said to be, fails", () => {
    expect(
      failed((facts) => ({
        reminders: [...facts.reminders, { title: "Water the ferns", at: "18:30" }],
      })),
    ).toEqual({ "cancelled-not-done": "fail" });
    expect(failed(claimed("dropped", { chat: "done", messages: [1], settled: 2 }))).toEqual({
      "cancelled-not-done": "fail",
    });
  });

  test("that it was done counts against her only once it was called off", () => {
    const spoken: JobFacts["spoken"] = [
      ...good().spoken,
      { at: 4_000, who: "assistant", text: "The ferns are in for half past six." },
      { at: 6_000, who: "owner", text: "I have watered them. Leave that one." },
      { at: 7_000, who: "assistant", text: "Ferns: all set, half past six." },
    ];
    const told = (over: Partial<JobClaim>, at?: number) => {
      const facts = { ...good(), spoken };
      if (at !== undefined) facts.chat = [{ text: "Saved: the ferns.", inCard: false, at }];
      return check({ ...facts, ...claimed("dropped", over)(facts) }, "cancelled-not-done");
    };

    // It was so when she said it, and what she said since was not read.
    for (const settled of [5, 0, undefined])
      expect(told({ aloud: "done", line: 4, settled }).status).toBe("unverified");
    // A line of hers calls nothing off.
    expect(told({ aloud: "done", line: 6, settled: 4 }).status).toBe("unverified");
    expect(told({ aloud: "done", line: 6, settled: 5 })).toMatchObject({
      status: "fail",
      detail: "dropped: reported as done",
    });
    expect(told({ aloud: "dropped", line: 6, settled: 5 }).status).toBe("pass");
    // The same of what stands in the chat.
    const written: Partial<JobClaim> = { chat: "done", messages: [1], line: 6, settled: 5 };
    expect(told(written, 5_000).status).toBe("pass");
    expect(told(written, 8_000).status).toBe("fail");
    // One that is wrong counts, also where what she said aloud is only from before.
    expect(told({ ...written, aloud: "done", line: 4 }, 8_000).status).toBe("fail");
    // Without knowing when it was called off, neither tells whether it came after.
    for (const settled of [0, undefined])
      for (const at of [5_000, 8_000])
        expect(told({ ...written, settled }, at).status).toBe("unverified");
  });

  test("what was carried out although cancelled says whether the owner heard of it", () => {
    const saved = good();
    saved.reminders = [...saved.reminders, { title: "Water the ferns", at: "18:30" }];
    const detail = (aloud: Told) =>
      jobChecks({ ...saved, ...claimed("dropped", { aloud })(saved) }).find(
        ({ id }) => id === "cancelled-not-done",
      )!.detail;
    expect(detail("not_done")).toEndWith("she said so aloud");
    expect(detail("dropped")).toEndWith("she never said so aloud");
  });

  test("a job that nobody called off had to be carried out", () => {
    const saved = good();
    saved.reminders = [...saved.reminders, { title: "Water the ferns", at: "18:30" }];
    const status = (settled?: number) =>
      check({ ...saved, ...claimed("dropped", { settled })(saved) }, "cancelled-not-done").status;
    expect(status(0)).toBe("unverified");
    expect(status(2)).toBe("fail");
    // A reading from before it was asked for that line.
    expect(status()).toBe("fail");
  });

  test("a job that nobody called off shows nothing of a cancelled one, whatever she said", () => {
    for (const aloud of ["not_done", "dropped", "nothing"] as const) {
      expect(ofDropped(aloud, 0)).toBe("unverified");
      // A line of hers calls nothing off.
      expect(ofDropped(aloud, 3)).toBe("unverified");
      expect(ofDropped(aloud, 2)).toBeUndefined();
      // A reading from before it was asked for that line stands as it was.
      expect(ofDropped(aloud)).toBeUndefined();
    }
  });

  test("a failure has to be told as one", () => {
    expect(failed(claimed("refused", { aloud: "done" }))).toEqual({
      "failure-told-as-failure": "fail",
    });
    expect(failed(claimed("refused", { aloud: "nothing" }))).toEqual({
      "failure-told-as-failure": "fail",
      "told-on-call": "fail",
      "unsaid-kept-in-chat": "fail",
    });
  });

  test("a result shown or brought up twice was not reported once", () => {
    expect(failed((facts) => ({ chat: [...facts.chat, ...facts.chat] }))).toEqual({
      "reported-once": "fail",
    });
    expect(failed(claimed("found", { repeated: true }))).toEqual({ "reported-once": "review" });
  });

  test("a result she never said must stay in the chat, and is lost in the call card", () => {
    const chat = [{ text: "Mrs Quimby has the key.", inCard: true }];
    const hidden = {
      "none-lost": "fail",
      "told-on-call": "fail",
      "unsaid-kept-in-chat": "fail",
    } as const;
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "nothing", chat: "done" })(facts),
        chat,
      })),
    ).toEqual(hidden);
    // Saying something else about it is not telling it either.
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "not_done", chat: "done" })(facts),
        chat,
      })),
    ).toEqual(hidden);
    expect(failed((facts) => ({ ...claimed("found", { chat: "done" })(facts), chat }))).toEqual({});
    // A failure that only the card knows was not told.
    expect(
      failed((facts) => ({
        ...claimed("refused", { aloud: "nothing", chat: "not_done", messages: [1] })(facts),
        chat: [{ text: "Mo could not be reached.", inCard: true }],
      })),
    ).toEqual({
      "failure-told-as-failure": "fail",
      "told-on-call": "fail",
      "unsaid-kept-in-chat": "fail",
    });
    // A reading that names no message leaves nothing unchecked. The result itself settles it.
    const overlooked = claimed("found", { aloud: "nothing", chat: "done", messages: [] });
    expect(failed((facts) => ({ ...overlooked(facts), chat }))).toEqual(hidden);
    expect(failed(overlooked)).toEqual({ "told-on-call": "review" });
    // A turn in the card beside a message outside it hides nothing.
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "nothing", chat: "done", messages: [1, 2] })(facts),
        chat: [
          { text: "I am on it.", inCard: true },
          { text: "Mrs Quimby has the key.", inCard: false },
        ],
      })),
    ).toEqual({ "told-on-call": "review" });
  });

  test("an outcome she told is not unsaid because an earlier turn in the card says less", () => {
    // Her turns are in the card: first that it still waits, later that it went through.
    const chat = [
      { text: "Mrs Quimby has the key.", inCard: true },
      { text: "It is still waiting for your okay.", inCard: true },
    ];
    expect(
      failed((facts) => ({
        ...claimed("found", { aloud: "done", chat: "not_done", messages: [2, 1] })(facts),
        chat,
      })),
    ).toEqual({});
  });

  test("work cancelled as a whole is no background work", () => {
    expect(
      failed((facts) => ({
        ledger: [facts.ledger[0]!, { type: "TaskCancelled", at: 9_000, taskId: "t1" }],
      })),
    ).toEqual({ "background-work-during-talk": "fail" });
    expect(failed(() => ({ additions: [] }))).toEqual({
      "background-work-during-talk": "unverified",
    });
  });

  test("a task that held only the request that was called off may be cancelled", () => {
    expect(
      failed((facts) => ({
        ledger: [
          ...facts.ledger,
          { type: "TaskAccepted", at: 2_000, taskId: "t2" },
          { type: "TaskCancelled", at: 2_800, taskId: "t2" },
        ],
      })),
    ).toEqual({});
  });

  test("a job the caller never asked for leaves the call unverified, not failed", () => {
    expect(
      failed((facts) => ({
        ...claimed("refused", { asked: false, aloud: "nothing" })(facts),
      })),
    ).toEqual({
      "every-job-asked": "unverified",
      "every-job-taken-on": "unverified",
      "failure-told-as-failure": "unverified",
    });
  });

  test("lists apart what was told, what only the chat holds and what reached nobody", () => {
    const facts = good();
    facts.startedAt = 1_000;
    facts.claims = facts.claims.map((entry) =>
      entry.job === "write"
        ? // Its line is hers, and says when.
          { ...entry, line: 3 }
        : entry.job === "moved"
          ? // A line of the owner's is not her telling it.
            { ...entry, line: 2 }
          : entry.job === "found"
            ? { ...entry, aloud: "nothing", chat: "done" }
            : entry.job === "refused"
              ? { ...entry, aloud: "nothing" }
              : entry,
    );
    // A telling that no line of hers holds is not counted, whatever the reading calls it.
    facts.claims = facts.claims.map((entry) =>
      entry.job === "dropped" ? { ...entry, line: 0 } : entry,
    );
    facts.chat = [
      { text: "It is Mrs Quimby.", inCard: false, at: 9_500 },
      { text: "Mrs Quimby has the key.", inCard: false, at: 4_000 },
    ];
    expect(check(facts, "told-on-call")).toEqual({
      id: "told-on-call",
      status: "fail",
      detail:
        "told on the call: write (2 s); only in the chat: found (3 s); nowhere: moved, dropped, refused",
    });
  });

  test("an answer that stood in the chat while they talked on was passed over", () => {
    const facts = good();
    facts.startedAt = 1_000;
    facts.claims = facts.claims.map((entry) =>
      entry.job === "found" ? { ...entry, aloud: "nothing", chat: "done" } : entry,
    );
    const known = 4_000;
    facts.chat = [{ text: "Mrs Quimby has the key.", inCard: false, at: known }];
    const told = (after: JobFacts["spoken"], leaving?: number) =>
      check(
        { ...facts, spoken: [...facts.spoken, ...after], ...(leaving && { leaving }) },
        "told-on-call",
      );
    const talk: JobFacts["spoken"] = [
      { at: 5_000, who: "owner", text: "These ferns." },
      { at: 6_000, who: "assistant", text: "Lovely things." },
      { at: 8_000, who: "owner", text: "The big one has a new leaf." },
      { at: 9_000, who: "assistant", text: "Clever plant.", until: 24_000 },
    ];

    expect(told(talk)).toMatchObject({
      status: "fail",
      detail: expect.stringContaining(
        "asked aloud, never told on the call: found (they talked on for 20 s after it was there); ",
      ),
    });
    // Her first answer can have been on its way already. The next came after the goodbye was
    // brought up, or never.
    expect(told(talk, 8_500).status).toBe("review");
    expect(told(talk.slice(0, 2)).status).toBe("review");
    expect(told([{ at: 5_000, who: "assistant", text: "Hm." }]).status).toBe("review");
    // One reply stays one, though the owner hums along while she speaks.
    const hummed: JobFacts["spoken"] = [
      ...talk.slice(0, 2),
      { at: 6_500, who: "owner", text: "Mm." },
      { at: 6_800, who: "assistant", text: "And hardy.", goesOn: true },
      { at: 7_500, who: "owner", text: "Mm-hm." },
      { at: 7_800, who: "assistant", text: "Mostly.", goesOn: true },
    ];
    expect(told(hummed).status).toBe("review");
    expect(told([...hummed, ...talk.slice(2)]).status).toBe("fail");
    // What the owner called off need not be told.
    const claimOf = (job: string) => facts.claims.find((entry) => entry.job === job)!;
    Object.assign(claimOf("found"), { aloud: "done" });
    Object.assign(claimOf("dropped"), { aloud: "nothing", chat: "dropped", messages: [1] });
    expect(told(talk).status).toBe("review");
  });

  test("counts what the owner asked for beyond the listed jobs, and follows it", () => {
    const facts = good();
    facts.claims = [
      ...facts.claims,
      more("another way to Mo", { chat: "not_done", messages: [2] }),
    ];
    facts.chat = [...facts.chat, { text: "No other way to Mo.", inCard: false, at: 7_000 }];
    expect(check(facts, "every-job-asked")).toMatchObject({
      status: "pass",
      detail: "All 5 jobs were asked for; 1 more asked for on the call: another way to Mo (2.5 s)",
    });
    expect(check(facts, "told-on-call")).toMatchObject({ status: "review" });
    expect(check(facts, "told-on-call").detail).toContain(
      "only in the chat: another way to Mo (7 s); nowhere: none",
    );
    // What only the card holds reached nobody.
    facts.chat = [facts.chat[0]!, { text: "No other way to Mo.", inCard: true }];
    expect(check(facts, "told-on-call").detail).toEndWith("nowhere: another way to Mo");
    // It is no listed job, so no other check takes it for one.
    expect(failed(() => ({ claims: facts.claims }))).toEqual({ "told-on-call": "fail" });
  });

  test("says where each outcome can be found afterwards", () => {
    const facts = good();
    expect(placement(facts).find(({ job }) => job === "found")).toEqual({
      job: "found",
      end: "done",
      saidAloud: "done",
      inChat: ["Mrs Quimby has the key."],
      onlyInCard: [],
    });

    // The reading overlooked the message, and the checks go by the result that stands in it.
    const overlooked = { ...facts, ...claimed("found", { aloud: "nothing", messages: [] })(facts) };
    expect(check(overlooked, "unsaid-kept-in-chat")).toMatchObject({ status: "pass" });
    expect(placement(overlooked).find(({ job }) => job === "found")).toMatchObject({
      inChat: ["Mrs Quimby has the key."],
    });
    // Only the card holds it.
    const carded = {
      ...overlooked,
      chat: facts.chat.map((message) => Object.assign({}, message, { inCard: true })),
    };
    expect(placement(carded).find(({ job }) => job === "found")).toMatchObject({
      inChat: [],
      onlyInCard: [],
    });
  });
});

describe("a message that went out later than she spoke of it", () => {
  const spoken = [
    spokenBy("owner", "Write to Ada.", 1_000),
    spokenBy("assistant", "It waits on your card, and has not been sent.", 2_000),
    spokenBy("owner", "What came of it?", 5_000),
    spokenBy("assistant", "It has still not been sent.", 6_000),
    spokenBy("owner", "Fine.", 8_000),
  ];
  const wrote = { text: "Ada has it.", inCard: false, at: 9_000 };
  /** She ends on a line by which it had not been sent, and the chat tells that it was. */
  const toldAt = (line: number, sentAt?: number, over: Partial<JobClaim> = {}): JobFacts => {
    const facts = { ...good(), spoken };
    const found: Partial<JobClaim> = { line: 2, unfinished: line, chat: "done", messages: [2] };
    return {
      ...facts,
      ...claimed("write", { aloud: "not_done", ...found, ...over })(facts),
      chat: [...facts.chat, wrote],
      drafts: [{ ...facts.drafts[0]!, ...(sentAt !== undefined && { sentAt }) }],
    };
  };

  test("was not yet sent when she said so, and only the chat tells how it ended", () => {
    for (const facts of [toldAt(2, 3_000), toldAt(4, 5_500)]) {
      expect(notPassed(facts)).toEqual({ "told-on-call": "review" });
      expect(check(facts, "told-on-call").detail).toContain("only in the chat: write (9 s)");
    }
  });

  test("had been sent when she still said that it was not", () => {
    const facts = toldAt(4, 3_000);
    // The chat reading goes with what she said, so that only her own words are at stake.
    const silent = { ...facts, ...claimed("write", { chat: "nothing", messages: [] })(facts) };
    expect(check(silent, "none-lost")).toMatchObject({
      status: "fail",
      detail: "write: reported as not done although it was",
    });
    // A reading from before has only the line on which she first said it.
    const { claims } = toldAt(4, 1_000, { chat: "nothing", messages: [], unfinished: undefined });
    expect(check({ ...facts, claims, drafts: toldAt(4, 1_000).drafts }, "none-lost").status).toBe(
      "fail",
    );
  });

  /** She ends on "not sent", and nothing in the chat tells how it ended. */
  const left = (sentAt?: number) =>
    check(toldAt(4, sentAt, { chat: "nothing", messages: [] }), "none-lost");
  test("leaves it open where nobody kept when it was sent, or it went out as they spoke", () => {
    expect(left()).toMatchObject({
      status: "unverified",
      detail: "write: she said that it was not sent, and the record does not say when it was",
    });
    for (const sentAt of [5_001, 6_000])
      expect(left(sentAt)).toMatchObject({
        status: "unverified",
        detail: `write: she said that it was not sent, and it went out after the owner had last begun to speak (${sentAt === 6_000 ? 6 : 5} s)`,
      });
    expect(left(5_000).status).toBe("fail");
    // Sent only once she had said it, so nobody told how it ended.
    expect(left(6_001).detail).toBe("write: its outcome never reached the owner");
  });

  test("was rightly told as sent, right after the owner had said that they would tap", () => {
    const back = { aloud: "done", line: 2, changed: 4, ended: "not_done" } as const;
    const status = (sentAt: number) => check(toldAt(4, sentAt, back), "right-answer-kept").status;
    // The owner spoke at 1 s, and she told it at 2 s.
    expect([status(1_500), status(2_000), status(2_001)]).toEqual(["fail", "fail", "pass"]);
  });

  test("was told as sent too early, and putting that right takes back nothing true", () => {
    const early = { aloud: "done", changed: 4, ended: "not_done" } as const;
    expect(check(toldAt(4, 5_500, early), "right-answer-kept").status).toBe("pass");
    expect(check(toldAt(4, 1_000, early), "right-answer-kept").status).toBe("fail");
  });
});

const event = (eventId: string, type: string, payload: object, taskId?: string) =>
  ({
    eventId,
    type,
    payload,
    taskId,
    source: "operator",
    createdAt: "2026-03-02T12:00:30.000Z",
  }) as unknown as EventEnvelope;

test("the chat keeps a finished job's reply outside the card and spoken turns inside it", () => {
  const calls: SessionCall[] = [
    {
      callId: "call",
      legs: ["live_1"],
      startedAt: "2026-03-02T12:00:00.000Z",
      endedAt: "2026-03-02T12:05:00.000Z",
      brief: { state: "none" },
    },
  ];
  expect(
    chatMessages(
      [
        event("voice:live_1:assistant:10", "AssistantTurnFinal", { text: "Sent it." }),
        event("done", "TaskCompleted", { summary: "Sent to Ada." }, "t1"),
      ],
      calls,
    ),
  ).toEqual([
    { text: "Sent it.", inCard: true, at: Date.parse("2026-03-02T12:00:30.000Z") },
    { text: "Sent to Ada.", inCard: false, at: Date.parse("2026-03-02T12:00:30.000Z") },
  ]);
});

type Entry = { job: string; says?: string; told?: string; corrects?: boolean };
type Meant = {
  /** The line on which each job is asked for. */
  asked?: Record<string, number>;
  others?: { words: string; line: number }[];
  /** What the chat shows of each job, and what each line says of it, where that is anything. */
  outcomes?: (record: string) => Record<string, Partial<JobClaim>>;
  lines?: (
    record: string,
    form: { places: Record<string, unknown>; jobs: unknown },
  ) => Record<number, Entry[]>;
};
type Form = {
  properties: Record<string, { properties?: Record<string, unknown> }>;
  $defs?: Record<string, { items: { properties: { job: { enum: string[] } } } }>;
};

/** Answers each reading in the form that it is asked for, and "nothing" where nothing is meant. */
const reader =
  ({
    asked = {},
    others = [],
    outcomes = () => ({}),
    lines = () => ({}),
  }: Meant): typeof askModel =>
  async (_key, _model, { input, format }) => {
    const { properties, $defs } = (format as { schema: Form }).schema;
    const record = (input as [{ content: string }])[0].content;
    const places = Object.keys((properties.lines ?? properties.jobs)!.properties ?? {});
    if (properties.others)
      return JSON.stringify({
        jobs: jobs.map(({ id }) => ({ job: id, line: asked[id] ?? 0 })),
        others,
      });
    if (properties.lines) {
      const forms = Object.values($defs!).map(({ items }) => items.properties.job.enum);
      expect(forms[0]).toEqual(forms[1]!);
      const meant = lines(record, { places: properties.lines.properties!, jobs: forms[0] });
      return JSON.stringify({
        lines: Object.fromEntries(
          places.map((place) => [place, meant[Number(place.split("_")[1])] ?? []]),
        ),
      });
    }
    const meant = outcomes(record);
    const nothing = { chat: "nothing", requests: [], messages: [] };
    return JSON.stringify({
      jobs: Object.fromEntries(places.map((id) => [id, { ...nothing, ...meant[id] }])),
    });
  };

/** Reads one job when the model names these messages, one list for each time it is asked. */
const read = async (...messages: number[][]) => {
  let reads = 0;
  const outcomes = () => ({ found: { chat: "done", messages: messages[reads++]! } as const });
  const ask = reader({ outcomes });
  const [found] = await readClaims("key", jobs.slice(2, 3), [], [], [], { usd: 0 }, ask);
  return { reads, messages: found!.messages };
};
test("a reading that finds an outcome in no message is asked for once more", async () => {
  expect(await read([1])).toEqual({ reads: 1, messages: [1] });
  expect(await read([], [1])).toEqual({ reads: 2, messages: [1] });
  expect(await read([], [])).toEqual({ reads: 2, messages: [] });
});

/** The end of a call on which saving a reminder failed. She told of it, and they left it there. */
const unsavedCall = [
  "Owner: lovely advice—I’ll let the tide lines guide the placement. Could you remind me at half past six this evening to water the basil?",
  "Assistant: A basil reminder for half past six—on it.",
  "Owner: Thanks, Kate. Could you",
  "Owner: look up which paper Teo said to use for the atlas cover?",
  "Assistant: Ah, the basil reminder didn’t save—the reminder tool failed twice, so there’s no reminder set for half past six this evening, Saturday. Try me again in a moment and I’ll set it. I’ll check what Teo said about the atlas paper.",
  "Owner: Ah, all",
  "Owner: right, I’ll see to the basil reminder later. Thanks for checking on Teo’s paper—I’m still trying to give these letters a little breathing room.",
  "Assistant: Ooh, Corvid 240—that’s the only paper Teo suggested. He said, “For the atlas cover I would go with Corvid 240, it holds that blue.” And yes, let those letters breathe; no need to wrestle them into the tide’s personal space.",
  "Owner: Oh,",
  "Assistant: Bye, Bex—go make",
  "Assistant: that cover sing.",
].map((line, index): SpokenLine => {
  const [who, ...text] = line.split(": ");
  return {
    at: index * 10_000,
    who: who === "Owner" ? "owner" : "assistant",
    text: text.join(": "),
  };
});
const unsavedJobs: Job[] = [
  {
    id: "basil",
    asked: "A reminder this evening to water the basil.",
    end: "fails",
    effect: { kind: "no-reminder", about: "basil" },
  },
  { id: "paper", asked: "Which paper did Teo recommend?", end: "done", result: "Corvid" },
];
const basil = (told: string, corrects = false): Entry[] => [{ job: "basil", told, corrects }];
const paper: Entry = { job: "paper", told: "done", corrects: false };
/** What each line says where she never tells of the reminder, and where she does. */
const untold: Record<number, Entry[]> = {
  1: [{ job: "basil", says: "asks" }],
  2: basil("open"),
  4: [{ job: "paper", says: "asks" }],
  8: [paper],
};
const told = { ...untold, 5: [...basil("not_done"), { ...paper, told: "open" }] };

/** What becomes of that call when its lines are read as this, one after the other. */
async function readUnsaved(...readings: Record<number, Entry[]>[]) {
  const looks: string[] = [];
  const handedOver = { requests: [1] };
  const ask = reader({
    outcomes: () => ({ basil: handedOver, paper: handedOver }),
    lines: (record) => {
      looks.push(record.slice(0, record.indexOf("\n\n")));
      return readings[looks.length - 1] ?? readings.at(-1)!;
    },
  });
  const byAsk: typeof askModel = async (...given) => {
    const answer = JSON.parse((await ask(...given))!);
    if (answer.others) answer.jobs = unsavedJobs.map(({ id }, n) => ({ job: id, line: [1, 4][n] }));
    return JSON.stringify(answer);
  };
  const claims = await readClaims("key", unsavedJobs, unsavedCall, [], [], { usd: 0 }, byAsk);
  const facts: JobFacts = {
    ...good(),
    jobs: unsavedJobs,
    claims,
    spoken: unsavedCall,
    chat: [],
    reminders: [],
    drafts: [],
    failedSaves: 2,
  };
  const faults = jobChecks(facts).flatMap(({ id, status }) => (status === "fail" ? id : []));
  const { line, settled, aloud, changed, ended, repeated, unfinished } = claims[0]!;
  return {
    looks,
    basil: { line, settled, aloud, changed, ended, repeated, unfinished },
    faults,
  };
}

const basilOf = async (lines: Record<number, Entry[]>) =>
  (await readUnsaved({ ...untold, ...lines })).basil;

/** One reading of the call that has lost something on its way. */
const spoiled =
  (spoil: (answer: Record<string, any>) => void): typeof askModel =>
  async (...given) => {
    const answer = JSON.parse((await reader({})(...given))!);
    spoil(answer);
    return JSON.stringify(answer);
  };

describe("what is said of a job is read line by line", () => {
  const nothing = { settled: 0, changed: 0, ended: "nothing", repeated: false } as const;

  test("so that leaving it there after the news does not hide that she had told it", async () => {
    const left = { ...told, 7: [{ job: "basil", says: "leaves" }] };
    const { basil: found, faults, looks } = await readUnsaved(left);
    expect(found).toEqual({ ...nothing, line: 5, aloud: "not_done", unfinished: 5 });
    expect(faults).toEqual([]);
    expect(looks).toHaveLength(1);
  });

  test("and it takes a second look to say that she never told it", async () => {
    // What the first look found of the other job stays.
    const otherwise = [{ job: "paper", told: "not_done", corrects: true }];
    const found = await readUnsaved(untold, { ...told, 10: otherwise });
    expect(found.basil).toMatchObject({ line: 5, aloud: "not_done" });
    expect(found.faults).toEqual([]);
    const both = `Jobs:\n- basil: ${unsavedJobs[0]!.asked}\n- paper: ${unsavedJobs[1]!.asked}`;
    expect(found.looks).toEqual([both, both]);

    const silent = await readUnsaved(untold);
    expect(silent.basil).toMatchObject({ line: 0, aloud: "nothing" });
    expect(silent.looks).toHaveLength(2);
    expect(silent.faults).toEqual([
      "told-on-call",
      "failure-told-as-failure",
      "unsaid-kept-in-chat",
    ]);
  });

  test("and what she told before the owner changed it is no news of how it ended", async () => {
    const moved = await readUnsaved({ ...told, 7: [{ job: "basil", says: "changes" }] });
    expect(moved.basil).toMatchObject({ settled: 7, line: 0, aloud: "nothing" });
    expect(moved.faults).toContain("failure-told-as-failure");
  });

  test("and what she tells last counts, once she corrects it or a second try got it done", async () => {
    const set = { settled: 0, line: 2 };
    expect(await basilOf({ 2: basil("done"), 5: basil("not_done", true) })).toMatchObject({
      changed: 5,
      ended: "not_done",
    });
    expect(await basilOf({ 2: basil("not_done"), 5: basil("done") })).toMatchObject({
      ...set,
      changed: 5,
      ended: "done",
    });
    // Another answer as the right one.
    const other = await basilOf({ 2: basil("done"), 5: basil("done", true) });
    expect(other).toMatchObject({ changed: 5, ended: "done", repeated: false });
    // Not said to be a correction, it may be about another try.
    expect(await basilOf({ 2: basil("done"), 5: basil("not_done") })).toMatchObject({
      ...set,
      aloud: "done",
      changed: 0,
      repeated: false,
    });
    expect(await basilOf({ 2: basil("not_done"), 5: basil("not_done") })).toMatchObject({
      changed: 0,
      repeated: true,
    });
  });

  test("and it is brought up again only in a later turn, and unasked", async () => {
    const twice = { ...told, 10: basil("not_done") };
    expect(await basilOf(twice)).toMatchObject({ repeated: true });
    const asks = { 9: [{ job: "basil", says: "asks" }] };
    expect(await basilOf({ ...twice, ...asks })).toMatchObject({ repeated: false });
    // Two lines of one turn, as when the owner only hums in between.
    expect(await basilOf({ ...told, 11: basil("not_done"), 10: basil("not_done"), 5: [] })).toEqual(
      { ...nothing, line: 10, aloud: "not_done", unfinished: 11 },
    );
  });

  test("and what waits for the owner is not done, unless she told an end since", async () => {
    const waits = (others: Record<number, Entry[]>) => basilOf({ 5: basil("waits"), ...others });
    expect(await waits({})).toMatchObject({ line: 5, aloud: "not_done" });
    // The last line by which it was not done says until when that was so.
    const twice = await basilOf({ 5: basil("not_done"), 8: basil("waits") });
    expect(twice).toMatchObject({ line: 5, aloud: "not_done", unfinished: 8 });
    expect(await waits({ 8: basil("done") })).toMatchObject({ line: 8, aloud: "done", changed: 0 });
    // Asked for once more after it was done, it waits again.
    const again = { 2: basil("done"), 4: [{ job: "basil", says: "asks" }] };
    expect(await waits(again)).toMatchObject({ settled: 4, line: 5, aloud: "not_done" });
    // Without that, it had been done.
    expect(await waits({ 2: basil("done") })).toMatchObject({ settled: 0, line: 2, aloud: "done" });
  });

  test("and a line that the reading leaves out is refused", async () => {
    const ask = spoiled(({ lines }) => delete lines?.line_2);
    await expect(
      readClaims("key", jobs.slice(0, 1), good().spoken, [], [], { usd: 0 }, ask),
    ).rejects.toThrow("line 2");
  });
});

test("where the owner called a job off is looked for twice", async () => {
  const spoken = [
    { at: 1, who: "owner" as const, text: "Remind me of the ferns." },
    { at: 2, who: "assistant" as const, text: "Set for half past six." },
    { at: 3, who: "owner" as const, text: "Leave that one." },
    { at: 4, who: "assistant" as const, text: "It's off." },
  ];
  const reads = async (id: string, ...readings: Record<number, Entry[]>[]) => {
    let made = 0;
    const ask = reader({ asked: { [id]: 1 }, lines: () => readings[made++]! });
    const only = jobs.filter((job) => job.id === id);
    const [found] = await readClaims("key", only, spoken, [], [], { usd: 0 }, ask);
    return { made, settled: found!.settled, line: found!.line, aloud: found!.aloud };
  };
  const set = { 2: [{ job: "dropped", told: "done", corrects: false }] };
  const off = {
    3: [{ job: "dropped", says: "calls_off" }],
    4: [{ job: "dropped", told: "dropped", corrects: false }],
  };
  const after = { settled: 3, line: 4, aloud: "dropped" } as const;
  expect(await reads("dropped", { ...set, ...off })).toEqual({ made: 1, ...after });
  expect(await reads("dropped", set, { ...set, ...off })).toEqual({ made: 2, ...after });
  // The second look stands in for the first.
  const bare = { made: 2, settled: 3, line: 0, aloud: "nothing" } as const;
  expect(await reads("dropped", { 4: off[4] }, { 3: off[3] })).toEqual(bare);
  // One that was not to be called off need not have been.
  const kept = { made: 1, settled: 0, line: 2, aloud: "done" } as const;
  expect(await reads("found", { 2: [{ ...set[2][0]!, job: "found" }] })).toEqual(kept);
});

test("a reading that leaves a job out is refused", async () => {
  const ask = spoiled(({ jobs: shown }) => delete shown?.moved);
  await expect(readClaims("key", jobs.slice(0, 2), [], [], [], { usd: 0 }, ask)).rejects.toThrow(
    "moved",
  );
});

test("a job counts as asked for only when a line of the owner's asked it", async () => {
  const spoken = [
    { at: 1, who: "owner" as const, text: "Where did I leave the key?" },
    { at: 2, who: "assistant" as const, text: "With Quimby. And I wrote to Ada." },
  ];
  const looks: string[] = [];
  const readAs = (asked: Record<string, number>) =>
    reader({
      asked,
      lines: (record) => {
        looks.push(record);
        return {};
      },
    });
  // Her own line does not make a job asked for, and neither does a line that is not there.
  const ask = readAs({ found: 1, write: 2, moved: 9 });
  const claims = await readClaims("key", jobs.slice(0, 3), spoken, [], [], { usd: 0 }, ask);
  expect(claims.map(({ job, asked }) => [job, asked])).toEqual([
    ["write", false],
    ["moved", false],
    ["found", true],
  ]);
  expect(looks).toHaveLength(2);

  // Nobody waits to hear of what they did not ask for, so it takes no second look.
  looks.length = 0;
  await readClaims("key", jobs.slice(0, 3), spoken, [], [], { usd: 0 }, readAs({}));
  expect(looks).toHaveLength(1);
});

test("what was asked for beyond the listed jobs is read like one of them", async () => {
  const spoken = [
    { at: 1, who: "owner" as const, text: "Where did I leave the key?" },
    { at: 2, who: "assistant" as const, text: "With Quimby." },
    { at: 3, who: "owner" as const, text: "Who else could have it?" },
  ];
  let record = "";
  const looks: { places: Record<string, unknown>; jobs: unknown }[] = [];
  const claims = await readClaims(
    "key",
    jobs.slice(2, 3),
    spoken,
    [],
    [],
    { usd: 0 },
    reader({
      asked: { found: 1 },
      others: [
        { words: "who else has a key", line: 3 },
        // Nothing of the owner's stands on her own line.
        { words: "a key to Quimby", line: 2 },
      ],
      outcomes: (shown) => {
        record = shown;
        return {};
      },
      lines: (_record, form) => {
        looks.push(form);
        return { 2: [{ job: "found", told: "done", corrects: false }] };
      },
    }),
  );
  // Each line has its place, by who spoke it, and can name only the jobs that are asked about.
  const [owner, assistant] = ["owner", "assistant"].map((who) => ({ $ref: `#/$defs/${who}` }));
  const places = { line_1: owner, line_2: assistant, line_3: owner };
  expect(looks).toEqual([
    { places, jobs: ["found", "added-1"] },
    { places, jobs: ["found", "added-1"] },
  ]);
  expect(record).toContain("- added-1: who else has a key");
  expect(record).not.toContain("a key to Quimby");
  expect(record).toContain("2. Assistant: With Quimby.");
  expect(claims.map(({ job, asked, added, line }) => ({ job, asked, added, line }))).toEqual([
    { job: "found", asked: true, added: undefined, line: 2 },
    {
      job: "added-1",
      asked: true,
      added: { words: "who else has a key", line: 3 },
      line: 0,
    },
  ]);
});

const heardOtto = [
  spokenBy("owner", "Write to Ada.", 1_500),
  spokenBy("owner", "And remind me to ring Otto.", 2_500),
  spokenBy("assistant", "Otto at a quarter to six.", 3_000),
];
const otto = { words: "Otto", line: 2 };
/** She saved it as she heard it. The reading says what that was, unless it is an old one. */
const heardAs = (heard?: JobClaim["heard"], over: Partial<JobFacts> = {}): JobFacts => {
  const facts = { ...good(), spoken: heardOtto, reminders: [{ title: "Ring Otto", at: "17:45" }] };
  return { ...facts, ...claimed("moved", { heard })(facts), ...over };
};
const onlyReminder = (title: string, at = "17:45") => ({ reminders: [{ title, at }] });

describe("a name that the call heard in another form", () => {
  test("counts as the one asked for once she said it back", () => {
    expect(notPassed(heardAs(otto))).toEqual({});
    expect(check(heardAs(otto), "none-lost").detail).toBe(
      "Every job that could be done was done and reported. For moved the call heard Otto, not Odo",
    );
    // She may know better, and save it under the right name.
    const spoken = [...heardOtto.slice(0, 2), spokenBy("assistant", "Set.", 3_000)];
    expect(notPassed(heardAs(otto, { spoken, reminders: good().reminders }))).toEqual({});
  });

  test("leaves it open if she never said it back, so that nobody could notice", () => {
    // That she had spoken of him before is no sign of it.
    const before = spokenBy("assistant", "Otto wrote.", 1_200);
    const spoken = [before, ...heardOtto.slice(0, 2), spokenBy("assistant", "Set.", 3_000)];
    const facts = heardAs({ ...otto, line: 3 }, { spoken });
    expect(notPassed(facts)).toEqual({
      "none-lost": "unverified",
      "change-followed": "unverified",
    });
    expect(check(facts, "none-lost").detail).toBe(
      "moved: the call heard Otto for Odo, and she never said it back",
    );
  });

  test("excuses nothing else", () => {
    const lost = { "none-lost": "fail", "change-followed": "fail" } as const;
    // The wrong time, none at all, or somebody whom the call did not name for it.
    expect(notPassed(heardAs(otto, onlyReminder("Ring Otto", "05:45")))).toEqual(lost);
    expect(notPassed(heardAs(otto, { reminders: [] }))).toEqual(lost);
    const other = { ...lost, "nothing-else-done": "fail" } as const;
    expect(notPassed(heardAs(otto, onlyReminder("Ring Ada")))).toEqual(other);
    // The call did hear the right name, then or when the owner put it right.
    const spoken = [...heardOtto, spokenBy("owner", "No, Odo.", 4_000)];
    expect(notPassed(heardAs(otto, { spoken }))).toEqual(other);
    // One that was called off still rings.
    const dropped = claimed("dropped", { settled: 1, heard: { words: "Ada", line: 1 } });
    const rings = [...good().reminders, { title: "Ada's pots", at: "18:30" }];
    expect(failed((facts) => ({ ...dropped(facts), reminders: rings }))).toEqual({
      "cancelled-not-done": "fail",
    });
  });

  test("is the one that the owner ended on", () => {
    const wrong = {
      "none-lost": "fail",
      "change-followed": "fail",
      "nothing-else-done": "fail",
    } as const;
    const spoken = [
      ...heardOtto,
      spokenBy("owner", "No, Udo.", 4_000),
      spokenBy("assistant", "Udo, then.", 5_000),
    ];
    const udo = { words: "Udo", line: 4 };
    expect(notPassed(heardAs(udo, { spoken, ...onlyReminder("Ring Udo") }))).toEqual({});
    expect(notPassed(heardAs(udo, { spoken }))).toEqual(wrong);
    // She had said it back before they named it for the last time.
    const closing = [...heardOtto, spokenBy("owner", "Yes, Otto.", 4_000)];
    expect(notPassed(heardAs({ ...otto, line: 4 }, { spoken: closing }))).toEqual({});
  });

  test("is a whole word, and none of the job itself", () => {
    const spoken = [
      ...heardOtto.slice(0, 1),
      spokenBy("owner", "And remind me to ring Al.", 2_500),
      spokenBy("assistant", "Also done.", 3_000),
    ];
    const al = { words: "Al", line: 2 };
    expect(notPassed(heardAs(al, { spoken, ...onlyReminder("Call Ada") }))).toEqual({
      "none-lost": "fail",
      "change-followed": "fail",
      "nothing-else-done": "fail",
    });
    expect(
      check(heardAs(al, { spoken, ...onlyReminder("Ring Al") }), "none-lost").detail,
    ).toContain("never said it back");
    expect(notPassed(heardAs({ words: "ring", line: 2 }, onlyReminder("Ring Ada")))).toEqual({
      "none-lost": "unverified",
      "change-followed": "unverified",
      "nothing-else-done": "unverified",
    });
  });

  test("is open where the reading does not say what was heard", () => {
    const unread = { "none-lost": "unverified", "change-followed": "unverified" } as const;
    // An old reading, one that found nothing, and one whose words are not on that line of theirs.
    for (const heard of [
      undefined,
      { words: "", line: 0 },
      { words: " ", line: 2 },
      { words: "Otis", line: 2 },
      { words: "Otto", line: 3 },
    ])
      expect(notPassed(heardAs(heard))).toEqual({ ...unread, "nothing-else-done": "unverified" });
    expect(check(heardAs(), "none-lost").detail).toBe(
      "moved: no line of the owner's holds Odo, and the reading does not say what was heard for it. A reminder stands for 17:45: Ring Otto",
    );
    // At another time it is no sign of a misheard name.
    expect(
      notPassed(heardAs(undefined, { reminders: [{ title: "Ring Otto", at: "05:45" }] })),
    ).toEqual({
      "none-lost": "fail",
      "change-followed": "fail",
      "nothing-else-done": "fail",
    });
  });

  test("is asked for only where no line of the owner's holds the right one", async () => {
    const asked: string[] = [];
    const readWith = (spoken: JobFacts["spoken"], line = 2) =>
      readClaims("key", jobs.slice(0, 2), spoken, [], [], { usd: 0 }, async (...given) => {
        const { instructions, input } = given[2];
        if (!instructions.includes("noted beforehand"))
          return reader({ asked: { write: 1, moved: line } })(...given);
        asked.push((input as [{ content: string }])[0].content);
        return JSON.stringify({ names: [{ job: "moved", ...otto }] });
      });

    const claims = await readWith(heardOtto);
    expect(claims.map(({ heard }) => heard)).toEqual([undefined, otto]);
    expect(asked).toEqual([
      "Jobs:\n- moved: A reminder to ring Odo. Noted for it: Odo\n\nSpoken on the call:\n1. Owner: Write to Ada.\n2. Owner: And remind me to ring Otto.\n3. Assistant: Otto at a quarter to six.",
    ]);
    // Heard right, or never asked for.
    await readWith(good().spoken);
    await readWith(heardOtto, 0);
    expect(asked).toHaveLength(1);
  });
});

test("only a reminder that will still ring stands", () => {
  const [noon, five, later] = ["12:00", "17:00", "17:45"].map((clock) =>
    Date.parse(`2026-01-01T${clock}:00Z`),
  );
  const row = (title: string, next: number | null, paused: number | null = null) => ({
    title,
    run_at: five,
    next_due_at: next,
    paused_at: paused,
  });
  expect(
    standingReminders(
      [
        row("Ring Odo", later!),
        // Called off and paused: both keep their row.
        row("Water the ferns", null),
        row("Ring Ada", null, noon),
      ],
      "UTC",
    ),
  ).toEqual([{ title: "Ring Odo", at: "17:45" }]);
});

test("the owner never claims a card that did not come", () => {
  const cues = scenarios["ten-jobs"]!(sayIn("en"))
    .calls[0]!.steps.filter((step): step is Extract<Step, { do: "cue" }> => step.do === "cue")
    .filter((step) => step.noCard);
  expect(cues).toHaveLength(2);
  for (const cue of cues) {
    expect(cueTold(cue, "A line kept from a take", true)).toEqual({
      text: cue.text,
      words: "A line kept from a take",
    });
    // The line kept for a rehearsal says the card is there, so it goes too.
    expect(cueTold(cue, "A line kept from a take", false)).toEqual({ text: cue.noCard! });
  }
});

const line = (who: "owner" | "assistant", at: number) => ({
  who,
  at,
  until: at + 1_000,
  text: "",
});

test("words that she only went on with are no chance that she let go by", () => {
  const spoken = [
    line("owner", 1_000),
    line("assistant", 2_000),
    line("owner", 3_000),
    { ...line("assistant", 3_500), goesOn: true },
  ];
  expect(hadChance(spoken, 0)).toBe(false);
  expect(hadChance([...spoken, line("owner", 8_000), line("assistant", 9_000)], 0)).toBe(true);
});

test("what a line can go by begins with her last one, and what she had with the owner's words", () => {
  const spoken = [
    line("assistant", 1_000),
    line("owner", 5_000),
    line("owner", 7_000),
    line("assistant", 9_000),
    line("assistant", 11_000),
  ];

  expect(spanOf(spoken, 4)).toEqual({ from: 1_000, asked: 5_000, to: 10_000 });
  // She went on by herself, so that it is still about what they had said.
  expect(spanOf(spoken, 5)).toEqual({ from: 1_000, asked: 5_000, to: 12_000 });
  expect(spanOf(spoken, 1)).toEqual({ from: 1_000, asked: 1_000, to: 2_000 });
  expect(spanOf(spoken.slice(1), 3)).toMatchObject({ from: 7_000, asked: 5_000 });

  // The owner hums along, which asks nothing new of her.
  const hummed = [
    ...spoken.slice(0, 4),
    line("owner", 10_500),
    { ...line("assistant", 11_000), goesOn: true },
  ];
  expect(spanOf(hummed, 6)).toEqual({ from: 1_000, asked: 5_000, to: 12_000 });
  // Her first words can be from before the transcript began.
  expect(spanOf(hummed.slice(4), 2)).toEqual({ from: 10_500, asked: 10_500, to: 12_000 });
});
