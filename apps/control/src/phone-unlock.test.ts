import { expect, test } from "bun:test";
import { PURCHASE_CARD_TOOL } from "@overseer/protocol";
import {
  type LockedRequestReader,
  OpenAiLiveGateway,
  type TurnIntent,
} from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import {
  connect,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { cardScreen } from "./card-screen-fixture.ts";
import { buildOwnerSaidMorePrompt } from "./phone-call-prompt.ts";
import { openCall, putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { CARDS, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const PASSPHRASE = "copper maple lantern";
const LATE_HANG_UP_MS = 40;
/** The gateway's own waits here, a millisecond each. */
const WAIT_LEEWAY_MS = 5;
const sessionId = "phone-unlock";
const line = {
  // New media goes on with a phone call only if it names that call.
  desktopAttemptId: "9d1f7c52-5a51-4f0e-9a63-6a2f0c1f7e11",
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};

/** A call on the owner's locked line, on the real daemon and voice gateway with scripted judges. */
async function lockedCall({
  passphrase = PASSPHRASE,
  read = async (): ReturnType<LockedRequestReader> => "Check the ferry.",
  judge = (_said: string, activeTask?: string): TurnIntent =>
    activeTask === undefined ? "delegate" : "steer",
}: {
  passphrase?: string;
  read?: LockedRequestReader;
  judge?: (said: string, activeTask?: string) => TurnIntent | Promise<TurnIntent>;
} = {}) {
  let work!: Awaited<ReturnType<typeof startTypedWork>>;
  const receivers: ((data: string) => void)[] = [];
  const sent: string[] = [];
  const judged: string[] = [];
  const reads: Parameters<LockedRequestReader>[0][] = [];
  const diagnostics: unknown[] = [];
  const errors: unknown[] = [];
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: {
      userTurnGapMs: 1,
      delegatedTurnGapMs: 1,
      assistantTurnGapMs: 1,
      missedDelegationMs: 1,
      lateHangUpMs: LATE_HANG_UP_MS,
    },
    fetch: async () =>
      Response.json({
        session: { id: `rtc_${receivers.length}` },
        transport: { sdp: "v=0\r\nanswer" },
      }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receivers.push(callback);
      },
      send: (data) => void sent.push(String(data)),
      close() {},
    }),
    activeTask: (id) => work.runtime.activeTaskInstruction(id),
    classify: async ({ dialogue, activeTask }) => {
      const said = dialogue.at(-1)!.text;
      judged.push(said);
      return judge(said, activeTask);
    },
    judgePromise: async () => true,
    isPhoneAuthLocked: (id) => work?.runtime.sessionAuthState(id) === "owner_locked",
    isExternalPhoneSession: (id) => work?.runtime.sessionTrustTier(id) === "external_phone",
    onTurn: (turn) => work.runtime.recordVoiceTurn(turn),
    onFunctionCall: (call) => work.runtime.handleOpenAiFunctionCall(call),
    onDiagnostic: (event) => diagnostics.push(event),
    onError: (error) => errors.push(error),
  });
  work = await startTypedWork(
    {
      openAiRealtime: gateway,
      readLockedRequest: async (exchange, owner) => {
        reads.push(exchange);
        return read(exchange, owner);
      },
      onError: (error) => errors.push(error),
      jobAlertTiming: { startDelayMs: 0, seenWaitMs: 0 },
    },
    { isOn: true },
  );
  enrollPhone(work.ledger, "pocket");
  await putPhoneLineSettings(work.runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    ownerPassphrase: passphrase,
  });
  const phone = await connect(work.runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    ...CARDS,
    ...line,
  });
  onCleanup(() => phone.close());
  const dial = (desktopAttemptId = line.desktopAttemptId) =>
    openCall(work.runtime, sessionId, phone.epoch, { ...line, desktopAttemptId });
  await dial();
  const end = async (reason?: "media-recovery") =>
    expect(
      (
        await openAiCall(work.runtime, "DELETE", {
          sessionId,
          connectionEpoch: phone.epoch,
          desktopAttemptId: line.desktopAttemptId,
          reason,
        })
      ).ok,
    ).toBe(true);

  const emit = (event: Record<string, unknown>, leg = receivers.length - 1) =>
    receivers[leg]!(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
  const transcript =
    (side: "input" | "output") => (delta: string, start_ms: number, leg?: number) =>
      emit(
        { type: `session.${side}_transcript.delta`, delta, start_ms, end_ms: start_ms + 400 },
        leg,
      );
  return {
    work,
    phone,
    sent,
    judged,
    reads,
    diagnostics,
    errors,
    dial,
    emit,
    /** The caller says something. A pause of a millisecond ends the turn. */
    say: transcript("input"),
    /** The voice model says something. */
    answer: transcript("output"),
    /** The voice model hands their words over by itself. */
    handOver: (id: string) =>
      emit({ type: "session.delegation.created", delegation: { id }, delegation_id: id }),
    hangUp: () => end(),
    /** The app replaces the media of the call, which goes on. */
    async recover() {
      await end("media-recovery");
      await dial();
    },
    /** The provider ends the call, which can also be a line that dropped. */
    drop: () => emit({ type: "session.closed", session: { id: `rtc_${receivers.length - 1}` } }),
    /** Holds the check of the passphrase until it is released. */
    holdCheck() {
      const store = work.runtime.phoneLinePassphrase;
      const verify = store.verifySpokenUtterance.bind(store);
      const checking = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<void>();
      store.verifySpokenUtterance = async (text) => {
        checking.resolve();
        await ready.promise;
        return verify(text);
      };
      return { checking: checking.promise, release: ready.resolve };
    },
  };
}
type Call = Awaited<ReturnType<typeof lockedCall>>;

