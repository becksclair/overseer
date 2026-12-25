import { afterEach, describe, expect, test } from "bun:test";
import { until } from "@overseer/test-support";
import { createOperatorRuntime } from "./runtime.ts";
import {
  cleanUpRuntimeDatabases,
  createT3OperatorRuntime,
  FakeOperator,
  managerFor,
  operatorFinish,
  operatorReply,
  voiceTask,
} from "./runtime-fixture.ts";
import { t3Ledger } from "./test-support.ts";
import { VOICE_NOTE_TAG } from "./voice-note.ts";

afterEach(cleanUpRuntimeDatabases);

const note = "Give the courier time from your calendar.";
const marked = (text: string) => `<${VOICE_NOTE_TAG}>${text}</${VOICE_NOTE_TAG}>`;
const mixed = `Nora wrote about lunch.\n\n${marked(note)}`;

/** A voice task on a call, what the record holds of its replies, and what the voice was given. */
async function task(options: Partial<Parameters<typeof createOperatorRuntime>[0]> = {}) {
  const operator = new FakeOperator();
  const ledger = t3Ledger(":memory:");
  const voice = await voiceTask(operator, { ledger, ...options });
  return {
    ...voice,
    operator,
    ledger,
    recorded: () =>
      ledger
        .replay("voice-1", 0)
        .events.flatMap(({ type, payload }) =>
          type === "AssistantTurnFinal" || type === "TaskCompleted" ? [{ type, payload }] : [],
        ),
    given: () => JSON.stringify(voice.openAiRealtime.outputs),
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
        output: { status: "completed", summary: `Nora wrote about lunch.\n\n${note}` },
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
      expect(run.given()).toContain(note);
      expect(run.given()).not.toContain(VOICE_NOTE_TAG);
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

  test("leaves no result in the chat when the whole reply was for her", async () => {
    const run = await task();
    try {
      operatorReply(run.operator, "first", marked(note));
      operatorFinish(run.operator, "run-1:completed");
      await until(() => run.openAiRealtime.outputs.length === 1);
      expect(run.recorded().map(({ payload }) => payload)).toEqual([
        { turnId: "first", text: "", forVoice: note },
        { forVoice: note },
      ]);
      expect(run.openAiRealtime.outputs[0]).toMatchObject({ output: { summary: note } });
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
      await until(() => first.recorded().length === 2);
      expect(first.recorded()[1]!.payload).toEqual({
        summary: `Nora wrote about lunch.\n\n${note}`,
      });
    } finally {
      await runtime.close();
      first.ledger.close();
    }
  });
});
