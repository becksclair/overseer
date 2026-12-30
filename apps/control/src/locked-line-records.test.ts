import { expect, test } from "bun:test";
import {
  type LiveGatewayOptions,
  OpenAiLiveGateway,
  openAiPrompts,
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
import { choosePersona, openCall, putPhoneLineSettings } from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { CARDS, startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const PASSPHRASE = "copper maple lantern";
const sessionId = "locked-line";
const line = {
  desktopAttemptId: "9d1f7c52-5a51-4f0e-9a63-6a2f0c1f7e11",
  sessionChannel: "phone_call" as const,
  callerNumber: "+12025550129",
  callDirection: "inbound" as const,
};

/** A call on the owner's locked line, on the real daemon and voice gateway. Each judge is recorded. */
async function lockedCall() {
  let work!: Awaited<ReturnType<typeof startTypedWork>>;
  let receive!: (data: string) => void;
  const sent: string[] = [];
  const diagnostics: unknown[] = [];
  const errors: unknown[] = [];
  const hungUp: string[] = [];
  /** By judge, what each was given to read. */
  const read: Record<string, unknown[]> = {};
  /** Every judge of the gateway, with an answer that makes it go on to the next one. */
  const judges = {
    classify: async ({ activeTask }: { activeTask?: string }) =>
      activeTask === undefined ? "delegate" : "steer",
    judgeScreen: async () => "no",
    judgeOpenTurn: async () => true,
    judgePromise: async () => true,
    judgeWish: async () => false,
    judgeRegister: async () => ({ register: "task", confidence: 0.99 }),
    judgeHeard: async () => Promise.reject(new Error("The judge is down")),
    judgeHangup: async () => false,
    judgeBackground: async () => true,
    judgeLastWords: async () => true,
    codeEar: async () => undefined,
  } as unknown as Required<
    Pick<
      LiveGatewayOptions,
      | "classify"
      | "judgeScreen"
      | "judgeOpenTurn"
      | "judgePromise"
      | "judgeWish"
      | "judgeRegister"
      | "judgeHeard"
      | "judgeHangup"
      | "judgeBackground"
      | "judgeLastWords"
      | "codeEar"
    >
  >;
  const recorded = Object.fromEntries(
    Object.entries(judges).map(([name, judge]) => [
      name,
      (...given: never[]) => {
        (read[name] ??= []).push(structuredClone(JSON.parse(JSON.stringify(given))));
        return (judge as (...given: never[]) => unknown)(...given);
      },
    ]),
  );
  const gateway = new OpenAiLiveGateway({
    apiKey: "fixture",
    timing: {
      userTurnGapMs: 5,
      delegatedTurnGapMs: 5,
      assistantTurnGapMs: 5,
      missedDelegationMs: 5,
      orphanDelegationMs: 5,
      lateHangUpMs: 40,
      callEndPlayoutBufferMs: 1,
      callEndMaxWaitMs: 20,
      phoneReplyWindowMs: 1,
    },
    fetch: async () =>
      Response.json({ session: { id: "rtc_locked" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => ({
      on(event, callback) {
        if (event === "open") queueMicrotask(callback);
        if (event === "message") receive = callback;
      },
      send: (data) => void sent.push(String(data)),
      close() {},
    }),
    ...recorded,
    activeTask: (id) => work.runtime.activeTaskInstruction(id),
    openWork: (id) => work.runtime.openWork(id),
    isPhoneAuthLocked: (id) => work?.runtime.sessionAuthState(id) === "owner_locked",
    isPhoneAuthLockedOut: (id) => work?.runtime.phoneTrustGate(id)?.snapshot().lockedOut === true,
    isExternalPhoneSession: (id) => work?.runtime.sessionTrustTier(id) === "external_phone",
    onTurn: (turn) => work.runtime.recordVoiceTurn(turn),
    onFunctionCall: (call) => work.runtime.handleOpenAiFunctionCall(call),
    onMemoryRecall: (input) => void (read.memory ??= []).push(input),
    onDiagnostic: (event) => diagnostics.push(event),
    onError: (error) => errors.push(error),
  });
  work = await startTypedWork(
    {
      openAiRealtime: gateway,
      onError: (error) => errors.push(error),
      phoneCallControl: {
        endCall: async ({ reason }) => void hungUp.push(reason),
        sendDtmf: async () => {},
      },
      jobAlertTiming: { startDelayMs: 0, seenWaitMs: 0 },
    },
    { isOn: true },
  );
  choosePersona(work.ledger, "marta");
  enrollPhone(work.ledger, "pocket");
  await putPhoneLineSettings(work.runtime, {
    ownerPhoneNumbers: [line.callerNumber],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: true,
    ownerPassphrase: PASSPHRASE,
  });
  const phone = await connect(work.runtime.port!, sessionId, {
    type: "start",
    owner: "desktop",
    ...CARDS,
    ...line,
  });
  onCleanup(() => phone.close());
  await openCall(work.runtime, sessionId, phone.epoch, line);

  const emit = (event: Record<string, unknown>) =>
    receive(JSON.stringify({ event_id: crypto.randomUUID(), ...event }));
  const transcript = (side: "input" | "output") => (delta: string, start_ms: number) =>
    emit({ type: `session.${side}_transcript.delta`, delta, start_ms, end_ms: start_ms + 400 });
  const kept = () =>
    work.ledger.database
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .flatMap(({ name }) => work.ledger.database.query(`SELECT * FROM "${name}"`).all());
  return {
    work,
    gateway,
    read,
    sent,
    diagnostics,
    hungUp,
    /** The caller says something. */
    say: transcript("input"),
    /** The voice model says something. */
    answer: transcript("output"),
    /** The voice model hands their words over by itself. */
    handOver: (id: string) =>
      emit({ type: "session.delegation.created", delegation: { id }, delegation_id: id }),
    hangUp: async () =>
      expect(
        (
          await openAiCall(work.runtime, "DELETE", {
            sessionId,
            connectionEpoch: phone.epoch,
            desktopAttemptId: line.desktopAttemptId,
          })
        ).ok,
      ).toBe(true),
    drop: () => emit({ type: "session.closed", session: { id: "rtc_locked" } }),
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
    isOpen: () => work.runtime.sessionAuthState(sessionId) === "owner_unlocked",
    /** Where any of these words is kept, sent, reported or read by a judge. */
    tracesOf: (...words: string[]) =>
      Object.entries({
        ledger: kept(),
        sent,
        diagnostics,
        errors: errors.map(String),
        operator: work.requests,
        ...read,
      })
        .filter(([, part]) => {
          const text = JSON.stringify(part).toLowerCase();
          return words.some((word) => text.includes(word));
        })
        .map(([where]) => where),
  };
}

for (const leaves of ["hangUp", "drop"] as const)
  test(`nothing said on a locked line is in any record after the call (${leaves})`, async () => {
    const call = await lockedCall();
    using clock = stoppedClock();
    call.say("Hello, granite.", 1000);
    await clock.pass(20);
    call.answer("Hi. Is that juniper?", 2000);
    await clock.pass(20);
    call.say("Copper maple granite.", 3000);
    call.handOver("tried");
    await clock.pass(20);
    call.answer("Not juniper.", 4000);
    // They speak over her, and it ends with both of them in the middle of a word.
    call.say("Copper maple lan", 4200);
    call.handOver("cut");
    await call[leaves]();
    await clock.pass(100);
    expect(call.tracesOf("maple", "granite", "juniper")).toEqual([]);
    expect(Object.keys(call.read)).toEqual([]);
  });

test("a line that is locked for good can be hung up, without a word of it on record", async () => {
  const call = await lockedCall();
  using clock = stoppedClock();
  const gate = call.work.runtime.phoneTrustGate(sessionId)!;
  while (!gate.snapshot().lockedOut) {
    const { attemptsUsed } = gate.snapshot();
    call.say("Copper maple granite.", 1000 + attemptsUsed * 1000);
    await clock.until(() => gate.snapshot().attemptsUsed > attemptsUsed, "the check");
  }
  call.answer("Goodbye, juniper.", 9000);
  call.say("But maple", 9100);
  call.handOver("goodbye");
  await clock.until(() => call.hungUp.length > 0, "the call to be hung up");
  await clock.pass(100);
  expect(call.hungUp).toHaveLength(1);
  expect(call.tracesOf("maple", "granite", "juniper")).toEqual([]);
  expect(Object.keys(call.read)).toEqual([]);
});

for (const { goesOn, isTold } of [
  { goesOn: " granite.", isTold: true },
  // Only the passphrase again.
  { goesOn: " lantern.", isTold: false },
])
  test(`words that began on the locked line stay out of every record once it is open (${goesOn})`, async () => {
    const call = await lockedCall();
    using clock = stoppedClock();
    const check = call.holdCheck();
    call.say(`${PASSPHRASE}.`, 1000);
    await clock.through(check.checking);
    // Both are speaking as the line opens, and go on after it.
    call.say("Copper maple", 3000);
    call.answer("Was that juniper", 3100);
    check.release();
    await until(() => call.isOpen());
    call.say(goesOn, 3500);
    call.answer(" You are in.", 3600);
    call.handOver("straddles");
    await clock.pass(100);
    // From here on she works as on any call: every judge that wants to can read along.
    call.say("Find out when the ferry leaves.", 5000);
    call.handOver("ferry");
    await clock.over(until(() => outcomes(call.work.ledger, sessionId).length > 0, "the work"));
    call.answer("It leaves at nine.", 7000);
    await clock.pass(3_000);
    call.say("Thanks. And tell me about the tide.", 12_000);
    await clock.pass(100);
    await call.hangUp();
    await clock.pass(200);

    // Nobody acts on what they began to say too early, so they hear of it on the call and after it.
    const { noRequestCameThrough } = openAiPrompts("es-ES");
    expect(call.sent.filter((frame) => frame.includes(noRequestCameThrough))).toHaveLength(1);
    const notices = call.work.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
    expect(notices.some(({ summary }) => summary.includes("dilo otra vez"))).toBe(isTold);
    expect(Object.keys(call.read)).toContain("classify");
    expect(call.tracesOf("ferry")).toContain("ledger");
    expect(call.tracesOf("you are in")).toEqual(
      expect.arrayContaining(["ledger", "diagnostics", "classify"]),
    );
    expect(call.tracesOf("maple", "granite", "juniper")).toEqual([]);
  });

test("words that ended while the passphrase was still being checked are asked for again", async () => {
  const call = await lockedCall();
  using clock = stoppedClock();
  const check = call.holdCheck();
  call.say(`${PASSPHRASE}.`, 1000);
  await clock.through(check.checking);
  call.say("Water the juniper.", 3000);
  // The line is still locked as they finish.
  await clock.pass(100);
  expect(call.isOpen()).toBe(false);
  check.release();
  const turns = () =>
    call.work.ledger.replay(sessionId, 0).events.filter(({ type }) => type === "UserTurnFinal");
  await clock.until(() => turns().length === 2, "both turns");
  expect(call.isOpen()).toBe(true);
  const notices = call.work.ledger.phoneErrands.listInboxItems({ kind: "job_result" });
  expect(notices.map(({ summary }) => summary)).toEqual([expect.stringContaining("dilo otra vez")]);
  expect(call.tracesOf("maple", "juniper")).toEqual([]);
});
