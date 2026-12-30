/**
 * Work of the owner's phone line that asks them something as the call ends. The phone gives each call
 * a session of its own, so the answer always comes from another one.
 */
import { describe, expect, jest, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  type AnswerMatcher,
  type FunctionCall,
  type HeardJudge,
  OpenAiLiveGateway,
  type OpenWork,
  type PurchaseJudge,
} from "@overseer/provider-openai";
import { connect, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command } from "./brain-driver-fixture.ts";
import { line, lineSession, passphrase, setup } from "./owner-line-fixture.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { openCall, settledTurn } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { recordSources } from "./source-labels.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import { asks, passesOnTo, phoneClient, type Step, writes } from "./typed-work-fixture.ts";

useBrainDaemon();

const PAINT = "Order the paint for the shed";
const COLOUR = "Which colour is it to be?";
const FINISH = "Is it to be matt or glossy?";
const DOOR = "Hold on, somebody is at the door.";
const NEXT = "phone-line-next";
const CALL_RECOVERY_MS = 60_000;
const PICK_UP = {
  title: "Pick up the paint",
  dueAt: "2099-01-03T18:00:00+01:00",
  timezone: "Europe/Madrid",
  settledBy: "at six in the evening",
  asksFor: "new",
};
const ORDERED = "Your green paint is ordered.";
/** The work ends, and she then writes of it in the chat. */
const ordered = (): Step[] => [{ says: "Green is ordered." }, writes(ORDERED)];

type Options = NonNullable<Parameters<typeof setup>[0]>;

/** The owner's call has ended, and what it asked for waits for their answer. */
async function asked({
  personaId,
  matchAnswer = async () => ({ answered: [0] }),
  isHeard = false,
  words = PAINT,
  device,
  hangBeforeWork = false,
  isLeft = true,
  first: firstSteps = [asks(COLOUR)],
  thenAsks,
  live,
  extra,
}: {
  personaId?: string;
  matchAnswer?: AnswerMatcher;
  words?: string;
  /** The phone that answers its own number. Otherwise the bridge has the line. */
  device?: string;
  /** What the judge finds of the results that she told on calls. */
  isHeard?: boolean;
  /** The question comes only once they have hung up, so that call was never asked it. */
  hangBeforeWork?: boolean;
  /** Whether what carries the line lets go of it once they have hung up. */
  isLeft?: boolean;
  /** What the work does until it asks. */
  first?: Step[];
  /** What else they ask for on that call, which asks them something as well. */
  thenAsks?: { words: string; question: string };
  /** In place of calls that only keep what they are given. */
  live?: ReturnType<typeof liveCalls>;
  extra?: Options["extra"] & object;
} = {}) {
  /** The questions that each of their words could have answered. */
  const matched: string[][] = [];
  const clientId = device && phoneClient(device);
  live?.dials(lineSession);
  const at = await setup({
    personaId,
    device,
    hangBeforeWork,
    gateway: live?.gateway,
    before: async ({ runtime }) => live?.serves(runtime),
    extra: {
      matchAnswer(input) {
        matched.push(input.questions.map(({ question }) => question));
        return matchAnswer(input);
      },
      judgeJob: async () => ({ told: isHeard, stands: "done" }),
      judgeEntry: NO_GOODBYE,
      jobAlertTiming: { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 },
      cardAlertTiming: { seenWaitMs: 1 },
      ...(device && {
        phoneLineControl: new PhoneLineControlBridge({ authorizedDeviceId: device }),
      }),
      ...extra,
    } satisfies Options["extra"],
  });
  const { ledger, phone, work } = at;
  /** What the calls are given to say by themselves. */
  const told: { on: string; words: string | undefined }[] = [];
  /** What the calls take only once this is over, as while the owner wants quiet. */
  let untilTaken: Promise<void> | undefined;
  type Note = { voiceSessionId: string; toSay?: () => string; onGiven?: () => void };
  Object.assign(at.calls, {
    noteWatch({ voiceSessionId: on, toSay, onGiven }: Note) {
      if (toSay) told.push({ on, words: toSay() });
      if (untilTaken) void untilTaken.then(onGiven);
      else onGiven?.();
      return true;
    },
  });
  const waiting = () => ledger.waitingForAnswer(lineSession).length;
  await at.ask(words, firstSteps);
  await until(() => waiting() === 1, "the question");
  const first = work.requests.at(-1)!;
  if (thenAsks) {
    await at.ask(thenAsks.words, [asks(thenAsks.question)]);
    await until(() => waiting() === 2, "the second question");
  }
  if (!hangBeforeWork) await at.hang();
  if (isLeft) {
    phone.close();
    await until(() => !work.runtime.appConnected(lineSession));
  }

  /** A session that is there already is only ever gone on with. */
  const known = new Set([lineSession]);
  // After all that was said on the first call, and one count for all calls.
  let time = 100_000;
  /** Another call on the phone line. */
  async function ring({ from = line.callerNumber, sessionId = NEXT, unlock = true } = {}) {
    const call = { ...line, callerNumber: from };
    const next = await connect(
      work.runtime.port!,
      sessionId,
      {
        type: known.has(sessionId) ? "resume" : "start",
        owner: device ? "android" : "desktop",
        ...call,
      },
      clientId,
    );
    known.add(sessionId);
    // The desktop gives each call an ID. The phone has none to give.
    const desktopAttemptId = device ? undefined : crypto.randomUUID();
    live?.dials(sessionId);
    await openCall(work.runtime, sessionId, next.epoch, { ...call, desktopAttemptId }, clientId);
    const providerSessionId = `rtc_${sessionId}`;
    async function speaks(role: "user" | "assistant", text: string) {
      const turn = { providerSessionId, role, startMs: (time += 1000) };
      const now = Date.now();
      work.runtime.recordVoiceTurn({
        ...turn,
        voiceSessionId: sessionId,
        text,
        sources: [],
        beganAt: now,
        heardFrom: now,
      });
      await settledTurn(ledger, sessionId, turn);
      return turn;
    }
    const unlocks = () => speaks("user", passphrase);
    if (unlock) await unlocks();
    return {
      unlocks,
      says: (text: string) => speaks("assistant", text),
      open: () => work.runtime.openWork(sessionId),
      finished: () => work.runtime.finishedWork(sessionId, providerSessionId),
      /** Their words go to her work, which then follows `steps`. */
      async asks(instruction: string, steps: Step[], more: Partial<FunctionCall> = {}) {
        const said = [await speaks("user", instruction)];
        work.follow(steps);
        await work.runtime.handleOpenAiFunctionCall({
          voiceSessionId: sessionId,
          providerSessionId,
          providerCallId: crypto.randomUUID(),
          name: "delegate_to_operator",
          instruction,
          said,
          ...more,
        });
      },
      hang: () =>
        openAiCall(
          work.runtime,
          "DELETE",
          { sessionId, connectionEpoch: next.epoch },
          clientId ? { "x-client-id": clientId } : {},
        ),
    };
  }
  /** Their call in the app of the Mac. */
  async function callOnMac() {
    const { socket } = await work.owner("mac");
    live?.dials("mac");
    await openCall(work.runtime, "mac", socket.epoch);
    let providerSessionId = "rtc_mac";
    return {
      finished: () => work.runtime.finishedWork("mac", providerSessionId),
      /** The line drops, and the same call can go on with a new connection. */
      drops: () =>
        openAiCall(work.runtime, "DELETE", {
          sessionId: "mac",
          connectionEpoch: socket.epoch,
          reason: "media-recovery",
        }),
      async reconnects() {
        await this.drops();
        providerSessionId = "rtc_mac_again";
        live?.dials("mac", providerSessionId);
        await openCall(work.runtime, "mac", socket.epoch);
      },
      async asks(instruction: string, steps: Step[], more: Partial<FunctionCall> = {}) {
        const turn = { providerSessionId, role: "user" as const };
        const said = [{ ...turn, startMs: (time += 1000) }];
        work.runtime.recordVoiceTurn({
          ...said[0]!,
          voiceSessionId: "mac",
          text: instruction,
          sources: [],
        });
        await settledTurn(ledger, "mac", said[0]!);
        if (steps.length) work.follow(steps);
        await work.runtime.handleOpenAiFunctionCall({
          voiceSessionId: "mac",
          providerSessionId,
          providerCallId: crypto.randomUUID(),
          name: "delegate_to_operator",
          instruction,
          said,
          ...more,
        });
      },
      hang: () =>
        openAiCall(work.runtime, "DELETE", {
          sessionId: "mac",
          connectionEpoch: socket.epoch,
        }),
      async reset() {
        const { threadGeneration, contextEpoch } = ledger.operatorGeneration("mac")!;
        socket.send({
          ...command("mac", socket.epoch, "reset"),
          type: "SessionReset",
          payload: {
            expectedThreadGeneration: threadGeneration,
            expectedContextEpoch: contextEpoch,
          },
        });
        await until(
          () => ledger.operatorGeneration("mac")!.threadGeneration > threadGeneration,
          "the Reset",
        );
      },
    };
  }
  return {
    ...at,
    first,
    callOnMac,
    matched,
    matches: (next: AnswerMatcher) => void (matchAnswer = next),
    told,
    /** The calls take nothing of what they are to know until the function that this returns runs. */
    holdNotes() {
      const { promise, resolve } = Promise.withResolvers<void>();
      untilTaken = promise;
      return resolve;
    },
    waiting,
    questionIds: () =>
      ledger.waitingForAnswer(lineSession).map(({ asked: { questionId } }) => questionId),
    ring,
    /** All that the call of this session was given. */
    givenTo: (sessionId: string) =>
      JSON.stringify(
        [at.calls.created, at.calls.outputs, at.calls.backgrounds]
          .flat()
          .filter(({ voiceSessionId }) => voiceSessionId === sessionId),
      ),
    ended: () => until(() => outcomes(ledger, lineSession)[0], "the result"),
    /** Whether how the work ended is still to be told or to alert them. */
    isAlertOpen: () =>
      ledger.database.query("SELECT 1 FROM job_alerts WHERE session_id = ?").all(lineSession)
        .length > 0,
    /** What she has written in their conversation by herself. */
    posts: () =>
      ledger.database
        .query<{ text: string }, []>(
          `SELECT envelope_json ->> '$.payload.text' AS text FROM session_events
           JOIN conversation_legs USING (session_id) WHERE event_id GLOB 'own-post:*'`,
        )
        .all()
        .map(({ text }) => text),
    unread: () =>
      ledger.phoneErrands
        .listInboxItems({ limit: 9 })
        .flatMap(({ summary, state }) => (state === "unread" ? summary : [])),
    inbox: () =>
      ledger.phoneErrands
        .listInboxItems({ limit: 9 })
        .map(({ title, summary, state }) => ({ title, summary, state })),
  };
}

