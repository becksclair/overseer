/**
 * A message from the chat is approved while the owner is on a brisk call on another device. With the
 * real gateway, daemon runtime and ledger, and scripted models.
 */
import { describe, expect, test } from "bun:test";
import { type HeardJudge, OpenAiLiveGateway } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { enrollPhone, useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { MAC, session } from "./chat-lane-fixture.ts";
import { openCall } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { controlPrompts } from "./prompts/index.ts";
import { NO_GOODBYE } from "./spoken-conversation-fixture.ts";
import { type Step, waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

const POCKET = "pocket";
const ASKED = "Tell Nora when it closes";
const WAITS = "It waits.";
/** The same once nothing waits any more. */
const WAITED = `${WAITS}\n\n${controlPrompts("en").endedSince}`;
const BYE = "That's all, bye!";
const DOOR = "Hold on, the door.";
/** It never gets this quiet, however slow the machine is. */
const NO_PAUSE_MS = 3_600_000;
/** As it is on a real call. */
const LIVE_PAUSE_MS = 2_500;
/**
 * A judge reads their words half-way through this. No time limit of a second or more runs out here,
 * so their turn is not over before that, however slow the machine is.
 */
const USER_GAP_MS = 1_800;

const OUTCOMES = [
  ["sent", "It closes at ten", "that means accepted for sending", "It went out to Nora."],
  ["refused", "Refused at ten", "No such chat", "The messenger refused it."],
  ["unknown", "It closes at ten", "got no answer", "Nobody knows if it went out."],
] as const;

/** The IDs of the work that she was given to write about. */
const given = (request: string) =>
  [...request.matchAll(/\\"id\\":\\"(task-[^\\]+)\\"/gu)].map(([, id]) => id!);

const leaves =
  (as: "already_known" | "not_worth_a_message"): Step =>
  (request) => ["write_to_owner", { [as]: given(request) }];
const takesForKnown = leaves("already_known");

/** The owner has asked for a message in the chat on the Mac, and is on a call on the phone. */
async function brisk(
  what: (typeof OUTCOMES)[number][0],
  options: Parameters<typeof session>[0] = {},
  /** What the worker files once it has tried to send. */
  files?: string,
  /** How long a pause has to be for her to begin with something. */
  idleNudgeQuietMs = NO_PAUSE_MS,
) {
  /** What went to her: silently as "thinking", to say as "commentary". */
  const reached: { kind: string; text: string }[] = [];
  /** What the judge takes for the outcome told to them. */
  const telling = new Set<string>();
  const judgeHeard: HeardJudge = async ({ dialogue, results, unread, isReplyDue }) => {
    const settledIn = results.map((_, index) =>
      unread?.[index]?.findLast((turn) => telling.has(dialogue[turn]!.text)),
    );
    const isLeaving = dialogue.at(-1)?.text === BYE;
    return {
      verdicts: settledIn.map((turn) => (turn === undefined ? "awaited" : "told")),
      settledIn,
      doubtful: settledIn.map((turn) => (turn === undefined ? [] : [turn])),
      isMissed: results.map(() => true),
      mayBegin: false,
      ...(isReplyDue && { mayAdd: isLeaving, isLeaving }),
    };
  };
  let receive!: (data: string) => void;
  /** The connection beside the call, over which she is told things and followed. */
  const beside = { isGone: false, close: () => {} };
  let at = 0;
  const push = (type: string, data: object) =>
    receive(JSON.stringify({ type, event_id: crypto.randomUUID(), ...data }));
  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "synthetic",
    onFunctionCall: (call) => all.runtime.handleOpenAiFunctionCall(call),
    onTurn: (turn) => all.runtime.recordVoiceTurn(turn),
    activeTask: (id) => all.runtime.activeTaskInstruction(id),
    activeWork: (id, callId) => all.runtime.activeWork(id, callId),
    openWork: (id) => all.runtime.openWork(id),
    waitingTask: (id) => all.runtime.waitingTask(id),
    classify: async () => "none",
    judgePromise: async () => false,
    judgeHeard,
    judgeQuiet: async (dialogue) => dialogue.findLast(({ role }) => role === "user")?.text === DOOR,
    fetch: async () =>
      Response.json({ session: { id: "live" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open" && !beside.isGone) queueMicrotask(callback);
        if (event === "error" && beside.isGone) queueMicrotask(callback);
        if (event === "message") receive = callback;
        if (event === "close") beside.close = callback;
      },
      send(data) {
        const { type, content, event_id: client_event_id } = JSON.parse(String(data));
        const kind = /^session\.(\w+)\.append$/u.exec(type)?.[1];
        if (!kind) return;
        reached.push({ kind, text: String(content) });
        queueMicrotask(() => push(`${type}ed`, { client_event_id, start_ms: at }));
      },
      close() {},
    }),
    timing: {
      userTurnGapMs: USER_GAP_MS,
      assistantTurnGapMs: 20,
      idleNudgeQuietMs,
    },
  });
  const all = await session({
    openAiRealtime: gateway,
    // It goes by what she said, whatever the call itself took for told.
    judgeJob: async ({ said }) => ({
      told: OUTCOMES.some(([, , , told]) => said.includes(told)),
      stands: "done",
    }),
    judgeEntry: {
      ...NO_GOODBYE,
      farewell: async (turns) => {
        const place = turns.findLastIndex(({ role, text }) => role === "user" && text === BYE);
        return place < 0 ? "none" : place;
      },
    },
    jobAlertTiming: { seenWaitMs: 60, startDelayMs: 0 },
    ...options,
  });
  const { work } = all;
  if (what === "unknown") work.loseAnswers();
  enrollPhone(work.ledger, "handset");
  const desk = await all.owner();
  const text = OUTCOMES.find(([each]) => each === what)![1];
  if (files)
    work.helpWith(async (tools) => {
      const code = `return await tools.messenger.send_message(${JSON.stringify({ text, proof: "v1" })});`;
      await tools.invoke("codemode", { code }, { toolCallId: "send" });
      const found = { outcome: "answered", decision: files, reference: "Her chat" };
      await tools.invoke("report_result", found, { toolCallId: "report", sources: [] });
      return "Filed.";
    });
  await desk.say("nora", ASKED, [], [write(text), { says: WAITS }]);
  const card = await desk.card();
  const pocket = await work.owner(POCKET, "handset");
  const { epoch } = pocket.socket;
  await openCall(work.runtime, POCKET, epoch);
  const speaks =
    (side: "input" | "output") =>
    (delta: string, afterMs = 1_000) => {
      at += afterMs;
      push(`session.${side}_transcript.delta`, { delta, start_ms: at, end_ms: at + 500 });
    };
  const saidOnCall = () =>
    work.ledger.replay(POCKET, 0).events.map(({ payload }) => (payload as { text?: string }).text);
  return {
    ...all,
    desk,
    card,
    pocket,
    telling,
    gateway,
    /** How far the news of what came of it has got on the call. */
    news: () => gateway.reachOf(POCKET, "outcome:task-nora")?.state,
    owner: speaks("input"),
    async she(delta: string, afterMs?: number) {
      speaks("output")(delta, afterMs);
      await until(() => saidOnCall().includes(delta));
    },
    /** What reached her in this way with these words. */
    reached: (kind: string, words: string) =>
      reached.filter((each) => each.kind === kind && each.text.includes(words)),
    /** She takes what they said for a request. */
    handsOff: (id: string) => push("session.delegation.created", { delegation: { id } }),
    hangUp: () => openAiCall(work.runtime, "DELETE", { sessionId: POCKET, connectionEpoch: epoch }),
    /** The app has lost the sound and would call again to go on. */
    losesSound: () =>
      openAiCall(work.runtime, "DELETE", {
        sessionId: POCKET,
        connectionEpoch: epoch,
        reason: "media-recovery",
      }),
    providerCloses: () => push("session.closed", {}),
    /** She and the owner still hear each other, but nobody else hears or tells her anything. */
    losesTouch() {
      beside.isGone = true;
      beside.close();
    },
    isInTouch: () => void (beside.isGone = false),
    /** Whether something of it is still to be told. */
    isOpen: () => work.ledger.database.query("SELECT 1 FROM job_alerts").get() !== null,
    /** What came of it that reached the owner as it is. The first answer is theirs to read as well. */
    alerts: () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .filter(
          ({ priority, summary }) => priority === "high" && ![WAITS, WAITED].includes(summary),
        ),
    firstAnswer: () =>
      work.ledger.phoneErrands
        .listInboxItems({ kind: "job_result" })
        .find(({ summary }) => summary.startsWith(WAITS))?.summary,
    posts: () =>
      work.ledger
        .replay(MAC, 0)
        .events.filter(({ eventId }) => eventId.startsWith("own-post:"))
        .map(({ payload }) => (payload as { text: string }).text),
    /** What she was given to write about after the call. */
    toWrite: () =>
      work.requests
        .filter(({ tools }) => tools.includes("write_to_owner"))
        .map(({ text: asked }) => asked.slice(asked.lastIndexOf("BEGIN ENDED WORK"))),
  };
}

