/**
 * Who asked for a piece of work, and as whom she answers them, is settled when they ask. Their call
 * can be over before her thread is made. What counts is what she is then told, so these tests read it.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { BrainOperatorManager } from "@overseer/brain-operator";
import { kateOnCallPrompt } from "@overseer/personas";
import type { FunctionCall } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { askOwnerTool } from "./ask-owner.ts";
import { spokenWithOwner } from "./card-language.ts";
import {
  connect,
  daemonParts,
  enrollPhone,
  onCleanup,
  outcomes,
  useBrainDaemon,
} from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { answerIn, PHONE_WORK } from "./phone-call-rules.ts";
import {
  choosePersona,
  FakePhoneLines,
  openCall,
  putPhoneLineSettings,
  settledTurn,
} from "./phone-runtime-fixture.ts";
import { openAiCall } from "./runtime-fixture.ts";

useBrainDaemon();

const OWNER = "+12025550129";
const STRANGER = "+12025550188";
const PASSPHRASE = "copper maple lantern";
const RULE = "Keep receipts for the greenhouse.";
const STANDING = "Always ask for a terrace.";
const LINE = "line";
const CHAT = {
  instanceId: "openai-codex",
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "low" }],
};

/** Work that comes back with a question, and what the owner answers. */
const WHICH = "Which ferns?";
const FERNS = `call:${askOwnerTool.name} ${JSON.stringify({ question: WHICH })}`;
const ROYAL = "The royal ones.";
const USES_TOOL = "call:list_reminders {}";

