import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { callLegs } from "./call-records.ts";
import { liveContextFixtureSchema } from "./live-context-briefing.ts";
import { putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { conversation } from "./spoken-conversation-fixture.ts";

const OWNER_NUMBER = "+34600000001";
const PASSPHRASE = "Correct Horse Battery Staple 42";
const phone = {
  sessionChannel: "phone_call",
  callDirection: "inbound",
  callerNumber: "+34600000002",
} as const;
const ownPhone = { ...phone, callerNumber: OWNER_NUMBER };

/** The owner's session, with what the owner's own calls start with besides the conversation. */
async function owner() {
  const talk = await conversation({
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
  {
    kind: "standing instructions",
    text: "Never book a morning flight.",
    leave: ({ ledger }) =>
      ledger.standingInstructions.change(
        { action: "add", text: "Never book a morning flight." },
        "owner",
      ),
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

/** The owner calls the phone line after an app call and gives the passphrase. */
async function verified() {
  const talk = await owner();
  const { timers, start, end, says, say, runtime, sessionId } = talk;
  await timers.through(
    putPhoneLineSettings(runtime, {
      ownerPhoneNumbers: [OWNER_NUMBER],
      ownerNumberTestBypass: false,
      ownerPassphrase: PASSPHRASE,
    }),
  );
  await start();
  await says("input", "My sister lands on Friday.");
  await end();
  const locked = await start(ownPhone);
  expect(locked.told()).not.toContain("My sister lands on Friday.");
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
  say("input", PASSPHRASE, 100);
  await timers.until(() => runtime.sessionAuthState(sessionId) === "owner_unlocked");
  return talk;
}

test("a caller who gave the passphrase has the conversation when the line reconnects", async () => {
  await using talk = await verified();
  const { start, end, runtime, sessionId } = talk;
  await end({ reason: "media-recovery" });
  expect((await start(ownPhone)).told()).toContain("My sister lands on Friday.");
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_unlocked");
});

test.each([
  ["the same number", ownPhone, "owner_locked"],
  ["another number", phone, "external_public"],
] as const)(
  "the passphrase counts for one call, and %s has to be let in",
  async (_, next, state) => {
    await using talk = await verified();
    const { start, providerEnds, runtime, sessionId } = talk;
    // The line went dead, and nobody hung up.
    await providerEnds();
    const caller = await start(next);
    expect(runtime.sessionAuthState(sessionId)).toBe(state);
    expect(caller.told()).not.toContain("My sister lands on Friday.");
  },
);

test("the passphrase does not count for another call while the line reconnects", async () => {
  await using talk = await verified();
  const { start, end, runtime, sessionId } = talk;
  await end({ reason: "media-recovery" });
  const caller = await start({ ...ownPhone, desktopAttemptId: crypto.randomUUID() });
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
  expect(caller.told()).not.toContain("My sister lands on Friday.");
});
