import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { FakeSocket } from "./gateway-fixture.ts";
import {
  type FunctionCall,
  type HangupJudge,
  type LiveDiagnostic,
  OpenAiLiveGateway,
  type PhoneMenuJudge,
  phoneHandoffDialogue,
} from "./index.ts";
import { NO_MORE_WORDS_MS } from "./phone-keypad.ts";
import { openAiPrompts } from "./prompts/index.ts";
import {
  JUST_READ,
  ON_THE_LINE_NOW,
  RESULT_FOR_HER,
  RESULT_IS_IN,
  RESULT_WITH_A_PERSON,
  STEP_DONE,
} from "./prompts/phone-line.ts";

ownClock();

type Heard = Parameters<PhoneMenuJudge>[0];
type Verdict = NonNullable<Awaited<ReturnType<PhoneMenuJudge>>>;

const verdict = (
  press?: Verdict["press"],
  line: Verdict["line"] = "machine",
  next?: string,
): Verdict => ({
  press,
  holds: press,
  isRefused: next === "refused",
  next,
  key: press ?? "none",
  confidence: 0.9,
  line,
  lineConfidence: 0.9,
});

/** A call to a menu. `judge` reads it, and the phone takes keys as the runtime does. */
async function ring(
  judge: PhoneMenuJudge,
  {
    errand = "Ask for the opening hours.",
    isExternal = true,
    failsToPress = false,
    /** Until the phone has said that it pressed a key. */
    taken = Promise.resolve(),
    /** The work that runs already, which a handover is then added to. */
    activeTask = undefined as string | undefined,
    /** The runtime takes no new work. */
    failsToBegin = false,
    /** Whether somebody at the other end still waits for something, as the line is to close. */
    judgeHangup = undefined as HangupJudge | undefined,
    /** Live says when its clock began. */
    isTimed = true,
    /** What a turn is judged to want. */
    intent = "none" as "none" | "delegate",
  } = {},
) {
  const line = { voiceSessionId: "line", providerSessionId: "leg" };
  /** The keys that the tool was asked for, whether they went out or not. */
  const wanted: string[] = [];
  const sent: string[] = [];
  const handedOver: string[] = [];
  const handedOverIds: string[] = [];
  const asked: Heard[] = [];
  const answered: Heard[] = [];
  const errors: unknown[] = [];
  const notTaken: number[] = [];
  const log: LiveDiagnostic[] = [];
  const socket = new FakeSocket();

  /** Returns what whoever asked is told if the keys did not go out. */
  const press = (
    keys: string,
    toolCallId = "work",
    isNumber = false,
    isTone = false,
    isLabelled = !isNumber,
  ) => {
    const wants = {
      toolCallId,
      digits: keys,
      isNumber,
      isTone,
      ...(isLabelled && { menuKeys: keys }),
    };
    const pressed = gateway.pressingKeys(line, wants);
    if (pressed) return pressed;
    sent.push(isTone ? `${keys} as a tone` : keys);
  };

  /** What was held back is still owed, and is given as the runtime does it. */
  const owed: { providerCallId: string; output: unknown }[] = [];
  const give = async (result: (typeof owed)[number]) => {
    const kept = await gateway.sendFunctionOutput({ ...line, ...result });
    if (kept === "held_back") owed.push(result);
    return kept;
  };

  const gateway: OpenAiLiveGateway = new OpenAiLiveGateway({
    apiKey: "test-key",
    isExternalPhoneSession: () => isExternal,
    classify: async () => intent,
    onKeysNotTaken: ({ tries }) => notTaken.push(tries),
    activeTask: () => activeTask,
    ...(judgeHangup && { judgeHangup }),
    judgePhoneMenu: (heard) => {
      asked.push(heard);
      const answer = judge(heard);
      // Counts once the reader has dealt with the answer too.
      void answer.catch(() => {}).then(() => setImmediate(() => answered.push(heard)));
      return answer;
    },
    onFunctionCall: async (call: FunctionCall) => {
      if (call.name === "send_dtmf") {
        wanted.push(call.digits!);
        press(call.digits!, call.providerCallId, false, call.sendAs === "audio_tone");
        await taken;
        if (!failsToPress) return;
        gateway.keysFailed(line, {
          toolCallId: call.providerCallId,
          digits: call.digits!,
          menuKeys: call.digits!,
        });
        throw new Error("The phone did not answer.");
      }
      if (failsToBegin) throw new Error("It could not begin.");
      handedOver.push(phoneHandoffDialogue(call.instruction!)!);
      handedOverIds.push(call.providerCallId);
    },
    onDiagnostic: (event) => log.push(event),
    onOwnerBack: async () => {
      for (const result of owed.splice(0)) {
        await gateway.waitUntilConnected(line);
        await give(result);
      }
    },
    onError: (error) => errors.push(error),
    fetch: async () =>
      Response.json({ session: { id: "leg" }, transport: { sdp: "v=0\r\nanswer" } }),
    socketFactory: async () => {
      setTimeout(() => socket.onopen?.(), 0);
      return socket;
    },
  });
  const connect = async () => {
    await gateway.createCall({
      voiceSessionId: "line",
      sdp: "v=0\r\n",
      sessionChannel: "phone_call",
      callDirection: "outbound",
      ...(errand && { errand: () => errand }),
      persona: { effectiveLiveInstructions: "Be concise.", voice: "marin", language: "it-IT" },
    });
    await gateway.waitUntilConnected(line);
    if (isTimed) socket.emit({ type: "session.started", event_id: `started-${++events}` });
    began = Date.now();
  };
  let events = 0;
  /** When the clock of the call began. */
  let began = 0;
  await connect();

  const say = (delta: string, who: "input" | "output" = "input", agoMs = 0, lastsMs = 200) => {
    const at = Date.now() - began - agoMs;
    socket.emit({
      type: `session.${who}_transcript.delta`,
      event_id: `event-${++events}`,
      start_ms: at,
      end_ms: at + lastsMs,
      delta,
    });
  };
  const turns = () => log.filter(({ type }) => type === "turn");
  return {
    gateway,
    wanted,
    sent,
    handedOver,
    handedOverIds,
    asked,
    answered,
    errors,
    notTaken,
    /** The voice of the call begins once more. */
    connect,
    hangUp: () => gateway.closeCall("line"),
    /** The connection to the voice is lost, and comes back. The line stays. */
    drops: () => socket.close(),
    isBack: () => {
      socket.readyState = 1;
      return gateway.waitUntilConnected(line);
    },
    /** The phone could not close the line. */
    staysOpen: () => gateway.hangUpFailed(line),
    /** Voice of the other end, with no words of it yet. */
    begins: () =>
      socket.emit({
        type: "session.input_audio.speech_started",
        event_id: `event-${++events}`,
        audio_start_ms: Date.now() - began,
      }),
    /** As before the line closes. Returns how long that took. */
    finishSpeech: async (evenIfWaiting = false) => {
      const from = Date.now();
      await gateway.finishPhoneSpeech({ ...line, evenIfWaiting });
      return Date.now() - from;
    },
    log,
    press,
    /** The phone could not press them after all. */
    fails: (keys: string) =>
      gateway.keysFailed(line, { toolCallId: "work", digits: keys, menuKeys: keys }),
    /** As the tool does it, which waits for a key that is just being pressed. */
    pressInTurn: async (keys: string, isNumber = false, isTone = false) =>
      (await gateway.keysSettled(line, { toolCallId: "work", digits: keys, isNumber, isTone })) ??
      press(keys, "work", isNumber, isTone),
    pause: (isPaused: boolean) => gateway.pauseMenuKeys(line, isPaused),
    say,
    /** The other end has finished its turn. */
    finishes: async () => {
      const { length } = turns();
      socket.emit({
        type: "session.input_audio.speech_stopped",
        event_id: `event-${++events}`,
        audio_end_ms: Date.now() - began,
      });
      await until(() => turns().length > length);
    },
    /** Returns its ID. It was raised that long ago. */
    handOver: (agoMs = 0) => {
      const id = `handover-${++events}`;
      socket.emit({
        type: "session.delegation.created",
        event_id: `event-${events}`,
        offset_ms: Date.now() - began - agoMs,
        delegation: { id },
      });
      return id;
    },
    /** What came of the work that a handover began. Live may not get to read any of it. */
    gives: (providerCallId: string, output: unknown) => give({ providerCallId, output }),
    /** A hand-over from now on goes into this work. */
    isAtWork: (task: string) => void (activeTask = task),
    /** What her work has just read. */
    reads: (providerCallId: string, reading: string) =>
      gateway.giveReading({ ...line, providerCallId, reading, sources: [{ kind: "calendar" }] }),
    owed,
    /** The same, and Live has read it. */
    answers: async (providerCallId: string, output: unknown) => {
      await gateway.sendFunctionOutput({ ...line, providerCallId, output });
      const { event_id: client_event_id } = socket.sent.at(-1)!;
      socket.emit({
        type: "session.commentary.appended",
        client_event_id,
        start_ms: Date.now() - began,
      });
    },
    /** Live holds the line awake for a handover until then. */
    isReleased: (id: string) =>
      socket.sent.some(
        ({ type, delegation_id }) => type === "session.commentary.append" && delegation_id === id,
      ),
    given: (kind: "commentary" | "thinking") =>
      socket.sent.flatMap(({ type, content }) =>
        type === `session.${kind}.append` ? [String(content)] : [],
      ),
    told: () => JSON.stringify(socket.sent),
    /** All that she was given, in the order it went out. */
    sentTexts: () => socket.sent.flatMap(({ content }) => (content ? [String(content)] : [])),
    /** Live takes all that she was given silently, but for what says this. */
    takesAllBut: (refused: string) => {
      for (const { type, event_id, content } of socket.sent.slice())
        if (type === "session.thinking.append")
          socket.emit(
            content === refused
              ? { type: "error", error: { client_event_id: event_id, code: "refused" } }
              : { type: "session.thinking.appended", client_event_id: event_id },
          );
    },
    /** Live refuses the last word that a result is in. */
    refusesCue: () => {
      const { event_id: client_event_id } = socket.sent.findLast(
        ({ type }) => type === "session.commentary.append",
      )!;
      socket.emit({ type: "error", error: { client_event_id, code: "refused" } });
    },
    /** How long Live waits before it asks her to acknowledge a handover, as it was told in turn. */
    ackDelays: () =>
      socket.sent.flatMap(({ type, session }) =>
        type === "session.update"
          ? [
              (session as { delegation: { acknowledgement_delay_ms: number } }).delegation
                .acknowledgement_delay_ms,
            ]
          : [],
      ),
    /** The acknowledgement of this handover is called off. */
    isCalledOff: (id: string) =>
      socket.sent.some(
        ({ type, delegation_id, content }) =>
          type === "session.thinking.append" && delegation_id === id && content === "",
      ),
    /** How much of what Live can keep in mind is used. */
    fills: (usage_ratio: number) =>
      socket.emit({
        type: "session.usage.updated",
        usage: { seconds: 60 },
        context_window: { usage_ratio },
      }),
    [Symbol.dispose]: () => gateway.closeAll(),
  };
}