const isOpen = ({ work }: Call) => work.runtime.sessionAuthState(sessionId) === "owner_unlocked";
const notices = ({ work }: Call) =>
  work.ledger.phoneErrands
    .listInboxItems({ kind: "job_result" })
    .map(({ summary }) => summary)
    .filter((summary) => summary.includes("again"));
const pending = ({ work }: Call) =>
  work.ledger.database.query("SELECT * FROM phone_unlocks").all().length;
const jobs = ({ work }: Call) =>
  work.ledger
    .replay(sessionId, 0)
    .events.filter((event) => event.type === "TaskAccepted")
    .map(({ payload }) => payload);

/** Waits until the request ended, one way or the other, and longer than anything here waits. */
async function outcome(call: Call, clock: ReturnType<typeof stoppedClock>) {
  const { ledger } = call.work;
  await clock.over(
    until(
      () => outcomes(ledger, sessionId).length + notices(call).length > 0,
      "an outcome of the request",
    ),
  );
  await clock.until(() => pending(call) === 0, "nothing left open");
  await clock.pass(2 * LATE_HANG_UP_MS);
  return {
    done: outcomes(ledger, sessionId).map(({ type }) => type),
    notices: notices(call).length,
  };
}

/** Nothing the daemon keeps, sends or reports has these words. The passphrase is never in it. */
function expectNoTrace({ work, sent, diagnostics, errors }: Call, words: string[]) {
  const tables = work.ledger.database
    .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all();
  const kept = tables.flatMap(({ name }) =>
    work.ledger.database.query(`SELECT * FROM "${name}"`).all(),
  );
  const seen = [kept, sent, diagnostics, errors.map(String), work.requests]
    .map((part) => JSON.stringify(part))
    .join("\n")
    .toLowerCase();
  expect(["maple", ...words].filter((word) => seen.includes(word))).toEqual([]);
}

type Ends = { done: ("TaskCompleted" | "TaskFailed")[]; notices: number };
const DONE: Ends = { done: ["TaskCompleted"], notices: 0 };
const TOLD: Ends = { done: [], notices: 1 };

const ASKED = "Check the ferry.";
const ONE_BREATH = `${PASSPHRASE}. ${ASKED}`;

