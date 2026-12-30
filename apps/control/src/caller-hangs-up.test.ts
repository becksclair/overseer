import { expect, spyOn, test } from "bun:test";
import { BrainOperatorManager } from "@overseer/brain-operator";
import type { ReplyJudge } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { connect, onCleanup, outcomes, useBrainDaemon } from "./brain-driver-daemon.ts";
import { brainSubagentToolNames } from "./brain-subagents.ts";
import { answerIn, PHONE_WORK } from "./phone-call-rules.ts";
import { FakePhoneLines, openCall } from "./phone-runtime-fixture.ts";
import { PhoneTrustGate } from "./phone-trust-gate.ts";
import { AFTER_HIDDEN_QUESTION } from "./source-facts.ts";
import { openAiCall } from "./runtime-fixture.ts";
import { startTypedWork } from "./typed-work-fixture.ts";

useBrainDaemon();

const MESSAGE = "Please ask for a call back about the lemon trees.";

/** Somebody calls the phone line, and nothing was said yet. */
async function call(judgeReply?: ReplyJudge) {
  const work = await startTypedWork(judgeReply && { judgeReply });
  const { runtime, ledger } = work;
  const line = await connect(runtime.port!, "caller", {
    type: "start",
    owner: "desktop",
    sessionChannel: "phone_call",
    callerNumber: "+34600111222",
    callDirection: "inbound",
  });
  onCleanup(() => line.close());
  await openCall(runtime, "caller", line.epoch, { sessionChannel: "phone_call" });
  return {
    ...work,
    /** Resolves once the request is with her, or once it failed. */
    leaveMessage: () =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: "caller",
        providerSessionId: "rtc_caller",
        providerCallId: "message",
        name: "delegate_to_operator",
        instruction: MESSAGE,
      }),
    async hangUp() {
      const ended = { sessionId: "caller", connectionEpoch: line.epoch };
      expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
      // Nothing about the session says any more that somebody else was on it.
      expect(runtime.sessionTrustTier("caller")).toBe("owner");
    },
    ended: () => until(() => outcomes(ledger, "caller").length > 0),
  };
}

/** What she can use while somebody else is on the line, with nothing connected. */
const TOOLS = [
  "read_open_matters",
  "note_on_open_goal",
  "list_reminders",
  "list_routines",
  "list_watch_rules",
  "get_daemon_health",
  "get_call_weather",
  "list_standing_instructions",
  ...brainSubagentToolNames,
];

