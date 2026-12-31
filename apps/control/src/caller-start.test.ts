import { afterEach, expect, setSystemTime, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { callLegs } from "./call-records.ts";
import { liveContextFixtureSchema } from "./live-context-briefing.ts";
import { putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { FakeOperator } from "./runtime-fixture.ts";
import { conversation } from "./spoken-conversation-fixture.ts";

// A call is told what time it is, to the minute. Every session here starts at the same full minute, so
// far ahead that the real time in which a session is made does not get there.
const START = (Math.ceil(Date.now() / 60_000) + 60) * 60_000;
afterEach(() => void setSystemTime());

const OWNER_NUMBER = "+34600000001";
const PASSPHRASE = "Correct Horse Battery Staple 42";
const phone = {
  sessionChannel: "phone_call",
  callDirection: "inbound",
  callerNumber: "+34600000002",
} as const;
const ownPhone = { ...phone, callerNumber: OWNER_NUMBER };

/** The owner's session, with what the owner's own calls start with besides the conversation. */
async function owner(more: Partial<Parameters<typeof conversation>[0]> = {}) {
  const talk = await conversation({
    ...more,
    judgeScreen: async () => "ordinary",
    liveContext: liveContextFixtureSchema.parse({
      nowIso: "2026-12-19T08:45:00.000Z",
      timeZone: "Europe/Madrid",
      ownerCard: [{ authority: "source_reported", text: "Repairs vintage telescopes" }],
      nowMdText: "## Needs review\n- Check the lease for the studio",
      hindsightStartupMemories: [{ text: "Ada and the owner sing in a choir." }],
      calendarEvents: [
        {
          title: "Dentist with Teo",
          start: "2026-12-19T10:00:00.000Z",
          endExclusive: "2026-12-19T11:00:00.000Z",
        },
      ],
      t3Threads: [
        {
          threadId: "t3-1",
          projectId: "harbour",
          title: "Harbour map cleanup",
          status: "waiting_approval",
          pendingRequestCount: 1,
        },
      ],
      reminders: [{ title: "Water the lemon tree", dueAt: "2026-12-19T09:30:00.000Z" }],
      seededEpisodes: [
        {
          episodeId: "earlier",
          voiceSessionId: "another-session",
          providerSessionId: "another-call",
          startedAt: "2026-12-18T17:00:00.000Z",
          endedAt: "2026-12-18T17:10:00.000Z",
          registerArc: "friendly",
          openLoops: [],
          topics: [],
          turnCount: 4,
          source: "deterministic",
          summary: "They compared sleeper trains to Vienna.",
        },
      ],
    }),
  });
  const timers = stoppedClock();
  setSystemTime(START);
  const { ledger, gateway, call, say, end: endAtProvider, kept, created, sent, ids } = talk;
  const { voiceSessionId: sessionId } = ids();
  return {
    ...talk,
    timers,
    sessionId,
    start: async (extra?: object) => {
      const before = sent.length;
      expect((await timers.through(call("POST", extra))).ok).toBe(true);
      const at = created.length - 1;
      return {
        /** What the call was told as it started, and what it has been told since. */
        told: () => [created[at]!, ...sent.slice(before)].join("\n"),
        /** All that the voice model starts from. */
        opening: () => {
          const { instructions, input } = JSON.parse(created[at]!).session;
          expect(instructions).toBeString();
          return { instructions, input };
        },
      };
    },
    end: async (extra?: object) => {
      expect((await timers.through(call("DELETE", extra))).ok).toBe(true);
    },
    /** The provider ends the call, and nobody hangs up. */
    providerEnds: async () => {
      const { providerSessionId } = ids();
      endAtProvider();
      await timers.until(
        () => !gateway.isCallActive({ voiceSessionId: sessionId, providerSessionId }),
      );
    },
    says: async (role: "input" | "output", text: string) => {
      say(role, text, 100);
      await timers.until(() => kept().includes(text));
    },
    work: (type: "TaskAccepted" | "TaskCompleted", payload: object) => {
      const { connectionEpoch } = ledger.currentSessionConnection(sessionId)!;
      ledger.appendEvent(sessionId, connectionEpoch, {
        eventId: `${type}:hotel`,
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "hotel",
        type,
        payload,
      } as Parameters<typeof ledger.appendEvent>[2]);
    },
    async [Symbol.asyncDispose]() {
      timers[Symbol.dispose]();
      await talk.close();
    },
  };
}

type Kind = {
  kind: string;
  text: string;
  /** Without it, every call of the owner's has it. */
  leave?: (talk: Awaited<ReturnType<typeof owner>>) => unknown;
};
const kinds: Kind[] = [
  {
    kind: "words",
    text: "My sister lands on Friday.",
    leave: ({ says }) => says("input", "My sister lands on Friday."),
  },
  {
    kind: "replies",
    text: "It has been a year since her last visit.",
    leave: ({ says }) => says("output", "It has been a year since her last visit."),
  },
  {
    kind: "open jobs",
    text: "Book the Aurora hotel",
    leave: ({ work }) => work("TaskAccepted", { title: "Book the Aurora hotel" }),
  },
  {
    kind: "results",
    text: "Room 12 is booked",
    leave: ({ work }) => {
      work("TaskAccepted", { title: "Book a hotel" });
      work("TaskCompleted", { summary: "Room 12 is booked" });
    },
  },
  { kind: "recaps", text: "They compared sleeper trains to Vienna." },
  { kind: "profile", text: "Repairs vintage telescopes" },
  { kind: "memories", text: "sing in a choir" },
  { kind: "notes", text: "Check the lease for the studio" },
  { kind: "calendar", text: "Dentist with Teo" },
  { kind: "reminders", text: "Water the lemon tree" },
  { kind: "coding threads", text: "Harbour map cleanup" },
];

test.each(kinds)("a caller on the owner's session is not told the owner's $kind", async (row) => {
  await using talk = await owner();
  const { timers, start, end } = talk;
  await start();
  await row.leave?.(talk);
  await end();
  // The owner's next call has it, so there is something to keep from a caller.
  expect((await start()).told()).toContain(row.text);
  await end();

  const caller = await start(phone);
  await timers.pass(10_000);
  expect(caller.told()).not.toContain(row.text);
});

test("a call with someone else gets current instructions without the owner's earlier list", async () => {
  await using talk = await owner();
  const rules = talk.ledger.standingInstructions;
  const old = "Never book a morning flight.";
  const text = "Book flights after ten.";
  const { id, revision } = rules.change({ action: "add", text: old }, "owner").instructions[0]!;
  expect((await talk.start()).told()).toContain(old);
  await talk.end();
  rules.change({ action: "update", id, revision, text }, "owner");
  const { instructions } = (await talk.start(phone)).opening();
  expect(instructions).toContain(text);
  expect(instructions).not.toContain(old);
});

/** What a caller hears on a session that nobody used before. */
async function unusedOpening() {
  await using talk = await owner();
  return (await talk.start(phone)).opening();
}

test("a caller starts as on a session that nobody used, also on new media and after a restart", async () => {
  const unused = await unusedOpening();
  let talk = await owner();
  try {
    await talk.start();
    for (const { leave } of kinds.filter(({ kind }) => kind !== "open jobs")) await leave?.(talk);
    await talk.end();

    expect((await talk.start(phone)).opening()).toEqual(unused);
    await talk.end({ reason: "media-recovery" });
    expect((await talk.start(phone)).opening()).toEqual(unused);

    talk.timers[Symbol.dispose]();
    await talk.stop();
    talk = await owner({ goesOn: talk });
    expect((await talk.start(phone)).opening()).toEqual(unused);
  } finally {
    await talk[Symbol.asyncDispose]();
  }
});

test("a caller is told nothing of the owner's job, of its result or of news", async () => {
  const operator = new FakeOperator();
  await using talk = await owner({ operator });
  const { timers, start, end, compact, runtime, ids, sessionId } = talk;
  await start();
  const delegated = runtime.handleOpenAiFunctionCall({
    ...ids(),
    providerCallId: "book",
    name: "delegate_to_operator",
    instruction: "Book the Aurora hotel",
  });
  await timers.through(delegated);
  await timers.until(() => operator.actions.length === 1);
  await end();
  const restated = async (call: Awaited<ReturnType<typeof start>>) => {
    const before = call.told().length;
    compact();
    await timers.until(() => call.told().slice(before).includes("state>>>"));
    return call.told().slice(before);
  };
  expect(await restated(await start())).toContain("Book the Aurora hotel");
  expect(runtime.activeWork(sessionId)).toBeDefined();
  await end();

  const caller = await start(phone);
  expect(runtime.activeWork(sessionId)).toBeUndefined();
  expect(runtime.openWork(sessionId)).toBeUndefined();
  expect(await restated(caller)).not.toContain("Aurora");
  const cancelled = runtime.handleOpenAiFunctionCall({
    ...ids(),
    providerCallId: "stop",
    name: "cancel_operator_task",
  });
  await expect(timers.through(cancelled)).rejects.toThrow("No matching active task to cancel");

  runtime.watchRules.addRule({ name: "Parcels", source: "build", action: "nudge" });
  for (const kind of ["failed", "log"])
    await runtime.watchRules.ingest({
      eventId: kind,
      source: "build",
      kind,
      title: "Parcel",
      summary: "The parcel is at Ada's.",
    });
  const { commandId: lastPromptId } = operator.actions[0]!;
  const { threadId } = operator.target;
  operator.emit({
    kind: "assistant-text",
    eventId: "text",
    threadId,
    messageID: "reply",
    text: "Room 12 is booked",
    finalized: true,
  });
  operator.emit({ kind: "completed", eventId: "done", threadId, lastPromptId });
  const { ledger } = talk;
  await timers.until(() => JSON.stringify(ledger.replay(sessionId, 0)).includes("Room 12"));
  await timers.pass(10_000);
  for (const text of ["Aurora", "Room 12", "Ada's"]) expect(caller.told()).not.toContain(text);
});

test("a caller does not go on with an app call that lost its connection", async () => {
  await using talk = await owner();
  const { timers, start, end, says, gateway, ids, ledger, sessionId } = talk;
  await start();
  await says("input", "My sister lands on Friday.");
  const call = ids();
  gateway.noteWatch({ ...call, key: "parcel", brief: "The parcel is at Ada's." });
  gateway.enqueueIdleNudge({ ...call, content: "Teo wrote back." });
  await end({ reason: "media-recovery" });

  const caller = await start(phone);
  await timers.pass(10_000);
  expect(caller.told()).not.toContain("My sister lands on Friday.");
  expect(caller.told()).not.toContain("The parcel is at Ada's.");
  expect(caller.told()).not.toContain("Teo wrote back.");
  // The app call is over, and this is one of its own.
  const { providerSessionId } = ids();
  expect(callLegs(ledger.database, sessionId, providerSessionId)).toEqual([providerSessionId]);
});

test("an app call does not go on with a phone call that lost its connection", async () => {
  await using talk = await owner();
  const { timers, start, end, say, remember, ids, ledger, sessionId } = talk;
  await start(phone);
  await end({ reason: "media-recovery" });

  await start();
  say("input", "My sister lands on Friday.", 100);
  const spoken = () =>
    ledger.replay(sessionId, 0).events.filter(({ type }) => type === "UserTurnFinal");
  await timers.until(() => spoken().length > 0);
  // Taken for words from the phone line, they would be redacted and kept out of memory.
  expect(spoken()).toMatchObject([{ payload: { text: "My sister lands on Friday." } }]);
  const { providerSessionId } = ids();
  expect(callLegs(ledger.database, sessionId, providerSessionId)).toEqual([providerSessionId]);
  await end();
  expect(remember()).toContain("My sister lands on Friday.");
});

test("Renata answers a stranger with an Italian number, never the owner with one", async () => {
  const [ownNumber, stranger] = ["+393330000000", "+393330000001"];
  for (const [callerNumber, authState, ownerNumberTestBypass] of [
    [ownNumber, "owner_locked", false],
    // Taken for a stranger on purpose, to try the line out.
    [ownNumber, "external_public", true],
    [stranger, "external_public", false],
  ] as const) {
    await using talk = await owner();
    const { timers, runtime, sessionId, start } = talk;
    await timers.through(
      putPhoneLineSettings(runtime, {
        ownerPhoneNumbers: [ownNumber],
        ownerNumberTestBypass,
        askOwnerPassphrase: true,
        ownerPassphrase: PASSPHRASE,
      }),
    );
    const call = await start({ ...phone, callerNumber });
    expect(runtime.sessionAuthState(sessionId)).toBe(authState);
    expect(call.opening().instructions.includes("Renata")).toBe(callerNumber === stranger);
  }
});

/**
 * The owner calls the phone line after an app call, gives the passphrase and has a job under way.
 * `named` is what their device calls that phone call.
 */
async function verified(named: object = {}) {
  const operator = new FakeOperator();
  const talk = await owner({ operator });
  const { timers, start, end, says, say, runtime, sessionId, ids } = talk;
  await timers.through(
    putPhoneLineSettings(runtime, {
      ownerPhoneNumbers: [OWNER_NUMBER],
      ownerNumberTestBypass: false,
      askOwnerPassphrase: true,
      ownerPassphrase: PASSPHRASE,
    }),
  );
  await start();
  await says("input", "My sister lands on Friday.");
  await end();
  const locked = await start({ ...ownPhone, ...named });
  expect(locked.told()).not.toContain("My sister lands on Friday.");
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
  say("input", PASSPHRASE, 100);
  await timers.until(() => runtime.sessionAuthState(sessionId) === "owner_unlocked");
  const ask = (name: "delegate_to_operator" | "steer_operator", instruction: string) =>
    timers.through(
      runtime.handleOpenAiFunctionCall({
        ...ids(),
        providerCallId: crypto.randomUUID(),
        name,
        instruction,
      }),
    );
  await ask("delegate_to_operator", "Book the Aurora hotel");
  await timers.until(() => operator.actions.length === 1);
  expect(runtime.activeTaskInstruction(sessionId)).toContain("Aurora");
  return { ...talk, operator, ask };
}

test("a caller who gave the passphrase has the conversation when the line reconnects", async () => {
  const named = { desktopAttemptId: crypto.randomUUID() };
  await using talk = await verified(named);
  const { start, end, runtime, sessionId } = talk;
  await end({ reason: "media-recovery", ...named });
  const back = await start({ ...ownPhone, ...named });
  expect(back.told()).toContain("My sister lands on Friday.");
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
  expect(runtime.activeTaskInstruction(sessionId)).toContain("Aurora");
});

type Verified = Awaited<ReturnType<typeof verified>>;
const drops = ({ end }: Verified) => end({ reason: "media-recovery" });
type Takeover = {
  who: string;
  next: object;
  /** What happens to the line of the call that the passphrase opened. */
  before?: (talk: Verified) => Promise<unknown>;
};
const { callerNumber: _, ...unnumbered } = phone;
const takeovers: Takeover[] = [
  { who: "another number", next: phone },
  // A number can be forged, so it proves nothing.
  { who: "the owner's number", next: ownPhone },
  { who: "a withheld number", next: { ...phone, callerNumber: null } },
  { who: "no number at all", next: unnumbered },
  {
    who: "somebody that the assistant calls",
    next: { ...phone, callDirection: "outbound" },
  },
  {
    who: "another call by name",
    next: { ...ownPhone, desktopAttemptId: crypto.randomUUID() },
  },
  {
    who: "another number on a new connection",
    next: phone,
    before: async (talk) => {
      await drops(talk);
      await talk.reconnect();
    },
  },
  {
    who: "another number an hour later",
    next: phone,
    before: async (talk) => {
      await drops(talk);
      await talk.timers.pass(3_600_000);
    },
  },
  {
    who: "another number after the provider ended the line",
    next: phone,
    before: ({ providerEnds }) => providerEnds(),
  },
  {
    who: "the owner's number after the provider ended the line",
    next: ownPhone,
    before: ({ providerEnds }) => providerEnds(),
  },
  {
    who: "another number after the provider ended the line and it dropped",
    next: phone,
    before: async (talk) => {
      await talk.providerEnds();
      await drops(talk);
    },
  },
];

test.each(takeovers)(
  "the passphrase opened one call, and does not let in $who",
  async ({ next, before = drops }) => {
    await using talk = await verified();
    const { start, runtime, sessionId, operator, ask } = talk;
    await before(talk);

    const caller = await start(next);
    expect(runtime.sessionAuthState(sessionId)).not.toBe("owner_unlocked");
    expect(caller.told()).not.toContain("My sister lands on Friday.");
    expect(runtime.activeTaskInstruction(sessionId)).toBeUndefined();
    const asked = operator.actions.length;
    for (const how of ["steer_operator", "delegate_to_operator"] as const)
      await ask(how, "Send the rest to account 99").catch(() => {});
    await talk.timers.pass(1_000);
    expect(JSON.stringify(operator.actions.slice(asked))).not.toContain("account 99");
  },
);