/** A call on the phone line. The app and the line each have a persona of their own. */
async function call({ from = OWNER, app = "sky", line = "kate-public", chat = false } = {}) {
  const { fixture, openLedger, start } = await daemonParts(
    undefined,
    undefined,
    undefined,
    chat ? CHAT : undefined,
    undefined,
    RULE,
  );
  const ledger = openLedger("brain");
  ledger.standingInstructions.change({ action: "add", text: STANDING }, "owner");
  /** While this is there, it takes until then to tell whether words answer a question. */
  let matched: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  choosePersona(ledger, app);
  enrollPhone(ledger, "pocket");
  const startDaemon = async () => {
    const { runtime } = await start(ledger, undefined, true, undefined, undefined, {
      openAiRealtime: new FakePhoneLines(),
      async matchAnswer({ said }) {
        await matched?.promise;
        return { answered: said.startsWith(ROYAL) ? [0] : [], asksMore: said !== ROYAL };
      },
    });
    return runtime;
  };
  let runtime = await startDaemon();
  onCleanup(async () => {
    await runtime.close();
    ledger.close();
  });
  await putPhoneLineSettings(runtime, {
    inboundPersonaId: line,
    ownerPhoneNumbers: [OWNER],
    ownerNumberTestBypass: false,
    askOwnerPassphrase: true,
    ownerPassphrase: PASSPHRASE,
  });
  const bootstrap = {
    sessionChannel: "phone_call" as const,
    callerNumber: from,
    callDirection: "inbound" as const,
  };
  let phone = await connect(runtime.port!, LINE, {
    type: "start",
    owner: "desktop",
    ...bootstrap,
  });
  onCleanup(() => phone.close());
  let calls = 0;
  const providerSession = () => `line-${calls}`;
  const dial = async () => {
    await openCall(runtime, LINE, phone.epoch, bootstrap);
    calls += 1;
    const providerSessionId = providerSession();
    if (from !== OWNER) return;
    const turn = { providerSessionId, role: "user" as const, startMs: 1_000 };
    runtime.recordVoiceTurn({ ...turn, voiceSessionId: LINE, text: PASSPHRASE, sources: [] });
    await settledTurn(ledger, LINE, turn);
    expect(runtime.sessionAuthState(LINE)).toBe("owner_unlocked");
  };
  await dial();
  const requests = (words: string) =>
    fixture.requests.filter(({ lastUserText }) => lastUserText.includes(words));
  return {
    fixture,
    /** Calls the line again, in the same conversation. */
    dial,
    /** Resolves once the request is with her, waits, or failed. */
    ask: (
      instruction: string,
      extra: Partial<Pick<FunctionCall, "name" | "afterHangUp" | "isLasting">> = {},
    ) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: LINE,
        providerSessionId: providerSession(),
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction,
        ...extra,
      }),
    async hangUp() {
      const ended = { sessionId: LINE, connectionEpoch: phone.epoch };
      expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
      // The session says no more who was on it, or as whom she spoke with them.
      expect(runtime.sessionTrustTier(LINE)).toBe("owner");
    },
    /** What the owner types later in the conversation that the call has left. */
    type: (words: string) => phone.send(task(LINE, phone.epoch, crypto.randomUUID(), words)),
    asksFirst: () => until(() => ledger.waitingForAnswer(LINE).length === 1, "the question"),
    /** What they type during a call waits for the work of that call. */
    typedWaits: () =>
      until(() => ledger.queuedTaskDispatches().some(({ taskId }) => taskId.startsWith("task-"))),
    /** Answers on the card in the app. */
    answer(words: string) {
      const { taskId, asked } = ledger.waitingForAnswer(LINE)[0]!;
      phone.send({
        ...command(LINE, phone.epoch, crypto.randomUUID()),
        type: "QuestionRespond",
        taskId,
        payload: { questionId: asked.questionId, answers: [[words]] },
      });
    },
    /** Holds back which question words answer, until the function that this returns runs. */
    holdMatches() {
      matched = Promise.withResolvers<void>();
      return () => matched!.resolve();
    },
    /** Work of a call in the owner's app, which holds the operator until the fixture resumes. */
    async busyElsewhere() {
      const studio = await connect(runtime.port!, "studio", { type: "start", owner: "desktop" });
      onCleanup(() => studio.close());
      await openCall(runtime, "studio", studio.epoch);
      fixture.pause({ count: 1 });
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "studio",
        providerSessionId: "line-1",
        providerCallId: crypto.randomUUID(),
        name: "delegate_to_operator",
        instruction: "Look after the roses.",
      });
      await fixture.paused();
    },
    /** The daemon starts again, and the owner opens the conversation in the app. */
    async restart() {
      phone.close();
      const closing = runtime.close();
      fixture.resume();
      await closing;
      runtime = await startDaemon();
      phone = await connect(runtime.port!, LINE);
    },
    ended: (count = 1) => until(() => outcomes(ledger, LINE).length === count),
    /** The system prompt that went out with each request that has these words, or with each one. */
    prompts: (words = "") => requests(words).map(({ instructions }) => instructions[0]!),
    /** What came with those words, the notes for that turn too. */
    texts: (words: string) => requests(words).map(({ userBlocks }) => userBlocks.join("\n")),
    models: (words: string) => requests(words).map(({ model }) => model),
    /** What came of the last tool that she used. */
    toolResult: () => fixture.requests.at(-1)!.toolOutputs.at(-1),
  };
}

/** Holds each new thread back until it is let go. */
function holdThreads() {
  const { create } = BrainOperatorManager.prototype;
  const mayCreate = Promise.withResolvers<void>();
  const created = spyOn(BrainOperatorManager.prototype, "create");
  created.mockImplementation(async function (this: BrainOperatorManager, ...args) {
    await mayCreate.promise;
    return create.apply(this, args);
  });
  onCleanup(() => created.mockRestore());
  return {
    asked: () => until(() => created.mock.calls.length > 0),
    letGo: () => mayCreate.resolve(),
  };
}

/** Everything of the owner's own that a caller could be answered with. */
function expectForCaller(prompt: string) {
  expect(prompt).toStartWith(PHONE_WORK.role);
  expect(prompt).toContain(PHONE_WORK.incoming);
  expect(prompt).toContain(STANDING);
  for (const own of [RULE, "You are Kate", "Owner guidance", "list_plugins"])
    expect(prompt).not.toContain(own);
}