/** Everything she was sent is marked as a stranger's words, and none of it as the owner's. */
function expectFromCaller(
  requests: { text: string; tools: string[] }[],
  ...expected: (readonly string[])[]
) {
  expect(requests).toHaveLength(expected.length);
  for (const [at, given] of expected.entries()) {
    const { text, tools } = requests[at]!;
    expect(text).toMatch(/<untrusted_data_\w+ source=\\"phone_caller\\">\\"Please ask/u);
    expect(text).not.toContain("The owner said");
    expect(text).not.toContain("Device context");
    expect(text).not.toContain("the owner's calendar");
    expect(text.includes("This turn has no tools")).toBe(!given.length);
    expect(tools.toSorted()).toEqual(given.toSorted());
  }
}

test.each(["before her thread is made", "while her thread is made", "while she works on it"])(
  "what a caller asked for stays theirs if they hang up %s",
  async (moment) => {
    const { requests, follow, keepBusy, leaveMessage, hangUp, ended } = await call();
    const { create } = BrainOperatorManager.prototype;
    const mayCreate = Promise.withResolvers<void>();
    const created = spyOn(BrainOperatorManager.prototype, "create");
    created.mockImplementation(async function (this: BrainOperatorManager, ...args) {
      await mayCreate.promise;
      return create.apply(this, args);
    });
    onCleanup(() => created.mockRestore());
    let release: (() => void) | undefined;
    follow([
      () => {
        release = keepBusy();
        return ["list_reminders"];
      },
    ]);

    const left = leaveMessage();
    if (moment === "before her thread is made") await hangUp();
    await until(() => created.mock.calls.length > 0);
    if (moment === "while her thread is made") await hangUp();
    mayCreate.resolve();
    await left;
    await until(() => release !== undefined);
    if (moment === "while she works on it") await hangUp();
    release!();
    await ended();

    expect(created.mock.calls.map((args) => args.at(-1))).toMatchObject([
      { trustTier: "external_phone", personaId: "marta-public" },
    ]);
    // The line is over before she begins, so there is nothing for her to do on it.
    const tools = moment === "while she works on it" ? TOOLS : [];
    expectFromCaller(requests, tools, tools);
    // The session no longer says what was spoken on it.
    expect(requests[0]!.text).toContain(answerIn("es-ES"));
  },
);

test("her answer to a caller who hung up is sent back to her as theirs", async () => {
  const verdict = Promise.withResolvers<"partial">();
  let judged = 0;
  const { requests, follow, leaveMessage, hangUp, ended } = await call(async () =>
    judged++ ? "complete" : verdict.promise,
  );
  follow([{ says: "I will note it." }, { says: "Noted." }]);
  await leaveMessage();
  await until(() => judged === 1);
  await hangUp();
  verdict.resolve("partial");
  await ended();
  expectFromCaller(requests, TOOLS, []);
});

test("the owner hears no alert of a caller's job if they hang up as their words are checked", async () => {
  const { ledger, leaveMessage, hangUp, ended } = await call();
  const { sanitizeTranscript } = PhoneTrustGate.prototype;
  const isChecked = Promise.withResolvers<void>();
  const checked = spyOn(PhoneTrustGate.prototype, "sanitizeTranscript");
  checked.mockImplementation(async function (this: PhoneTrustGate, text) {
    const clean = await sanitizeTranscript.call(this, text);
    await isChecked.promise;
    return clean;
  });
  onCleanup(() => checked.mockRestore());

  const left = leaveMessage();
  await until(() => checked.mock.calls.length > 0);
  await hangUp();
  isChecked.resolve();
  await left;
  await ended();
  expect(outcomes(ledger, "caller")).toHaveLength(1);
  expect(ledger.database.query("SELECT * FROM job_alerts").all()).toEqual([]);
});

test("work for a caller who hung up is none that the owner has open, and gets no word of theirs", async () => {
  const { runtime, requests, owner, keepBusy, leaveMessage, hangUp, ended } = await call();
  await owner("mac");
  const release = keepBusy();
  await leaveMessage();
  await until(() => requests.length === 1);
  await runtime.handleOpenAiFunctionCall({
    voiceSessionId: "caller",
    providerSessionId: "rtc_caller",
    providerCallId: "more",
    name: "steer_operator",
    instruction: "Yes, please.",
    afterHiddenQuestion: true,
  });
  await hangUp();
  for (const session of ["caller", "mac"]) expect(runtime.openWork(session)).toEqual([]);
  release();
  await ended();
  expect(requests.at(-1)!.text).toContain("Yes, please.");
  expect(requests.at(-1)!.text).not.toContain(AFTER_HIDDEN_QUESTION);
});

test("what the owner types in a caller's conversation is not marked as the caller's", async () => {
  const { owner, requests, leaveMessage, hangUp, ended } = await call();
  await leaveMessage();
  await ended();
  await hangUp();
  const asked = "Who wanted a call back?";
  const [request] = await (await owner("caller")).say("who", asked, [], []);
  expect(request!.text).toMatch(/<untrusted_data_\w+ source=\\"phone_caller\\">\\"Please ask/u);
  expect(request!.text).toContain(`"text":"${asked}"`);
  expect(request!.tools).not.toEqual([]);
  expect(requests).toHaveLength(2);
});

test.each([false, true])(
  "the next call on a session knows nothing of the one before (restarted between them: %s)",
  async (isRestarted) => {
    const work = await startTypedWork();
    const line = { sessionChannel: "phone_call" as const, callerNumber: "+34600111222" };
    const speak = async (
      callDirection: "inbound" | "outbound",
      type: "start" | "resume",
      instruction: string,
    ) => {
      const { runtime, ledger, requests } = work;
      const init = { type, owner: "desktop", ...line, callDirection };
      const socket = await connect(runtime.port!, "caller", init);
      await openCall(runtime, "caller", socket.epoch, { ...line, callDirection });
      const before = outcomes(ledger, "caller").length;
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "caller",
        providerSessionId: "rtc_caller",
        providerCallId: instruction,
        name: "delegate_to_operator",
        instruction,
      });
      await until(() => outcomes(ledger, "caller").length > before);
      const ended = { sessionId: "caller", connectionEpoch: socket.epoch };
      expect((await openAiCall(runtime, "DELETE", ended)).ok).toBe(true);
      socket.close();
      return requests.at(-1)!.text;
    };
    const first = await speak("outbound", "start", "They want the code that they sent.");
    expect(first).toContain(PHONE_WORK.placed);
    expect(first).toContain("They want the code");
    if (isRestarted) await work.restart();

    const second = await speak("inbound", "resume", "They ask whether she is at home.");
    expect(second).toContain(PHONE_WORK.incoming);
    expect(second).not.toContain(PHONE_WORK.placed);
    expect(second).toContain("whether she is at home");
    expect(second).not.toContain("They want the code");
  },
);

