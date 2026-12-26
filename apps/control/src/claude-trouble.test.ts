/** What the owner is told when another model has to answer in Claude's place. */
import { afterEach, expect, spyOn, test } from "bun:test";
import { DEFAULT_VOICE_SETTINGS } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import { cleanUpRuntimeDatabases, FakeOperator, voiceTask } from "./runtime-fixture.ts";
import { t3Ledger } from "./test-support.ts";

afterEach(cleanUpRuntimeDatabases);

test("the chat says once why, the request goes on, and the log counts each time", async () => {
  const operator = new FakeOperator();
  const call = await voiceTask(operator);
  const { ledger } = call.runtime;
  const warned = spyOn(console, "warn").mockImplementation(() => undefined);
  const events = () => ledger.replay("voice-1", 0).events;
  const text = "Claude could not answer: Anthropic refused the key";
  const hand = (eventId: string, news: boolean) =>
    operator.emit({
      kind: "progress",
      eventId,
      threadId: "operator-session",
      text,
      trouble: { news },
    });
  try {
    hand("first", true);
    hand("second", false);
    operator.emit({
      kind: "progress",
      eventId: "after",
      threadId: "operator-session",
      text: "Reading.",
    });
    await until(() =>
      events().some(
        ({ type, payload }) => type === "TaskProgress" && payload.message === "Reading.",
      ),
    );
    expect(events().filter(({ type }) => type === "SessionError")).toMatchObject([
      {
        ingestionPolicy: "exclude",
        payload: {
          code: "claude_refused",
          message: `${text}. While this lasts, the usual model answers what you type.`,
        },
      },
    ]);
    expect(warned.mock.calls.map(String)).toEqual([
      `${text}. The usual model answered instead (1 since start)`,
      `${text}. The usual model answered instead (2 since start)`,
    ]);
    // The request is still the one at work: nothing of this ended or failed it.
    expect(events().filter(({ type }) => type === "TaskFailed")).toEqual([]);
    expect(call.runtime.activeWork("voice-1")).toBeDefined();
  } finally {
    warned.mockRestore();
    await call.close();
  }
});

test("a reason that passes is told in her language, with how long Claude asked for", async () => {
  const operator = new FakeOperator();
  const call = await voiceTask(operator, {
    ledger: t3Ledger(":memory:", { ...DEFAULT_VOICE_SETTINGS, persona_id: "marta" }),
  });
  const failed = () =>
    call.runtime.ledger.replay("voice-1", 0).events.find(({ type }) => type === "TaskFailed");
  /** The daemon gives a failed request one quiet second attempt, so it fails twice. */
  const fail = (eventId: string) =>
    operator.emit({
      kind: "failed",
      eventId,
      threadId: "operator-session",
      message: "Claude could not answer: Anthropic's rate limit was reached",
      tryAgainInSeconds: 3600,
    });
  try {
    fail("first");
    await until(() => operator.actions.length === 2);
    fail("second");
    await until(() => failed() !== undefined);
    expect(failed()!.payload).toMatchObject({
      message:
        "Se ha alcanzado el límite de peticiones de Claude. Conviene volver a pedirlo dentro de unos 60 minutos",
    });
  } finally {
    await call.close();
  }
});