const callOf = ({ before, now }: Heard) => [...before, ...now];
/** Presses 2 once a line that came since the last key ends with these words. */
const heardAll =
  (words: string): PhoneMenuJudge =>
  async ({ now }) =>
    verdict(now.some((line) => line.endsWith(words)) ? "2" : undefined);

test("the key goes out while the menu still talks", async () => {
  using call = await ring(heardAll("Per gli orari, due."));
  call.say("Per i biglietti, uno.");
  await until(() => call.asked.length === 1);
  expect(call.sent).toEqual([]);

  call.say(" Per gli orari, due.");
  await until(() => call.sent.length > 0);
  expect(call.sent).toEqual(["2"]);
  expect(call.asked.at(-1)).toMatchObject({
    errand: "Ask for the opening hours.",
    language: "it-IT",
    before: [],
    now: ["other end: Per i biglietti, uno. Per gli orari, due."],
  });

  // She learns it without having to say anything, and the log can be checked.
  await until(() => /\btasto 2\b/u.test(call.told()));
  expect(call.log).toContainEqual(
    expect.objectContaining({ type: "phone_menu", press: "2", line: "machine" }),
  );
  call.say(" Per il gruppo, tre.");
  await until(() => call.asked.length > 2);
  expect(call.asked.at(-1)).toMatchObject({
    before: [
      "other end: Per i biglietti, uno. Per gli orari, due.",
      "note: The assistant pressed 2.",
    ],
    now: ["other end: Per il gruppo, tre."],
  });
  expect(call.sent).toEqual(["2"]);
});

test("a menu that she talks over is still read as one", async () => {
  using call = await ring(heardAll("Per gli orari, due."));
  for (const [menu, hers] of [
    ["Per i ", "Buon"],
    ["biglietti, uno. ", "giorno!"],
    ["Per gli orari, due.", " Chiamo"],
  ] as const) {
    call.say(menu);
    call.say(hers, "output");
  }
  await until(() => call.sent.length > 0);
  // It is still speaking, so it comes last. Else it would seem to be over.
  expect(callOf(call.asked.at(-1)!)).toEqual([
    "assistant: Buongiorno! Chiamo",
    "other end: Per i biglietti, uno. Per gli orari, due.",
  ]);
});

test("a handover after that says which key went out, and what the work presses then goes out", async () => {
  using call = await ring(heardAll("Per gli orari, due."));
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]!.split("\n")).toEqual([
    "Caller: Per gli orari, due.",
    'Keypad: The assistant pressed 2. It was right after: "Per gli orari, due."',
  ]);
  expect(call.press("3")).toBeUndefined();
  expect(call.sent).toEqual(["2", "3"]);
});

test("work that has the menu already does not press for it a second time", async () => {
  const answer = Promise.withResolvers<Verdict>();
  using call = await ring(() => answer.promise);
  call.say("Per gli orari, due.");
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]).toBe("Caller: Per gli orari, due.");

  answer.resolve(verdict("2"));
  await until(() => call.sent.length > 0);
  expect(call.press("2")).toEqual([
    'The assistant pressed 2. It was right after: "Per gli orari, due."',
  ]);
  expect(call.sent).toEqual(["2"]);

  // It knows by now, and may still want it.
  expect(call.press("2")).toBeUndefined();
  expect(call.sent).toEqual(["2", "2"]);
});

test("a number that was asked for goes out at once", async () => {
  using call = await ring(heardAll("Per una prenotazione, due."));
  call.say("Per una prenotazione, due.");
  await until(() => call.sent.length > 0);
  call.say(" Digiti il codice.");
  expect(call.press("4711", "work", true)).toBeUndefined();
  call.say(" Un momento.");
  await until(() => call.asked.at(-1)!.now.at(-1) === "other end: Un momento.");
  expect(callOf(call.asked.at(-1)!)).toContain(
    "note: The assistant entered something on the keypad.",
  );
  expect(JSON.stringify(call.asked)).not.toContain("4711");
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]).not.toContain("4711");
});

test("an answer about a menu that has had its key meanwhile presses nothing", async () => {
  const answer = Promise.withResolvers<Verdict>();
  using call = await ring(() => answer.promise);
  call.say("Per gli orari, due.");
  expect(call.press("2")).toBeUndefined();
  answer.resolve(verdict("2"));
  await Bun.sleep(50);
  expect(call.sent).toEqual(["2"]);
});

test("a menu that did not take the key is read again, with what it said about it", async () => {
  using call = await ring(heardAll("Per gli orari, due."));
  call.say("Per gli orari, due.");
  await until(() => call.sent.length === 1);
  call.say(" Scelta non corretta.");
  await until(() => call.asked.length > 1);
  expect(call.sent).toEqual(["2"]);

  call.say(" Per gli orari, due.");
  await until(() => call.sent.length === 2);
  expect(callOf(call.asked.at(-1)!)).toEqual([
    "other end: Per gli orari, due.",
    "note: The assistant pressed 2.",
    "other end: Scelta non corretta. Per gli orari, due.",
  ]);
});

test("a key that a menu turns down goes out as a tone, and then her work decides", async () => {
  using call = await ring(async ({ before, now }) =>
    verdict(
      now.some((line) => line.endsWith("Per gli orari, due.")) ? "2" : undefined,
      "machine",
      before.length ? "refused" : undefined,
    ),
  );
  call.say("Per gli orari, due.");
  await until(() => call.sent.length === 1);
  call.say(" Scelta non corretta. Per gli orari, due.");
  await until(() => call.sent.length === 2);
  expect(call.sent).toEqual(["2", "2 as a tone"]);

  call.say(" Scelta non corretta. Per gli orari, due.");
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.sent).toHaveLength(2);
  expect(call.handedOver[0]).toContain(
    "Keypad: The assistant pressed 2. The menu turned it down, so it had no effect. It was right after",
  );
  expect(call.handedOver[0]).toContain("Keypad: The assistant pressed 2, as a tone in the call.");
  expect(call.press("4")).toBeUndefined();
  // Not taken once, then twice in a row. What the next key does is not known yet.
  expect(call.notTaken).toEqual([0, 1, 0, 2, 0]);
});

test("the tries that a menu has not taken in a row are counted, and only those", async () => {
  type Reading = "refused" | "repeat" | "another" | "nothing new" | "a person";
  type Step = Reading | { press: string; isNumber?: boolean; isTone?: boolean; fails?: boolean };
  const two = { press: "2" };
  const code = { press: "4711", isNumber: true };
  const reports = async (...steps: Step[]) => {
    let step: Reading | undefined;
    using call = await ring(async () =>
      step === "a person"
        ? verdict(undefined, "person")
        : verdict(undefined, "machine", step === "nothing new" ? "none" : step),
    );
    for (const next of steps) {
      if (typeof next === "string") {
        step = next;
        const { length } = call.answered;
        call.say(" Per gli orari, due.");
        // One who reads like a person is read again only once they have finished.
        await until(() => call.answered.length > length);
        continue;
      }
      const { press: digits, isNumber, isTone, fails } = next;
      call.press(digits, "work", isNumber, isTone);
      if (fails)
        call.gateway.keysFailed(
          { voiceSessionId: "line", providerSessionId: "leg" },
          { toolCallId: "work", digits },
        );
    }
    expect(call.notTaken[0]).toBe(0);
    return call.notTaken.slice(1);
  };

  expect(await reports(two, "refused", "refused", "nothing new")).toEqual([1]);
  // A menu that only begins again may have taken the first key just now.
  expect(await reports(two, "repeat")).toEqual([]);
  expect(await reports(two, "repeat", two, "repeat")).toEqual([2]);
  expect(await reports(two, "repeat", { ...two, isTone: true }, "refused")).toEqual([2]);
  expect(await reports(two, "repeat", "refused")).toEqual([1]);
  // Whether the menu had the first one is not known.
  expect(await reports(two, two, "refused")).toEqual([1]);

  // The call went on, to another menu or to a person.
  expect(await reports(two, "refused", "another")).toEqual([1, 0]);
  expect(await reports(two, "refused", "another", two, "refused")).toEqual([1, 0, 1]);
  expect(await reports(two, "repeat", "another", two, "repeat")).toEqual([]);
  expect(await reports(two, "refused", "a person")).toEqual([1, 0]);

  // Only the same key is another try, and a code is none of a menu's.
  expect(await reports(two, "refused", { press: "4" }, "refused")).toEqual([1, 0, 1]);
  expect(await reports(code, "refused")).toEqual([]);
  expect(await reports(code, "refused", two, "refused")).toEqual([1]);
  expect(await reports({ press: "7", isNumber: true }, "refused")).toEqual([]);

  // What the phone could not press is no try, and what was known before it holds again.
  expect(await reports({ ...two, fails: true }, "refused")).toEqual([]);
  expect(await reports(two, "refused", { ...two, fails: true })).toEqual([1, 0, 1]);
  expect(await reports(two, "refused", { ...two, fails: true }, two, "refused")).toEqual([
    1, 0, 1, 0, 2,
  ]);
});