describe.each(OUTCOMES)("a call without a pause, and the message: %s", (what, _, fact, told) => {
  test("she knows at once, and what she then tells them is not written once more", async () => {
    const c = await brisk(what);
    await c.she("So, the drawing has nerve.");
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    expect(c.reached("thinking", fact)[0]!.text).toContain("It replaces what you were told");
    expect(c.reached("commentary", ASKED)).toEqual([]);
    // Long after it was known by the clock of the call. Nobody speaks after it, so it is read as
    // the call ends.
    c.owner("Did it work?");
    c.telling.add(told);
    await c.she(told, 3_600_000);
    c.desk.socket.close();
    await c.hangUp();
    await Bun.sleep(300);
    expect(c.toWrite()).toEqual([]);
  });

  test.each([
    ["however long the call is", false],
    ["though other work waits for a card", true],
  ])(
    "she is not given it to say as they leave, and it reaches them after, %s",
    async (_when, hasCard) => {
      const PATIENCE_MS = 1_000;
      const c = await brisk(what, { ownPostPatienceMs: PATIENCE_MS, isOn: !hasCard });
      await c.she("So, the drawing has nerve.");
      using clock = stoppedClock();
      c.desk.approve(c.card);
      await clock.until(() => c.reached("thinking", fact).length > 0);
      if (hasCard) {
        c.work.follow([write("The kitchen is open"), waitsAgain]);
        c.desk.socket.send(task(MAC, c.desk.socket.epoch, "kitchen", "Tell Nora it is open"));
        await c.desk.card(c.card);
      }
      await clock.pass(3 * PATIENCE_MS);
      expect(c.alerts()).toEqual([]);
      c.owner(BYE);
      await clock.pass(3 * PATIENCE_MS);
      expect(c.reached("commentary", ASKED)).toEqual([]);
      c.work.follow([takesForKnown, takesForKnown]);
      c.desk.socket.close();
      await c.hangUp();
      await clock.until(() => c.alerts().length > 0);
    },
  );

  test("she learns after the call that it ended on it, and that nothing shows they know", async () => {
    const c = await brisk(what);
    await until(() => c.firstAnswer() === WAITS);
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    // Whoever asked for something and approved it can seem to know the rest.
    c.work.follow([takesForKnown, takesForKnown]);
    c.desk.socket.close();
    await c.hangUp();
    await until(() => c.alerts().length > 0);
    const [first, second] = c.toWrite();
    for (const words of [
      ASKED,
      "The owner approved something for this. That does not show that they know what came of it.",
      "It ended while the owner was on a call with you, from ",
      "Nothing shows that they heard of it there.",
    ])
      expect(first).toContain(words);
    expect(second).toContain("clearly shows that they know what came of it");
    expect(c.alerts()).toHaveLength(1);
    // That one still says that it waits.
    expect(c.firstAnswer()).toBe(WAITED);
  });

  test("it reaches them after the call if they tapped after their goodbye", async () => {
    const c = await brisk(what);
    await c.she("So, the drawing has nerve.");
    using clock = stoppedClock();
    c.owner(BYE);
    await clock.pass(1_000);
    // That the card waits is hers to say as they leave.
    const before = c.reached("commentary", ASKED).length;
    c.desk.approve(c.card);
    await clock.until(() => c.work.notes.length > 0);
    await clock.pass(1_000);
    expect(c.reached("thinking", fact)).toEqual([]);
    expect(c.reached("commentary", ASKED)).toHaveLength(before);
    c.work.follow([takesForKnown, takesForKnown]);
    c.desk.socket.close();
    await c.hangUp();
    await clock.until(() => c.alerts().length > 0);
  });

  test("it reaches them after the call if she told them only after their goodbye", async () => {
    const c = await brisk(what);
    await c.she("So, the drawing has nerve.");
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    c.owner(BYE);
    c.telling.add(told);
    await c.she(told, 3_600_000);
    c.work.follow([takesForKnown, takesForKnown]);
    c.desk.socket.close();
    await c.hangUp();
    await until(() => c.alerts().length > 0);
    expect(c.toWrite()[0]).toContain("The owner approved something for this.");
  });

  test.each([
    ["they hang up right after it", undefined],
    ["they say goodbye after it", BYE],
  ])("it reaches them if the call only took it for told, and %s", async (_when, goodbye) => {
    const c = await brisk(what);
    await c.she("So, the drawing has nerve.");
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", fact).length > 0);
    const announced = "Nora’s message, right. One sec.";
    c.owner("Did it work?");
    c.telling.add(announced);
    await c.she(announced, 3_600_000);
    if (goodbye) c.owner(goodbye);
    c.work.follow([takesForKnown, takesForKnown]);
    c.desk.socket.close();
    await c.hangUp();
    await until(() => c.alerts().length > 0);
    expect(c.toWrite()[0]).toContain("The owner approved something for this.");
  });

  test("it is hers to write if they hang up right after the tap", async () => {
    const c = await brisk(what);
    const answer = c.work.holdAnswers();
    c.desk.approve(c.card);
    await until(() => c.work.notes.length > 0);
    c.desk.socket.close();
    await c.hangUp();
    await Bun.sleep(300);
    expect([c.toWrite(), c.reached("thinking", fact)]).toEqual([[], []]);
    c.work.follow([(request) => ["write_to_owner", { message: told, covers: given(request) }]]);
    answer();
    await until(() => c.toWrite().length > 0);
    const [facts] = c.toWrite();
    expect(facts).toContain("The owner approved something for this.");
    expect(facts).not.toContain("on a call with you");
    await until(() => c.posts().includes(told));
    expect(c.alerts()).toEqual([]);
  });
});

