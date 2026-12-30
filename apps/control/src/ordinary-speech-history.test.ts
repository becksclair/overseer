import { describe, expect, jest, onTestFinished, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REDACTED_PASSPHRASE_MARKER, voiceTurnId } from "@overseer/protocol";
import { stoppedClock } from "@overseer/test-support/clock";
import { HIDDEN_QUESTION } from "@overseer/provider-openai";
import { readBtwContextSnapshot } from "./btw-mode.ts";
import { buildOwnerUncheckedAttemptPrompt } from "./phone-call-prompt.ts";
import { PhoneLinePassphraseStore } from "./phone-line-passphrase.ts";
import { ControlSocket } from "./phone-runtime-fixture.ts";
import { recordedSources } from "./source-labels.ts";
import { FakeOperator } from "./runtime-fixture.ts";
import { conversation } from "./spoken-conversation-fixture.ts";

const texts = (turns: readonly { text: string }[]) => turns.map(({ text }) => text);

test("a new call remembers ordinary speech and the answer to a resolved look", async () => {
  using timers = stoppedClock();
  const lastWords = Promise.withResolvers<void>();
  const { call, say, kept, created, close } = await conversation({
    judgeScreen: async ({ dialogue }) => {
      const { text } = dialogue.at(-1)!;
      if (text === "And tell her that") await lastWords.promise;
      return text === "What does COBALT mean there?" ? "screen" : "ordinary";
    },
  });
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    say("input", "My sister lands on Friday.", 100);
    say("output", "I bet you've missed her.", 200);
    await timers.until(() => kept().length === 2);
    say("input", "What does COBALT mean there?", 500);
    say("output", "Which COBALT?", 600);
    await timers.pass(80);
    say("input", "And tell her that", 900);
    await timers.through(call("DELETE"));

    // The next call starts while those last words are still being judged.
    const next = call("POST");
    await timers.pass(30);
    expect(created).toHaveLength(1);
    lastWords.resolve();
    expect((await timers.through(next)).ok).toBe(true);
    const remembered = [
      "My sister lands on Friday.",
      "I bet you've missed her.",
      "What does COBALT mean there?",
      "Which COBALT?",
      "And tell her that",
    ];
    expect(kept()).toEqual(remembered);
    const [, second] = created;
    // The replayed conversation comes after the summary of the last call, which quotes it too.
    const places = remembered.map((text) => second!.lastIndexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(second).toContain("What does COBALT mean there?");
  } finally {
    lastWords.resolve();
    await close();
  }
});

test.each([false, true])(
  "last words that are judged only during the next call are still remembered (beside the computer: %s)",
  async (mayUseComputer) => {
    using timers = stoppedClock();
    const lastWords = Promise.withResolvers<void>();
    const { call, say, kept, created, remember, close } = await conversation({
      judgeScreen: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text === "And tell her that") await lastWords.promise;
        return "ordinary";
      },
      mayUseComputer,
    });
    try {
      expect((await timers.through(call("POST"))).ok).toBe(true);
      say("input", "My sister lands on Friday.", 100);
      await timers.until(() => kept().length === 1);
      say("input", "And tell her that", 900);
      say("output", "I will.", 1_000);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);

      // It waits a second for them and then starts without them.
      const next = call("POST");
      await timers.pass(1_000);
      expect((await timers.through(next)).ok).toBe(true);
      expect(created).toHaveLength(2);
      expect(created[1]).not.toContain("And tell her that");
      say("input", "Is the fair on?", 100);
      await timers.until(() => kept().includes("Is the fair on?"));
      lastWords.resolve();
      await timers.until(() => kept().length === 4);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect(remember().toSorted()).toEqual([
        "And tell her that",
        "I will.",
        "Is the fair on?",
        "My sister lands on Friday.",
      ]);
    } finally {
      lastWords.resolve();
      await close();
    }
  },
);

test("words recorded during the next call are read where they were said", async () => {
  using timers = stoppedClock();
  const lastWords = Promise.withResolvers<void>();
  const { call, say, kept, created, runtime, ledger, ids, close } = await conversation({
    judgeScreen: async ({ dialogue }) => {
      if (dialogue.at(-1)!.text === "And tell her that") await lastWords.promise;
      return "ordinary";
    },
    mayUseComputer: true,
  });
  const sessionId = ids().voiceSessionId;
  const connectionEpoch = ledger.currentSessionConnection(sessionId)!.connectionEpoch;
  const report = (id: string, text: string) =>
    runtime.appendEvent(sessionId, connectionEpoch, {
      eventId: id,
      source: "operator",
      ingestionPolicy: "eligible",
      type: "AssistantTurnFinal",
      payload: { turnId: id, text },
    });
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    say("input", "My sister lands on Friday.", 100);
    await timers.until(() => kept().length === 1);
    say("input", "And tell her that", 900);
    say("output", "I will.", 1_000);
    await timers.pass(80);
    say("input", "Bring milk too.", 1_500);
    await timers.until(() => kept().length === 2);
    report("oven", "The oven is repaired.");
    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    await timers.pass(10);
    report("cake", "The cake is ordered.");

    const next = call("POST");
    await timers.pass(1_000);
    expect((await timers.through(next)).ok).toBe(true);
    say("input", "Is the fair on?", 100);
    say("output", "It opens at ten.", 200);
    await timers.until(() => kept().includes("It opens at ten."));
    lastWords.resolve();
    await timers.until(() => kept().includes("I will."));
    say("input", "Good, book it.", 900);
    await timers.until(() => kept().includes("Good, book it."));

    const said = [
      "My sister lands on Friday.",
      "And tell her that",
      "I will.",
      "Bring milk too.",
      "The oven is repaired.",
      "The cake is ordered.",
      "Is the fair on?",
      "It opens at ten.",
      "Good, book it.",
    ];
    expect(kept()).not.toEqual(said);
    ledger.commitCommand({
      protocolVersion: 1,
      sessionId,
      provider: "openai",
      connectionEpoch,
      eventId: "book",
      commandId: "book",
      taskId: "book",
      source: "openai",
      ingestionPolicy: "eligible",
      createdAt: new Date().toISOString(),
      type: "TaskSteer",
      payload: { instruction: "Book it", includeTranscriptTail: true },
    });
    // Her "I will." was still kept back when they spoke on, and a request says so in that place.
    const marked = said.toSpliced(3, 0, HIDDEN_QUESTION);
    expect(texts(ledger.taskDispatchForCommand("book")!.transcriptTail!.items)).toEqual(marked);
    expect(texts(ledger.transcriptTailNow("book")!.items)).toEqual(marked);
    // What they add to it on the same call is there for whoever asks for that.
    say("input", "Make it two tickets.", 1_300);
    await timers.until(() => kept().includes("Make it two tickets."));
    expect(texts(ledger.transcriptTailNow("book")!.items)).toEqual(marked);
    expect(ledger.messageRequest("book", 1000)).toMatchObject({
      instruction: "Is the fair on?\nGood, book it.\nMake it two tickets.",
      hasNewSpeech: true,
    });
    said.push("Make it two tickets.");
    expect(texts(readBtwContextSnapshot(ledger.database, sessionId))).toEqual(said);

    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    expect((await timers.through(call("POST"))).ok).toBe(true);
    const places = said.map((text) => created[2]!.lastIndexOf(text));
    expect(places).not.toContain(-1);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
  } finally {
    lastWords.resolve();
    await close();
  }
});