test.each([
  ["the bridge", undefined],
  ["the phone itself", "line-phone"],
])(
  "with %s, the next call takes the answer, the work goes on with its tools, and that call tells the result",
  async (_, device) => {
    const at = await asked({ isHeard: true, device });
    const next = await at.ring();
    expect(next.open()).toMatchObject([{ what: PAINT, question: COLOUR }]);
    const before = at.work.requests.length;
    await next.asks("The dark green", [["list_reminders"], { says: "Green is ordered." }]);
    expect(await at.ended()).toMatchObject({ payload: { summary: "Green is ordered." } });
    expect(at.waiting()).toBe(0);
    expect(outcomes(at.ledger, NEXT)).toEqual([]);
    const [goesOn] = at.work.requests.slice(before);
    expect(goesOn!.tools).toEqual(at.first.tools);
    expect(goesOn!.text).toContain(PAINT);
    expect(at.told).toEqual([{ on: NEXT, words: expect.stringContaining("Green is ordered.") }]);
    await next.says("Your green paint is ordered.");
    await next.hang();
    await until(() => !at.isAlertOpen(), "the end of the alert");
    // They have heard it, so all that the inbox has is what they answered.
    expect(at.inbox()).toEqual([{ title: PAINT, summary: COLOUR, state: "acted" }]);
  },
);

test("it also has its tools once the daemon has started again between the calls", async () => {
  const at = await asked();
  await at.work.restart();
  const next = await at.ring();
  const before = at.work.requests.length;
  await next.asks("The dark green", [["list_reminders"], { says: "Green is ordered." }]);
  await at.ended();
  const [goesOn] = at.work.requests.slice(before);
  expect(goesOn!.tools).toEqual(at.first.tools);
  expect(goesOn!.text).toContain(PAINT);
  expect(at.told).toEqual([{ on: NEXT, words: expect.stringContaining("Green is ordered.") }]);
});

test("a result that comes after that call is in their chat", async () => {
  const at = await asked();
  const next = await at.ring();
  const release = at.work.keepBusy();
  await next.asks("The dark green", ordered());
  await next.hang();
  release();
  await at.ended();
  await until(() => !at.isAlertOpen(), "the alert");
  expect(at.told).toEqual([]);
  expect(at.posts()).toEqual([ORDERED]);
  expect(at.unread()).toEqual([ORDERED]);
});

test("a result that they did not hear on that call is in their chat after it", async () => {
  const at = await asked();
  const next = await at.ring();
  await next.asks("The dark green", ordered());
  await at.ended();
  await until(() => at.told.length === 1);
  expect(at.isAlertOpen()).toBe(true);
  await next.hang();
  await until(() => !at.isAlertOpen(), "the alert");
  expect(at.posts()).toEqual([ORDERED]);
  expect(at.unread()).toEqual([ORDERED]);
});

test("nothing waits, starts or is told while the line is locked", async () => {
  const at = await asked();
  const next = await at.ring({ unlock: false });
  const before = at.work.requests.length;
  expect(next.open()).toBeUndefined();
  const said = next.asks("The dark green", []);
  await expect(said).rejects.toThrow("while owner phone authentication is locked");
  expect(at.matched).toEqual([]);
  expect(at.waiting()).toBe(1);
  expect(at.work.requests).toHaveLength(before);
  expect(at.told).toEqual([]);
  expect(at.givenTo(NEXT)).not.toContain(PAINT);
  expect(at.givenTo(NEXT)).not.toContain(COLOUR);

  await next.says("Hello again.");
  await next.unlocks();
  await next.asks("The dark green", [{ says: "Green is ordered." }]);
  await at.ended();
});