test("a menu that turns a key down and hangs up is still read, but not for a later voice", async () => {
  for (const { isBack, reports } of [
    { isBack: false, reports: [0, 1] },
    { isBack: true, reports: [0, 0] },
  ]) {
    const answer = Promise.withResolvers<Verdict>();
    using call = await ring(({ before }) =>
      before.length ? answer.promise : Promise.resolve(verdict()),
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    call.press("2");
    call.say(" Scelta non corretta. Arrivederci.");
    await until(() => call.asked.length === 2);
    const readings = () => call.log.filter(({ type }) => type === "phone_menu").length;
    expect(readings()).toBe(1);
    await call.hangUp();
    if (isBack) await call.connect();
    answer.resolve(verdict("2", "machine", "refused"));
    await until(() => call.answered.length === 2);
    expect(call.notTaken).toEqual(reports);
    expect(call.sent).toEqual(["2"]);
    expect(readings()).toBe(1);
  }
});

/** Has 2 pressed for a menu that has turned a key down. */
const refuses: PhoneMenuJudge = async ({ before, now }) =>
  verdict(
    before.length && now.some((line) => line.endsWith("Per gli orari, due.")) ? "2" : undefined,
    "machine",
    "refused",
  );

test("a key of her work counts as a try though it was not stated to be a menu's", async () => {
  for (const { keys, isTone, sent } of [
    { keys: "2", isTone: false, sent: ["2", "2 as a tone"] },
    { keys: "w2", isTone: false, sent: ["w2", "2 as a tone"] },
    { keys: "2", isTone: true, sent: ["2 as a tone"] },
    // A code that was turned down is no try of the menu's key.
    { keys: "4711", isTone: false, sent: ["4711", "2"] },
  ]) {
    using call = await ring(refuses);
    call.say("Per gli orari, due.");
    await until(() => call.asked.length === 1);
    call.press(keys, "work", false, isTone, false);
    call.say(" Scelta non corretta. Per gli orari, due.");
    await until(() => call.sent.length === sent.length && call.asked.length > 1);
    await Bun.sleep(100);
    expect(call.sent).toEqual(sent);
    expect(JSON.stringify([call.asked, call.log])).not.toContain("4711");
  }
});

test("words that nobody can time count as said when they come, and as no machine's after a voice", async () => {
  let judged = 0;
  using call = await ring(async () => verdict(), {
    isTimed: false,
    judgeHangup: async () => ((judged += 1), false),
  });
  call.say("Per gli orari, due.");
  await until(() => call.answered.length === 1);
  call.press("2");
  call.begins();
  call.say(" Il museo apre alle dieci.");
  await until(() => call.answered.length === 2);
  expect(call.asked.at(-1)!.now.join()).toContain("Il museo apre alle dieci.");
  await call.finishSpeech();
  expect(judged).toBe(1);
});

test("the judge learns which key the reader chose, and her work that a key was turned down", async () => {
  for (const { by, keys, pressed, isTold } of [
    { by: "reader", keys: "2", pressed: "2", isTold: true },
    // Nobody has judged whether this one commits her to something, so it gets no easier second try.
    { by: "work", keys: "2", pressed: undefined, isTold: true },
    { by: "work", keys: "4711", pressed: undefined, isTold: false },
  ]) {
    using call = await ring(async ({ before }) =>
      before.length
        ? verdict(undefined, "machine", "refused")
        : verdict(by === "reader" ? "2" : undefined),
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    if (by === "work") call.press(keys, "work", false, false, keys === "2");
    await until(() => call.sent.length === 1);
    call.say(" Scelta non corretta.");
    await until(() => call.answered.length === 2);
    expect(call.sent).toEqual([keys]);
    expect(call.asked.map((heard) => heard.pressed)).toEqual([undefined, pressed]);

    call.handOver();
    await until(() => call.handedOver.length === 1);
    expect(call.handedOver[0]!.includes("The menu turned it down, so it had no effect.")).toBe(
      isTold,
    );
  }
});

test("a key that the phone could not press is not told as turned down by the menu", async () => {
  for (const isReadFirst of [true, false]) {
    using call = await ring(async ({ before }) =>
      verdict(undefined, "machine", before.length ? "refused" : undefined),
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    call.press("2");
    if (!isReadFirst) call.fails("2");
    call.say(" Non abbiamo ricevuto la scelta. Per gli orari, due.");
    await until(() => call.answered.length === 2);
    if (isReadFirst) call.fails("2");
    call.handOver();
    await until(() => call.handedOver.length === 1);
    expect(call.handedOver[0]).toContain("The phone could not press 2.");
    expect(call.handedOver[0]).not.toContain("turned it down");
  }
});

test("only a key that was turned down is told as having had no effect", async () => {
  for (const { next, isTold } of [
    { next: ["refused"], isTold: true },
    { next: ["repeat"], isTold: false },
    { next: ["rest"], isTold: false },
    { next: ["another"], isTold: false },
    // More words can show that it was another menu after all.
    { next: ["refused", "another"], isTold: false },
    { next: ["refused", "rest"], isTold: false },
    { next: ["refused", "repeat"], isTold: true },
  ]) {
    let read = 0;
    using call = await ring(async ({ before }) =>
      verdict(undefined, "machine", before.length ? next[read++] : undefined),
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    call.press("2");
    for (const [index] of next.entries()) {
      await Bun.sleep(1_000);
      call.say(` Ecco le opzioni ${index}.`);
      await until(() => call.answered.length === index + 2);
    }

    call.handOver();
    await until(() => call.handedOver.length === 1);
    expect(call.handedOver[0]!.includes("The menu turned it down, so it had no effect.")).toBe(
      isTold,
    );
  }
});

test("a key waits for the word that can make its option another one", async () => {
  using call = await ring(async ({ now }) => {
    if (now.at(-1)!.endsWith("informazioni")) return verdict("1");
    // It takes longer than what is left of the wait.
    await Bun.sleep(300);
    return verdict(now.at(-1)!.endsWith("tre.") ? "3" : undefined);
  });
  call.say("Prema uno per informazioni");
  await until(() => call.asked.length === 1);
  await Bun.sleep(NO_MORE_WORDS_MS - 100);
  call.say(" generali.");
  await Bun.sleep(3_000);
  expect(call.sent).toEqual([]);

  // Nothing more comes after this one, or the next reading only holds to it.
  call.say(" Per i prezzi, prema tre.");
  await until(() => call.sent.length > 0);
  expect(call.sent).toEqual(["3"]);

  using sure = await ring(async ({ now }) =>
    now.at(-1)!.endsWith("tre.") ? verdict("3") : { ...verdict(), holds: "3" },
  );
  sure.say("Per i prezzi, prema tre.");
  await until(() => sure.asked.length === 1);
  expect(sure.sent).toEqual([]);
  const from = Date.now();
  sure.say(" Per");
  await until(() => sure.sent.length > 0);
  expect(sure.sent).toEqual(["3"]);
  expect(Date.now() - from).toBeLessThan(NO_MORE_WORDS_MS / 2);
});

test("a key that was only likely does not outlast one that went out meanwhile", async () => {
  using call = await ring(async ({ before }) =>
    before.length ? { ...verdict(), holds: "2" } : verdict("2"),
  );
  call.say("Per gli orari, due.");
  await until(() => call.asked.length === 1);
  call.press("2");
  call.say(" Per i gruppi, uno.");
  await Bun.sleep(3_000);
  expect(call.asked.length).toBeGreaterThan(1);
  expect(call.sent).toEqual(["2"]);
});

test("a key that was only likely does not outlast its menu, or a reading that says nothing", async () => {
  // As if the whole call still counted for the judge.
  const holds: Verdict = { ...verdict(), holds: "2" };
  using next = await ring(async ({ now }) => {
    if (now.length > 1) return holds;
    // The turn ends while the key still waits for more words.
    await Bun.sleep(1_000);
    return verdict("2");
  });
  next.say("Per gli orari, due.");
  await next.finishes();
  expect(next.wanted).toEqual([]);
  next.say("Oggi siamo chiusi.");
  await Bun.sleep(3_000);
  expect(next.asked.length).toBeGreaterThan(1);
  expect(next.wanted).toEqual([]);

  for (const second of [async () => undefined, () => Promise.reject(new Error("No answer."))]) {
    const first = Promise.withResolvers<Verdict>();
    const readings: Array<() => Promise<Verdict | undefined>> = [() => first.promise, second];
    using call = await ring(() => (readings.shift() ?? (async () => holds))());
    call.say("Per gli orari,");
    // This is said while the first reading runs, so the second follows it at once.
    call.say(" due.");
    first.resolve(verdict("2"));
    await until(() => call.asked.length === 2);
    await Bun.sleep(NO_MORE_WORDS_MS / 2);
    call.say(" Oggi");
    await Bun.sleep(3_000);
    expect(call.asked.length).toBe(3);
    expect(call.wanted).toEqual([]);
  }
});

test("another key than the one that a menu turned down is left to her work", async () => {
  using call = await ring(async ({ before }) =>
    verdict(before.length ? "3" : undefined, "machine", "refused"),
  );
  call.say("Per gli orari, due. Per i prezzi, tre.");
  await until(() => call.asked.length === 1);
  call.press("2");
  call.say(" Scelta non corretta. Per gli orari, due. Per i prezzi, tre.");
  await Bun.sleep(3_000);
  expect(call.asked.length).toBeGreaterThan(1);
  expect(call.sent).toEqual(["2"]);
});

test("a refusal counts for the key that it was read with, though the next reading misses it", async () => {
  for (const { isTone, key } of [
    { isTone: false, key: "3" },
    { isTone: true, key: "2" },
  ] as const) {
    using call = await ring(async ({ before, now }) => {
      if (!before.length) return verdict();
      const isFirst = now.at(-1)!.endsWith("Riprovi.");
      return isFirst ? verdict(key, "machine", "refused") : { ...verdict(), holds: key };
    });
    call.say("Per gli orari, due. Per i prezzi, tre.");
    await until(() => call.asked.length === 1);
    call.press("2", "work", false, isTone);
    call.say(" Scelta non corretta. Riprovi.");
    await until(() => call.asked.length === 2);
    call.say(" Per gli orari");
    await Bun.sleep(3_000);
    expect(call.asked.length).toBe(3);
    expect(call.wanted).toEqual([]);
  }
});

test("no key goes into a call that the owner is taking over, unless that fails", async () => {
  const answer = Promise.withResolvers<Verdict>();
  using call = await ring(() => answer.promise);
  call.say("Per gli orari, due.");
  await until(() => call.asked.length === 1);
  call.pause(true);
  answer.resolve(verdict("2"));
  call.say(" Per il gruppo, tre.");
  await Bun.sleep(100);
  expect(call.sent).toEqual([]);

  call.pause(false);
  await until(() => call.sent.length > 0);
  expect(call.sent).toEqual(["2"]);
});

test("a key that was only likely is not asked for once the owner takes the call over", async () => {
  using call = await ring(async () => verdict("2"));
  call.say("Per gli orari, due.");
  await until(() => call.asked.length === 1);
  await Bun.sleep(NO_MORE_WORDS_MS / 2);
  call.pause(true);
  await Bun.sleep(3_000);
  expect(call.wanted).toEqual([]);
  call.pause(false);
  await until(() => call.sent.length > 0);
  expect(call.wanted).toEqual(["2"]);
});

test("the same key in the next menu is no second try", async () => {
  using call = await ring(heardAll("due."));
  call.say("Per l'italiano, due.");
  await until(() => call.sent.length === 1);
  call.say(" Per gli orari, due.");
  await until(() => call.sent.length === 2);
  expect(call.sent).toEqual(["2", "2"]);
});

test("it goes on listening while the phone presses a key, and presses the next one after that", async () => {
  const taken = Promise.withResolvers<void>();
  using call = await ring(heardAll("Per gli orari, due."), { taken: taken.promise });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length === 1);
  call.say(" Per gli orari, due.");
  await until(() => call.asked.length === 2);
  await Bun.sleep(100);
  expect(call.sent).toEqual(["2"]);

  taken.resolve();
  await until(() => call.sent.length === 2);
});

test("a key that the phone could not press is told as such", async () => {
  using call = await ring(heardAll("Per gli orari, due."), { failsToPress: true });
  call.say("Per gli orari, due.");
  await until(() => call.errors.length > 0);
  expect(call.told()).not.toMatch(/\btasto \d/u);
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]).toContain("Keypad: The phone could not press 2.");
});

test("without an answer of the judge the call goes on as it does without one", async () => {
  for (const judge of [
    () => Promise.reject(new Error("The judge is down.")),
    () => new Promise<undefined>(() => {}),
    async () => undefined,
  ]) {
    using call = await ring(judge);
    call.say("Per gli orari, due.");
    call.handOver();
    await until(() => call.handedOver.length > 0);
    expect(call.handedOver).toEqual(["Caller: Per gli orari, due."]);
    expect(call.press("2")).toBeUndefined();
    expect(call.sent).toEqual(["2"]);
  }
});

test("a person is read only once they have finished, in case a menu comes back", async () => {
  using call = await ring(async () => verdict(undefined, "person"));
  call.say("Buongiorno,");
  await until(() => call.log.some(({ type }) => type === "phone_menu"));
  call.say(" sono Tullio.");
  call.say(" Mi dica.");
  await Bun.sleep(200);
  expect(call.asked).toHaveLength(1);
  await until(() => call.asked.length === 2);
  expect(callOf(call.asked[1]!)).toEqual(["other end: Buongiorno, sono Tullio. Mi dica."]);
});

test("a recording that greets like a person is read on while it speaks", async () => {
  using call = await ring(async ({ now }) =>
    now[0]!.endsWith("due.") ? verdict("2") : verdict(undefined, "person"),
  );
  call.say("Piscina Esempio, buongiorno.");
  await until(() => call.asked.length === 1);
  for (const word of " Se cerca gli orari di apertura, prema il due.".match(/ \S+/gu)!) {
    await Bun.sleep(400);
    call.say(word);
  }
  // It has not stopped speaking yet.
  await Bun.sleep(100);
  expect(call.asked.at(-1)!.now[0]).toContain("orari");
  await until(() => call.sent.length > 0);
  expect(call.sent).toEqual(["2"]);
  // Not for each word of somebody who may be a person.
  expect(call.asked.length).toBeLessThan(5);
});

test("only a call to somebody else that has an errand is read", async () => {
  for (const options of [{ errand: "" }, { isExternal: false }]) {
    using call = await ring(async () => verdict("2"), options);
    call.say("Per gli orari, due.");
    await Bun.sleep(3_000);
    expect(call.asked).toEqual([]);
    expect(call.sent).toEqual([]);
  }
});

test("a key that work under way was not told of in time holds back its own", async () => {
  using call = await ring(heardAll("Per gli orari, due."), { activeTask: "work" });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  // Added to work that can be about to press for the same menu.
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]).toContain("Keypad: The assistant pressed 2.");
  expect(call.press("2")).toEqual([
    'The assistant pressed 2. It was right after: "Per gli orari, due."',
  ]);
  expect(call.sent).toEqual(["2"]);
});

