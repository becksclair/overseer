/**
 * Who has a note that was left for the voice, however the task and the call end: the call, the chat
 * or a later call. And that a note changes nothing else in the record.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { readSharedMessages } from "./conversation-history.ts";
import { startSession } from "./main-conversation-fixture.ts";
import {
  cleanUpRuntimeDatabases,
  FakeOperator,
  Inbox,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  taskCommand,
  voiceTask,
} from "./runtime-fixture.ts";
import { recordSources } from "./source-labels.ts";
import { t3Ledger } from "./test-support.ts";
import { voiceNoteTag } from "./voice-note.ts";

afterEach(cleanUpRuntimeDatabases);

const first = "Give the courier time from your calendar.";
const second = "Give the train time from your calendar.";
const tag = voiceNoteTag("voice-1");
/** A reply that leaves `note` for the voice, with or without words for the owner. */
const reply = (note: string, words: string) =>
  [words, `<${tag}>${note}</${tag}>`].filter(Boolean).join("\n\n");

type Run = Awaited<ReturnType<typeof callWithTask>>;

async function callWithTask({
  partial = false,
  judged,
}: { partial?: boolean; judged?: { reply: string; leftToVoice?: string }[] } = {}) {
  const operator = new FakeOperator();
  const ledger = t3Ledger(":memory:");
  const errors: unknown[] = [];
  const voice = await voiceTask(operator, {
    ledger,
    onError: (error) => void errors.push(error),
    partialReplyDelayMs: partial ? 0 : 1_000_000,
    authenticate: () => ({ kind: "admin", ownedDesktop: true }),
    ...(judged && {
      judgeReply: async (input: (typeof judged)[number]) => {
        judged.push(input);
        return "complete" as const;
      },
    }),
  });
  // A conversation that has a recap, to see whether the task takes it away.
  startSession(ledger, "friday");
  const call = { voiceSessionId: "voice-1", providerSessionId: "rtc_voice_1" };
  for (const [index, [role, text]] of (
    [
      ["user", "Please look after the kayak today."],
      ["assistant", "I will take care of the kayak right away."],
      ["user", "And find the beekeeping manual."],
      ["assistant", "I will look for the beekeeping manual."],
    ] as const
  ).entries())
    voice.runtime.recordVoiceTurn({ ...call, role, text, startMs: (index + 1) * 1_000 });
  const task = ledger.database
    .query<{ task_id: string; command_id: string }, []>(
      "SELECT task_id, command_id FROM task_dispatches",
    )
    .get()!;
  recordSources(ledger.database, "voice-1", task.task_id, []);

  const count = (type: string) => voice.types().filter((t) => t === type).length;
  const outputs = () => voice.openAiRealtime.outputs.map(({ output }) => JSON.stringify(output));
  const late = () =>
    ledger.database
      .query<{ information: string }, []>("SELECT information FROM late_outcome_candidates")
      .all()
      .map(({ information }) => information);
  const chat = () => ledger.sessionChatMessages("voice-1").messages.map(({ text }) => text);
  const send = (type: "TaskCancel", payload: object) =>
    voice.inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", voice.session.connectionEpoch, "never-mind"),
        taskId: task.task_id,
        type,
        payload,
      }),
    );
  let memory = 0;
  let up = true;

  const run = {
    ...voice,
    ledger,
    errors,
    operator,
    outputs,
    late,
    chat,
    /** The operator writes a reply, which its transcript keeps as memory reads it. */
    async say(text: string, id = `reply-${memory}`) {
      const said = count("AssistantTurnFinal");
      ledger.brainTranscripts.transcripts.commit(`voice-1/1`, {
        kind: "message",
        payload: JSON.stringify({ requests: [task.command_id], id: ++memory }),
        capture: { role: "assistant", text, sources: [] },
      });
      operatorReply(operator, id, text);
      await until(() => count("AssistantTurnFinal") > said);
    },
    /** The reply is told to the call as a part of the result. */
    async told(parts = 1) {
      await until(() => outputs().length === parts);
    },
    async finish(ended = 1) {
      operatorFinish(operator, `done-${ended}`);
      await until(() => count("TaskCompleted") === ended);
    },
    async fail() {
      const sent = operator.actions.length;
      operatorFail(operator, "failed-once");
      await until(() => operator.actions.length > sent);
    },
    async failAgain() {
      operatorFail(operator, "failed-twice");
      await until(() => count("TaskFailed") === 1);
    },
    async stop() {
      operator.emit({ kind: "cancelled", eventId: "stopped", threadId: "operator-session" });
      await until(() => count("TaskCancelled") === 1);
    },
    async neverMind() {
      send("TaskCancel", { reason: "Never mind" });
      await until(() => count("TaskCancelled") === 1);
    },
    /** A later call has been given the result, or there was nothing to give it. */
    async kept(results = 1) {
      await until(() => late().length + errors.length >= results);
    },
    async standby() {
      voice.runtime.recordVoiceStandby({ ...call, eventId: "standby", standby: true });
    },
    async askAlso() {
      await voice.runtime.handleOpenAiFunctionCall({
        ...voice.voiceCall,
        providerCallId: "second-call",
        name: "delegate_to_operator",
        instruction: "Also the train",
      });
      await until(() => operator.actions.length === 2);
    },
    async hangUp(reason?: string) {
      up = false;
      await openAiCall(voice.runtime, "DELETE", {
        sessionId: "voice-1",
        connectionEpoch: voice.session.connectionEpoch,
        ...(reason && { reason }),
      });
    },
    /** Everything but the chat and the call itself that could hold, or lose, this conversation. */
    async record() {
      if (up) await run.hangUp();
      const database = ledger.database;
      const recap = database
        .query("SELECT kind, kept_out, summary FROM context_pointers ORDER BY kind, summary")
        .all();
      const shown = database
        .query<{ episode_id: string; voice_session_id: string; started_at: string }, []>(
          "SELECT episode_id, voice_session_id, started_at FROM call_episode_summaries",
        )
        .all()
        .map((episode) =>
          ["voice-1", "friday"].map((viewer) =>
            ledger.conversation.showsRecap(viewer, {
              episodeId: episode.episode_id,
              voiceSessionId: episode.voice_session_id,
              startedAt: episode.started_at,
            }),
          ),
        );
      const shared = readSharedMessages(database, "voice-1").map(({ text }) => text);
      const captures = ledger.brainTranscripts
        .readPage({ voiceSessionId: "voice-1", threadGeneration: 1 }, 0, 20)
        .map(({ capture }) => capture?.text);
      const inbox = await Inbox.open(`ws://127.0.0.1:${voice.runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const { connectionEpoch } = await inbox.type("session");
      const calls = voice.openAiRealtime.created.length;
      await openAiCall(voice.runtime, "POST", { sessionId: "voice-1", connectionEpoch });
      await until(() => voice.openAiRealtime.created.length > calls);
      const next = voice.openAiRealtime.created.at(-1)!;
      inbox.socket.close();
      return {
        recap,
        shown,
        shared,
        captures,
        nextCall: next.contextSnapshot!.dialogue.map(({ text }) => text),
        nextTasks: next.contextSnapshot!.tasks.map(({ status }) => status),
      };
    },
  };
  return run;
}

/** How often the note reached the call, the owner's chat, and what a later call is told. */
const reached = (run: Run, note: string) => {
  const holding = (texts: readonly string[]) => texts.filter((text) => text.includes(note)).length;
  return {
    voice: holding(run.outputs()),
    chat: holding(run.chat()),
    later: holding(run.late()),
  };
};
const inCall = { voice: 1, chat: 0, later: 0 };
/** Nobody listens any more: the owner reads it now, and a later call is told. */
const toOwner = { voice: 0, chat: 1, later: 1 };
const nobody = { voice: 0, chat: 0, later: 0 };

type Scenario = {
  name: string;
  partial?: boolean;
  steps: (run: Run, words: string) => Promise<void>;
  expected: typeof inCall;
  /** The note is part of the reply as the owner reads it, so the record holds it too. */
  inReply?: boolean;
};

const scenarios: Scenario[] = [
  {
    name: "told in the call",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.finish();
      await run.told();
    },
    expected: inCall,
  },
  {
    name: "hung up before the reply",
    steps: async (run, words) => {
      await run.hangUp();
      await run.say(reply(first, words));
      await run.finish();
      await run.kept();
    },
    expected: toOwner,
    inReply: true,
  },
  {
    name: "hung up between the reply and the result",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.hangUp();
      await run.finish();
      await run.kept();
    },
    expected: toOwner,
  },
  {
    name: "hung up between the result and its delivery",
    steps: async (run, words) => {
      await run.standby();
      await run.say(reply(first, words));
      await run.finish();
      await run.hangUp();
      await run.kept();
    },
    expected: toOwner,
  },
  {
    name: "media lost between the reply and the result",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.hangUp("media-recovery");
      await run.finish();
      await run.kept();
    },
    expected: toOwner,
  },
  {
    name: "the send to the call fails",
    steps: async (run, words) => {
      run.openAiRealtime.sendFunctionOutput = async () => {
        throw new Error("The sideband send failed");
      };
      await run.say(reply(first, words));
      await run.finish();
      await until(() => run.errors.length > 0);
    },
    expected: { voice: 0, chat: 1, later: 0 },
  },
  {
    name: "a part told, then completed",
    partial: true,
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.told();
      await run.finish();
      await run.told(2);
    },
    expected: inCall,
  },
  {
    name: "a part told, then failed",
    partial: true,
    steps: async (run, words) => {
      await run.fail();
      await run.say(reply(first, words));
      // The retry is said as well.
      await run.told(2);
      await run.failAgain();
      await run.told(3);
    },
    expected: inCall,
  },
  {
    name: "a part told, then stopped by itself",
    partial: true,
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.told();
      await run.stop();
      await run.told(2);
    },
    expected: inCall,
  },
  {
    name: "a part told, then cancelled by the owner",
    partial: true,
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.told();
      await run.neverMind();
      await run.told(2);
    },
    expected: inCall,
  },
  {
    name: "a part told, then hung up, then completed",
    partial: true,
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.told();
      await run.hangUp();
      await run.finish();
      await run.kept(words ? 1 : 0);
    },
    expected: inCall,
  },
  {
    name: "cancelled by the owner",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.neverMind();
      await run.told();
    },
    expected: nobody,
  },
  {
    name: "cancelled by the owner after hanging up",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.hangUp();
      await run.neverMind();
      await run.kept();
    },
    expected: nobody,
  },
  {
    name: "stopped by itself",
    steps: async (run, words) => {
      await run.say(reply(first, words));
      await run.stop();
      await run.told();
    },
    expected: inCall,
  },
  {
    name: "failed",
    steps: async (run, words) => {
      await run.fail();
      await run.say(reply(first, words));
      await run.failAgain();
      await run.told(2);
    },
    expected: inCall,
  },
];

describe.each([
  ["a note alone", ""],
  ["words and a note", "Nora wrote about lunch."],
])("%s", (_shape, words) => {
  test.each(scenarios)("$name", async ({ steps, expected, partial, inReply }) => {
    const run = await callWithTask({ partial });
    let record;
    try {
      await steps(run, words);
      expect(reached(run, first)).toEqual(expected);
      record = await run.record();
      // Nothing that came after, such as hanging up or the next call, gives it out again.
      expect(reached(run, first)).toEqual(expected);
    } finally {
      await run.close();
    }
    if (inReply) return;

    // The same work, with a reply that leaves the voice nothing.
    const without = await callWithTask({ partial });
    try {
      const say = without.say;
      without.say = (text, id) =>
        say(text.replace(reply(first, ""), words ? "" : `<${tag}></${tag}>`).trim(), id);
      await steps(without, words);
      expect(record).toEqual(await without.record());
    } finally {
      await without.close();
    }
  });

  test("two results wait in standby when the owner hangs up", async () => {
    const run = await callWithTask();
    try {
      await run.standby();
      await run.say(reply(first, words));
      await run.finish();
      await run.askAlso();
      await run.say(reply(second, words), "second");
      await run.finish(2);
      await run.hangUp();
      await run.kept(2);
      expect(reached(run, first)).toEqual(toOwner);
      expect(reached(run, second)).toEqual(toOwner);
    } finally {
      await run.close();
    }
  });
});

test("a note does not make a result too long for a later call", async () => {
  const run = await callWithTask();
  try {
    // Two bytes a letter, so that the cut has to fall between characters.
    await run.say(reply(first, "é".repeat(1_500)));
    await run.hangUp();
    await run.finish();
    await run.kept();
    expect(run.errors).toEqual([]);
    const [later] = run.late();
    expect(new TextEncoder().encode(later).byteLength).toBeLessThanOrEqual(2_048);
    expect(later).toStartWith(`${first}\n\néé`);
    expect(later).toEndWith("é…\n\nThe rest is in the conversation.");
    expect(reached(run, first)).toEqual(toOwner);
  } finally {
    await run.close();
  }
});

test("a note that a later reply also holds is shown once", async () => {
  const run = await callWithTask();
  try {
    await run.say(reply(first, "Nora wrote about lunch."));
    await run.hangUp();
    // With the call gone, the whole of this reply is the owner's to read.
    await run.say(reply(first, "The rest of it."), "second");
    await run.finish();
    await run.kept();
    expect(reached(run, first)).toEqual(toOwner);
  } finally {
    await run.close();
  }
});

test("a part that fails to send after the task has ended leaves its note to the owner", async () => {
  const run = await callWithTask({ partial: true });
  try {
    const { promise: sending, reject } = Promise.withResolvers<void>();
    const send = run.openAiRealtime.sendFunctionOutput.bind(run.openAiRealtime);
    let parts = 0;
    run.openAiRealtime.sendFunctionOutput = async (output) => {
      if (parts++) return send(output);
      await sending;
    };
    await run.say(reply(first, "Nora wrote about lunch."));
    await until(() => parts === 1);
    await run.finish();
    await run.told();
    expect(reached(run, first)).toEqual(nobody);
    reject(new Error("The sideband send failed"));
    await until(() => reached(run, first).chat === 1);
    expect(reached(run, first)).toEqual({ voice: 0, chat: 1, later: 0 });
  } finally {
    await run.close();
  }
});

const words = "Two hundred files";
for (const [when, hungUp, shown] of [
  ["a call can still be given it", false, { reply: words, leftToVoice: first }],
  ["the call has hung up", true, { reply: `${words}\n\n${first}`, leftToVoice: undefined }],
] as const)
  test(`the judge is shown a note ${hungUp ? "in the reply" : "as left to the voice"} when ${when}`, async () => {
    const judged: { reply: string; leftToVoice?: string }[] = [];
    const run = await callWithTask({ judged });
    try {
      await run.say(reply(first, words));
      if (hungUp) await run.hangUp();
      await run.finish();
      await until(() => judged.length === 1);
      expect(judged[0]).toMatchObject(shown);
      expect(judged[0]!.leftToVoice).toBe(shown.leftToVoice);
    } finally {
      await run.close();
    }
  });

test("a note the call was told stays the voice's for the judge after a hang-up", async () => {
  const judged: { reply: string; leftToVoice?: string }[] = [];
  const run = await callWithTask({ partial: true, judged });
  try {
    await run.say(reply(first, words));
    await run.told();
    await run.hangUp();
    await run.finish();
    await until(() => judged.length === 1);
    expect(judged[0]!.leftToVoice).toBe(first);
    expect(judged[0]!.reply).not.toContain(first);
  } finally {
    await run.close();
  }
});

test("the call is told whether a result holds nothing but what it is to answer itself", async () => {
  for (const partial of [false, true])
    for (const text of ["", "The kayak is dry."]) {
      const run = await callWithTask({ partial });
      await run.say(reply(first, text));
      if (!partial) await run.finish();
      await run.told();
      expect(run.openAiRealtime.outputs[0]!.output).toEqual({
        status: partial ? "partial" : "completed",
        summary: [text, first].filter(Boolean).join("\n\n"),
        ...(!text && { isLeftToVoice: true }),
      });
    }
});

test("the same is told of what came in after an earlier part", async () => {
  const run = await callWithTask({ partial: true });
  await run.say("The kayak is dry.");
  await run.told();
  operatorReply(run.operator, "last", reply(second, ""));
  await run.finish();
  await run.told(2);
  expect(run.openAiRealtime.outputs.at(-1)!.output).toEqual({
    status: "completed",
    summary: second,
    earlierPartsTold: true,
    isLeftToVoice: true,
  });
});