describe("somebody else calls", () => {
  test.each(["at once", "while her thread is made", "after her answer"] as const)(
    "she works for them as on their call if they hang up %s",
    async (moment) => {
      const { ask, ended, hangUp, prompts } = await call({ from: STRANGER });
      const threads = holdThreads();
      const asked = ask("Please ask for a call back about the lemon trees.");
      if (moment === "at once") await hangUp();
      await threads.asked();
      if (moment === "while her thread is made") await hangUp();
      threads.letGo();
      await asked;
      await ended();
      if (moment === "after her answer") await hangUp();
      expect(prompts()).toHaveLength(1);
      expectForCaller(prompts()[0]!);
    },
  );

  test("their thread stays theirs, also for what the owner types there later", async () => {
    const { ask, ended, hangUp, prompts, restart, texts, type } = await call({
      app: "marta",
      from: STRANGER,
    });
    const asked = ask("Please ask for a call back about the lemon trees.");
    await hangUp();
    await asked;
    await ended();
    type("Who wanted a call back?");
    await ended(2);
    await restart();
    type("And when?");
    await ended(3);
    const [first, ...later] = prompts();
    expectForCaller(first!);
    expect(later).toEqual([first!, first!]);

    // The language goes with each turn: that of the line, and then the owner's.
    const [theirs] = texts("lemon trees");
    expect(theirs).toContain(answerIn("en"));
    for (const words of ["Who wanted a call back?", "And when?"]) {
      const [typed] = texts(words);
      expect(typed).toContain(spokenWithOwner("es-ES"));
      expect(typed).not.toContain("Answer in");
    }
  });
});

