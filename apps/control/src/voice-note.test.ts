import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { until } from "@overseer/test-support";
import { controlPrompts } from "./prompts/index.ts";
import { createOperatorRuntime } from "./runtime.ts";
import {
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  FakeOperator,
  managerFor,
  openAiCall,
  operatorFail,
  operatorFinish,
  operatorReply,
  taskCommand,
  voiceTask,
} from "./runtime-fixture.ts";
import { t3Ledger } from "./test-support.ts";
import {
  addsNothing,
  splitVoiceNote,
  voiceNoteTag,
  withoutMark,
  withoutVoiceTags,
} from "./voice-note.ts";

afterEach(cleanUpRuntimeDatabases);

const note = "Give the courier time from your calendar.";
/** The same as the owner reads it. */
const open = `This was left for your call, and you may not have heard it:\n\n${note}`;
const tag = voiceNoteTag("voice-1");
const marked = (text: string) => `<${tag}>${text}</${tag}>`;
const mixed = `Nora wrote about lunch.\n\n${marked(note)}`;
/** As the voice gets it: hers to answer, with nothing left to look up. */
const toAnswer = `${controlPrompts("en").leftToVoice}\n${note}`;

/** A voice task on a call, what the record holds of its replies, and what the voice was given. */
async function task(options: Partial<Parameters<typeof createOperatorRuntime>[0]> = {}) {
  const operator = new FakeOperator();
  const ledger = t3Ledger(":memory:");
  const errors: unknown[] = [];
  const voice = await voiceTask(operator, {
    ledger,
    onError: (error) => void errors.push(error),
    ...options,
  });
  return {
    ...voice,
    operator,
    ledger,
    errors,
    hangUp: (reason?: string) =>
      openAiCall(voice.runtime, "DELETE", {
        sessionId: "voice-1",
        connectionEpoch: voice.session.connectionEpoch,
        ...(reason && { reason }),
      }),
    chat: () => ledger.sessionChatMessages("voice-1").messages.map(({ text }) => text),
    late: () =>
      ledger.database
        .query<{ information: string }, []>("SELECT information FROM late_outcome_candidates")
        .all()
        .map(({ information }) => information),
    recorded: () =>
      ledger
        .replay("voice-1", 0)
        .events.flatMap(({ type, payload }) =>
          type === "AssistantTurnFinal" || type === "TaskCompleted" ? [{ type, payload }] : [],
        ),
    given: () => JSON.stringify(voice.openAiRealtime.outputs.map(({ output }) => output)),
    /** The owner cancels it in the app. */
    cancel() {
      const { events } = ledger.replay("voice-1", 0);
      voice.inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", voice.session.connectionEpoch, "cancel"),
          type: "TaskCancel",
          taskId: events.find(({ type }) => type === "TaskAccepted")!.taskId,
          payload: {},
        }),
      );
    },
  };
}