/** When the owner leaves, or loses the line, on the way from their words to the work. */
const LEAVING = {
  "stays on the line": {},
  "hangs up right away": { said: "hangUp" },
  "hangs up during the check": { checking: "hangUp" },
  "hangs up while it is read": { reading: "hangUp" },
  "hangs up while it is judged": { judging: "hangUp" },
  "hangs up while it is at work": { working: "hangUp" },
  "loses the line right away": { said: "drop" },
  "loses the line during the check": { checking: "drop" },
  "loses the line while it is read": { reading: "drop" },
  "loses the line while it is judged": { judging: "drop" },
  "loses the line while it is at work": { working: "drop" },
} as const;
type Stage = "said" | "checking" | "reading" | "judging" | "working";

/** What becomes of the reading, and of the judge that every request on a call is put to. */
const READING = {
  "reads it": { ends: DONE },
  "cannot tell": { read: async () => Promise.reject(new Error("unclear")), ends: TOLD },
  "never answers": { read: () => new Promise<never>(() => {}), ends: TOLD },
  "leaves the passphrase in": { read: async () => `Set ${PASSPHRASE} as the code.`, ends: TOLD },
  "is not followed by a judge": {
    judge: () => Promise.reject(new Error("The judge is down")),
    ends: DONE,
  },
  "is followed by an unsure judge": { judge: () => "unsure" as const, ends: DONE },
  "is followed by a judge that finds nothing": { judge: () => "none" as const, ends: DONE },
};

for (const [reader, { ends, ...judges }] of Object.entries(READING))
  for (const [leaves, when] of Object.entries(LEAVING) as [string, { [at in Stage]?: string }][])
    for (const isHandedOver of [false, true])
      test(`one outcome if the owner ${leaves} and the reader ${reader} (handed over: ${isHandedOver})`, async () => {
        const gates = Object.fromEntries(
          ["reading", "judging"].map((name) => [
            name,
            { reached: Promise.withResolvers<void>(), open: Promise.withResolvers<void>() },
          ]),
        );
        const passing = async (name: "reading" | "judging") => {
          gates[name]!.reached.resolve();
          await gates[name]!.open.promise;
        };
        const { read = async () => ASKED, judge = () => "delegate" as const } = judges as {
          read?: LockedRequestReader;
          judge?: () => TurnIntent | Promise<TurnIntent>;
        };
        const call = await lockedCall({
          read: async (...given) => (await passing("reading"), read(...given)),
          judge: async () => (await passing("judging"), judge()),
        });
        const check = call.holdCheck();
        const startWork = call.work.holdRequests();
        using clock = stoppedClock();
        const at = async (stage: Stage, isReached: Promise<unknown>) => {
          await clock.through(isReached);
          if (when[stage] === "hangUp") await call.hangUp();
          if (when[stage] === "drop") call.drop();
          if (when[stage]) await clock.pass(5);
        };

        call.say(ONE_BREATH, 1000);
        if (isHandedOver) call.handOver("early");
        await at("said", Promise.resolve());
        await at("checking", check.checking);
        check.release();
        await at("reading", gates.reading!.reached.promise);
        gates.reading!.open.resolve();
        const isRead = ends === DONE;
        if (isRead) await at("judging", gates.judging!.reached.promise);
        gates.judging!.open.resolve();
        if (isRead) await clock.until(() => jobs(call).length > 0);
        if (isRead || !when.working) await at("working", Promise.resolve());
        startWork();

        expect(await outcome(call, clock)).toEqual(ends);
        expect(jobs(call)).toHaveLength(isRead ? 1 : 0);
        expect(call.reads).toEqual([
          { passphrase: PASSPHRASE, turns: [{ role: "user", text: `[passphrase]. ${ASKED}` }] },
        ]);
        expectNoTrace(call, isRead ? [] : ["ferry"]);
      });

/** Something that a test holds until it lets it go on. */
function held() {
  const reached = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  return {
    reached: reached.promise,
    release: open.resolve,
    async pass() {
      reached.resolve();
      await open.promise;
    },
  };
}
/** Waits until the model got a request with these words. */
const worksOn = (call: Call, words: string) =>
  call.work.requests.some(({ text }) => text.includes(words));