describe.each([
  { app: "sky", line: "marta-public", language: "en" },
  { app: "marta", line: "kate-public", language: "es-ES" },
  { app: "renata", line: "marta-public", language: "it-IT" },
] as const)("the owner speaks $language with $app on the $line line", ({ app, line, language }) => {
  const own = kateOnCallPrompt(language);

  test.each(["before", "after"] as const)(
    "she works in the owner’s language for a last request that comes %s the hang-up",
    async (when) => {
      const { ask, ended, hangUp, prompts } = await call({ app, line });
      if (when === "after") await hangUp();
      const threads = holdThreads();
      const asked = ask("Water the tulips.", when === "after" ? { afterHangUp: true } : {});
      await threads.asked();
      if (when === "before") await hangUp();
      threads.letGo();
      await asked;
      await ended();
      expect(prompts()).toHaveLength(1);
      expect(prompts()[0]).toStartWith(own);
      expect(prompts()[0]).toContain(RULE);
    },
  );

  test("so does the thread of the chat, which helps out beside other work", async () => {
    const { ask, busyElsewhere, ended, fixture, prompts } = await call({ app, line, chat: true });
    await ask("Water the tulips.");
    await ended();
    await busyElsewhere();
    await ask("Water the ferns.");
    await ended(2);
    fixture.resume();
    expect(prompts("ferns")).toHaveLength(1);
    expect(prompts("ferns")[0]).toStartWith(own);
  });

  test("so does that thread if the owner has typed in it before", async () => {
    const { ask, busyElsewhere, dial, ended, fixture, hangUp, prompts, type } = await call({
      app,
      line,
      chat: true,
    });
    await hangUp();
    type("How are the roses?");
    await ended();
    await dial();
    await busyElsewhere();
    await ask("Water the ferns.");
    await ended(2);
    fixture.resume();
    expect(prompts("How are the roses?")).toHaveLength(1);
    expect(prompts("How are the roses?")[0]).not.toStartWith(own);
    expect(prompts("ferns")).toHaveLength(1);
    expect(prompts("ferns")[0]).toStartWith(own);
  });

  test("and what they type after that is answered as in the app, until the next call", async () => {
    const { ask, busyElsewhere, dial, ended, fixture, hangUp, prompts, type } = await call({
      app,
      line,
      chat: true,
    });
    await busyElsewhere();
    await ask("Water the ferns.");
    await ended();
    await hangUp();
    type("How are the roses?");
    await ended(2);
    await dial();
    await ask("Water the tulips.");
    await ended(3);
    fixture.resume();
    expect(prompts("ferns")[0]).toStartWith(own);
    expect(prompts("How are the roses?")).toHaveLength(1);
    expect(prompts("How are the roses?")[0]).not.toStartWith(own);
    expect(prompts("tulips")).toHaveLength(1);
    expect(prompts("tulips")[0]).toStartWith(own);
  });

  test("so does a request that still waited as the daemon stopped", async () => {
    const { ask, busyElsewhere, ended, hangUp, prompts, restart } = await call({ app, line });
    await busyElsewhere();
    await ask("Always water the ferns first.", { isLasting: true });
    await hangUp();
    expect(prompts("ferns")).toEqual([]);
    await restart();
    await ended();
    expect(prompts("ferns")).toHaveLength(1);
    expect(prompts("ferns")[0]).toStartWith(own);
  });

  /** A request that has asked in the thread that helps out. */
  const asking = async () => {
    const on = await call({ app, line, chat: true });
    await on.busyElsewhere();
    await on.ask(FERNS);
    await on.asksFirst();
    return on;
  };
  const expectOwn = (on: Awaited<ReturnType<typeof call>>, words = ROYAL) => {
    expect(on.prompts(words)).toHaveLength(1);
    expect(on.prompts(words)[0]).toStartWith(own);
  };

  describe("and she has to ask first", () => {
    test("an answer on the call reaches the thread that helps out", async () => {
      const on = await asking();
      await on.ask(ROYAL);
      await on.ended();
      on.fixture.resume();
      expectOwn(on);
    });

    test("so does one that comes once that thread helps out with something else", async () => {
      const on = await call({ app, line, chat: true });
      await on.ask(FERNS);
      await on.asksFirst();
      await on.busyElsewhere();
      await on.ask("Water the tulips.");
      await on.ended();
      await on.ask(ROYAL);
      on.fixture.resume();
      await on.ended(2);
      expectOwn(on, "tulips");
      expectOwn(on);
    });

    test("what they typed meanwhile is answered as in the app, and the request goes on as it began", async () => {
      const on = await asking();
      await on.hangUp();
      on.type("How are the roses?");
      await on.ended();
      expect(on.prompts("How are the roses?")).toHaveLength(1);
      expect(on.prompts("How are the roses?")[0]).not.toStartWith(own);
      expect(on.models("How are the roses?")).toEqual([CHAT.model]);
      on.answer(ROYAL);
      await on.ended(2);
      on.fixture.resume();
      expectOwn(on);
      expect(on.models(ROYAL)).toEqual(on.models(WHICH));
    });

    test("it still has its tools if they type something while the call goes on", async () => {
      const on = await asking();
      on.type("How are the roses?");
      await on.typedWaits();
      on.answer(USES_TOOL);
      await on.ended();
      expect(on.toolResult()).toContain('source="reminders"');
      on.fixture.resume();
      await on.ended(2);
    });

    test("so does it after a restart", async () => {
      const on = await asking();
      await on.hangUp();
      await on.restart();
      on.answer(ROYAL);
      await on.ended();
      expectOwn(on);
    });

    test.each(["delegate_to_operator", "steer_operator"] as const)(
      "what else they ask for with the answer is done as on their call, if they hang up meanwhile (%s)",
      async (name) => {
        const on = await asking();
        const letGo = on.holdMatches();
        const asked = on.ask(`${ROYAL} And water the tulips.`, { name });
        await on.hangUp();
        letGo();
        await asked;
        on.fixture.resume();
        await on.ended(2);
        expect(on.prompts("tulips")).toHaveLength(2);
        for (const prompt of on.prompts("tulips")) expect(prompt).toStartWith(own);
      },
    );
  });
});