type Brisk = Awaited<ReturnType<typeof brisk>>;
type StoppedClock = ReturnType<typeof stoppedClock>;
/** They are at the door, so the news waits on the call. */
async function heldAtTheDoor(clock: StoppedClock, c: Brisk) {
  c.owner(DOOR);
  c.desk.approve(c.card);
  await clock.until(() => c.news() === "waiting");
}
async function isBackFromTheDoor(clock: StoppedClock, c: Brisk) {
  c.owner("Here I am.");
  await clock.pass(3 * USER_GAP_MS);
}

describe("a call that is lost without a hang-up", () => {
  const FACT = "that means accepted for sending";
  const TOLD = "It went out to Nora.";
  const RECOVERY_MS = 60_000;
  const PATIENCE_MS = 10_000;
  /** It is tried again at least this often. */
  const RECONNECT_MS = 5_000;
  /** What waits is not looked at again by itself, so only the end of the call can set it off. */
  const NO_SECOND_LOOK = { ownPostPatienceMs: NO_PAUSE_MS };

  test.each([
    ["the app loses the sound", "losesSound"],
    ["the provider closes it", "providerCloses"],
  ] as const)("what she has not told reaches them once it is given up: %s", async (_how, lose) => {
    const c = await brisk("sent", NO_SECOND_LOOK);
    using clock = stoppedClock();
    c.desk.approve(c.card);
    await clock.until(() => c.reached("thinking", FACT).length > 0);
    c.work.follow([takesForKnown, takesForKnown]);
    c.desk.socket.close();
    // Nothing else happens by the time that the call is lost.
    await clock.pass(5_000);
    await c[lose]();
    await clock.pass(RECOVERY_MS / 2);
    expect([c.alerts(), c.toWrite()]).toEqual([[], []]);
    await clock.pass(RECOVERY_MS / 2);
    await clock.until(() => c.alerts().length > 0);
    expect(c.toWrite()[0]).toContain("The owner approved something for this.");
    expect(c.alerts()).toHaveLength(1);
  });

  test.each([
    ["it is given up", "losesSound", RECOVERY_MS, NO_SECOND_LOOK],
    // The call goes on, and nobody can hear on it any more what they say.
    ["it is out of touch for long", "losesTouch", PATIENCE_MS, { ownPostPatienceMs: PATIENCE_MS }],
  ] as const)("what she has told is settled once %s", async (_when, lose, afterMs, options) => {
    const c = await brisk("sent", options);
    using clock = stoppedClock();
    c.desk.approve(c.card);
    await clock.until(() => c.reached("thinking", FACT).length > 0);
    c.owner("Did it work?");
    await clock.pass(2 * USER_GAP_MS);
    c.telling.add(TOLD);
    await clock.through(c.she(TOLD, 3_600_000));
    await clock.pass(2 * USER_GAP_MS);
    // The call finds that they heard it once they go on.
    c.owner("Oh, good.");
    await clock.pass(2 * PATIENCE_MS);
    c.desk.socket.close();
    await clock.pass(5_000);
    await c[lose]();
    await clock.pass(afterMs - 1_000);
    expect(c.isOpen()).toBe(true);
    await clock.pass(1_000);
    await clock.until(() => !c.isOpen());
    expect([c.alerts(), c.toWrite()]).toEqual([[], []]);
  });

  const HELD = {
    ownPostPatienceMs: PATIENCE_MS,
    jobAlertTiming: { seenWaitMs: NO_PAUSE_MS, startDelayMs: 0 },
  };

  test("news that it cannot be given reaches them during it, and not once more on it", async () => {
    const c = await brisk("sent", HELD);
    using clock = stoppedClock();
    await heldAtTheDoor(clock, c);
    await clock.pass(PATIENCE_MS / 2);
    c.losesTouch();
    await clock.pass(PATIENCE_MS - 1_000);
    expect(c.alerts()).toEqual([]);
    await clock.pass(1_000);
    await clock.until(() => c.alerts().length > 0);
    // The call goes on.
    expect(c.work.runtime.openCall(POCKET)).toBeDefined();
    c.isInTouch();
    await clock.pass(RECONNECT_MS);
    expect(c.gateway.downSince(POCKET)).toBeUndefined();
    await isBackFromTheDoor(clock, c);
    await clock.pass(2 * PATIENCE_MS);
    for (const kind of ["thinking", "commentary"]) expect(c.reached(kind, FACT)).toEqual([]);
    expect(c.alerts()).toHaveLength(1);
    expect(c.toWrite()).toEqual([]);
  });

  test("what it wrongly took for heard reaches them also if it is in touch again meanwhile", async () => {
    const HALF = "Nora, let me see.";
    let reading: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let isReading = false;
    const c = await brisk("sent", {
      ownPostPatienceMs: PATIENCE_MS,
      judgeJob: async () => {
        isReading = !!reading;
        await reading?.promise;
        return { told: false, stands: "done" };
      },
    });
    using clock = stoppedClock();
    c.desk.approve(c.card);
    await clock.until(() => c.reached("thinking", FACT).length > 0);
    c.owner("Did it work?");
    await clock.pass(2 * USER_GAP_MS);
    c.telling.add(HALF);
    await clock.through(c.she(HALF, 3_600_000));
    await clock.pass(2 * USER_GAP_MS);
    c.owner("Go on.");
    await clock.pass(2 * PATIENCE_MS);
    c.desk.socket.close();
    reading = Promise.withResolvers();
    c.losesTouch();
    await clock.pass(PATIENCE_MS);
    await clock.until(() => isReading);
    c.isInTouch();
    await clock.pass(RECONNECT_MS);
    expect(c.gateway.downSince(POCKET)).toBeUndefined();
    expect(c.alerts()).toEqual([]);
    const news = () => [...c.reached("thinking", FACT), ...c.reached("commentary", FACT)];
    const before = news();
    reading.resolve();
    await clock.pass(PATIENCE_MS);
    await clock.until(() => c.alerts().length > 0);
    expect(c.alerts()).toHaveLength(1);
    // The call goes on, and she is not given it there once more.
    expect(c.work.runtime.openCall(POCKET)).toBeDefined();
    await clock.pass(2 * PATIENCE_MS);
    expect(news()).toEqual(before);
  });

  test("news stays on it if it is in touch again soon, and is given once", async () => {
    const c = await brisk("sent", HELD);
    using clock = stoppedClock();
    await heldAtTheDoor(clock, c);
    c.losesTouch();
    await clock.pass(3_000);
    c.isInTouch();
    await clock.pass(RECONNECT_MS);
    expect(c.gateway.downSince(POCKET)).toBeUndefined();
    await clock.pass(2 * PATIENCE_MS);
    expect([c.news(), c.alerts()]).toEqual(["waiting", []]);
    await isBackFromTheDoor(clock, c);
    expect(c.news()).toBe("given");
    await clock.pass(2 * PATIENCE_MS);
    expect(c.reached("thinking", "It replaces what you were told")).toHaveLength(1);
    expect(c.alerts()).toEqual([]);
  });
});