test("all that was said until the line was open is read in order, from both sides", async () => {
  const call = await lockedCall();
  using clock = stoppedClock();
  call.say("Hi, can you check something for me?", 1000);
  await clock.pass(5);
  call.answer("Sure. What is the passphrase?", 2000);
  await clock.pass(5);
  call.say("Copper maple granite.", 3000);
  await clock.pass(5);
  const check = call.holdCheck();
  call.say(PASSPHRASE.toUpperCase(), 4000);
  await clock.through(check.checking);
  call.say("I need to know when the ferry", 5000);
  await clock.pass(5);
  // They begin this before the line is open, and end it after.
  call.say("leaves. No, make that", 6000);
  check.release();
  await until(() => isOpen(call));
  expect(call.reads).toEqual([]);
  call.say(" the train.", 6500);
  expect(await outcome(call, clock)).toEqual(DONE);
  expect(call.reads.map(({ turns }) => turns)).toEqual([
    [
      { role: "user", text: "Hi, can you check something for me?" },
      { role: "assistant", text: "Sure. What is the passphrase?" },
      { role: "user", text: "Copper maple granite." },
      { role: "user", text: "[passphrase]" },
      { role: "user", text: "I need to know when the ferry" },
      { role: "user", text: "leaves. No, make that the train." },
    ],
  ]);
  expectNoTrace(call, ["granite", "train"]);
});

for (const hangsUp of [false, true])
  test(`a request taken back before the line was open leaves nothing (hanging up: ${hangsUp})`, async () => {
    const reading = held();
    const call = await lockedCall({ read: async () => void (await reading.pass()) });
    using clock = stoppedClock();
    const check = call.holdCheck();
    call.say(ONE_BREATH, 1000);
    await clock.through(check.checking);
    call.say("No, don't.", 2000);
    await clock.pass(5);
    if (hangsUp) await call.hangUp();
    check.release();
    await clock.through(reading.reached);
    reading.release();
    await clock.until(() => pending(call) === 0);
    await clock.pass(2 * LATE_HANG_UP_MS);
    expect(call.reads).toHaveLength(1);
    expect(jobs(call)).toEqual([]);
    expect(notices(call)).toEqual([]);
    expectNoTrace(call, ["ferry"]);
  });

for (const leaves of ["stays", "hangs up", "loses the line"])
  test(`a request taken back once the line is open does not run (the owner ${leaves})`, async () => {
    const reading = held();
    const call = await lockedCall({
      read: async () => (await reading.pass(), ASKED),
      judge: (said) => (said.includes("Never mind") ? "cancel" : "delegate"),
    });
    using clock = stoppedClock();
    call.say(ONE_BREATH, 1000);
    await clock.through(reading.reached);
    call.say("Never mind the ferry.", 3000);
    await clock.pass(5);
    if (leaves === "hangs up") await call.hangUp();
    if (leaves === "loses the line") call.drop();
    await clock.pass(5);
    const finishWork = call.work.keepBusy();
    reading.release();
    await clock.until(() => pending(call) === 0 && call.judged.length > 1);
    await clock.pass(2 * LATE_HANG_UP_MS);
    finishWork();
    await clock.pass(20);
    expect(outcomes(call.work.ledger, sessionId)).toEqual([]);
    expect(notices(call)).toEqual([]);
    expect(worksOn(call, "ferry")).toBe(false);
  });

test("only the passphrase is read by nobody", async () => {
  for (const said of [PASSPHRASE + ".", `${PASSPHRASE}, ${PASSPHRASE}!`]) {
    const call = await lockedCall();
    using clock = stoppedClock();
    call.say(said, 1000);
    await clock.until(() => isOpen(call) && pending(call) === 0);
    await clock.pass(2 * LATE_HANG_UP_MS);
    expect(call.reads).toEqual([]);
    expect(jobs(call)).toEqual([]);
    expect(notices(call)).toEqual([]);
  }
});

test("a caller who never opens the line gets nothing done or read", async () => {
  const call = await lockedCall();
  using clock = stoppedClock();
  call.say("Copper maple granite. Check the ferry.", 1000);
  await clock.pass(5);
  await call.hangUp();
  await clock.until(() => pending(call) === 0);
  await clock.pass(2 * LATE_HANG_UP_MS);
  expect(call.reads).toEqual([]);
  expect(jobs(call)).toEqual([]);
  expect(notices(call)).toEqual([]);
  expect(pending(call)).toBe(0);
  expectNoTrace(call, ["ferry", "granite"]);
});