test("the words of somebody else are never the answer, and they are told nothing of it", async () => {
  const at = await asked();
  const next = await at.ring({ from: "+12025550177" });
  expect(next.open()).toBeUndefined();
  await next.asks("The dark green", [{ says: "I will pass it on." }]);
  await until(() => outcomes(at.ledger, NEXT).length === 1, "what the caller gets");
  expect(at.matched).toEqual([]);
  expect(at.waiting()).toBe(1);
  expect(at.told).toEqual([]);
  for (const sent of [at.work.requests.at(-1)!.text, at.givenTo(NEXT)]) {
    expect(sent).not.toContain(PAINT);
    expect(sent).not.toContain(COLOUR);
  }
});

test("other words on the next call leave it waiting", async () => {
  const at = await asked({ matchAnswer: async () => ({ answered: [] }) });
  const next = await at.ring();
  await next.asks("Check my reminders", [{ says: "You have none." }]);
  await until(() => outcomes(at.ledger, NEXT).length === 1);
  expect(at.matched).toEqual([[COLOUR]]);
  expect(at.waiting()).toBe(1);
});

test.each(["after the call", "during the next call"])(
  "an answer typed in their chat %s reaches it",
  async (when) => {
    const at = await asked();
    const next = when === "during the next call" ? await at.ring() : undefined;
    const mac = await at.work.owner("mac");
    at.work.followInChat([passesOnTo(COLOUR), { says: "Passed on." }]);
    await mac.say("typed", "Dark green please", [], ordered());
    await at.ended();
    if (next) await next.hang();
    await until(() => !at.isAlertOpen(), "the alert");
    expect(at.posts()).toEqual([ORDERED]);
    // Her own reply in the chat is another message.
    expect(at.unread().filter((text) => text !== "Passed on.")).toEqual([ORDERED]);
    expect(at.waiting()).toBe(0);
    expect(outcomes(at.ledger, lineSession)).toHaveLength(1);
  },
);

test("an answer typed on their phone reaches it, with its tools, once the daemon has started again", async () => {
  const at = await asked();
  await at.work.restart();
  const pocket = await at.work.owner("chat", "pocket");
  const before = at.work.requests.length;
  await pocket.say("typed", "Dark green please", [], [passesOnTo(COLOUR), { says: "Passed on." }]);
  await at.ended();
  const goesOn = at.work.requests.slice(before).find(({ isChat }) => !isChat);
  expect(goesOn!.tools).toEqual(at.first.tools);
});