test("a phone call cannot take the session of an app call before its last words are settled", async () => {
  using timers = stoppedClock();
  const lastWords = Promise.withResolvers<void>();
  const { call, say, kept, runtime, ids, close } = await conversation({
    judgeScreen: async () => {
      await lastWords.promise;
      return "ordinary";
    },
  });
  const sessionId = ids().voiceSessionId;
  const phone = { sessionChannel: "phone_call", callDirection: "inbound" } as const;
  const line = await ControlSocket.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    expect((await timers.over(call("POST", phone))).ok).toBe(false);
    say("input", "Yes, do that.", 100);
    expect((await timers.through(call("DELETE"))).ok).toBe(true);

    const taken = call("POST", phone);
    await timers.pass(1_000);
    expect((await timers.over(taken)).ok).toBe(false);
    expect(runtime.phoneLineControl.sessionDeviceId(sessionId)).toBeNull();
    line.send({
      type: "resume",
      sessionId,
      provider: "openai",
      owner: "desktop",
      afterSequence: 0,
      ...phone,
    });
    await timers.until(() => line.messages.length > 0);
    expect(line.messages[0]!.type).toBe("error");
    expect(runtime.phoneTrustGate(sessionId)).toBeUndefined();

    lastWords.resolve();
    await timers.until(() => kept().length === 1);
    expect(kept()).toEqual(["Yes, do that."]);
    expect((await timers.through(call("POST", phone))).ok).toBe(true);
  } finally {
    lastWords.resolve();
    line.close();
    await close();
  }
});

/** Until the function it returns is called, it is open whether words hold the passphrase. */
const holdCheck = () => {
  let checked = Promise.withResolvers<void>();
  let isAsked = false;
  const check = spyOn(PhoneLinePassphraseStore.prototype, "scrubPassphrase");
  check.mockImplementation(async (text) => {
    isAsked = true;
    await checked.promise;
    return text;
  });
  onTestFinished(() => {
    checked.resolve();
    check.mockRestore();
  });
  /** Ends the check that is held, and holds the next one. */
  const finishOne = () => {
    const { resolve } = checked;
    checked = Promise.withResolvers<void>();
    isAsked = false;
    resolve();
  };
  return { finish: () => checked.resolve(), finishOne, isAsked: () => isAsked };
};

test("an app call cannot take the session of a phone call before its last words are settled", async () => {
  using timers = stoppedClock();
  const check = holdCheck();
  const { call, say, kept, runtime, ids, close } = await conversation({
    judgeScreen: async () => "ordinary",
  });
  const sessionId = ids().voiceSessionId;
  const phone = { sessionChannel: "phone_call", callDirection: "inbound" } as const;
  try {
    expect((await timers.through(call("POST", phone))).ok).toBe(true);
    const gate = runtime.phoneTrustGate(sessionId);
    expect(gate).toBeDefined();
    expect((await timers.over(call("POST"))).ok).toBe(false);
    expect(runtime.phoneTrustGate(sessionId)).toBe(gate);
    say("input", "The code is on the blue card.", 100);
    await timers.until(check.isAsked);
    expect((await timers.through(call("DELETE"))).ok).toBe(true);

    expect((await timers.over(call("POST"))).ok).toBe(false);

    check.finish();
    await timers.until(() => runtime.openCall(sessionId) === undefined);
    // Words from the phone line are never taken for the owner's own.
    expect(kept()).toEqual([]);
    expect((await timers.through(call("POST"))).ok).toBe(true);
  } finally {
    check.finish();
    await close();
  }
});