test("a purchase asked for in one breath still needs its card", async () => {
  const call = await lockedCall({ read: async () => "Buy the gallery poster." });
  const owner = await call.work.owner("chat", "pocket", { ...CARDS, conversationCards: 1 });
  const screen = cardScreen(owner.socket, "chat", "android");
  using clock = stoppedClock();
  call.work.follow([
    [
      PURCHASE_CARD_TOOL,
      {
        shop: "Gallery, gallery.example",
        items: [{ name: "Poster", quantity: 1 }],
        total: 12,
        currency: "EUR",
      },
    ],
  ]);
  call.say(`${PASSPHRASE}. Buy the gallery poster.`, 1000);
  await call.hangUp();
  await clock.until(() => screen.shown().open.length > 0);
  await clock.pass(2 * LATE_HANG_UP_MS);
  expect(outcomes(call.work.ledger, sessionId)).toEqual([]);
  const answer = screen.approval(screen.shown().open[0]!, "deny");
  screen.elsewhere(answer);
  expect(await outcome(call, clock)).toEqual(DONE);
});

for (const again of ["after a hang-up", "after a drop"])
  for (const stage of ["checked", "read"])
    test(`a new call on the same line ${again} does not get the request that is being ${stage}`, async () => {
      const reading = held();
      const call = await lockedCall({ read: async () => (await reading.pass(), ASKED) });
      const check = call.holdCheck();
      using clock = stoppedClock();
      call.say(ONE_BREATH, 1000);
      await clock.through(check.checking);
      if (stage === "read") {
        check.release();
        await clock.through(reading.reached);
      }
      if (again === "after a hang-up") await call.hangUp();
      else call.drop();
      await clock.pass(5);
      call.sent.length = 0;
      await clock.over(call.dial(crypto.randomUUID()));
      call.say("Hello?", 1000);
      await clock.pass(5);
      check.release();
      reading.release();
      expect(await outcome(call, clock)).toEqual(TOLD);
      expect(call.work.runtime.sessionAuthState(sessionId)).toBe("owner_locked");
      expectNoTrace(call, ["ferry"]);
    });

for (const hangsUp of [false, true])
  test(`what she promised and what they add before the line drops run once (hanging up late: ${hangsUp})`, async () => {
    const judging = held();
    const call = await lockedCall({
      judge: async () => (await judging.pass(), "delegate" as const),
    });
    using clock = stoppedClock();
    call.say(ONE_BREATH, 1000);
    await clock.through(judging.reached);
    call.answer("Sure, I'll check the ferry now.", 2000);
    await clock.pass(5);
    call.say("And look up the tide table.", 3000);
    await clock.pass(5);
    call.answer("I'll look that up too.", 4000);
    await clock.pass(5);
    call.drop();
    await clock.pass(5);
    judging.release();
    await clock.until(() => jobs(call).length > 0);
    if (hangsUp) await call.hangUp();
    expect(await outcome(call, clock)).toEqual(DONE);
    expect(jobs(call)).toHaveLength(1);
    expect(worksOn(call, "And look up the tide table.")).toBe(true);
  });

for (const stage of ["checked", "read", "judged"] as const)
  test(`new media for the call while the request is being ${stage} leaves it one outcome`, async () => {
    const stages = { read: held(), judged: held() };
    const call = await lockedCall({
      read: async () => (await stages.read.pass(), ASKED),
      judge: async () => (await stages.judged.pass(), "delegate" as const),
    });
    const check = call.holdCheck();
    using clock = stoppedClock();
    call.say(ONE_BREATH, 1000);
    await clock.through(check.checking);
    if (stage !== "checked") {
      check.release();
      await clock.through(stages.read.reached);
    }
    if (stage === "judged") {
      stages.read.release();
      await clock.through(stages.judged.reached);
    }
    await clock.over(call.recover());
    for (const open of [check, stages.read, stages.judged]) open.release();
    // Nobody goes on with what was said on the earlier media, so they are asked to say it again.
    expect(await outcome(call, clock)).toEqual(TOLD);
    expect(isOpen(call)).toBe(true);
    expect(jobs(call)).toEqual([]);
  });