describe.each(OUTCOMES.map(([what, , fact]) => [what, fact] as const))(
  "a message approved while they are at the door: %s",
  (what, fact) => {
    /** The chat stays open without a word on what was read there. Only the news ends that wait. */
    const isOpen = { jobAlertTiming: { seenWaitMs: NO_PAUSE_MS, startDelayMs: 0 } };

    async function atTheDoor(c: Brisk, clock: StoppedClock) {
      await heldAtTheDoor(clock, c);
      // Longer than it takes to be tried again.
      await clock.pass(3 * USER_GAP_MS);
      // Neither what became of the card nor that the request has ended, however silent.
      for (const words of [fact, "The owner approved"])
        expect([...c.reached("thinking", words), ...c.reached("commentary", words)]).toEqual([]);
      expect(c.news()).toBe("waiting");
    }

    test("she is given it once they are back", async () => {
      const c = await brisk(what, isOpen);
      using clock = stoppedClock();
      await atTheDoor(c, clock);
      await isBackFromTheDoor(clock, c);
      expect(c.news()).toBe("given");
      // The fact alone can also reach her as something that came while they were talking.
      const [news, ...more] = c.reached("thinking", "It replaces what you were told");
      expect(news!.text).toContain(fact);
      expect(more).toEqual([]);
      // The owner takes it for done, so she is to tell them if it is not.
      const toSay = c.reached("commentary", "owner approved it").length;
      expect(toSay).toBe(what === "sent" ? 0 : 1);
    });

    test("she is given it in time also if they read her answer in the chat there", async () => {
      const c = await brisk(what, isOpen);
      using clock = stoppedClock();
      await atTheDoor(c, clock);
      c.desk.socket.send({
        ...command(MAC, c.desk.socket.epoch, "seen"),
        type: "ClientAck",
        payload: { throughSequence: c.work.ledger.sessionEventSequence(MAC), seen: true },
      });
      await clock.until(() => c.desk.socket.messages.some(({ type }) => type === "ack"));
      await clock.pass(3 * USER_GAP_MS);
      expect(c.news()).toBe("waiting");
      await isBackFromTheDoor(clock, c);
      expect(c.news()).toBe("given");
      expect(c.reached("thinking", "It replaces what you were told")[0]!.text).toContain(fact);
    });

    test("the silence there is no pause for her to begin in", async () => {
      const c = await brisk(what, isOpen, undefined, LIVE_PAUSE_MS);
      using clock = stoppedClock();
      await atTheDoor(c, clock);
      await clock.pass(10 * LIVE_PAUSE_MS);
      expect(c.reached("commentary", "")).toEqual([]);
      await isBackFromTheDoor(clock, c);
      await clock.until(() => c.reached("commentary", "").length > 0);
    });

    test("it reaches them after the call if they hang up there", async () => {
      const c = await brisk(what, isOpen);
      using clock = stoppedClock();
      await atTheDoor(c, clock);
      // Whoever approved something can seem to know the rest.
      c.work.follow([takesForKnown, takesForKnown]);
      c.desk.socket.close();
      await c.hangUp();
      await clock.until(() => c.alerts().length > 0);
      expect(c.toWrite()[0]).toContain("Nothing shows that they heard of it there.");
      expect(c.alerts()).toHaveLength(1);
    });
  },
);