test.each(["and the line hangs up", "and no hang-up follows"])(
  "an app call waits for the last words of a phone call she ended herself, %s",
  async (ending) => {
    using timers = stoppedClock();
    const check = holdCheck();
    const { call, say, kept, runtime, ledger, ids, close } = await conversation({
      judgeScreen: async () => "ordinary",
    });
    const { voiceSessionId: sessionId } = ids();
    const phone = { sessionChannel: "phone_call", callDirection: "inbound" } as const;
    const spoken = () =>
      ledger.replay(sessionId, 0).events.filter(({ type }) => type === "UserTurnFinal");
    try {
      expect((await timers.through(call("POST", phone))).ok).toBe(true);
      say("input", "The code is on the blue card.", 100);
      await timers.until(check.isAsked);
      expect(spoken()).toEqual([]);
      const ended = runtime.invokePhoneCallTool({
        ...ids(),
        sessionId,
        name: "end_phone_call",
        arguments: { reason: "Goodbye" },
      });
      expect(await timers.through(ended)).toMatchObject({ ok: true });
      if (ending === "and the line hangs up")
        expect((await timers.through(call("DELETE"))).ok).toBe(true);

      expect((await timers.over(call("POST"))).ok).toBe(false);

      check.finish();
      await timers.until(() => runtime.openCall(sessionId)?.isSettled !== false);
      // Those of a phone call are written a moment after that, once they were checked for secrets.
      await timers.until(() => spoken().length > 0);
      // They are the caller's, so they are never taken for the owner's own.
      expect(spoken().map(({ ingestionPolicy }) => ingestionPolicy)).toEqual(["exclude"]);
      expect(kept()).toEqual([]);
      expect((await timers.through(call("POST"))).ok).toBe(true);
      expect(runtime.sessionTrustTier(sessionId)).toBe("owner");
    } finally {
      check.finish();
      await close();
    }
  },
);

const inbound = { sessionChannel: "phone_call", callDirection: "inbound" } as const;
const ownerCall = { ...inbound, callerNumber: "+34600555014" };
/** What anybody said, as the ledger has it. */
const saidIn = ({ ledger, ids }: Awaited<ReturnType<typeof conversation>>) =>
  ledger
    .replay(ids().voiceSessionId, 0)
    .events.flatMap((event) =>
      event.type === "UserTurnFinal" ? [[event.payload.text, event.ingestionPolicy]] : [],
    );

test.each(["she hangs up", "the line hangs up"])(
  "an app call does not start before the last words of a phone call are saved, when %s",
  async (ending) => {
    using timers = stoppedClock();
    const check = holdCheck();
    const talk = await conversation({ judgeScreen: async () => "ordinary" });
    const { call, say, runtime, ids, close } = talk;
    const { voiceSessionId: sessionId } = ids();
    try {
      expect((await timers.through(call("POST", inbound))).ok).toBe(true);
      say("input", "The code is on the blue card.", 100);
      await timers.until(check.isAsked);
      const ended = runtime.invokePhoneCallTool({
        ...ids(),
        sessionId,
        name: "end_phone_call",
        arguments: { reason: "Goodbye" },
      });
      if (ending === "she hangs up") await timers.through(ended);
      else expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect((await timers.over(call("POST"))).ok).toBe(false);

      check.finish();
      await timers.until(() => runtime.openCall(sessionId)?.isSettled !== false);
      expect(saidIn(talk)).toEqual([["The code is on the blue card.", "exclude"]]);
      expect((await timers.through(call("POST"))).ok).toBe(true);
    } finally {
      check.finish();
      await close();
    }
  },
);

test.each(["inbound", "outbound"] as const)(
  "what the other person said as the line of an %s call dropped is saved as they said it",
  async (callDirection) => {
    using timers = stoppedClock();
    const talk = await conversation({
      judgeScreen: async () => "ordinary",
      othersHaveScreen: true,
    });
    const { call, say, close } = talk;
    try {
      expect((await timers.through(call("POST", { ...inbound, callDirection }))).ok).toBe(true);
      say("input", "The code is on the blue card.", 100);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      await timers.until(() => saidIn(talk).length > 0);
      expect(saidIn(talk)).toEqual([["The code is on the blue card.", "exclude"]]);
    } finally {
      await close();
    }
  },
);

test("an app call that waits for last words goes on once they are checked and saved", async () => {
  using timers = stoppedClock();
  const check = holdCheck();
  const talk = await conversation({ judgeScreen: async () => "ordinary" });
  const { call, say, end, close } = talk;
  try {
    expect((await timers.through(call("POST", inbound))).ok).toBe(true);
    say("input", "The code is on the blue card.", 100);
    await timers.until(check.isAsked);
    end();
    const sleep = spyOn(Bun, "sleep");
    onTestFinished(() => sleep.mockRestore());
    const next = call("POST");
    // It has reached the daemon once that waits, for a second at most.
    await timers.until(() => sleep.mock.calls.some(([ms]) => ms === 1_000));
    check.finish();
    expect((await timers.through(next)).ok).toBe(true);
    expect(saidIn(talk)).toEqual([["The code is on the blue card.", "exclude"]]);
  } finally {
    check.finish();
    await close();
  }
});

test("an app call waits as well for what is said on the phone while it already waits", async () => {
  using timers = stoppedClock();
  const check = holdCheck();
  const talk = await conversation({ judgeScreen: async () => "ordinary" });
  const { call, say, end, close } = talk;
  try {
    expect((await timers.through(call("POST", inbound))).ok).toBe(true);
    say("input", "The code is on the blue card.", 100);
    await timers.until(check.isAsked);
    const sleep = spyOn(Bun, "sleep");
    onTestFinished(() => sleep.mockRestore());
    const next = call("POST");
    await timers.until(() => sleep.mock.calls.some(([ms]) => ms === 1_000));
    // The line is still up. They add something and hang up.
    say("input", "It is under the lamp.", 2_000);
    end();
    check.finishOne();
    await timers.until(check.isAsked);
    await timers.pass(5);
    check.finish();
    expect((await timers.through(next)).ok).toBe(true);
    expect(saidIn(talk)).toEqual([
      ["The code is on the blue card.", "exclude"],
      ["It is under the lamp.", "exclude"],
    ]);
  } finally {
    check.finish();
    await close();
  }
});