describe("what the operator leaves for the voice", () => {
  test("reaches her and stays out of what the owner reads", async () => {
    const run = await task();
    try {
      operatorReply(run.operator, "first", mixed);
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.openAiRealtime.outputs.length === 1);
      expect(run.recorded()).toMatchObject([
        {
          type: "AssistantTurnFinal",
          payload: { text: "Nora wrote about lunch.", forVoice: note },
        },
        { type: "TaskCompleted", payload: { summary: "Nora wrote about lunch.", forVoice: note } },
      ]);
      expect(run.openAiRealtime.outputs[0]).toMatchObject({
        output: { status: "completed", summary: `Nora wrote about lunch.\n\n${toAnswer}` },
        notesToHer: [{ shown: toAnswer, words: note }],
      });
    } finally {
      await run.close();
    }
  });

  test("reaches her as a part of the result too, without its tags", async () => {
    const run = await task({ partialReplyDelayMs: 0 });
    try {
      operatorReply(run.operator, "first", mixed);
      await until(() => run.openAiRealtime.outputs.length === 1);
      expect(run.openAiRealtime.outputs[0]).toMatchObject({
        output: { status: "partial", summary: `Nora wrote about lunch.\n\n${toAnswer}` },
      });
      expect(run.given()).not.toContain(tag);
      expect(run.openAiRealtime.outputs[0]).toMatchObject({
        notesToHer: [{ shown: toAnswer, words: note }],
      });
    } finally {
      await run.close();
    }
  });

  test("leaves the result as the replies before it showed it, so it is not shown twice", async () => {
    const run = await task({ partialReplyDelayMs: 0 });
    try {
      operatorReply(run.operator, "first", mixed);
      await until(() => run.openAiRealtime.outputs.length === 1);
      // A reply keeps its own spacing, so the result made of them has to as well.
      operatorReply(run.operator, "second", "She asked about Friday.\n");
      await until(() => run.openAiRealtime.outputs.length === 2);
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.recorded().length === 3);
      const [first, second, done] = run
        .recorded()
        .map(({ payload }) => payload as { text?: string; summary?: string });
      expect(done!.summary).toBe(`${first!.text}\n\n${second!.text}`);
    } finally {
      await run.close();
    }
  });

  test("is no result by itself, so the work is asked for one", async () => {
    const run = await task();
    try {
      operatorReply(run.operator, "first", marked(note));
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.operator.actions.length === 2);
      expect(run.types()).not.toContain("TaskCompleted");
      operatorReply(run.operator, "second", "The courier comes at two.");
      operatorFinish(run.operator, "run-2:completed");
      await until(() => run.types().includes("TaskCompleted"));
      expect(run.chat()).toEqual(["The courier comes at two."]);
      await until(() => run.given().includes("The courier comes at two."));
    } finally {
      await run.close();
    }
  });

  const words = `Nora wrote about lunch.\n\n${note}`;
  const hangUps = ["before the reply", "before the result", "before it is delivered"] as const;

  describe("with words beside it", () => {
    test.each(hangUps)(
      "tells the owner and a later call each word once after a hangup %s",
      async (when) => {
        const run = await task();
        try {
          if (when === "before the reply") await run.hangUp();
          if (when === "before it is delivered") run.openAiRealtime.connected = false;
          operatorReply(run.operator, "first", mixed);
          await until(() => run.recorded().length === 1);
          if (when === "before the result") await run.hangUp();
          operatorFinish(run.operator, "run-1:completed");
          await until(() => run.types().includes("TaskCompleted"));
          if (when === "before it is delivered") await run.hangUp();
          await until(() => run.late().length === 1 || run.errors.length > 0);
          expect(run.errors).toEqual([]);
          expect(run.late()).toEqual([words]);
          expect(run.chat().join("\n\n")).toBe(words.replace(note, open));
        } finally {
          await run.close();
        }
      },
    );

    test("tells them too when the call is only replacing its media", async () => {
      const run = await task();
      try {
        await run.hangUp("media-recovery");
        operatorReply(run.operator, "first", mixed);
        operatorFinish(run.operator, "run-1:completed");
        await until(() => run.late().length === 1 || run.errors.length > 0);
        expect(run.errors).toEqual([]);
        expect(run.late()).toEqual([words]);
        expect(run.chat().join("\n\n")).toBe(words.replace(note, open));
      } finally {
        await run.close();
      }
    });
  });

  test.each([
    ["a later reply replaces its reply", {}],
    ["its reply is narration", { judgeNarration: async (text: string) => !text.includes("Nora") }],
  ])("still reaches her when %s", async (_, options) => {
    const run = await task(options);
    try {
      operatorReply(run.operator, "first", `Let me look.\n\n${marked(note)}`);
      operatorReply(run.operator, "second", "Nora wrote about lunch.");
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.openAiRealtime.outputs.length === 1);
      expect(run.openAiRealtime.outputs[0]).toMatchObject({
        output: { summary: `Nora wrote about lunch.\n\n${toAnswer}` },
      });
      expect(run.recorded().at(-1)!.payload).toEqual({
        summary: "Nora wrote about lunch.",
        forVoice: note,
      });
    } finally {
      await run.close();
    }
  });

  test("reaches her with the rest when a narration reply had it", async () => {
    const run = await task({
      partialReplyDelayMs: 0,
      judgeNarration: async (text: string) => text.startsWith("Let me"),
    });
    try {
      operatorReply(run.operator, "first", "Nora wrote about lunch.");
      await until(() => run.openAiRealtime.outputs.length === 1);
      operatorReply(run.operator, "second", `Let me look.\n\n${marked(note)}`);
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.openAiRealtime.outputs.length === 2);
      expect(run.openAiRealtime.outputs[1]).toMatchObject({ output: { summary: toAnswer } });
    } finally {
      await run.close();
    }
  });

  test("reaches her when the work then fails, with that of the attempt before it", async () => {
    const run = await task();
    try {
      // The first failure is tried again quietly; the second one is final.
      operatorReply(run.operator, "first", marked("A note of the first try."));
      operatorFail(run.operator, "run-1:failed");
      await until(() => run.operator.actions.length === 2);
      operatorReply(run.operator, "second", marked(note));
      operatorFail(run.operator, "run-2:failed");
      await until(() => run.types().includes("TaskFailed"));
      await until(() => run.given().includes('"status":"failed"'));
      const last = run.openAiRealtime.outputs.at(-1)!;
      const { message } = last.output as { message: string };
      const first = `${controlPrompts("en").leftToVoice}\nA note of the first try.`;
      expect(message).toEndWith(`\n\n${first}\n\n${note}`);
      // Only the first stands behind the lead, and the second is known as hers as well.
      expect(last).toMatchObject({
        notesToHer: expect.arrayContaining([
          { shown: first, words: "A note of the first try." },
          { shown: note, words: note },
        ]),
      });
    } finally {
      await run.close();
    }
  });

  test("reaches her once if the failed attempt had told it and the retry fails too", async () => {
    const run = await task({ partialReplyDelayMs: 0 });
    try {
      operatorReply(run.operator, "first", mixed);
      await until(() => run.given().includes(note));
      operatorFail(run.operator, "run-1:failed");
      await until(() => run.operator.actions.length === 2);
      operatorReply(run.operator, "second", marked(note));
      operatorFail(run.operator, "run-2:failed");
      await until(() => run.given().includes('"status":"failed"'));
      expect(run.given().split(note)).toHaveLength(2);
    } finally {
      await run.close();
    }
  });

  test("reaches her with a reply that is still being judged when the work fails for good", async () => {
    const verdict = Promise.withResolvers<boolean>();
    const run = await task({ judgeNarration: () => verdict.promise });
    try {
      operatorFail(run.operator, "run-1:failed");
      await until(() => run.operator.actions.length === 2);
      operatorReply(run.operator, "second", mixed);
      operatorFail(run.operator, "run-2:failed");
      await until(() => run.types().includes("AssistantTurnFinal"));
      await Bun.sleep(0);
      verdict.resolve(false);
      await until(() => run.given().includes('"status":"failed"'));
      expect(run.given().split("Nora wrote about lunch.")).toHaveLength(2);
      expect(run.given().split(note)).toHaveLength(2);
    } finally {
      await run.close();
    }
  });

  test("reaches her when the work stops by itself", async () => {
    const run = await task();
    try {
      operatorReply(run.operator, "first", marked(note));
      run.operator.emit({ kind: "cancelled", eventId: "stopped", threadId: "operator-session" });
      await until(() => run.openAiRealtime.outputs.length === 1);
      const { output } = run.openAiRealtime.outputs[0] as { output: { reason: string } };
      expect(output.reason).toEndWith(`\n\n${toAnswer}`);
    } finally {
      await run.close();
    }
  });

  test.each([
    ["ends", [`One\n\n${marked(note)}`, `${marked(note)}\n`, "Two"]],
    ["starts", ["One", `\nTwo\n\n${marked(note)}`]],
  ])("shows a result once when a reply %s with a line break", async (_, spoken) => {
    const run = await task({ judgeNarration: async () => false });
    try {
      spoken.forEach((text, index) => operatorReply(run.operator, `reply-${index}`, text));
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.openAiRealtime.outputs.length === 1);
      expect(run.chat()).toEqual(["One", "Two"]);
    } finally {
      await run.close();
    }
  });

  test("goes to the owner when no voice is left to read it", async () => {
    const first = await task();
    operatorReply(first.operator, "first", mixed);
    await until(() => first.recorded().length === 1);
    await first.close();
    // The daemon restarts, and the call that asked is gone.
    const runtime = await createT3OperatorRuntime({
      operators: managerFor(first.operator),
      ledger: first.ledger,
    });
    try {
      operatorFinish(first.operator, "run-1:completed");
      // The reply was recorded while a call listened, so its note is shown as a row of its own.
      await until(() => first.recorded().length === 3);
      expect(first.ledger.sessionChatMessages("voice-1").messages.map(({ text }) => text)).toEqual([
        "Nora wrote about lunch.",
        open,
      ]);
    } finally {
      await runtime.close();
      first.ledger.close();
    }
  });
});