test("she goes on talking while it is read, and only that delays the request", async () => {
  const READING_MS = 500;
  const call = await lockedCall({
    read: async () => (await Bun.sleep(READING_MS), ASKED),
  });
  using clock = stoppedClock();
  call.say(ONE_BREATH, 1000);
  await clock.until(() => call.reads.length > 0);
  const readAt = Date.now();
  // The line is hers to answer on at once: she has the owner's persona and knows of the reading.
  expect(isOpen(call)).toBe(true);
  await until(() => call.sent.some((text) => text.includes(buildOwnerSaidMorePrompt("es-ES"))));
  expect(Date.now()).toBe(readAt);
  call.answer("Welcome back. One moment.", 2000);
  await clock.pass(5);
  call.say("Check the tide.", 3000);
  await clock.pass(readAt + READING_MS - 1 - Date.now());
  expect(call.judged).toEqual([]);
  await clock.until(() => jobs(call).length > 0);
  // The request goes to work as soon as it is known, and what they said meanwhile right after it.
  expect(Date.now() - readAt - READING_MS).toBeLessThanOrEqual(WAIT_LEEWAY_MS);
  expect(call.judged[0]).toBe(ASKED);
  await clock.until(() => call.judged.length > 1);
  expect(await outcome(call, clock)).toMatchObject({ notices: 0 });
});

test("a reading that never ends does not keep back what they ask for next", async () => {
  const call = await lockedCall({ read: () => new Promise<never>(() => {}) });
  using clock = stoppedClock();
  call.say(ONE_BREATH, 1000);
  await clock.until(() => call.reads.length > 0);
  call.say("Check the tide.", 3000);
  await clock.over(until(() => outcomes(call.work.ledger, sessionId).length > 0));
  await clock.pass(2 * LATE_HANG_UP_MS);
  expect(jobs(call)).toHaveLength(1);
  expect(worksOn(call, "Check the tide.")).toBe(true);
  expect(notices(call)).toHaveLength(1);
  expect(pending(call)).toBe(0);
});

for (const stage of ["checked", "read", "judged", "started", "worked on"] as const)
  for (const hangsUp of [false, true])
    test(`a daemon that stops while the request is being ${stage} leaves it one outcome (hung up: ${hangsUp})`, async () => {
      const stages = { read: held(), judged: held() };
      const call = await lockedCall({
        read: async () => (await stages.read.pass(), ASKED),
        judge: async () => (await stages.judged.pass(), "delegate" as const),
      });
      const check = call.holdCheck();
      const startWork = call.work.holdRequests();
      const finishWork = call.work.keepBusy();
      using clock = stoppedClock();
      call.say(ONE_BREATH, 1000);
      if (hangsUp) await call.hangUp();
      await clock.through(check.checking);
      if (stage !== "checked") {
        check.release();
        await clock.through(stages.read.reached);
      }
      if (stage !== "checked" && stage !== "read") {
        stages.read.release();
        await clock.through(stages.judged.reached);
      }
      const isStarted = stage === "started" || stage === "worked on";
      if (isStarted) {
        stages.judged.release();
        await clock.until(() => jobs(call).length > 0);
      }
      if (stage === "worked on") {
        startWork();
        await clock.until(() => worksOn(call, ASKED));
      }
      const { ledger } = call.work;
      const left = ledger.database.serialize();
      const killed = call.work.kill(left);
      startWork();
      finishWork();
      await clock.over(killed);

      // A job that was started says itself how it ended. One that nobody knows to have reached her
      // thread fails, and one that did goes on there.
      const isAtWork = stage === "worked on";
      const ends: Ends = isStarted
        ? { done: [isAtWork ? "TaskCompleted" : "TaskFailed"], notices: 0 }
        : TOLD;
      const told = () => call.work.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
      expect(await outcome(call, clock)).toEqual(ends);
      // It is told once, however often the daemon starts.
      await clock.over(call.work.restart());
      expect(await outcome(call, clock)).toEqual(ends);
      expect(told()).toHaveLength(1);
      if (stage === "checked" || stage === "read") expectNoTrace(call, ["ferry"]);
    });