test("a check that never ends does not keep the session or the passphrase from other calls", async () => {
  using timers = stoppedClock();
  const directory = mkdtempSync(join(tmpdir(), "overseer-phone-check-"));
  let isHeld = false;
  let held = 0;
  const phoneLinePassphrase = new PhoneLinePassphraseStore(directory, (path) =>
    isHeld ? (held++, new Promise(() => {})) : readFile(path),
  );
  await phoneLinePassphrase.setPassphrase("blue lanterns");
  const errors: unknown[] = [];
  const talk = await conversation({
    judgeScreen: async () => "ordinary",
    onError: (error) => errors.push(error),
    personaId: "marta",
    phoneLinePassphrase,
  });
  onTestFinished(async () => {
    await talk.close();
    rmSync(directory, { recursive: true });
  });
  const { call, say, runtime, ids, ledger, sent } = talk;
  const { voiceSessionId: sessionId } = ids();
  const { revision, ...settings } = ledger.phoneLineSettings();
  ledger.setPhoneLineSettings(revision, {
    ...settings,
    ownerPhoneNumbers: [ownerCall.callerNumber],
    askOwnerPassphrase: true,
  });
  expect((await timers.through(call("POST", ownerCall))).ok).toBe(true);
  const { callId } = runtime.phoneTrustGate(sessionId)!;

  isHeld = true;
  say("input", "Blue lanterns.", 100);
  await timers.until(() => held === 1);
  await timers.over(Bun.sleep(10_000));
  await timers.until(() => errors.length > 0);
  expect(runtime.phoneTrustGate(sessionId)).toMatchObject({
    authState: "owner_locked",
    attemptsUsed: 0,
  });
  expect(sent.join()).toContain(buildOwnerUncheckedAttemptPrompt("es-ES"));

  say("input", "Blue lanterns, I said.", 2_000);
  await timers.until(() => held === 2);
  expect((await timers.through(call("DELETE"))).ok).toBe(true);
  expect((await timers.over(call("POST"))).ok).toBe(false);
  await timers.over(Bun.sleep(10_000));
  await timers.until(() => runtime.openCall(sessionId)?.isSettled !== false);
  // Each names the call, once for each time that something was said.
  expect(errors.map(String)).toEqual(
    Array(2).fill(`Error: The owner passphrase could not be checked on ${callId}`),
  );
  const redacted = [REDACTED_PASSPHRASE_MARKER, "exclude"];
  expect(saidIn(talk)).toEqual([redacted, redacted]);
  expect((await timers.through(call("POST"))).ok).toBe(true);
  expect((await timers.through(call("DELETE"))).ok).toBe(true);

  isHeld = false;
  expect((await timers.through(call("POST", ownerCall))).ok).toBe(true);
  expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
  say("input", "Blue lanterns.", 100);
  await timers.until(() => runtime.sessionAuthState(sessionId) === "owner_unlocked");
});

/** The provider answers the first call at once, and the second only when it is told to. */
const secondHeld = () => {
  const [asked, answered] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let calls = 0;
  const answer = () => (++calls === 1 ? undefined : (asked.resolve(), answered.promise));
  return { answer, isAsked: asked.promise, letAnswer: () => answered.resolve() };
};