test("a note that nobody was given is saved together with the owner's cancel", async () => {
  const run = await task();
  const append = run.ledger.appendTaskEvent.bind(run.ledger);
  /** What the chat would show if the daemon stopped right after the cancel was saved. */
  let atCancel: string[] | undefined;
  spyOn(run.ledger, "appendTaskEvent").mockImplementation((...given) => {
    const saved = append(...given);
    if (saved.type === "TaskCancelled") atCancel = run.chat();
    return saved;
  });
  try {
    operatorReply(run.operator, "first", mixed);
    await until(() => run.recorded().length === 1);
    run.cancel();
    await until(() => run.types().includes("TaskCancelled"));
    expect(atCancel).toEqual(["Nora wrote about lunch.", open]);
    // It is shown once, and the open chat gets it without a reload.
    expect(run.chat()).toEqual(atCancel!);
    while (!JSON.stringify(await run.inbox.next()).includes(JSON.stringify(open))) continue;
    expect(run.given()).not.toContain(note);
  } finally {
    await run.close();
  }
});

test("a note that cannot be saved does not keep cancelled work from ending", async () => {
  const run = await task();
  try {
    operatorReply(run.operator, "first", mixed);
    await until(() => run.recorded().length === 1);
    run.ledger.database.run(`
      CREATE TRIGGER refuse_note BEFORE INSERT ON session_events
      WHEN NEW.event_id LIKE 'voice-note:%'
      BEGIN SELECT RAISE(ABORT, 'No note'); END
    `);
    run.cancel();
    await until(() => run.types().includes("TaskCancelled"));
    expect(run.chat()).toEqual(["Nora wrote about lunch."]);
    expect(run.errors.map(String)).toEqual([expect.stringContaining("No note")]);
  } finally {
    await run.close();
  }
});

