/**
 * Work of the owner's phone line that asks them something as the call ends. The phone gives each call
 * a session of its own, so the answer always comes from another one.
 */
import { expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import type { AnswerMatcher, FunctionCall } from "@overseer/provider-openai";
import { connect, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { line, lineSession, passphrase, setup } from "./owner-line-fixture.ts";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { openCall, settledTurn } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { asks, passesOnTo, phoneClient, type Step, writes } from "./typed-work-fixture.ts";

useBrainDaemon();

const PAINT = "Order the paint for the shed";
const COLOUR = "Which colour is it to be?";
const NEXT = "phone-line-next";
const ORDERED = "Your green paint is ordered.";
/** The work ends, and she then writes of it in the chat. */
const ordered = (): Step[] => [{ says: "Green is ordered." }, writes(ORDERED)];

type Options = NonNullable<Parameters<typeof setup>[0]>;

/** The owner's call has ended, and what it asked for waits for their answer. */
async function asked({
  matchAnswer = async () => ({ answered: [0] }),
  isHeard = false,
  words = PAINT,
  device,
  hangBeforeWork = false,
}: {
  matchAnswer?: AnswerMatcher;
  words?: string;
  /** The phone that answers its own number. Otherwise the bridge has the line. */
  device?: string;
  /** What the judge finds of the results that she told on calls. */
  isHeard?: boolean;
  /** The question comes only once they have hung up, so that call was never asked it. */
  hangBeforeWork?: boolean;
} = {}) {
  /** The questions that each of their words could have answered. */
  const matched: string[][] = [];
  const clientId = device && phoneClient(device);
  const at = await setup({
    device,
    hangBeforeWork,
    extra: {
      matchAnswer(input) {
        matched.push(input.questions.map(({ question }) => question));
        return matchAnswer(input);
      },
      judgeJob: async () => ({ told: isHeard, stands: "done" }),
      jobAlertTiming: { seenWaitMs: 1, reconnectWaitMs: 1, startDelayMs: 0 },
      cardAlertTiming: { seenWaitMs: 1 },
      ...(device && {
        phoneLineControl: new PhoneLineControlBridge({ authorizedDeviceId: device }),
      }),
    } satisfies Options["extra"],
  });
  const { ledger, phone, work } = at;
  /** What the calls are given to say by themselves. */
  const told: { on: string; words: string | undefined }[] = [];
  Object.assign(at.calls, {
    noteWatch({ voiceSessionId: on, toSay }: { voiceSessionId: string; toSay?: () => string }) {
      if (toSay) told.push({ on, words: toSay() });
      return true;
    },
  });
  const waiting = () => ledger.waitingForAnswer(lineSession).length;
  await at.ask(words, [asks(COLOUR)]);
  await until(() => waiting() === 1, "the question");
  const first = work.requests.at(-1)!;
  if (!hangBeforeWork) await at.hang();
  phone.close();
  await until(() => !work.runtime.appConnected(lineSession));

  /** Another call on the phone line. */
  async function ring({ from = line.callerNumber, sessionId = NEXT, unlock = true } = {}) {
    const call = { ...line, callerNumber: from };
    const next = await connect(
      work.runtime.port!,
      sessionId,
      {
        // A session that is there already is only ever gone on with.
        type: sessionId === lineSession ? "resume" : "start",
        owner: device ? "android" : "desktop",
        ...call,
      },
      clientId,
    );
    await openCall(work.runtime, sessionId, next.epoch, call, clientId);
    const providerSessionId = `rtc_${sessionId}`;
    // After all that was said on the first call.
    let time = 100_000;
    async function speaks(role: "user" | "assistant", text: string) {
      const turn = { providerSessionId, role, startMs: (time += 1000) };
      work.runtime.recordVoiceTurn({ ...turn, voiceSessionId: sessionId, text, sources: [] });
      await settledTurn(ledger, sessionId, turn);
      return turn;
    }
    const unlocks = () => speaks("user", passphrase);
    if (unlock) await unlocks();
    return {
      unlocks,
      says: (text: string) => speaks("assistant", text),
      open: () => work.runtime.openWork(sessionId),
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
  return {
    ...at,
    first,
    matched,
    matches: (next: AnswerMatcher) => void (matchAnswer = next),
    told,
    waiting,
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
  const mac = await at.work.owner("mac");
  await openCall(at.work.runtime, "mac", mac.socket.epoch);
  expect(at.work.runtime.openWork("mac")).toMatchObject([{ what: PAINT, question: COLOUR }]);
  at.work.follow([{ says: "Green is ordered." }]);
  await at.work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: "mac",
    providerSessionId: "rtc_mac",
    providerCallId: "answer",
    name: "delegate_to_operator",
    instruction: "The dark green",
  });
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
  const mac = await at.work.owner("mac");
  await openCall(at.work.runtime, "mac", mac.socket.epoch);
  const HOUR = "At what time is the table to be?";
  at.matches(async () => ({ answered: [] }));
  at.work.follow([asks(HOUR)]);
  await at.work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: "mac",
    providerSessionId: "rtc_mac",
    providerCallId: "table",
    name: "delegate_to_operator",
    instruction: "Book a table for Friday",
  });
  await until(() => at.ledger.waitingForAnswer("mac").length === 1);
  await openAiCall(at.work.runtime, "DELETE", {
    sessionId: "mac",
    connectionEpoch: mac.socket.epoch,
  });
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