describe("the passphrase that was said last on a phone call", () => {
  const desktopAttemptId = "2b0f6f0c-5d0e-4c56-9a43-0f2b8f1d7a11";
  /** The owner says something on a locked call, and what is said there is checked only when told. */
  const lockedCall = async (
    timers: ReturnType<typeof stoppedClock>,
    {
      isRight = true,
      judged,
      answer,
      named = { desktopAttemptId },
    }: Pick<Parameters<typeof conversation>[0], "answer"> & {
      isRight?: boolean;
      named?: object;
      judged?: Promise<void>;
    } = {},
  ) => {
    const store = PhoneLinePassphraseStore.prototype;
    const checked = Promise.withResolvers<void>();
    const asked: string[] = [];
    const has = spyOn(store, "hasPassphrase").mockImplementation(async () => true);
    const scrub = spyOn(store, "scrubPassphrase").mockImplementation(async (text) => text);
    const verify = spyOn(store, "verifySpokenUtterance").mockImplementation(async (text) => {
      asked.push(text);
      await checked.promise;
      return isRight;
    });
    let isJudged = false;
    const errors: unknown[] = [];
    const talk = await conversation({
      onError: (error) => errors.push(error),
      judgeScreen: async () => {
        isJudged = true;
        await judged;
        return "ordinary";
      },
      // What is said reaches the check only once it is judged.
      mayUseComputer: judged !== undefined,
      othersHaveScreen: judged !== undefined,
      answer,
    });
    onTestFinished(async () => {
      checked.resolve();
      await talk.close();
      for (const spy of [has, scrub, verify]) spy.mockRestore();
    });
    const { ledger, runtime, call, say, ids } = talk;
    const { revision, ...settings } = ledger.phoneLineSettings();
    ledger.setPhoneLineSettings(revision, {
      ...settings,
      ownerPhoneNumbers: [ownerCall.callerNumber],
      askOwnerPassphrase: true,
    });
    const { voiceSessionId: sessionId } = ids();
    const start = async (extra: object = {}) => {
      expect((await timers.over(call("POST", { ...ownerCall, ...extra }))).ok).toBe(true);
      expect(runtime.sessionAuthState(sessionId)).toBe("owner_locked");
    };
    await start(named);
    say("input", "Blue lanterns at noon.", 100);
    await timers.until(() => (judged ? isJudged : asked.length === 1));
    return {
      ...talk,
      errors,
      asked,
      start,
      state: () => runtime.sessionAuthState(sessionId),
      attempts: () => runtime.phoneTrustGate(sessionId)?.attemptsUsed,
      /** The check ends, and what follows from it has happened. */
      finish: async () => {
        checked.resolve();
        await timers.until(() => runtime.openCall(sessionId)?.isSettled !== false);
      },
    };
  };

  test("does not unlock the next one, which can be unlocked by itself", async () => {
    using timers = stoppedClock();
    const { end, start, finish, state, say } = await lockedCall(timers);
    end();
    await start();
    await finish();
    expect(state()).toBe("owner_locked");
    say("input", "Blue lanterns at noon.", 100);
    await timers.until(() => state() === "owner_unlocked");
  });

  test("does not unlock the next one while that is being set up", async () => {
    using timers = stoppedClock();
    const { answer, isAsked, letAnswer } = secondHeld();
    const { call, end, finish, state } = await lockedCall(timers, { answer });
    end();
    const next = call("POST", ownerCall);
    await timers.over(isAsked);
    await finish();
    expect(state()).toBe("owner_locked");
    letAnswer();
    expect((await timers.through(next)).ok).toBe(true);
    expect(state()).toBe("owner_locked");
  });

  test("counts as an attempt on the next one if it was wrong", async () => {
    using timers = stoppedClock();
    const { end, start, finish, state, attempts } = await lockedCall(timers, { isRight: false });
    end();
    await start();
    expect(attempts()).toBe(0);
    await finish();
    expect(state()).toBe("owner_locked");
    expect(attempts()).toBe(1);
  });

  test.each(["is being set up", "is up"])(
    "does not unlock the next one if it is checked only when that %s",
    async (when) => {
      using timers = stoppedClock();
      const verdict = Promise.withResolvers<void>();
      const { answer, isAsked, letAnswer } = secondHeld();
      const { call, asked, finish, state } = await lockedCall(timers, {
        judged: verdict.promise,
        answer,
      });
      expect((await timers.through(call("DELETE", { desktopAttemptId }))).ok).toBe(true);
      expect(state()).toBeUndefined();
      const next = call("POST", ownerCall);
      await timers.over(isAsked);
      expect(state()).toBe("owner_locked");
      if (when === "is up") {
        letAnswer();
        expect((await timers.through(next)).ok).toBe(true);
      }
      verdict.resolve();
      await timers.until(() => asked.length === 1);
      await finish();
      expect(state()).toBe("owner_locked");
      letAnswer();
      expect((await timers.through(next)).ok).toBe(true);
      expect(state()).toBe("owner_locked");
    },
  );

  test("unlocks its own call", async () => {
    using timers = stoppedClock();
    const { finish, state, errors } = await lockedCall(timers);
    await finish();
    expect(state()).toBe("owner_unlocked");
    // The check has ended, so nothing complains later that it did not.
    await timers.over(Bun.sleep(30_000));
    expect(errors).toEqual([]);
  });

  const mediaLost = { desktopAttemptId, reason: "media-recovery" };

  test.each(["before", "after"])("unlocks its own call %s that got its new media", async (when) => {
    using timers = stoppedClock();
    const { call, start, finish, state } = await lockedCall(timers);
    expect((await timers.through(call("DELETE", mediaLost))).ok).toBe(true);
    if (when === "after") await start({ desktopAttemptId });
    await finish();
    expect(state()).toBe("owner_unlocked");
  });

  test.each(["before", "during", "after"])(
    "does not unlock the next one %s its setup if neither names its call",
    async (when) => {
      using timers = stoppedClock();
      const { answer, isAsked, letAnswer } = secondHeld();
      const { call, finish, state } = await lockedCall(timers, { answer, named: {} });
      expect((await timers.through(call("DELETE", { reason: "media-recovery" }))).ok).toBe(true);
      if (when === "before") await finish();
      const next = call("POST", ownerCall);
      await timers.over(isAsked);
      if (when === "during") await finish();
      letAnswer();
      expect((await timers.through(next)).ok).toBe(true);
      if (when === "after") await finish();
      expect(state()).toBe("owner_locked");
    },
  );

  test("unlocks its own call if the app reports only later that the line died", async () => {
    using timers = stoppedClock();
    const { call, end, finish, state, created } = await lockedCall(timers);
    end();
    await finish();
    expect(state()).toBe("owner_unlocked");
    expect((await timers.through(call("DELETE", mediaLost))).ok).toBe(true);
    const resumed = call("POST", { ...ownerCall, desktopAttemptId });
    expect((await timers.over(resumed)).ok).toBe(true);
    expect(created).toHaveLength(2);
    expect(state()).toBe("owner_unlocked");
  });

  test.each([{}, { desktopAttemptId: "6f7de0b8-55f2-4b7e-8f0a-4c9f6a3d2b22" }])(
    "leaves nothing open for the next one if it was right on a line that had died (%p)",
    async (next) => {
      using timers = stoppedClock();
      const { end, finish, start } = await lockedCall(timers);
      end();
      await finish();
      // `start` expects the new call to be locked.
      await start(next);
    },
  );
});

test("a phone call whose line died without a hang-up is over once its last words are settled", async () => {
  using timers = stoppedClock();
  const check = holdCheck();
  const { call, say, end, kept, created, runtime, ids, close } = await conversation({
    judgeScreen: async () => "ordinary",
  });
  const sessionId = ids().voiceSessionId;
  const phone = { sessionChannel: "phone_call", callDirection: "inbound" } as const;
  try {
    expect((await timers.through(call("POST", phone))).ok).toBe(true);
    say("input", "The code is on the blue card.", 100);
    await timers.until(check.isAsked);
    end();
    expect((await timers.over(call("POST"))).ok).toBe(false);

    check.finish();
    await timers.until(() => runtime.openCall(sessionId)?.isSettled !== false);
    expect((await timers.through(call("POST"))).ok).toBe(true);
    // The gate of the caller went with the call, so this one starts as the owner's own.
    const isForOwner = created.map((body) => body.includes("Current owner standing instructions"));
    expect(isForOwner).toEqual([false, true]);
    expect(runtime.phoneTrustGate(sessionId)).toBeUndefined();
    expect(runtime.sessionTrustTier(sessionId)).toBe("owner");
    say("input", "Good morning.", 100);
    await timers.until(() => kept().length === 1);
    expect(kept()).toEqual(["Good morning."]);
  } finally {
    check.finish();
    await close();
  }
});