test("their call in the app can answer it", async () => {
  const at = await asked();
  const mac = await at.callOnMac();
  expect(at.work.runtime.openWork("mac")).toMatchObject([{ what: PAINT, question: COLOUR }]);
  await mac.asks("The dark green", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(at.told).toEqual([{ on: "mac", words: expect.stringContaining("Green is ordered.") }]);
});

test("their other device shows the question, and can answer it", async () => {
  const at = await asked();
  const card = await at.screen.sees();
  expect(card.card).toMatchObject({ prompt: COLOUR });
  await until(() => at.inbox().length > 0, "the question in the inbox");
  expect(at.inbox()).toEqual([{ title: PAINT, summary: COLOUR, state: "unread" }]);
  at.work.follow(ordered());
  at.screen.elsewhere(
    at.screen.respond(
      card,
      "QuestionRespond",
      { questionId: card.cardId, answers: [["Dark green"]] },
      "answer",
    ),
  );
  await at.ended();
  expect(at.inbox()).toContainEqual({ title: PAINT, summary: COLOUR, state: "acted" });
  await until(() => !at.isAlertOpen(), "the alert");
  expect(at.posts()).toEqual([ORDERED]);
  expect(at.unread()).toEqual([ORDERED]);
});

test("the words that name two questions reach both, each once", async () => {
  const at = await asked({ matchAnswer: async () => ({ answered: [0, 1] }) });
  const next = await at.ring();
  const SIZE = "How large are the shelves to be?";
  at.matches(async () => ({ answered: [] }));
  await next.asks("Order shelves", [asks(SIZE)]);
  await until(() => at.ledger.waitingForAnswer(NEXT).length === 1);
  at.matches(async () => ({ answered: [0, 1] }));
  await next.asks("Dark green, and two metres", [
    { says: "One is ordered." },
    { says: "So is the other." },
  ]);
  await at.ended();
  await until(() => outcomes(at.ledger, NEXT).length === 1);
  expect(at.matched.at(-1)).toEqual([COLOUR, SIZE]);
  expect(at.waiting()).toBe(0);

  // The same answer again finds nothing that waits, and starts none of it anew.
  at.matches(async () => ({ answered: [] }));
  await next.asks("Dark green, as I said", [{ says: "It is ordered." }]);
  await until(() => outcomes(at.ledger, NEXT).length === 2);
  expect(outcomes(at.ledger, lineSession)).toHaveLength(1);
});

test("an unlocked call can answer what work of their app asked them", async () => {
  const at = await asked();
  const mac = await at.callOnMac();
  const HOUR = "At what time is the table to be?";
  at.matches(async () => ({ answered: [] }));
  await mac.asks("Book a table for Friday", [asks(HOUR)]);
  await until(() => at.ledger.waitingForAnswer("mac").length === 1);
  await mac.hang();
  const next = await at.ring();
  expect(next.open()?.map(({ question }) => question)).toEqual(
    expect.arrayContaining([COLOUR, HOUR]),
  );
  at.matches(async ({ questions }) => ({
    answered: [questions.findIndex(({ question }) => question === HOUR)],
  }));
  await next.asks("At eight", [{ says: "The table is booked." }]);
  await until(() => outcomes(at.ledger, "mac").length === 1);
  expect(at.waiting()).toBe(1);
  expect(at.told).toEqual([{ on: NEXT, words: expect.stringContaining("The table is booked.") }]);
});

test("their last words as they hang up on the next call reach it", async () => {
  const at = await asked();
  const next = await at.ring();
  await next.hang();
  await next.asks("The dark green", [{ says: "Green is ordered." }], { afterHangUp: true });
  await at.ended();
  expect(outcomes(at.ledger, NEXT)).toEqual([]);
});

test("what was asked for with the passphrase in it is not shown elsewhere", async () => {
  const at = await asked({ words: `${PAINT}, ${passphrase}` });
  const next = await at.ring();
  expect(JSON.stringify(next.open())).not.toContain(COLOUR);
  expect(at.screen.shown().open).toEqual([]);
  await until(() => at.inbox().length > 0, "the question in the inbox");
  expect(JSON.stringify(at.inbox())).not.toContain(PAINT);
});

test("a second call in the same session has it go on with its tools", async () => {
  const at = await asked();
  const next = await at.ring({ sessionId: lineSession });
  const before = at.work.requests.length;
  await next.asks("The dark green", [["list_reminders"], { says: "Green is ordered." }]);
  await at.ended();
  expect(at.work.requests.slice(before)[0]!.tools).toEqual(at.first.tools);
});

test("in the same session, a question that no call was asked waits until the owner is on the line", async () => {
  const at = await asked({ hangBeforeWork: true });
  const askedOn = () =>
    at.calls.outputs.filter(({ output }) => JSON.stringify(output).includes(COLOUR)).length;
  const stranger = await at.ring({
    sessionId: lineSession,
    from: "+12025550177",
    unlock: false,
  });
  await stranger.says("Hello.");
  expect(at.work.runtime.sessionAuthState(lineSession)).toBe("external_public");
  expect(askedOn()).toBe(0);
  await stranger.hang();

  const owner = await at.ring({ sessionId: lineSession, unlock: false });
  await owner.says("Hello.");
  expect(askedOn()).toBe(0);
  await owner.unlocks();
  await until(() => askedOn() === 1, "the question");
});

test.each(["on their call in the app", "on the phone line"])(
  "a result that comes %s is in their chat once the provider has ended that call, though nobody hangs up",
  async (where) => {
    const at = await asked();
    const isInApp = where === "on their call in the app";
    const next = isInApp ? await at.callOnMac() : await at.ring();
    await next.asks("The dark green", ordered());
    await at.ended();
    expect(at.isAlertOpen()).toBe(true);
    using clock = stoppedClock();
    at.calls.endLine(isInApp ? "mac" : NEXT);
    // The call could still get a new connection until then.
    await clock.pass(CALL_RECOVERY_MS - 1);
    expect(at.isAlertOpen()).toBe(true);
    await clock.pass(1);
    await clock.until(() => !at.isAlertOpen(), "the end of the alert");
    expect(at.posts()).toEqual([ORDERED]);
    expect(at.unread()).toEqual([ORDERED]);
  },
);

test("the call that gave the answer tells the result, not one that says it again too late", async () => {
  const at = await asked();
  const [questionId] = at.questionIds();
  const next = await at.ring();
  const release = at.work.keepBusy();
  await next.asks("The dark green", [{ says: "Green is ordered." }]);
  const mac = await at.callOnMac();
  await mac.asks("Dark green", [], { askedThen: [questionId!], beganAt: 0 });
  expect(at.calls.outputs.at(-1)).toMatchObject({
    voiceSessionId: "mac",
    output: { status: "answered_already" },
  });
  release();
  await at.ended();
  expect(at.told).toEqual([{ on: NEXT, words: expect.stringContaining("Green is ordered.") }]);
});

test.each([
  ["somebody else's call", { from: "+12025550177", unlock: false }],
  ["another call of theirs", {}],
])(
  "a result does not wait for %s in the session of the one that gave the answer",
  async (_, call) => {
    const at = await asked();
    const next = await at.ring();
    const release = at.work.keepBusy();
    await next.asks("The dark green", ordered());
    await next.hang();
    const other = await at.ring(call);
    release();
    await at.ended();
    await other.hang();
    await until(() => at.posts().length > 0, "the result in the chat");
    expect(at.told).toEqual([]);
    expect(at.posts()).toEqual([ORDERED]);
  },
);

/**
 * The real gateway for all calls. It keeps what each is given to say, and whether that came while the
 * owner wanted quiet. `reads` has the readings of that which the test holds back.
 */
function liveCalls({ judgeHeard }: { judgeHeard?: HeardJudge } = {}) {
  const given: { on: string; words: string; isQuiet: boolean; awakeFor: string[] }[] = [];
  /** What the calls were given silently. */
  const read: { leg: string; words: string }[] = [];
  const eventOn = new Map<string, (type: string, data?: object) => void>();
  /** The handoffs that keep a call awake. Live lets go of one with the words that answer it. */
  const open = new Set<string>();
  const all = { given, isQuiet: false, reads: undefined as Promise<void> | undefined };
  let runtime!: Awaited<ReturnType<typeof setup>>["work"]["runtime"];
  let dialed!: string;
  let leg!: string;
  let handOver: ((call: FunctionCall) => Promise<void>) | undefined;
  let at = 0;
  const hears = (on: string, delta: string) =>
    eventOn.get(on)!("session.input_transcript.delta", {
      delta,
      start_ms: (at += 1000),
      end_ms: at + 500,
    });
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: { userTurnGapMs: 1, missedDelegationMs: 1 },
    fetch: async () => Response.json({ session: { id: leg }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => {
      const on = dialed;
      const here = leg;
      return {
        on(event, callback) {
          if (event === "open") queueMicrotask(callback);
          if (event !== "message") return;
          eventOn.set(on, (type, data) =>
            callback(JSON.stringify({ type, event_id: crypto.randomUUID(), ...data })),
          );
        },
        send(data) {
          const { type, content, delegation_id } = JSON.parse(String(data));
          if (type === "session.thinking.append") read.push({ leg: here, words: content });
          if (type !== "session.commentary.append") return;
          open.delete(delegation_id);
          given.push({ on, words: content, isQuiet: all.isQuiet, awakeFor: [...open] });
        },
        close() {},
      };
    },
    classify: async () => (handOver ? "delegate" : "none"),
    judgeQuiet: async (dialogue) => {
      const isAsked = dialogue.at(-1)?.text === DOOR;
      await all.reads;
      return isAsked;
    },
    judgeHeard,
    onFunctionCall: (call) => handOver?.(call),
    onStandby: (change) => runtime.recordVoiceStandby(change),
    onOwnerBack: (call) => runtime.handleOwnerBack(call),
    isPhoneAuthLocked: (id) => runtime.sessionAuthState(id) === "owner_locked",
    isExternalPhoneSession: (id) => runtime.sessionTrustTier(id) === "external_phone",
  });
  return Object.assign(all, {
    gateway,
    read,
    dials(sessionId: string, providerSessionId = `rtc_${sessionId}`) {
      dialed = sessionId;
      leg = providerSessionId;
    },
    serves: (daemon: typeof runtime) => void (runtime = daemon),
    hears,
    isAwakeFor: (id: string) => open.has(id),
    /** Live hands over what they say, and `takes` gives it to the daemon as that handoff. */
    async handsOver(on: string, words: string, takes: (id: string) => Promise<void>) {
      const id = crypto.randomUUID();
      const { promise, resolve } = Promise.withResolvers<void>();
      handOver = async ({ providerCallId }) => {
        expect(providerCallId).toBe(id);
        handOver = undefined;
        await takes(id);
        resolve();
      };
      open.add(id);
      hears(on, words);
      eventOn.get(on)!("session.delegation.created", { delegation: { id } });
      await promise;
      return id;
    },
    sleeps: (on: string, isAsleep: boolean) =>
      eventOn.get(on)!(isAsleep ? "session.paused" : "session.resumed"),
    /** What the calls were given to say with these words in it. */
    asked: (words: string) => given.filter((each) => each.words.includes(words)),
  });
}

/** They have answered the first question on `where`, a call that the real gateway has. */
async function onLiveCall(where: string, options: Parameters<typeof asked>[0] = {}) {
  const live = liveCalls();
  const at = await asked({ ...options, live });
  const isOfLine = where === "the phone line";
  return {
    live,
    at,
    on: isOfLine ? NEXT : "mac",
    next: isOfLine ? await at.ring() : await at.callOnMac(),
  };
}

test.each(["the phone line", "their call in the app"])(
  "what the work asks after an answer on %s is asked there once, alerts nobody and is answered there",
  async (where) => {
    const { at, live, on, next } = await onLiveCall(where);
    using clock = stoppedClock();
    await next.asks("The dark green", [asks(FINISH)]);
    await clock.until(() => live.asked(FINISH).length > 0, "the next question");
    // The alert to a card would be long out.
    await clock.pass(50);
    expect(at.inbox().map(({ summary }) => summary)).not.toContain(FINISH);
    expect(live.asked(FINISH)).toMatchObject([{ on, words: expect.stringContaining(PAINT) }]);
    await next.asks("Matt", [{ says: "Green is ordered." }]);
    await clock.until(() => live.asked("Green is ordered.").length > 0, "the result");
    expect(at.waiting()).toBe(0);
    expect(at.matched.at(-1)).toEqual([FINISH]);
    expect(outcomes(at.ledger, on)).toEqual([]);
    expect(live.asked(FINISH)).toHaveLength(1);
    expect(live.asked("Green is ordered.")).toMatchObject([{ on }]);
  },
);

test("the same words are asked again if the work needs them answered again", async () => {
  const { at, live, next } = await onLiveCall("the phone line");
  await next.asks("The dark green", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length === 1, "the question");
  await next.asks("Matt", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length === 2, "the question again");
  await next.asks("Glossy", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(at.waiting()).toBe(0);
});

test("what the work wrote before it asked is told with the question", async () => {
  const { live, next } = await onLiveCall("the phone line");
  const [tool, input] = asks(FINISH);
  const found = "The shop has two kinds of it.";
  await next.asks("The dark green", [{ says: found, call: [tool, input] }]);
  await until(() => live.asked(FINISH).length > 0, "the question");
  expect(live.asked(FINISH)).toMatchObject([{ words: expect.stringContaining(found) }]);
});

test.each([
  ["they want quiet", false],
  ["it is still read whether they want quiet", true],
])("the next question waits while %s, and is asked once they are back", async (_, isReading) => {
  const { live, at, next, on } = await onLiveCall("the phone line");
  const [before] = at.questionIds();
  const reading = Promise.withResolvers<void>();
  const release = at.work.keepBusy();
  await next.asks("The dark green", [asks(FINISH)]);
  live.isQuiet = true;
  if (isReading) live.reads = reading.promise;
  live.hears(on, isReading ? "Take your time." : DOOR);
  release();
  await until(() => at.questionIds().some((id) => id !== before), "the question");
  await until(() => live.gateway.holdsResults(on), "that it waits");
  live.isQuiet = false;
  if (isReading) reading.resolve();
  else live.hears(on, "I am back.");
  await until(() => live.asked(FINISH).length > 0, "the question on the call");
  expect(live.asked(FINISH)).toMatchObject([{ on, isQuiet: false }]);
  await next.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(live.asked(FINISH)).toHaveLength(1);
});

test.each(["answered it elsewhere", "hung up"])(
  "a question that waited while they wanted quiet is not asked any more once they have %s",
  async (what) => {
    const { live, at, next, on } = await onLiveCall("the phone line");
    const [before] = at.questionIds();
    const release = at.work.keepBusy();
    await next.asks("The dark green", [asks(FINISH)]);
    live.hears(on, DOOR);
    release();
    await until(() => at.questionIds().some((id) => id !== before), "the question");
    if (what === "hung up") {
      await next.hang();
      await until(() => at.unread().includes(FINISH), "it in the inbox");
      expect(at.waiting()).toBe(1);
    } else {
      const [questionId] = at.questionIds();
      at.work.follow([{ says: "Green is ordered." }]);
      at.screen.elsewhere(
        at.screen.respond(
          await at.screen.sees(questionId),
          "QuestionRespond",
          { questionId, answers: [["Matt"]] },
          "answer",
        ),
      );
      await at.ended();
      live.hears(on, "I am back.");
      await until(() => live.asked("Green is ordered.").length > 0, "the result");
    }
    expect(live.asked(FINISH)).toEqual([]);
  },
);

test.each(["the phone line", "their call in the app"])(
  "the voice on %s stays awake for the work that goes on there, until it asks and until it ends",
  async (where) => {
    const { live, at, next, on } = await onLiveCall(where);
    const answers = (words: string, steps: Step[]) =>
      live.handsOver(on, words, (providerCallId) => next.asks(words, steps, { providerCallId }));
    const asksNext = at.work.keepBusy();
    const first = await answers("The dark green", [asks(FINISH)]);
    expect(live.isAwakeFor(first)).toBe(true);
    asksNext();
    await until(() => live.asked(FINISH).length > 0, "the question");
    expect(live.isAwakeFor(first)).toBe(false);

    const ends = at.work.keepBusy();
    const second = await answers("Matt", [{ says: "Green is ordered." }]);
    expect(live.isAwakeFor(second)).toBe(true);
    ends();
    await until(() => live.asked("Green is ordered.").length > 0, "the result");
    expect(live.isAwakeFor(second)).toBe(false);
  },
);

test.each(["they stop it", "a Reset"])(
  "the voice stays awake for that work until %s",
  async (what) => {
    const live = liveCalls();
    const at = await asked({ live });
    const next = await at.callOnMac();
    const release = at.work.keepBusy();
    const [work] = at.work.runtime.openWork("mac")!;
    const id = await live.handsOver("mac", "The dark green", (providerCallId) =>
      next.asks("The dark green", [{ says: "Green is ordered." }], { providerCallId }),
    );
    expect(live.isAwakeFor(id)).toBe(true);
    if (what === "a Reset") await next.reset();
    else
      await next.asks("Forget the paint", [], {
        name: "cancel_operator_task",
        taskId: work!.job!.id,
      });
    await until(() => !live.isAwakeFor(id), "the end of the handoff");
    release();
  },
);

test("the voice stays awake until the last of the work that the same words answered has ended", async () => {
  const live = liveCalls();
  const at = await asked({ live });
  const mac = await at.callOnMac();
  at.matches(async () => ({ answered: [] }));
  await mac.asks("Book a table for Friday", [asks("At what time?")]);
  await until(() => at.ledger.waitingForAnswer("mac").length === 1, "the other question");
  await mac.hang();
  const next = await at.ring();
  at.matches(async () => ({ answered: [0, 1] }));
  const words = "Dark green, and at eight";
  const id = await live.handsOver(NEXT, words, (providerCallId) =>
    next.asks(words, [{ says: "The first is done." }, { says: "So is the other." }], {
      providerCallId,
    }),
  );
  await until(() => live.asked("So is the other.").length > 0, "the second result");
  expect(live.asked("The first is done.")).toMatchObject([{ awakeFor: [id] }]);
  expect(live.isAwakeFor(id)).toBe(false);
});

test("a question that was asked before the line dropped is still hers to ask on the new connection", async () => {
  const live = liveCalls({
    judgeHeard: async ({ results }) => ({
      verdicts: results.map(() => "awaited"),
      mayBegin: true,
    }),
  });
  const at = await asked({ live });
  const next = await at.callOnMac();
  await next.asks("The dark green", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length > 0, "the question");
  await next.reconnects();
  expect(at.unread()).not.toContain(FINISH);
  live.hears("mac", "Are you still there?");
  await until(
    () => live.read.some(({ leg, words }) => leg === "rtc_mac_again" && words.includes(FINISH)),
    "the question on the new connection",
  );
  await next.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(at.waiting()).toBe(0);
});

test("what the work asks while the voice sleeps alerts them, and is asked once it wakes", async () => {
  const { live, at, next, on } = await onLiveCall("the phone line");
  const release = at.work.keepBusy();
  await next.asks("The dark green", [asks(FINISH)]);
  live.sleeps(on, true);
  release();
  await until(() => at.unread().includes(FINISH), "it in the inbox");
  expect(live.asked(FINISH)).toEqual([]);
  live.sleeps(on, false);
  await until(() => live.asked(FINISH).length > 0, "the question on the call");
  await next.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(live.asked(FINISH)).toHaveLength(1);
});

test("a question that is there already alerts them as the voice falls asleep before it is asked", async () => {
  using clock = stoppedClock();
  const { live, at, next, on } = await onLiveCall("the phone line");
  const [before] = at.questionIds();
  const release = at.work.keepBusy();
  await next.asks("The dark green", [asks(FINISH)]);
  live.hears(on, DOOR);
  release();
  await clock.until(() => at.questionIds().some((id) => id !== before), "the question");
  await clock.until(() => live.gateway.holdsResults(on), "that it waits");
  // The alert has looked by now, and leaves it to the call.
  await clock.pass(50);
  expect(at.unread()).not.toContain(FINISH);
  live.sleeps(on, true);
  await clock.until(() => at.unread().includes(FINISH), "it in the inbox");
  expect(live.asked(FINISH)).toEqual([]);
});

test.each([
  ["they want quiet", false],
  ["it is still read whether they want quiet", true],
])(
  "a Reset on the call that answered, while %s, leaves the next question to the rest",
  async (_, isReading) => {
    const live = liveCalls();
    const at = await asked({ live });
    const next = await at.callOnMac();
    const [before] = at.questionIds();
    const reading = Promise.withResolvers<void>();
    const release = at.work.keepBusy();
    await next.asks("The dark green", [asks(FINISH)]);
    if (isReading) live.reads = reading.promise;
    live.hears("mac", isReading ? "Take your time." : DOOR);
    release();
    await until(() => at.questionIds().some((id) => id !== before), "the question");
    await until(() => live.gateway.holdsResults("mac"), "that it waits");
    await next.reset();
    reading.resolve();
    await until(() => at.unread().includes(FINISH), "it in the inbox");
    expect(live.asked(FINISH)).toEqual([]);
    // It is asked on the next call of its own session, as if there had been no other one.
    const later = await at.ring({ sessionId: lineSession });
    await until(() => live.asked(FINISH).length > 0, "the question");
    expect(live.asked(FINISH)).toMatchObject([{ on: lineSession }]);
    await later.asks("Matt", [{ says: "Green is ordered." }]);
    await at.ended();
    expect(at.waiting()).toBe(0);
  },
);

test("of two calls, the one that gave the answer is asked, and the other one only after it", async () => {
  const { live, at, next } = await onLiveCall("their call in the app");
  const other = await at.ring({ sessionId: lineSession });
  await next.asks("The dark green", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length > 0, "the question");
  expect(live.asked(FINISH)).toMatchObject([{ on: "mac" }]);
  await next.hang();
  await until(() => live.asked(FINISH).length > 1, "the question on the other call");
  expect(live.asked(FINISH)).toMatchObject([{ on: "mac" }, { on: lineSession }]);
  await other.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(at.waiting()).toBe(0);
});

test("the call that waits for work of another session can say how that stands, and no other call", async () => {
  const at = await asked();
  const [{ taskId } = { taskId: "" }] = at.ledger.waitingForAnswer(lineSession);
  const stands = (on: string) => at.work.runtime.activeWork(on, `elsewhere:${taskId}`);
  const call = await at.callOnMac();
  expect(stands("mac")).toBeUndefined();

  let goOn = at.work.keepBusy();
  await call.asks("The dark green", [asks(FINISH)]);
  await until(() => stands("mac") !== undefined, "that it waits for the work");
  expect(stands("mac")!.waitsFor).toBeUndefined();
  expect(stands(lineSession)).toBeUndefined();
  goOn();
  await until(() => stands("mac")?.waitsFor === "answer", "the next question");

  goOn = at.work.keepBusy();
  await call.asks("Matt", [{ says: "Green is ordered." }]);
  await until(() => stands("mac")?.waitsFor === undefined, "that it goes on");
  goOn();
  await at.ended();
  expect(stands("mac")).toBeUndefined();
});

test("what that work has drawn on is not named to the call, and private work not at all", async () => {
  const at = await asked();
  const [{ taskId } = { taskId: "" }] = at.ledger.waitingForAnswer(lineSession);
  const stands = () => at.work.runtime.activeWork("mac", `elsewhere:${taskId}`);
  const draws = (sources: Parameters<typeof recordSources>[3]) =>
    recordSources(at.ledger.database, lineSession, taskId, sources);
  const call = await at.callOnMac();
  const goOn = at.work.keepBusy();
  await call.asks("The dark green", [{ says: "Green is ordered." }]);
  await until(() => stands() !== undefined, "that it waits for the work");

  draws([{ kind: "mail", ref: "private-box" }]);
  expect(stands()!.sources).toContainEqual({ kind: "mail" });
  expect(JSON.stringify(stands())).not.toContain("private-box");
  draws("kept-out");
  expect(stands()).toBeUndefined();
  goOn();
  await at.ended();
});

test.each(["answers what the work asked next", "corrects the answer"])(
  "once another call %s, the first one waits for that work no more",
  async (what) => {
    const isNext = what !== "corrects the answer";
    const live = liveCalls();
    const at = await asked({ live });
    const [colour] = at.questionIds();
    const first = await at.callOnMac();
    const asksNext = at.work.keepBusy();
    const steps: Step[] = [{ says: "Green is ordered." }];
    const id = await live.handsOver("mac", "The dark green", (providerCallId) =>
      first.asks("The dark green", isNext ? [asks(FINISH)] : steps, { providerCallId }),
    );
    let ends = asksNext;
    if (isNext) {
      live.hears("mac", DOOR);
      asksNext();
      await until(() => at.questionIds().some((each) => each !== colour), "the question");
      await until(() => live.gateway.holdsResults("mac"), "that it waits");
      ends = at.work.keepBusy();
    }
    expect(live.isAwakeFor(id)).toBe(true);

    const second = await at.ring();
    const more = isNext ? {} : { askedThen: [colour!], beganAt: Date.now() };
    await second.asks(isNext ? "Matt" : "No, the light green", steps, more);
    await until(() => !live.isAwakeFor(id), "the end of the handoff");
    expect(live.given.at(-1)).toMatchObject({
      on: "mac",
      words: expect.stringContaining("No separate reply"),
    });
    ends();
    await until(() => live.asked("Green is ordered.").length > 0, "the result");
    expect(live.asked("Green is ordered.")).toMatchObject([{ on: NEXT }]);
    expect(live.asked(FINISH)).toEqual([]);
  },
);

test("a call that starts in the session of the work is not asked what another one has been asked", async () => {
  const { live, at, next } = await onLiveCall("their call in the app");
  await next.asks("The dark green", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length > 0, "the question");
  await at.ring({ sessionId: lineSession });
  await next.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(live.asked(FINISH)).toMatchObject([{ on: "mac" }]);
});

test("what they were asked on that call and did not answer is in the inbox after it", async () => {
  const { live, at, next } = await onLiveCall("the phone line");
  await next.asks("The dark green", [asks(FINISH)]);
  await until(() => live.asked(FINISH).length > 0, "the question");
  await next.hang();
  await until(() => at.unread().includes(FINISH), "it in the inbox");
  const later = await at.ring({ sessionId: "phone-line-later" });
  await later.asks("Matt", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(at.waiting()).toBe(0);
});

test.each([
  ["nothing has replaced it", false],
  ["the call goes on with a new connection", true],
])(
  "a connection that was lost before the daemon stopped is let go of, if %s",
  async (_, goesOn) => {
    const { live, at, next } = await onLiveCall("their call in the app");
    if (!("drops" in next)) throw new Error("It is a call on the phone line");
    await next.asks("The dark green", [asks(FINISH)]);
    await until(() => live.asked(FINISH).length > 0, "the question");
    using clock = stoppedClock();
    await clock.through<unknown>(goesOn ? next.reconnects() : next.drops());
    await clock.through(
      at.work.restart(() => {
        const read = spyOn(at.ledger.database, "query");
        jest.advanceTimersByTime(CALL_RECOVERY_MS);
        const reads = read.mock.calls.length;
        read.mockRestore();
        expect(reads).toBe(0);
      }),
    );
    // Nobody can answer it on that call any more.
    await clock.until(() => at.unread().includes(FINISH), "it in the inbox");
  },
);

test.each([
  ["they have hung up", undefined],
  ["somebody else has the line", { from: "+12025550177", unlock: false }],
])("what the work asks once %s waits in the inbox, and no call is told", async (_, stranger) => {
  const { live, at, next } = await onLiveCall("the phone line");
  const release = at.work.keepBusy();
  await next.asks("The dark green", [asks(FINISH)]);
  await next.hang();
  if (stranger) await at.ring(stranger);
  release();
  await until(() => at.unread().includes(FINISH), "it in the inbox");
  expect(at.waiting()).toBe(1);
  expect(live.asked(FINISH)).toEqual([]);
});

test("a question waits on their other devices and in the inbox, whoever calls in its session", async () => {
  const at = await asked({ isLeft: false });
  const card = await at.screen.sees();
  await until(() => at.inbox().length > 0, "the question in the inbox");
  at.phone.close();
  await until(() => !at.work.runtime.appConnected(lineSession));
  const stranger = await at.ring({
    sessionId: lineSession,
    from: "+12025550177",
    unlock: false,
  });
  await stranger.says("Hello.");
  expect(at.inbox()).toEqual([{ title: PAINT, summary: COLOUR, state: "unread" }]);
  expect(at.screen.shown().open).toMatchObject([{ cardId: card.cardId }]);
  expect(at.waiting()).toBe(1);
});

test("what became of one question is shown while another one still waits", async () => {
  const at = await asked({
    matchAnswer: async () => ({ answered: [] }),
    thenAsks: { words: "Order shelves", question: "How large are they to be?" },
  });
  await until(() => at.screen.shown().open.length === 2, "both questions");
  const card = at.screen
    .shown()
    .open.find((one) => "prompt" in one.card && one.card.prompt === COLOUR)!;
  at.work.follow([{ says: "Green is ordered." }]);
  const answer = at.screen.respond(
    card,
    "QuestionRespond",
    { questionId: card.cardId, answers: [["Dark green"]] },
    "answer",
  );
  at.screen.elsewhere(answer);
  await until(() => at.screen.shown().open.length === 1, "the first is answered");
  expect(at.screen.shown().decided).toMatchObject([{ cardId: card.cardId, outcome: "answered" }]);
});

test("what they heard on that call is no news after it, though the work saved a reminder as well", async () => {
  const at = await asked({
    extra: {
      // The work's own answer does not name the reminder. Only her words on the call do.
      judgeJob: async ({ said }) => ({
        told: said.some((words) => words.includes("remind you")),
        stands: "done",
      }),
    },
  });
  const next = await at.ring();
  await next.asks("The dark green", [
    ["save_reminder", { ...PICK_UP }],
    { says: "Green is ordered." },
  ]);
  await at.ended();
  expect(at.ledger.reminders.upcoming(9).map(({ title }) => title)).toEqual([PICK_UP.title]);
  await next.says("Your green paint is ordered, and I'll remind you to pick it up.");
  await next.hang();
  await until(() => !at.isAlertOpen(), "the end of the alert");
  expect(at.unread()).toEqual([]);
  expect(at.posts()).toEqual([]);
});

test.each(["the phone line", "their call in the app"])(
  "%s can stop what it can answer",
  async (where) => {
    const at = await asked();
    const next = where === "the phone line" ? await at.ring() : await at.callOnMac();
    const [work] = at.work.runtime.openWork(where === "the phone line" ? NEXT : "mac")!;
    await next.asks("Forget the paint", [], {
      name: "cancel_operator_task",
      taskId: work!.job!.id,
    });
    await until(() => at.waiting() === 0, "the end of the work");
    expect(at.ledger.replay(lineSession, 0).events.map(({ type }) => type)).toContain(
      "TaskCancelled",
    );
  },
);

const TICKETS = "Lanterns at Lake Hall";
const LATER = { kind: "wake", at: "2035-09-10T12:00:00Z" };
/** The work lets her buy the tickets, once the owner has said how much they may cost. */
const allowed =
  (ledger: Awaited<ReturnType<typeof asked>>["ledger"]): (() => Step) =>
  () => {
    const [goal] = ledger.objectives.list();
    return [
      "objectives",
      {
        request: {
          action: "allow_purchase",
          id: goal!.id,
          expectedRevision: ledger.objectives.read(goal!.id)!.revision,
          terms: {
            what: TICKETS,
            quantity: 2,
            maxTotal: 90,
            currency: "EUR",
            sellers: ["venue"],
            expires: "2099-01-02T18:00:00Z",
          },
          next: LATER,
        },
      },
    ];
  };

test.each([
  ["the phone line", "on their call in the app"],
  ["the phone line", "on the phone line"],
  ["their app", "on the phone line"],
])("what %s asked for can buy with the answer they give %s", async (from, on) => {
  const judged: Parameters<PurchaseJudge>[0][] = [];
  const LIMIT = "How much may the tickets cost?";
  const REQUEST = "Buy two tickets for Lanterns at Lake Hall from the venue";
  const isOfLine = from === "the phone line";
  const start: Step[] = [
    ["objectives", { request: { action: "start", title: TICKETS, goal: TICKETS, next: LATER } }],
    asks(LIMIT),
  ];
  const at = await asked({
    ...(isOfLine && { words: REQUEST, first: start }),
    extra: {
      objectiveRunner: {
        offers: () => [],
        run: async () => {
          throw new Error("Nothing is due");
        },
      },
      judgePurchase: async (request) => {
        judged.push(request);
        return true;
      },
    },
  });
  if (!isOfLine) {
    const mac = await at.callOnMac();
    at.matches(async () => ({ answered: [] }));
    await mac.asks(REQUEST, start);
    await until(() => at.ledger.waitingForAnswer("mac").length === 1);
    await mac.hang();
  }
  at.matches(async ({ questions }) => ({
    answered: [questions.findIndex(({ question }) => question === LIMIT)],
  }));
  const next = on === "on the phone line" ? await at.ring() : await at.callOnMac();
  const ANSWER = "Up to 90 euros in all";
  await next.asks(ANSWER, [allowed(at.ledger)(), { says: "I may buy them now." }]);
  await until(() => outcomes(at.ledger, isOfLine ? lineSession : "mac").length > 0, "the end");
  const [goal] = at.ledger.objectives.list();
  const { objectives } = at.ledger;
  expect(objectives.purchases.permission(objectives.read(goal!.id)!)?.terms.maxTotal).toBe(90);
  expect(judged).toMatchObject([
    {
      turn: `${REQUEST}\n${ANSWER}`,
      dialogue: expect.arrayContaining([
        { role: "user", text: REQUEST, inRequest: true },
        { role: "user", text: ANSWER, inRequest: true },
      ]),
    },
  ]);
});

test("the call that gave the answer knows what ended with it, and the reminder as it is now", async () => {
  const at = await asked({ personaId: "marta" });
  const next = await at.ring();
  expect(next.finished()).toEqual([]);
  await next.asks("The dark green", [["save_reminder", PICK_UP], { says: "Green is ordered." }]);
  await at.ended();

  const [ended] = next.finished();
  expect(ended).toEqual({
    what: PAINT,
    state: "done",
    at: expect.any(Number),
    saved: expect.stringMatching(/«Pick up the paint».*3 de enero de 2099, 18:00/u),
    result: "Green is ordered.",
    sources: [],
  });
  at.ledger.database.run("UPDATE routines SET title = 'Fetch the paint'");
  expect(next.finished()[0]!.saved).toContain("«Fetch the paint»");
  expect(next.open()).toEqual([]);
});

test("until the call that gave the answer was given the end, the list does not have what came of it", async () => {
  const at = await asked();
  const next = await at.ring();
  const gives = at.holdNotes();
  await next.asks("The dark green", [["save_reminder", PICK_UP], { says: "Green is ordered." }]);
  await at.ended();
  const saved = expect.stringContaining("Pick up the paint");
  const over = { what: PAINT, state: "over" as const, at: expect.any(Number), saved, sources: [] };
  expect(next.finished()).toEqual([over]);
  gives();
  await until(() => next.finished()[0]!.state === "done");
  expect(next.finished()).toEqual([{ ...over, state: "done", result: "Green is ordered." }]);
});

test("a call that did not give the answer is not told of the end", async () => {
  const at = await asked();
  const other = await at.callOnMac();
  const next = await at.ring();
  await next.asks("The dark green", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(next.finished()).toHaveLength(1);
  expect(other.finished()).toEqual([]);
});

test("a Reset takes what has ended on the call", async () => {
  const at = await asked();
  const mac = await at.callOnMac();
  await mac.asks("The dark green", [{ says: "Green is ordered." }]);
  await at.ended();
  expect(mac.finished()).toMatchObject([{ what: PAINT, result: "Green is ordered." }]);
  await mac.reset();
  expect(mac.finished()).toEqual([]);
});

test("a Reset where it was asked for takes it from the call that has the answer", async () => {
  const at = await asked({ matchAnswer: async () => ({ answered: [] }) });
  const mac = await at.callOnMac();
  await mac.asks("Order the tulips", [asks("How many?")]);
  await until(() => at.ledger.waitingForAnswer("mac").length === 1, "the question");
  await mac.hang();
  at.matches(async ({ questions }) => ({
    answered: [questions.findIndex(({ question }) => question === "How many?")],
  }));
  const next = await at.ring();
  await next.asks("Ten", [{ says: "Ten tulips are ordered." }]);
  await until(() => next.finished().length === 1, "the end");
  expect(next.finished()).toMatchObject([{ what: "Order the tulips" }]);
  await mac.reset();
  expect(next.finished()).toEqual([]);
});

/** What a call has finished, and then another of their requests changes the reminder it left. */
async function changedByAnother() {
  const at = await asked();
  const next = await at.ring();
  await next.asks("The dark green", [["save_reminder", PICK_UP], { says: "Green is ordered." }]);
  await at.ended();
  const mac = await at.callOnMac();
  at.matches(async () => ({ answered: [] }));
  const { id: reminderId, revision } = at.ledger.reminders.scheduled()[0]!;
  await mac.asks("Make that seven", [
    ["change_reminder", { reminderId, revision, dueAt: "2099-01-03T19:00:00+01:00" }],
    { says: "It is at seven now." },
  ]);
  await until(() => outcomes(at.ledger, "mac").length > 0, "the change");
  return { ...at, finished: () => next.finished() as [OpenWork] };
}

describe("a reminder that another of their requests changed since", () => {
  const RESULT = { what: PAINT, state: "done", result: "Green is ordered." } as const;

  test("is told as it is now", async () => {
    const { finished } = await changedByAnother();
    expect(finished()).toMatchObject([{ ...RESULT, saved: expect.stringContaining("19:00") }]);
  });

  test("is not told if the other devices may not show that request", async () => {
    const { ledger, finished } = await changedByAnother();
    ledger.conversation.withhold("mac");
    expect(finished()[0]).toHaveProperty("saved");
    const { id } = ledger.database
      .query<{ id: string }, []>(
        `SELECT event_id AS id FROM session_events
         WHERE session_id = 'mac' AND event_type LIKE 'Assistant%' ORDER BY sequence DESC`,
      )
      .get()!;
    recordSources(ledger.database, "mac", id, "kept-out");
    expect(finished()).toMatchObject([RESULT]);
    expect(finished()[0]).not.toHaveProperty("saved");
  });

  test("is not told if something private is behind the change, and an account is not named elsewhere", async () => {
    const { ledger, finished } = await changedByAnother();
    for (const [sessionId, sources] of [
      ["mac", "kept-out"],
      [lineSession, [{ kind: "mail", ref: "gmail" }]],
    ] as const) {
      const { taskId } = ledger.database
        .query<{ taskId: string }, [string]>(
          "SELECT task_id AS taskId FROM task_dispatches WHERE session_id = ?",
        )
        .get(sessionId)!;
      recordSources(ledger.database, sessionId, taskId, sources);
    }
    expect(finished()).toEqual([
      { ...RESULT, at: expect.any(Number), sources: [{ kind: "mail", isCarried: true }] },
    ]);
  });
});