test("a handover that began no work told nobody", async () => {
  using call = await ring(heardAll("Per gli orari, due."), { failsToBegin: true });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  call.handOver();
  await until(() => call.errors.length > 0);
  expect(call.press("2")).toHaveLength(1);
});

test("a key for a menu that somebody has followed meanwhile does not go out", async () => {
  const answers = [Promise.withResolvers<Verdict>(), Promise.withResolvers<Verdict>()];
  using call = await ring(({ now }) => answers[now.length - 1]!.promise);
  call.say("Per gli orari, due.");
  await until(() => call.log.some(({ type }) => type === "turn"));
  call.say("Buongiorno, sono Tullio.");
  answers[0]!.resolve(verdict("2"));
  await until(() => call.asked.length === 2);
  expect(call.asked[1]!.now).toEqual([
    "other end: Per gli orari, due.",
    "other end: Buongiorno, sono Tullio.",
  ]);
  answers[1]!.resolve(verdict(undefined, "person"));
  await until(() => call.log.some(({ type }) => type === "phone_menu"));
  expect(call.sent).toEqual([]);
});

test("a menu that only went on talking meanwhile gets its key", async () => {
  const answer = Promise.withResolvers<Verdict>();
  // Only the first two readings are ever answered.
  const answers = [answer.promise, Promise.resolve({ ...verdict(), holds: "2" as const })];
  using call = await ring(() => answers.shift() ?? new Promise<undefined>(() => {}));
  call.say("Per gli orari, due.");
  call.say(" Per il");
  answer.resolve(verdict("2"));
  await until(() => call.sent.length > 0);
  expect(call.sent).toEqual(["2"]);
});

test("a key counts as pressed only once the phone has confirmed it", async () => {
  const taken = Promise.withResolvers<void>();
  using call = await ring(heardAll("Per gli orari, due."), {
    taken: taken.promise,
    failsToPress: true,
  });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  call.handOver();
  await until(() => call.handedOver.length > 0);
  expect(call.handedOver[0]).toContain(
    "Keypad: The assistant pressed 2. The phone has not confirmed it yet.",
  );

  const pressed = call.pressInTurn("2");
  await Bun.sleep(100);
  expect(call.sent).toEqual(["2"]);
  taken.resolve();
  // The phone turned it down, so the work presses it.
  expect(await pressed).toBeUndefined();
  expect(call.sent).toEqual(["2", "2"]);
});

test("work that heard of a key before the phone confirmed it learns that it went out", async () => {
  const taken = Promise.withResolvers<void>();
  using call = await ring(heardAll("Per gli orari, due."), { taken: taken.promise });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  call.handOver();
  await until(() => call.handedOver.length > 0);
  taken.resolve();
  expect(await call.pressInTurn("2")).toEqual([
    'The assistant pressed 2. It was right after: "Per gli orari, due."',
  ]);
});

test("a key that waited goes out where the menu has only gone on in the same turn", async () => {
  const taken = Promise.withResolvers<void>();
  using call = await ring(heardAll("Per gli orari, due."), {
    taken: taken.promise,
    failsToPress: true,
  });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  const pressed = call.pressInTurn("2");
  call.say(" Per il gruppo, tre.");
  taken.resolve();
  expect(await pressed).toBeUndefined();
  expect(call.sent).toEqual(["2", "2"]);
});

test("a key that waited does not go out to a person who came on meanwhile", async () => {
  const taken = Promise.withResolvers<void>();
  using call = await ring(heardAll("Per gli orari, due."), {
    taken: taken.promise,
    failsToPress: true,
  });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  const pressed = call.pressInTurn("2");
  await until(() => call.log.some(({ type }) => type === "turn"));
  call.say("Buongiorno, sono Tullio.");
  taken.resolve();
  expect(await pressed).toEqual([
    "Keypad: The phone could not press 2.",
    "Caller: Buongiorno, sono Tullio.",
  ]);
  expect(call.sent).toEqual(["2"]);

  // It knows by now, and may still want it.
  expect(await call.pressInTurn("2")).toBeUndefined();
});

test("a number does not wait for a key, and no key waits beyond the end of the call", async () => {
  using call = await ring(heardAll("Per gli orari, due."), { taken: new Promise(() => {}) });
  call.say("Per gli orari, due.");
  await until(() => call.sent.length > 0);
  expect(await call.pressInTurn("4711", true)).toBeUndefined();
  expect(call.sent).toEqual(["2", "4711"]);

  const waiting = call.pressInTurn("3");
  call.gateway.closeCall("line");
  expect(await waiting).toContain("Keypad: The assistant pressed 2.");
  expect(call.sent).toEqual(["2", "4711"]);
});

test("a tone goes out though the phone's own key was not told of, but not after another tone", async () => {
  using call = await ring(async ({ before, now }) =>
    verdict(
      now.some((line) => line.endsWith("Per gli orari, due.")) ? "2" : undefined,
      "machine",
      before.length ? "refused" : undefined,
    ),
  );
  call.say("Per gli orari, due.");
  await until(() => call.sent.length === 1);
  expect(await call.pressInTurn("2", false, true)).toBeUndefined();
  expect(call.sent).toEqual(["2", "2 as a tone"]);

  using other = await ring(async ({ before }) =>
    verdict(before.length < 4 ? "2" : undefined, "machine", before.length ? "refused" : undefined),
  );
  other.say("Per gli orari, due.");
  await until(() => other.sent.length === 1);
  other.say(" Scelta non corretta. Per gli orari, due.");
  await until(() => other.sent.length === 2);
  expect(await other.pressInTurn("2", false, true)).toHaveLength(2);
  expect(other.sent).toEqual(["2", "2 as a tone"]);
});

test("the end of the call asks nothing more", async () => {
  using call = await ring(async () => verdict(undefined, "person"));
  call.say("Buongiorno,");
  await until(() => call.log.some(({ type }) => type === "phone_menu"));
  call.say(" sono Tullio.");
  call.gateway.closeCall("line");
  await Bun.sleep(3_000);
  expect(call.asked).toHaveLength(1);
});

test("a line to a machine closes once her own words are out, however long it goes on", async () => {
  let judged = 0;
  using call = await ring(async () => verdict(), {
    judgeHangup: async () => ((judged += 1), true),
  });
  /** It says something every 300 ms, as a recording that repeats itself. */
  const talk = setInterval(() => {
    call.begins();
    call.say(" Per gli orari, due.");
  }, 300);
  try {
    await until(() => call.answered.length > 3);
    expect(await call.finishSpeech()).toBeLessThan(500);

    // `say` puts the end of the words 200 ms after now, and her turn stays open for a while.
    call.say("Grazie, arrivederci.", "output");
    const took = await call.finishSpeech();
    expect(took).toBeGreaterThan(200);
    expect(took).toBeLessThan(3_000);

    // A goodbye can have a pause in it.
    call.say("Grazie.", "output");
    await Bun.sleep(1_000);
    const isOver = call.finishSpeech();
    await Bun.sleep(300);
    call.say(" Buona giornata.", "output");
    expect(await isOver).toBeGreaterThan(500);
    expect(judged).toBe(0);
  } finally {
    clearInterval(talk);
  }
});