/** Beside the computer, words are recorded only once they are judged. */
const stopWhileOpen = async (timers: ReturnType<typeof stoppedClock>, { hungUp = false } = {}) => {
  const verdict = Promise.withResolvers<"ordinary" | "screen">();
  let isAsked = false;
  const talk = await conversation({
    judgeScreen: () => ((isAsked = true), verdict.promise),
    mayUseComputer: true,
  });
  onTestFinished(() => talk.ledger.close());
  expect((await timers.through(talk.call("POST"))).ok).toBe(true);
  talk.say("input", "Is the fair on?", 100);
  await timers.until(() => isAsked);
  if (hungUp) expect((await timers.through(talk.call("DELETE"))).ok).toBe(true);
  expect(talk.kept()).toEqual([]);
  let isDone = false;
  const stopped = talk.runtime.close().then(() => (isDone = true));
  await timers.pass(5);
  expect(isDone).toBe(false);
  return { ...talk, verdict, stopped, isDone: () => isDone };
};

describe("a daemon that stops while words are still open", () => {
  test.each([{ hungUp: false }, { hungUp: true }])(
    "waits for their verdict and keeps them (%p)",
    async (how) => {
      using timers = stoppedClock();
      const { verdict, stopped, kept, call } = await stopWhileOpen(timers, how);
      expect((await call("POST")).ok).toBe(false);
      verdict.resolve("ordinary");
      await stopped;
      expect(kept()).toEqual(["Is the fair on?"]);
    },
  );

  test.each([{ mayUseComputer: false }, { mayUseComputer: true }])(
    "saves what was said on the phone once it was checked for the passphrase (%p)",
    async ({ mayUseComputer }) => {
      using timers = stoppedClock();
      const check = holdCheck();
      const verdict = Promise.withResolvers<"ordinary">();
      let isJudged = false;
      const talk = await conversation({
        judgeScreen: () => ((isJudged = true), verdict.promise),
        mayUseComputer,
        othersHaveScreen: mayUseComputer,
      });
      onTestFinished(() => talk.ledger.close());
      expect((await timers.through(talk.call("POST", inbound))).ok).toBe(true);
      talk.say("input", "Is the fair on?", 100);
      // Beside the computer, words are checked only once they are judged, which is after the stop here.
      await timers.until(() => (mayUseComputer ? isJudged : check.isAsked()));
      let isDone = false;
      const stopped = talk.runtime.close().then(() => (isDone = true));
      await timers.pass(5);
      verdict.resolve("ordinary");
      await timers.until(check.isAsked);
      await timers.pass(5);
      expect(isDone).toBe(false);
      check.finish();
      await stopped;
      expect(saidIn(talk)).toEqual([["Is the fair on?", "exclude"]]);
    },
  );

  test("waits for five seconds and no longer", async () => {
    using timers = stoppedClock();
    const { stopped, kept, isDone } = await stopWhileOpen(timers);
    jest.advanceTimersByTime(4_900);
    await timers.pass(5);
    expect(isDone()).toBe(false);
    jest.advanceTimersByTime(100);
    await stopped;
    expect(kept()).toEqual([]);
  });
});

test("a daemon stops at once when no words are open", async () => {
  using timers = stoppedClock();
  const { call, say, kept, runtime, ledger } = await conversation({
    judgeScreen: async () => "ordinary",
  });
  expect((await timers.through(call("POST"))).ok).toBe(true);
  say("input", "Is the fair on?", 100);
  await timers.until(() => kept().length === 1);
  // No time passes any more.
  await runtime.close();
  ledger.close();
});

for (const mode of ["Mac", "camera", "screen"] as const)
  test.each(["unsure", "failed"] as const)(
    `a ${mode} look and the owner's budget survive a prior %s judgment`,
    async (verdict) => {
      using timers = stoppedClock();
      const camera = mode === "camera" ? { on: false } : undefined;
      const first = "I talked to my sister today.";
      const budget = "What does this offer say? My limit is 400 euros.";
      const offer = "North Quay wants €425 from 8 to 11 June.";
      const later = "Your dentist appointment is on Friday.";
      let judgments = 0;
      const host = await conversation({
        ...(camera && { camera }),
        mayUseComputer: mode === "Mac",
        classify: async ({ dialogue }) => {
          const words = dialogue.at(-1)!.text;
          return words === first ? "unsure" : words === budget ? "visual" : "none";
        },
        judgeScreen: async ({ dialogue }) => {
          if (dialogue.at(-1)!.text !== first) return "ordinary";
          judgments++;
          if (verdict === "failed") throw new Error("No verdict");
          return "unsure";
        },
      });
      try {
        expect((await timers.through(host.call("POST"))).ok).toBe(true);
        if (camera) camera.on = true;
        for (const [at, role, words] of [
          [100, "input", first],
          [500, "input", budget],
          [700, "output", offer],
          [1000, "input", "When is my dentist appointment?"],
          [1200, "output", later],
        ] as const) {
          host.say(role, words, at);
          await timers.pass(100);
        }
        await timers.through(host.call("DELETE"));
        expect(judgments).toBeGreaterThan(0);
        const { voiceSessionId, providerSessionId } = host.ids();
        const sources = (role: "user" | "assistant", at: number) =>
          recordedSources(
            host.ledger.database,
            voiceSessionId,
            voiceTurnId(providerSessionId, role, at),
          );
        expect(sources("user", 500)).toEqual([]);
        expect(sources("assistant", 700)).toMatchObject([{ kind: "shown" }]);
        const saved = host.remember();
        expect((await timers.through(host.call("POST"))).ok).toBe(true);
        for (const words of [first, budget, offer, later]) {
          expect(saved).toContain(words);
          expect(host.created[1]).toContain(words);
        }
      } finally {
        await host.close();
      }
    },
  );