test("a note in the answer to what the owner typed is not taken for a question of a call", async () => {
  const run = await task();
  try {
    operatorReply(run.operator, "first", "Nora wrote about lunch.");
    operatorFinish(run.operator, "run-1:completed");
    await until(() => run.types().includes("TaskCompleted"));
    run.inbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", run.session.connectionEpoch, "typed"),
        taskId: "typed",
      }),
    );
    await until(() => run.operator.actions.length === 2);
    operatorReply(run.operator, "second", marked(note));
    // The first answer, what was typed, and the answer to it.
    await until(() => run.chat().length === 3);
    expect(run.chat().at(-1)).toBe(note);
  } finally {
    await run.close();
  }
});

const split = (reply: string) => splitVoiceNote(reply, "voice-1");

describe("the tags", () => {
  test("leave nothing of themselves behind, empty or one inside another", () => {
    expect(split(marked(""))).toEqual({ text: "" });
    expect(split(`Lunch.\n\n${marked("")}`)).toEqual({ text: "Lunch." });
    expect(split(`Lunch.\n\n${marked(`Say ${marked("the time")} now.`)}`)).toEqual({
      text: "Lunch.",
      forVoice: "the time\n\nSay  now.",
    });
    expect(split(`Lunch at noon.</${tag}>`)).toEqual({ text: "Lunch at noon." });
  });

  test("of any other conversation are the owner's words", () => {
    const other = `<${voiceNoteTag("voice-2")}>Keep this from them.</${voiceNoteTag("voice-2")}>`;
    expect(split(other)).toEqual({ text: other });
    expect(withoutVoiceTags(other, "voice-1")).toBe(other);
  });
});

const MARK = "<nothing-to-add/>";
test.each([
  MARK,
  `**${MARK}**`,
  `\`${MARK}\`.`,
  `"${MARK}"`,
  `“${MARK}”`,
  `**"\`${MARK}\`"**`,
  `\`\`\`\n${MARK}\n\`\`\``,
  "<nothing-to-add>",
  "**<nothing-to-add></nothing-to-add>**",
  "</nothing-to-add>",
  "<\u200bnothing-to-add/>",
  "**<nothing\u2060-to-\u00adadd\u200d /\ufeff></ nothing-to-add\u200b>**",
])("nothing of the mark reaches the owner (%j)", (mark) => {
  expect(addsNothing(mark)).toBe(true);
  expect(withoutMark(mark)).toBe("");
  const words = 'Her number is in the draft, under "**Nora**"';
  expect(addsNothing(`${words}\n\n${mark}`)).toBe(false);
  expect(withoutMark(`${words}\n\n${mark}`).replace(/\.$/u, "").trim()).toBe(words);
});

test("a reply without the mark stays as it is", () => {
  for (const reply of ["", "****", " Done. ", "…"]) {
    expect(withoutMark(reply)).toBe(reply);
    expect(addsNothing(reply)).toBe(false);
  }
});