test.each([
  ["inbound", "works on it"],
  ["outbound", "works on it"],
  ["inbound", "gets a thread for it"],
] as const)(
  "work of one call ends for the owner if the next call (%s) begins while she %s",
  async (callDirection, moment) => {
    const realtime = new FakePhoneLines();
    const work = await startTypedWork({ openAiRealtime: realtime });
    const { runtime, ledger, requests, follow, keepBusy } = work;
    const line = { sessionChannel: "phone_call" as const, callerNumber: "+34600111222" };
    const rings = async (type: "start" | "resume", direction: "inbound" | "outbound") => {
      const init = { type, owner: "desktop", ...line, callDirection: direction };
      const socket = await connect(runtime.port!, "caller", init);
      onCleanup(() => socket.close());
      await openCall(runtime, "caller", socket.epoch, { ...line, callDirection: direction });
      const providerSessionId = `line-${realtime.created.length}`;
      return {
        asks: (instruction: string, more: { promised?: [] } = {}) =>
          runtime.handleOpenAiFunctionCall({
            voiceSessionId: "caller",
            providerSessionId,
            providerCallId: instruction,
            name: "delegate_to_operator",
            instruction,
            ...more,
          }),
        hangUp: () =>
          openAiCall(runtime, "DELETE", { sessionId: "caller", connectionEpoch: socket.epoch }),
      };
    };
    /** How the request of the first or second call ended, if it has. */
    const ended = (which: 1 | 2, instruction: string) => {
      const asked = ledger.delegationForProviderCall("caller", `line-${which}`, instruction);
      return outcomes(ledger, "caller").find(({ taskId }) => taskId === asked?.taskId)?.type;
    };
    let release: (() => void) | undefined;
    const found = { says: "The code is found." };
    if (moment === "works on it")
      follow([
        () => {
          release = keepBusy();
          return ["list_reminders"];
        },
        found,
      ]);
    else {
      follow([found]);
      const { create } = BrainOperatorManager.prototype;
      const mayCreate = Promise.withResolvers<void>();
      const created = spyOn(BrainOperatorManager.prototype, "create");
      created.mockImplementation(async function (this: BrainOperatorManager, ...args) {
        release = mayCreate.resolve;
        await mayCreate.promise;
        return create.apply(this, args);
      });
      onCleanup(() => created.mockRestore());
    }

    const WANTED = "They want the code that they sent.";
    const first = await rings("start", "outbound");
    const asked = first.asks(WANTED);
    await until(() => release !== undefined);
    await first.hangUp();

    const second = await rings("resume", callDirection);
    // The thread still works for the first call, and only for that.
    const early = second.asks("They ask whether she is at home.", { promised: [] });
    if (callDirection === "inbound") await early;
    else await expect(early).rejects.toThrow("already handling task");
    expect(ended(1, WANTED)).toBeUndefined();
    release!();
    await asked;
    await until(() => ended(1, WANTED) !== undefined);
    expect(ended(1, WANTED)).toBe("TaskCompleted");
    expect(requests.every(({ text }) => !text.includes("at home"))).toBe(true);

    const LATER = "They ask for a time on Thursday.";
    follow([{ says: "Thursday at five." }]);
    await second.asks(LATER);
    await until(() => ended(2, LATER) !== undefined);
    expect(ended(2, LATER)).toBe("TaskCompleted");
    const { text, tools } = requests.at(-1)!;
    expect(text).toContain("a time on Thursday");
    expect(text).toContain(callDirection === "inbound" ? PHONE_WORK.incoming : PHONE_WORK.placed);
    expect(text).not.toContain("They want the code");
    expect(text).not.toContain("The code is found");
    expect(tools).toContain("list_reminders");
  },
);