test("a line that closes even if they wait is not held by all that they still say", async () => {
  using call = await ring(async () => verdict(undefined, "person"), {
    judgeHangup: async () => false,
  });
  /** A sentence every two seconds, for longer than any line waits. */
  const goOn = async (sentences = 10) => {
    for (let said = 0; said < sentences; said += 1) {
      call.say(" E poi un'altra cosa.");
      await Bun.sleep(2_000);
    }
  };
  let going = goOn();
  const took = await call.finishSpeech(true);
  expect(took).toBeWithin(2_400, 2_800);
  await going;

  // What she answers within that time is still heard in full, also after a pause of hers.
  going = goOn();
  const closes = call.finishSpeech(true);
  await Bun.sleep(2_000);
  call.say(" Grazie.", "output");
  await Bun.sleep(1_200);
  const from = Date.now();
  call.say(" Arrivederci.", "output", 0, 4_000);
  await closes;
  expect(Date.now() - from).toBeWithin(4_600, 5_000);
  await going;
});

test("a recording that never pauses does not hold the line, though it goes on while it is read", async () => {
  let judged = 0;
  using call = await ring(async () => (await Bun.sleep(300), verdict()), {
    judgeHangup: async () => ((judged += 1), true),
  });
  const goOn = async (words = 60) => {
    for (let said = 0; said < words; said += 1) {
      call.say(" parola");
      await Bun.sleep(250);
    }
  };
  let going = goOn();
  await until(() => call.answered.length === 2);
  expect(await call.finishSpeech()).toBeLessThan(1_000);
  await going;

  // Nor does it once she has said something to it herself.
  going = goOn();
  call.say("Grazie.", "output", 0, 2_000);
  expect(await call.finishSpeech()).toBeWithin(2_700, 3_700);
  expect(judged).toBe(0);
  await going;

  // She learns of it too.
  expect(call.told()).toContain(ON_THE_LINE_NOW["it-IT"].machine);
});

test("a person who begins while the recording before them is read is not hung up on", async () => {
  for (const next of [verdict(undefined, "person"), undefined, new Error("Nobody answered.")]) {
    for (const waitsMs of [0, 2_000]) {
      let judged = 0;
      using call = await ring(
        async ({ now }) => {
          await Bun.sleep(300);
          if (!now.join().includes("Pronto")) return verdict();
          if (next instanceof Error) throw next;
          return next;
        },
        { judgeHangup: async () => ((judged += 1), true) },
      );
      call.say("Attenda in linea.");
      await Bun.sleep(250);
      // Live need not tell that somebody began, and this is too soon for a turn of its own.
      call.say(" Pronto?");
      await until(() => call.answered.length === 1);
      await Bun.sleep(waitsMs);
      await call.finishSpeech();
      expect(judged).toBeGreaterThan(0);
      expect(call.told()).not.toContain(ON_THE_LINE_NOW["it-IT"].machine);
    }
  }
});

test("a person who begins while she says one thing more is not hung up on", async () => {
  let judged = 0;
  using call = await ring(
    async ({ now }) => {
      if (now.join().includes("Pronto")) return new Promise<undefined>(() => {});
      if (now.join().includes("risponderemo")) await Bun.sleep(1_000);
      return verdict();
    },
    { judgeHangup: async () => ((judged += 1), true) },
  );
  call.say("Attenda in linea,");
  await until(() => call.answered.length === 1);
  call.say(" le risponderemo.");
  const closes = call.finishSpeech();
  // Nothing but that reading holds the line, and then she speaks.
  await Bun.sleep(500);
  call.say("Grazie.", "output", 0, 2_000);
  await Bun.sleep(1_000);
  call.say(" Pronto?");
  await closes;
  expect(judged).toBeGreaterThan(0);
});

test("a person who begins as the line is about to close is not hung up on", async () => {
  for (const { isOwnTurn, answer } of [
    { isOwnTurn: true, answer: () => new Promise<undefined>(() => {}) },
    // Too soon for a turn of its own, and not read yet as she has finished.
    { isOwnTurn: false, answer: () => new Promise<undefined>(() => {}) },
    // It is read, and that comes to nothing.
    { isOwnTurn: false, answer: () => Promise.resolve(undefined) },
    { isOwnTurn: false, answer: () => Promise.reject(new Error("Nobody answered.")) },
  ]) {
    let judged = 0;
    using call = await ring(
      ({ now }) => (now.join().includes("Pronto") ? answer() : Promise.resolve(verdict())),
      { judgeHangup: async () => ((judged += 1), true) },
    );
    call.say("Attenda in linea.");
    await until(() => call.answered.length === 1);
    if (isOwnTurn) await call.finishes();
    // The hang-up is asked for, and she is still speaking.
    call.say("Grazie.", "output", 0, 2_000);
    const closes = call.finishSpeech();
    await Bun.sleep(1_000);
    call.say(" Pronto?");
    await closes;
    expect(judged).toBeGreaterThan(0);
  }
});

test("a key that the phone could not press leaves the line to the same machine", async () => {
  for (const { isPressedSince, isJudged } of [
    { isPressedSince: false, isJudged: false },
    { isPressedSince: true, isJudged: true },
  ]) {
    let judged = 0;
    const keysOut = Promise.withResolvers<void>();
    using call = await ring(async ({ before }) => verdict(before.length ? undefined : "2"), {
      failsToPress: true,
      taken: keysOut.promise,
      judgeHangup: async () => ((judged += 1), false),
    });
    call.say("Per gli orari, due.");
    await until(() => call.sent.length === 1);
    // Another one that went out can lead to a person.
    if (isPressedSince) call.press("4711", "work", true);
    keysOut.resolve();
    await until(() => call.errors.length === 1);
    await call.finishSpeech();
    expect(judged > 0).toBe(isJudged);
  }
});