test.each(["screen", "ordinary"] as const)(
  "the next call hears the answer after either verdict on a camera call (%s)",
  async (verdict) => {
    using timers = stoppedClock();
    const camera = { on: false };
    const { call, say, kept, created, close } = await conversation({
      judgeScreen: async () => verdict,
      camera,
    });
    try {
      expect((await timers.through(call("POST"))).ok).toBe(true);
      camera.on = true;
      say("input", "What does COBALT mean there?", 100);
      say("output", "COBALT is the blue one.", 200);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect(camera.on).toBe(false);
      expect((await timers.through(call("POST"))).ok).toBe(true);
      expect(kept()).toEqual(["What does COBALT mean there?", "COBALT is the blue one."]);
      expect(created[1]).toContain("COBALT is the blue one.");
      expect(created[1]).toContain("What does COBALT mean there?");
    } finally {
      await close();
    }
  },
);

describe("a call that goes on", () => {
  const before = ["Is the fair on?", "It opens at ten."] as const;
  const after = ["And the market?", "That opens at noon."] as const;
  const look = ["What does COBALT mean there?", "COBALT is the blue one."] as const;
  const next = ["Good morning.", "Morning!"] as const;

  const kinds = [
    "nothing",
    "screen",
    "analysis",
    "kept-out",
    "unknown",
    "early reset",
    "reset",
    "an ordinary verdict",
    "a screen verdict",
    "an unsure verdict",
    "no verdict yet",
  ] as const;
  const outcome = (lost: string, what: (typeof kinds)[number]) => {
    if (what.endsWith("reset")) return [];
    // Only a lost connection ends Analysis Mode here.
    if (what === "analysis" && lost === "nothing") return before;
    if (what === "nothing") return [...before, ...after];
    if (what === "no verdict yet" && lost === "daemon") return [...before, ...after];
    if (what === "screen" || what.includes("verdict")) return [...before, ...look, ...after];
    return [...before, after[0]];
  };

  test.each(
    ["media", "daemon", "nothing"].flatMap((lost) => kinds.map((what) => [lost, what] as const)),
  )("(lost: %s) keeps out only what it holds: %s", async (lost, what) => {
    using timers = stoppedClock();
    const isJudged = what.includes("verdict");
    const verdict = Promise.withResolvers<"ordinary">();
    const options: Parameters<typeof conversation>[0] = {
      judgeScreen: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== look[0]) return "ordinary";
        if (what === "no verdict yet") return verdict.promise;
        if (what === "a screen verdict") return "screen";
        return what === "an unsure verdict" ? "unsure" : "ordinary";
      },
      classify: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== look[0]) return "none";
        if (isJudged) return "unsure";
        return what === "analysis" ? "analysis" : "visual";
      },
    };
    let host = await conversation(options);
    let at = 0;
    const speak = async ([question, answer]: readonly [string, string]) => {
      host.say("input", question, (at += 1_000));
      await timers.pass(80);
      host.say("output", answer, at + 500);
      await timers.pass(80);
    };
    const attempt = { desktopAttemptId: crypto.randomUUID() };
    const call = async (method: "POST" | "DELETE", extra: object) =>
      expect((await timers.through(host.call(method, extra))).ok).toBe(true);
    try {
      await call("POST", attempt);
      if (what !== "early reset") await speak(before);
      if (what.endsWith("reset")) await timers.until(host.reset());
      if (what === "screen" || what === "analysis" || isJudged) await speak(look);
      if (what === "kept-out" || what === "unknown")
        host.gateway.addBackground({
          ...host.ids(),
          brief: "The locker code is 4417",
          ...(what === "kept-out" && { sources: what }),
        });

      if (lost === "media") await call("DELETE", { ...attempt, reason: "media-recovery" });
      if (lost === "daemon") {
        await timers.over(host.stop());
        host = await conversation({ ...options, goesOn: host });
      }
      const heard = host.remember();
      if (lost !== "nothing") {
        // A connection that takes over does not wait for a late verdict for long.
        const answered = call("POST", attempt);
        await timers.pass(1_100);
        await answered;
        expect(host.created).toHaveLength(2);
      }
      await speak(after);
      if (lost !== "daemon") verdict.resolve("ordinary");
      await timers.pass(80);
      await call("DELETE", attempt);
      heard.push(...host.remember());
      const saved: readonly string[] = outcome(lost, what);
      expect(heard.toSorted()).toEqual(saved.toSorted());
      // A later call is not given the replies that memory does not keep, so it draws on none.
      await call("POST", { desktopAttemptId: crypto.randomUUID() });
      if (what.endsWith("reset"))
        for (const text of [...before, ...after]) expect(host.created.at(-1)).not.toContain(text);
      for (const [, reply] of [look, after])
        if (!saved.includes(reply)) expect(host.created.at(-1)).not.toContain(reply);
      await speak(next);
      await call("DELETE", {});
      expect(host.remember()).toEqual([...next]);
      expect(host.remember()).toEqual([]);
    } finally {
      await host.close();
    }
  });
});

test("a daemon stop during judgment leaves later replies eligible", async () => {
  using timers = stoppedClock();
  const options: Parameters<typeof conversation>[0] = {
    judgeScreen: ({ dialogue }) =>
      dialogue.at(-1)!.text === "What does COBALT"
        ? Promise.withResolvers<never>().promise
        : Promise.resolve("ordinary"),
    classify: async () => "none",
  };
  let host = await conversation(options);
  const attempt = { desktopAttemptId: crypto.randomUUID() };
  try {
    expect((await timers.through(host.call("POST", attempt))).ok).toBe(true);
    host.say("input", "What does COBALT", 100);
    await timers.over(host.stop());
    host = await conversation({ ...options, goesOn: host });
    expect((await timers.through(host.call("POST", attempt))).ok).toBe(true);
    host.say("input", "Is the fair on?", 200);
    await timers.pass(80);
    host.say("output", "It opens at ten.", 300);
    await timers.pass(80);
    expect((await timers.through(host.call("DELETE", attempt))).ok).toBe(true);
    expect(host.remember()).toEqual(["Is the fair on?", "It opens at ten."]);
  } finally {
    await host.close();
  }
});