test.each([
  ["refused", "The messenger refused the message to Nora.", "came back with an error"],
  // The worker can be wrong about it, and the card's record is not.
  ["unknown", "Nora has the message.", "Nobody knows whether the message"],
] as const)(
  "a worker that files an answer does not make the message one that went out: %s",
  async (what, files, onRecord) => {
    const c = await brisk(what, {}, files);
    c.desk.approve(c.card);
    await until(() => c.reached("thinking", files).length > 0);
    expect(c.reached("thinking", files)[0]!.text).toContain(onRecord);
    c.work.follow([leaves("not_worth_a_message"), leaves("not_worth_a_message")]);
    c.desk.socket.close();
    await c.hangUp();
    await until(() => c.toWrite().length > 1);
    await until(() => c.alerts().length > 0);
  },
);

test("after two calls at once, she is told that it ended on one and not on which", async () => {
  const c = await brisk("sent");
  await openCall(c.work.runtime, MAC, c.desk.socket.epoch);
  c.desk.approve(c.card);
  await until(() => c.reached("thinking", "that means accepted for sending").length > 0);
  c.work.follow([takesForKnown, takesForKnown]);
  await openAiCall(c.work.runtime, "DELETE", {
    sessionId: MAC,
    connectionEpoch: c.desk.socket.epoch,
  });
  c.desk.socket.close();
  await c.hangUp();
  await until(() => c.toWrite().length > 0);
  const [facts] = c.toWrite();
  expect(facts).toContain("It ended while the owner was on a call with you. Nothing shows");
  expect(facts).not.toContain("on a call with you, from");
});

test("their word for the tap, said while a typed question runs, is no request on hold", async () => {
  const c = await brisk("sent", { isOn: false });
  const goOn = c.work.keepBusy();
  const question = "Does the tide table fit?";
  c.pocket.socket.send({
    ...task(POCKET, c.pocket.socket.epoch, "tide", question),
    source: "android",
  });
  await until(() => c.work.state("tide") === "active");
  c.desk.approve(c.card);
  await until(() => c.reached("thinking", "that means accepted for sending").length > 0);
  const said = "I'm tapping Send now.";
  await c.runtime.handleOpenAiFunctionCall({
    voiceSessionId: POCKET,
    providerSessionId: "live",
    providerCallId: "tapping",
    name: "steer_operator",
    instruction: said,
  });
  const [receipt] = c.reached("commentary", said);
  expect(receipt!.text).toContain(`the work that is running now, on “${question}”`);
  expect(receipt!.text).toContain("Nothing else was started or put on hold by it");
  expect(receipt!.text).toContain(
    "This says nothing of a message or anything else that has a card",
  );
  c.work.follow([{ says: "It fits." }, { says: "Fine." }]);
  goOn();
  // The words are not lost.
  await until(() => c.work.requests.some(({ text }) => text.includes(said)));
});