test("who may be a person by now is heard out and judged before the line closes", async () => {
  type Call = Awaited<ReturnType<typeof ring>>;
  const machine = verdict();
  const cases: Array<{
    reads?: Verdict;
    happens?: (call: Call) => unknown;
    /** What is said then is read in time. */
    isRead?: true;
    isJudged: boolean;
  }> = [
    { isJudged: false },
    { reads: verdict(undefined, "person"), isJudged: true },
    { reads: verdict(undefined, "unknown"), isJudged: true },
    { reads: { ...machine, lineConfidence: 0.7 }, isJudged: true },
    // Somebody speaks, and nobody has read it yet.
    { happens: (call) => call.begins(), isJudged: true },
    // The last words of the recording come only after that, and somebody else is speaking by now.
    {
      happens: async (call) => {
        await Bun.sleep(2_000);
        call.begins();
        call.say(" un operatore le risponderà.", "input", 1_400);
        await until(() => call.answered.length === 2);
      },
      isRead: true,
      isJudged: true,
    },
    // It goes on itself, and that has been read.
    {
      happens: async (call) => {
        call.begins();
        await Bun.sleep(1_400);
        call.say(" Per i biglietti, tre.", "input", 1_300);
        await until(() => call.answered.length === 2);
      },
      isRead: true,
      isJudged: false,
    },
    { happens: (call) => call.say(" Buongiorno, sono Tullio."), isJudged: true },
    // It can lead to a person.
    { happens: (call) => void call.press("4"), isJudged: true },
  ];
  for (const { reads = machine, happens, isRead, isJudged } of cases) {
    let judged = 0;
    const isLate = Promise.withResolvers<Verdict>();
    using call = await ring(
      () => (call.asked.length > (isRead ? 2 : 1) ? isLate.promise : Promise.resolve(reads)),
      { judgeHangup: async () => ((judged += 1), true) },
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    await happens?.(call);
    const took = await call.finishSpeech();
    expect(judged > 0).toBe(isJudged);
    if (isJudged) expect(took).toBeGreaterThan(500);
  }
});

test("she is told that a machine is on the line, and that a person comes on after it", async () => {
  let reads: Verdict = verdict(undefined, "person");
  let isRead: Promise<unknown> = Promise.resolve();
  using call = await ring(async () => {
    const now = reads;
    await isRead;
    return now;
  });
  const { machine, person } = ON_THE_LINE_NOW["it-IT"];
  /** Which of the two she was told, in turn. */
  const who = () =>
    (call.told().match(new RegExp(`${machine}|${person}`, "gu")) ?? []).map((note) =>
      note === machine ? "machine" : "person",
    );
  const hears = async (words: string, as: Verdict) => {
    reads = as;
    const { length } = call.answered;
    call.say(words);
    await until(() => call.answered.length > length);
  };

  // Of a person whom she met first, she needs no word.
  await hears("Museo, buongiorno.", verdict(undefined, "person"));
  await hears(" Per gli orari,", { ...verdict(), lineConfidence: 0.7 });
  expect(who()).toEqual([]);

  // Once, however much it goes on to say.
  await hears(" due.", verdict());
  await hears(" Per i biglietti, tre.", verdict());
  await hears(" Attenda.", verdict(undefined, "unknown"));
  expect(who()).toEqual(["machine"]);

  await hears(" Pronto, sono Tullio.", verdict(undefined, "person"));
  await hears(" Mi dica.", verdict(undefined, "person"));
  expect(who()).toEqual(["machine", "person"]);

  // By the time that this has been read, somebody else speaks.
  const late = Promise.withResolvers<void>();
  isRead = late.promise;
  reads = verdict();
  const { length } = call.asked;
  call.say(" La chiamata viene trasferita.");
  await until(() => call.asked.length > length);
  call.begins();
  reads = verdict(undefined, "person");
  const { length: before } = call.answered;
  late.resolve();
  await until(() => call.answered.length > before);
  expect(who()).toEqual(["machine", "person"]);

  await hears(" Per gli orari, due.", verdict());
  expect(who()).toEqual(["machine", "person", "machine"]);
});

test("how her work stands is for a person who waits, and told in the language of the call", async () => {
  using call = await ring(
    async ({ now }) => {
      const words = now.at(-1);
      if (words?.includes("un attimo"))
        return { ...verdict(undefined, "person"), lineConfidence: 0.4 };
      return verdict(undefined, words?.includes("Tullio") ? "person" : "machine");
    },
    { intent: "delegate" },
  );
  const { stillWorking } = openAiPrompts("it-IT");
  const [opening] = stillWorking({ seconds: 0, quietFor: 0, isWithOthers: true }).split(/\d/u);
  const cues = () => call.given("commentary").filter((note) => note.startsWith(opening!));
  const says = async (words: string) => {
    const { length } = call.answered;
    call.say(words);
    await until(() => call.answered.length > length);
    await call.finishes();
  };

  await says("Museo, sono Tullio.");
  call.handOver();
  await until(() => cues().length === 1);

  // More than a minute of a recording that has nothing more to say.
  await says("Per gli orari, due.");
  const before = cues().length;
  await Bun.sleep(70_000);
  expect(cues()).toHaveLength(before);

  // What she missed is not made up for.
  await says("Sono di nuovo Tullio.");
  expect(cues()).toHaveLength(before);
  await until(() => cues().length === before + 1);

  // A recording again, and then somebody of whom it is not clear that it is a person.
  await says("Per gli orari, due.");
  const inDoubt = cues().length;
  await says("Sì, un attimo.");
  await until(() => cues().length === inDoubt + 1);
});

test("only with a person does Live ask her to say that she sees to it", async () => {
  using call = await ring(async ({ now }) =>
    verdict(undefined, now.at(-1)?.includes("Tullio") ? "person" : "machine"),
  );
  // Nobody has read yet who it is.
  expect(call.isCalledOff(call.handOver())).toBe(false);
  expect(call.ackDelays()).toEqual([]);

  // Live would ask at once, so it has to be told to wait before there is a handover to call off.
  call.say("Per gli orari, due.");
  await until(() => call.ackDelays().length === 1);
  const first = call.handOver();
  expect(call.isCalledOff(first)).toBe(true);
  // Calling that off leaves the handover itself open.
  expect(call.isReleased(first)).toBe(false);
  await call.finishes();
  expect(call.isCalledOff(call.handOver())).toBe(true);

  call.say("Museo, sono Tullio.");
  await until(() => call.ackDelays().length === 2);
  expect(call.isCalledOff(call.handOver())).toBe(false);

  await call.finishes();
  call.say("Attenda in linea. Per gli orari, due.");
  await until(() => call.ackDelays().length === 3);
  expect(call.ackDelays()).toEqual([800, 0, 800]);
  expect(call.isCalledOff(call.handOver())).toBe(true);
});

test("a handover right after new words is acknowledged only if they turn out to be a person's", async () => {
  for (const line of ["machine", "person", "unknown", "too late"] as const)
    for (const begins of ["a turn", "the same turn", "unheard"] as const) {
      const late = Promise.withResolvers<void>();
      using call = await ring(async ({ now }) => {
        if (!now.join().includes("Per che giorno?")) return verdict();
        await late.promise;
        return verdict(undefined, line === "too late" ? "machine" : line);
      });
      const { person } = ON_THE_LINE_NOW["it-IT"];
      call.say("Attenda in linea.");
      await until(() => call.answered.length === 1);
      if (begins === "a turn") await call.finishes();
      let id: string;
      if (begins === "unheard") {
        await Bun.sleep(500);
        call.begins();
        id = call.handOver();
        call.say(" Per che giorno?");
      } else {
        call.say(" Per che giorno?");
        id = call.handOver();
      }
      const silent = call.given("thinking").length;
      expect(call.isCalledOff(id)).toBe(false);

      await Bun.sleep(line === "too late" ? 900 : 300);
      late.resolve();
      await until(() => call.answered.length === 2);
      expect(call.isCalledOff(id)).toBe(line === "machine");
      if (line !== "person") continue;

      // Anything at all that she is given now would call it off, also what tells her of the person.
      expect(call.ackDelays()).toEqual([800, 0]);
      await Bun.sleep(1_800);
      expect(call.given("thinking")).toHaveLength(silent);
      expect(call.given("commentary")).toEqual([]);
      await until(() => call.given("thinking").at(-1) === person);

      // The same holds if Live refused it, and she has handed over once more.
      call.handOver();
      call.takesAllBut(person);
      await until(() => call.log.some(({ type }) => type === "append.refused"));
      await Bun.sleep(1_500);
      expect(call.given("thinking")).toHaveLength(silent + 1);
      await until(() => call.given("thinking").length === silent + 2);
      expect(call.given("thinking").at(-1)).toBe(person);
    }
});

test("no note on the line takes the acknowledgement from a person who has just come on", async () => {
  const { machine, person } = ON_THE_LINE_NOW["it-IT"];
  const pressed = openAiPrompts("it-IT").menuKeyPressed("2");
  for (const meanwhile of ["she is heard", "it is refused", "a key is refused"] as const) {
    const late = Promise.withResolvers<void>();
    using call = await ring(async ({ now }) => {
      if (!now.join().includes("Per che giorno?"))
        return verdict(meanwhile === "a key is refused" ? "2" : undefined);
      await late.promise;
      return verdict(undefined, "person");
    });
    call.say("Per gli orari, due.");
    await until(() =>
      call
        .given("thinking")
        .some((note) => (meanwhile === "a key is refused" ? note === pressed : note === machine)),
    );
    call.say(" Per che giorno?");
    call.handOver();
    const silent = call.given("thinking");
    if (meanwhile === "she is heard") call.say(" ", "output");
    else {
      call.takesAllBut(
        silent.find((note) =>
          meanwhile === "a key is refused" ? note === pressed : note === machine,
        )!,
      );
      await until(() => call.log.some(({ type }) => type === "append.refused"));
    }
    await Bun.sleep(300);
    late.resolve();
    await until(() => call.ackDelays().length === 2);
    await Bun.sleep(2_400);
    expect(call.given("thinking")).toEqual(silent);

    await until(() => call.given("thinking").includes(person));
    // By then nobody needs to hear of the recording any more.
    expect(call.given("thinking").filter((note) => note === machine)).toHaveLength(1);
  }
});

test("a step that she hands over twice is not taken for the next menu", async () => {
  type Call = Awaited<ReturnType<typeof ring>>;
  const result = { status: "completed", summary: "Il museo apre alle dieci." };
  const cases: {
    happens: string;
    before?: (call: Call, first: string) => unknown;
    /** What is said next, and how long before the second handover that began. */
    next?: [words: string, beganBeforeMs: number];
    isLate?: boolean;
    isPerson?: boolean;
    isSame?: boolean;
  }[] = [
    { happens: "nothing", isSame: true },
    { happens: "its key goes out", before: (call) => call.press("#"), isSame: true },
    { happens: "the next menu begins before Live tells of it", isLate: true, isSame: true },
    // The words come after the handover that they led to, and nothing told that they had begun.
    { happens: "somebody speaks", next: ["Domani?", 400] },
    { happens: "somebody speaks as she hands it over", next: ["Domani?", 0] },
    { happens: "it is done", before: (call, first) => call.answers(first, result) },
    { happens: "a person is there", isPerson: true },
  ];
  for (const { happens, before, next, ...is } of cases) {
    const [words, beganBeforeMs] = next ?? ["Per i biglietti, uno.", -300];
    using call = await ring(async ({ now }) =>
      verdict(undefined, /Tullio|Domani/.test(now.join()) ? "person" : "machine"),
    );
    call.say("Per tornare indietro, cancelletto.");
    await until(() => call.answered.length === 1);
    if (is.isPerson) {
      call.say(" Museo, sono Tullio.");
      await until(() => call.ackDelays().length === 2);
    }
    const first = call.handOver();
    await until(() => call.handedOver.length === 1);
    await Bun.sleep(700);
    await before?.(call, first);

    const second = is.isLate ? (await Bun.sleep(500), call.handOver(500)) : call.handOver();
    await Bun.sleep(300);
    call.say(words, "input", is.isLate ? 400 : 300 + beganBeforeMs, 200);
    await call.finishes();
    await Bun.sleep(5_000);
    expect([happens, call.handedOver.length]).toEqual([happens, is.isSame ? 1 : 2]);
    if (!is.isSame) {
      expect(call.handedOver.at(-1)).toContain(words);
      continue;
    }

    // It ends with the work that it belongs to, and the next one is a step of its own.
    expect(call.isReleased(second)).toBe(false);
    await call.gives(first, result);
    expect([first, second].map(call.isReleased)).toEqual([true, true]);
    call.handOver();
    await until(() => call.handedOver.length === 2);
    expect(call.handedOver.at(-1)).toContain(words);
  }
});

test("who hears her acknowledge a handover is known after a gap in the connection", async () => {
  using call = await ring(async () => verdict());
  call.say("Per gli orari,");
  call.drops();
  await until(() => call.answered.length === 1);
  expect(call.ackDelays()).toEqual([]);
  await call.isBack();
  expect(call.ackDelays()).toEqual([800]);
  expect(call.isCalledOff(call.handOver())).toBe(true);
});

test("a handover on a menu begins its work as soon as before", async () => {
  const took: number[] = [];
  for (const line of ["machine", "unknown"] as const) {
    using call = await ring(async () => verdict(undefined, line));
    call.say("Per tornare indietro, cancelletto.");
    await until(() => call.answered.length === 1);
    const from = Date.now();
    call.handOver();
    await until(() => call.handedOver.length === 1);
    took.push(Date.now() - from);
  }
  expect(took[0]).toBe(took[1]!);
});

test("what Live refused to tell her of the line comes once more only while it holds", async () => {
  const { machine } = ON_THE_LINE_NOW["it-IT"];
  for (const isStillThere of [true, false]) {
    using call = await ring(async ({ now }) =>
      verdict(undefined, now.some((line) => line.includes("Tullio")) ? "person" : "machine"),
    );
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    if (!isStillThere) call.say(" Pronto, sono Tullio.");
    await until(() => call.answered.length === (isStillThere ? 1 : 2));
    call.takesAllBut(machine);
    await until(() => call.log.some(({ type }) => type === "append.refused"));
    await Bun.sleep(5_000);
    expect(call.told().split(machine)).toHaveLength(isStillThere ? 3 : 2);
  }
});

test("what came of her work is hers to know, whoever is on the line", async () => {
  const machine = verdict();
  const person = verdict(undefined, "person");
  const unknown = verdict(undefined, "unknown");
  const cases: Array<{ reads: Verdict[]; status?: string; isToMachine: boolean }> = [
    { reads: [machine], isToMachine: true },
    { reads: [machine], status: "partial", isToMachine: true },
    { reads: [machine, unknown], isToMachine: true },
    { reads: [machine, person, machine], isToMachine: true },
    { reads: [unknown], isToMachine: false },
    { reads: [person], isToMachine: false },
    { reads: [person], status: "partial", isToMachine: false },
    { reads: [machine, person], isToMachine: false },
  ];
  const summary = "Il museo apre alle dieci.";
  for (const { reads, status = "completed", isToMachine } of cases) {
    using call = await ring(async () => reads[Math.min(call.asked.length, reads.length) - 1]!);
    for (const index of reads.keys()) {
      await Bun.sleep(3_000);
      call.say(` Per gli orari, ${index}.`);
      await until(() => call.answered.length === index + 1);
    }
    const id = call.handOver();
    await until(() => call.handedOver.length === 1);
    // It comes while they go on.
    call.say(" Per il gruppo,");
    await Bun.sleep(100);
    await call.answers(id, { status, summary });
    const holding = (kind: "commentary" | "thinking") =>
      call.given(kind).filter((text) => text.includes(summary));
    const given = holding("thinking");
    // What she is given to say, she says.
    expect(holding("commentary")).toEqual([]);
    const framed = (isToMachine ? RESULT_FOR_HER : RESULT_WITH_A_PERSON)["it-IT"];
    const isOpen = status === "partial";
    const [before, after] = framed("|", { isOpen }).split("|") as [string, string];
    expect(given).toHaveLength(1);
    expect(given[0]!.startsWith(before) && given[0]!.endsWith(`${summary}${after}`)).toBe(true);

    if (status === "completed") expect(call.isReleased(id)).toBe(true);
    // The errand can go on, so nothing says that all is done.
    expect(call.given("commentary").includes(STEP_DONE["it-IT"])).toBe(
      isToMachine && status === "completed",
    );
    // A person can be waiting for what she knows now.
    expect(call.given("commentary").includes(RESULT_IS_IN["it-IT"])).toBe(!isToMachine);
    expect(call.told()).not.toContain("while you tell the result");

    // She has it, so that they talked over it is no news.
    call.say(" tre.");
    await call.finishes();
    expect(holding("thinking")).toHaveLength(1);
    expect(holding("commentary")).toEqual([]);
  }
});

test("the end of work that she knows all of does not say that the call is done", async () => {
  for (const line of ["machine", "person"] as const) {
    using call = await ring(async () => verdict(undefined, line));
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    const id = call.handOver();
    await until(() => call.handedOver.length === 1);
    await call.answers(id, { status: "partial", summary: "Il museo apre alle dieci." });
    await call.answers(id, { status: "completed", earlierPartsTold: true });
    expect(call.isReleased(id)).toBe(true);
    const last = call.given("commentary").at(-1);
    expect(last === STEP_DONE["it-IT"]).toBe(line === "machine");
  }
});

test("what a machine had no use for is with her when a person comes on after it", async () => {
  using call = await ring(async ({ before, now }) =>
    verdict(
      undefined,
      [...before, ...now].some((line) => line.includes("Tullio")) ? "person" : "machine",
    ),
  );
  call.say("Attenda in linea, un operatore le risponderà.");
  await until(() => call.answered.length === 1);
  const first = call.handOver();
  await until(() => call.handedOver.length === 1);
  const still = "Resta da chiedere all'operatore della visita guidata.";
  await call.answers(first, { status: "completed", summary: still });

  await Bun.sleep(3_000);
  call.say("Museo dei Vetri, buongiorno, sono Tullio.");
  await until(() => call.told().includes(ON_THE_LINE_NOW["it-IT"].person));
  const told = call.told();
  expect(told.indexOf(still)).toBeGreaterThan(-1);
  expect(told.indexOf(still)).toBeLessThan(told.indexOf(ON_THE_LINE_NOW["it-IT"].person));

  // From then on she is told that somebody waits for it.
  const second = call.handOver();
  await until(() => call.handedOver.length === 2);
  await call.answers(second, { status: "completed", summary: "La visita costa sei euro." });
  expect(call.given("thinking").at(-1)).toBe(
    RESULT_WITH_A_PERSON["it-IT"]("La visita costa sei euro."),
  );
  expect(call.given("commentary").at(-1)).toBe(RESULT_IS_IN["it-IT"]);
});

test("a result that Live refused to give her silently comes once more", async () => {
  for (const summary of ["Il museo apre alle dieci.", "Apre alle 10. ".repeat(40)]) {
    using call = await ring(async () => verdict());
    call.say("Per gli orari, due.");
    await until(() => call.answered.length === 1);
    const id = call.handOver();
    await until(() => call.handedOver.length === 1);
    const { length } = call.given("thinking");
    await call.answers(id, { status: "completed", summary });
    const given = call.given("thinking").slice(length);
    const refused = given.at(-1)!;
    call.takesAllBut(refused);
    await until(() => call.log.some(({ type }) => type === "append.refused"));
    await Bun.sleep(5_000);
    expect(call.given("thinking").filter((text) => text === refused)).toHaveLength(2);
  }
});

test("a refused result does not say that a recording is there once a person is", async () => {
  const summary = "Il museo apre alle dieci.";
  using call = await ring(async ({ now }) =>
    verdict(undefined, now.join().includes("Tullio") ? "person" : "machine"),
  );
  call.say("Attenda in linea.");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  await call.answers(id, { status: "completed", summary });
  call.say(" Buongiorno, sono Tullio.");
  await until(() => call.told().includes(ON_THE_LINE_NOW["it-IT"].person));
  const framed = RESULT_FOR_HER["it-IT"](summary);
  call.takesAllBut(framed);
  await until(() => call.log.some(({ type }) => type === "append.refused"));
  await Bun.sleep(5_000);
  const about = call.given("thinking").filter((text) => text.includes(summary));
  expect(about).toEqual([framed, RESULT_WITH_A_PERSON["it-IT"](summary)]);
});

test("a long one for her to know comes in numbered parts that fit, with what it is after them", async () => {
  const frame = RESULT_FOR_HER["it-IT"]("…", { isOpen: true });
  using call = await ring(async () => verdict());
  call.say("Per gli orari, due.");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  for (const length of [90, 100, 120]) {
    const before = call.given("thinking").length;
    await call.answers(id, { status: "partial", summary: "Apre alle 10. ".repeat(length / 2) });
    const given = call.given("thinking").slice(before);
    const parts = given.slice(0, -1);
    expect(given.at(-1)).toBe(frame);
    expect(parts.length).toBeGreaterThan(1);
    for (const [index, text] of parts.entries())
      expect(text).toContain(`parte ${index + 1} di ${parts.length}`);
    for (const text of given) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(500);
  }
});

const AGENDA = "- 15:30–16:15: Dentista";
/** A call with a person on it whose request she has handed over. */
async function withPerson(options: Parameters<typeof ring>[1] = {}) {
  const call = await ring(async () => verdict(undefined, "person"), options);
  call.say("Buongiorno, sono Tullio. Sabato va bene?");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  return Object.assign(call, { id });
}

test("what her work reads for a call reaches her at once, and does not make her speak", async () => {
  using call = await withPerson();
  const { id } = call;
  const before = call.given("commentary").length;
  expect(call.reads(call.id, AGENDA)).toBe(true);
  await until(() => call.given("thinking").includes(JUST_READ["it-IT"](AGENDA)));
  expect(call.given("commentary")).toHaveLength(before);
  expect(call.isReleased(id)).toBe(false);

  // Its end says that it is in, also if the work has nothing to add to it.
  await call.answers(id, { status: "completed", summary: "", isSilent: true });
  expect(call.given("commentary").slice(before)).toEqual([RESULT_IS_IN["it-IT"]]);
  expect(call.isReleased(id)).toBe(true);
});

test("work that ends without a word and has read nothing for her says nothing is in", async () => {
  using call = await withPerson();
  const { id } = call;
  await call.answers(id, { status: "completed", summary: "", isSilent: true });
  expect(call.isReleased(id)).toBe(true);
  expect(call.given("commentary")).not.toContain(RESULT_IS_IN["it-IT"]);
});

test("a reading that Live refused is given once more, and one after the call to nobody", async () => {
  using call = await withPerson();
  const framed = JUST_READ["it-IT"](AGENDA);
  const times = () => call.given("thinking").filter((text) => text === framed).length;
  call.reads(call.id, AGENDA);
  await until(() => times() === 1);
  call.takesAllBut(framed);
  await until(() => times() === 2);

  call.hangUp();
  expect(call.reads(call.id, AGENDA)).toBe(false);
  expect(times()).toBe(2);
});

test("what the work read is with her before the word that it is in, however soon that is", async () => {
  using call = await withPerson();
  const before = call.sentTexts().length;
  // Live may still ask her to acknowledge the hand-over, and a silent note would call that off.
  call.reads(call.id, AGENDA);
  await call.answers(call.id, { status: "completed", summary: "", isSilent: true });
  expect(call.sentTexts().slice(before)).toEqual([
    JUST_READ["it-IT"](AGENDA),
    RESULT_IS_IN["it-IT"],
  ]);
});

test.each(["was down as it came", "was lost before Live had taken it"])(
  "a reading is the first thing on a connection that %s, and Live may refuse it once",
  async (when) => {
    using call = await withPerson();
    const framed = JUST_READ["it-IT"](AGENDA);
    const times = () => call.given("thinking").filter((text) => text === framed).length;
    if (when === "was down as it came") {
      call.drops();
      expect(call.reads(call.id, AGENDA)).toBe(true);
    } else {
      call.reads(call.id, AGENDA);
      await until(() => times() === 1);
      call.drops();
    }
    const { length } = call.sentTexts();
    await call.isBack();
    await until(() => call.sentTexts().slice(length).includes(framed));
    expect(call.sentTexts()[length]).toBe(framed);

    const given = times();
    call.takesAllBut(framed);
    await until(() => times() > given);
    await call.answers(call.id, { status: "completed", summary: "", isSilent: true });
    expect(call.sentTexts().at(-1)).toBe(RESULT_IS_IN["it-IT"]);
  },
);

test("a reading is told of when the work ends that made it, and not when another one does", async () => {
  using call = await withPerson();
  call.say(" E quanto costa?");
  const second = call.handOver();
  await until(() => call.handedOver.length === 2);
  // The first goes on while the second waits for its turn.
  call.reads(call.id, AGENDA);
  const cues = () => call.given("commentary").filter((text) => text === RESULT_IS_IN["it-IT"]);
  await call.answers(second, { status: "completed", summary: "", isSilent: true });
  expect(cues()).toHaveLength(0);
  await call.answers(call.id, { status: "completed", summary: "", isSilent: true });
  expect(cues()).toHaveLength(1);
});

test("a long reading comes in notes that fit, each of which says what it is", async () => {
  using call = await withPerson();
  const lines = Array.from({ length: 40 }, (_line, at) => `- 15:30–16:15: Dentista ${at}`);
  const [before, after] = JUST_READ["it-IT"]("|").split("|") as [string, string];
  call.reads(call.id, lines.join("\n"));
  const notes = () => call.given("thinking").filter((text) => text.startsWith(before));
  await until(() => notes().at(-1)?.includes("Dentista 39") === true);
  expect(notes().every((text) => text.endsWith(after))).toBe(true);
  for (const text of notes()) expect(Buffer.byteLength(text)).toBeLessThanOrEqual(500);
  for (const line of lines) expect(notes().join("\n")).toContain(line);
});

test("an answer that comes after a second hand-over says which one is still open", async () => {
  using call = await withPerson();
  const { id } = call;
  call.say(" E quanto costa?");
  const second = call.handOver();
  await until(() => call.handedOver.length === 2);

  await call.answers(id, { status: "completed", summary: "Sabato è libero." });
  expect(call.given("thinking")).toContain(
    RESULT_WITH_A_PERSON["it-IT"]("Sabato è libero.", {
      upTo: "Buongiorno, sono Tullio. Sabato va bene?",
      isOpen: true,
    }),
  );
  await call.answers(second, { status: "completed", summary: "Al massimo cento euro." });
  expect(call.given("thinking")).toContain(RESULT_WITH_A_PERSON["it-IT"]("Al massimo cento euro."));
});

test("a hand-over that went into the work before it is closed in the language of the call", async () => {
  using call = await withPerson();
  const { id } = call;
  call.isAtWork("task");
  call.say(" E quanto costa?");
  const second = call.handOver();
  await until(() => call.handedOver.length === 2);
  await call.gives(second, { status: "steered" });
  await call.answers(id, { status: "completed", summary: "Sabato è libero, cento euro." });
  await until(() => call.isReleased(second));
  expect(call.given("commentary")).toEqual([
    openAiPrompts("it-IT").foldedInto.completed,
    RESULT_IS_IN["it-IT"],
  ]);
  // It answers both, so nothing is still to come.
  expect(call.given("thinking").at(-1)).toBe(
    RESULT_WITH_A_PERSON["it-IT"]("Sabato è libero, cento euro."),
  );
});

test("a part of a result says what it answers in the language of the call alone", async () => {
  using call = await withPerson();
  const { id } = call;
  await call.answers(id, { status: "partial", summary: "Sabato è libero.", upTo: "Sabato?" });
  await call.answers(id, { status: "completed", summary: "Domenica no.", earlierPartsTold: true });
  expect(call.given("thinking").slice(-2)).toEqual([
    RESULT_WITH_A_PERSON["it-IT"]("Sabato è libero.", { upTo: "Sabato?", isOpen: true }),
    RESULT_WITH_A_PERSON["it-IT"]("Domenica no.", { isRest: true }),
  ]);
});

test("an answer to a turn that she did not hand over herself knows of a later hand-over too", async () => {
  using call = await ring(async () => verdict(undefined, "person"), { intent: "delegate" });
  call.say("Sabato va bene?");
  await call.finishes();
  await until(() => call.handedOver.length === 1);
  call.say(" E quanto costa?");
  call.handOver();
  await until(() => call.handedOver.length === 2);
  await call.answers(call.handedOverIds[0]!, { status: "completed", summary: "Sabato è libero." });
  expect(call.given("thinking")).toContain(
    RESULT_WITH_A_PERSON["it-IT"]("Sabato è libero.", { upTo: "Sabato va bene?", isOpen: true }),
  );
});

test("a turn that she did not hand over herself goes to the work with the whole call", async () => {
  using call = await ring(async () => verdict(undefined, "person"), { intent: "delegate" });
  call.say("Buongiorno, qui è l'ottica.");
  await call.finishes();
  call.say("Buongiorno, sono Kate.", "output");
  call.say(" Sabato alle quindici va bene?");
  await call.finishes();
  await until(() => call.handedOver.length > 0);
  const said = call.handedOver.at(-1)!;
  expect(said).toContain("Buongiorno, qui è l'ottica.");
  expect(said).toContain("Assistant: Buongiorno, sono Kate.");
  expect(said).toContain("Sabato alle quindici va bene?");
});

/** A call on which work is under way as the line is to close. */
async function toEnd() {
  const judging = Promise.withResolvers<boolean>();
  const judged = Promise.withResolvers<void>();
  const call = await ring(async () => verdict(undefined, "person"), {
    judgeHangup: () => (judged.resolve(), judging.promise),
  });
  call.say("Buona giornata, ciao!");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  const hangsUp = call.finishSpeech();
  await judged.promise;
  return {
    call,
    id,
    judge: async (isWaiting: boolean) => {
      judging.resolve(isWaiting);
      await hangsUp;
    },
    [Symbol.dispose]: () => call[Symbol.dispose](),
  };
}

test("once a hang-up was asked for, a result reaches her only if the call goes on", async () => {
  const summary = "Domenica apre alle nove, sette euro.";
  for (const why of ["they speak", "they speak as it is judged", "it is refused", "it fails"])
    for (const output of [
      { status: "completed", summary },
      { status: "partial", summary },
      { status: "completed", summary, earlierPartsTold: true },
      { status: "failed", finishedParts: summary },
    ]) {
      using line = await toEnd();
      const { call, id } = line;
      const before = call.told();
      if (why === "they speak" || why === "it fails") await line.judge(false);
      expect(await call.gives(id, output)).toBe("held_back");
      expect(call.told()).toBe(before);

      if (why === "it is refused") await line.judge(true);
      else if (why === "it fails") call.staysOpen();
      else call.say(" Ah, un'altra cosa,");
      await until(() => call.given("commentary").length > 0);
      expect(call.given("thinking").join("\n")).toContain("sette euro");
      expect(call.given("commentary").join("\n")).not.toContain("sette euro");
      expect(call.isReleased(id)).toBe(output.status !== "partial");
      // Knowing it does not make her speak to somebody who only waits.
      if (output.status !== "failed")
        expect(call.given("commentary")).toEqual([RESULT_IS_IN["it-IT"]]);

      // The hang-up is off, also while it is still judged, so the next one is hers at once.
      const next = { status: "completed", summary: "Il parcheggio è gratis." };
      expect(await call.gives("another", next)).toBeUndefined();
      expect(call.owed).toEqual([]);
    }
});

test("what was held back outlasts a gap in the connection", async () => {
  using line = await toEnd();
  const { call, id } = line;
  await call.gives(id, { status: "completed", summary: "Domenica apre alle nove." });
  call.drops();
  await line.judge(true);
  expect(call.told()).not.toContain("alle nove");
  await call.isBack();
  await until(() => call.given("commentary").length > 0);
  expect(call.given("thinking").at(-1)).toBe(
    RESULT_WITH_A_PERSON["it-IT"]("Domenica apre alle nove."),
  );
  expect(call.given("commentary")).toEqual([RESULT_IS_IN["it-IT"]]);
});

test("what is held back in the same moment as the call goes on is not forgotten", async () => {
  using line = await toEnd();
  const { call, id } = line;
  await line.judge(false);
  const held = call.gives(id, { status: "completed", summary: "Domenica apre alle nove." });
  call.staysOpen();
  expect(await held).toBe("held_back");
  await until(() => call.told().includes("alle nove"));
});

test("what is held back does not count as told when the notes of a long call are written", async () => {
  using line = await toEnd();
  const { call, id } = line;
  await line.judge(false);
  await call.gives(id, { status: "completed", summary: "Domenica apre alle nove." });
  for (const ratio of [0.92, 0.31]) call.fills(ratio);
  await Bun.sleep(5_000);
  expect(call.told()).not.toContain("alle nove");
});

test("whoever waits is not left waiting because Live refused the word that it is in", async () => {
  for (const since of ["nothing", "their words"]) {
    using call = await ring(async () => verdict(undefined, "person"));
    call.say("Quando apre?");
    await until(() => call.answered.length === 1);
    const id = call.handOver();
    await until(() => call.handedOver.length === 1);
    await call.gives(id, { status: "completed", summary: "Domenica apre alle nove." });
    if (since === "their words") call.say(" Pronto?");
    call.takesAllBut("nothing");
    call.refusesCue();
    await Bun.sleep(5_000);
    const cues = call.given("commentary").filter((text) => text === RESULT_IS_IN["it-IT"]);
    expect(cues).toHaveLength(since === "nothing" ? 2 : 1);
  }
});

test("nobody is judged to be waiting before a result is hers", async () => {
  using call = await ring(async () => verdict(undefined, "person"), {
    judgeHangup: () => new Promise<boolean>(() => {}),
  });
  call.say("Giovedì le va bene?");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  const summary = "Giovedì è libera dopo le quattro.";
  await call.answers(id, { status: "completed", summary });
  expect(call.given("thinking").at(-1)).toBe(RESULT_WITH_A_PERSON["it-IT"](summary));
  expect(call.given("commentary")).toEqual([RESULT_IS_IN["it-IT"]]);
});

test("how her work gets on is no news on a call with somebody else", async () => {
  using call = await ring(async () => verdict(undefined, "person"));
  call.say("Un attimo.");
  await until(() => call.answered.length === 1);
  const id = call.handOver();
  await until(() => call.handedOver.length === 1);
  const before = call.told();
  for (const status of ["steered", "finishing", "retrying"]) await call.gives(id, { status });
  expect(call.told()).toBe(before);
});

test("words that were said before a key belong before it, however late they come", async () => {
  using call = await ring(async ({ now }) =>
    verdict(now.some((line) => line.includes("orari")) ? "2" : undefined),
  );
  call.say("Per l'italiano, prema");
  await until(() => call.answered.length === 1);
  await Bun.sleep(500);
  call.press("1");
  // The end of what led to the key, a second late. Nothing is to be read in it any more.
  call.say(" uno. For English,", "input", 1_000);
  call.say(" two.", "input", 200);
  await Bun.sleep(100);
  expect(call.asked).toHaveLength(1);

  await Bun.sleep(1_000);
  call.say("Per gli orari, due.");
  await until(() => call.asked.length === 2);
  expect(call.asked.at(-1)).toMatchObject({
    before: [
      "other end: Per l'italiano, prema uno. For English, two.",
      "note: The assistant pressed 1.",
    ],
    now: ["other end: Per gli orari, due."],
  });

  // Also where nothing had come of it yet.
  await until(() => call.sent.length === 2);
  await Bun.sleep(1_000);
  // The work learns of the reader's key first, and then its own goes out.
  expect(call.press("3")).toHaveLength(1);
  expect(call.press("3")).toBeUndefined();
  call.say("Un momento.", "input", 100);
  await Bun.sleep(1_000);
  call.say("Pronto.");
  await until(() => callOf(call.asked.at(-1)!).at(-1) === "other end: Pronto.");
  expect(callOf(call.asked.at(-1)!).slice(-4)).toEqual([
    "note: The assistant pressed 2.",
    "other end: Un momento.",
    "note: The assistant pressed 3.",
    "other end: Pronto.",
  ]);
});