test.each([
  ["is known only as the daemon stops", true],
  ["is not known by then", false],
])(
  "what she promised to words is handed over at a stop only with what they are about: it %s",
  async (_, isKnown) => {
    using timers = stoppedClock();
    const judged = Promise.withResolvers<"ordinary">();
    const said = ["What does COBALT cost by the crate?", "I'll look that up for you."] as const;
    const options: Parameters<typeof conversation>[0] = {
      judgeScreen: ({ dialogue }) =>
        dialogue.at(-1)!.text === said[0] ? judged.promise : Promise.resolve("ordinary"),
      classify: async () => "none",
      judgePromise: async () => true,
    };
    let host = await conversation(options);
    const requests = () =>
      host.ledger
        .replay(host.ids().voiceSessionId, 0)
        .events.filter(({ type }) => type === "TaskAccepted").length;
    const attempt = { desktopAttemptId: crypto.randomUUID() };
    try {
      expect((await timers.through(host.call("POST", attempt))).ok).toBe(true);
      host.say("input", said[0], 100);
      host.say("output", said[1], 200);
      const stopped = host.stop();
      if (isKnown) judged.resolve("ordinary");
      await timers.over(stopped);
      expect(requests()).toBe(isKnown ? 1 : 0);
      host = await conversation({ ...options, goesOn: host });
      expect(host.remember()).toEqual(isKnown ? [...said] : []);
    } finally {
      await host.close();
    }
  },
);

test.each(["what they are about", "whether she promised it"])(
  "a judge that tells %s only after the stop finds the ledger closed, and nothing reads it",
  async (what) => {
    using timers = stoppedClock();
    const late = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const judged = async <T>(verdict: T, isLate: boolean) => {
      if (isLate) await late.promise;
      return verdict;
    };
    const { call, say, close, runtime, ids } = await conversation({
      operator: new FakeOperator(),
      judgeScreen: () => judged("ordinary", what === "what they are about"),
      judgePromise: () => judged(true, what === "whether she promised it"),
      classify: async () => "none",
      onError: (error) => void errors.push(error),
    });
    expect((await timers.through(call("POST"))).ok).toBe(true);
    // Other work of the call still runs then.
    await runtime.handleOpenAiFunctionCall({
      ...ids(),
      providerCallId: "asked",
      name: "delegate_to_operator",
      instruction: "Count the crates",
    });
    say("input", "What does COBALT cost by the crate?", 100);
    say("output", "I'll look that up for you.", 200);
    await timers.over(close());
    late.resolve();
    await timers.pass(80);
    expect(errors).toEqual([]);
  },
);

test.each(["ordinary", "screen", "unsure"] as const)(
  "what she says waits for a verdict and is kept for ordinary speech and resolved looks (%s)",
  async (verdict) => {
    using timers = stoppedClock();
    const judged = Promise.withResolvers<void>();
    let wakes = 0;
    const { call, say, remember, close } = await conversation({
      onSpoke: () => void wakes++,
      judgeScreen: async ({ dialogue }) => {
        if (dialogue.at(-1)!.text !== "What about COBALT?") return "ordinary";
        await judged.promise;
        return verdict;
      },
      classify: async ({ dialogue }) =>
        dialogue.at(-1)!.text === "What about COBALT?" ? "unsure" : "none",
    });
    try {
      expect((await timers.through(call("POST"))).ok).toBe(true);
      for (const [at, role, text] of [
        [100, "input", "What about COBALT?"],
        [200, "output", "It is blue."],
        [300, "input", "When does the ferry leave?"],
        [400, "output", "At nine, by the blue sign."],
      ] as const) {
        say(role, text, at);
        await timers.pass(80);
      }
      expect(remember()).toEqual([]);
      wakes = 0;
      judged.resolve();
      await timers.pass(80);
      // Saving goes on without waiting for new words.
      expect(wakes).toBeGreaterThan(0);
      say("input", "Thanks.", 900);
      await timers.pass(80);
      say("output", "Any time.", 1_000);
      await timers.pass(80);
      expect((await timers.through(call("DELETE"))).ok).toBe(true);
      expect(remember()).toEqual([
        "What about COBALT?",
        "When does the ferry leave?",
        "Thanks.",
        "It is blue.",
        "At nine, by the blue sign.",
        "Any time.",
      ]);
    } finally {
      judged.resolve();
      await close();
    }
  },
);

test("the last words of a call that the provider ended are all waited for", async () => {
  using timers = stoppedClock();
  const first = Promise.withResolvers<void>();
  // One more turn fills its stretch, and the stretch then passes the turn in between.
  const long = "We walked through the orchard. ".repeat(48).trim();
  const { call, say, end, kept, remember, close } = await conversation({
    judgeScreen: async ({ dialogue }) => {
      if (dialogue.at(-1)!.text === "First to the market.") await first.promise;
      return "ordinary";
    },
  });
  try {
    expect((await timers.through(call("POST"))).ok).toBe(true);
    say("input", long, 50);
    await timers.until(() => kept().length === 1);
    say("input", "First to the market.", 100);
    await timers.pass(80);
    say("input", "Then take the train home.", 200);
    end();
    await timers.until(() => kept().length === 2);
    expect(remember()).toEqual([]);
    first.resolve();
    await timers.until(() => kept().length === 3);
    expect((await timers.through(call("DELETE"))).ok).toBe(true);
    expect(remember()).toEqual([long, "First to the market.", "Then take the train home."]);
  } finally {
    first.resolve();
    await close();
  }
});
