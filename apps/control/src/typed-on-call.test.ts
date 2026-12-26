/** What the voice learns of a request that the owner types while they are on a call. */
import { afterEach, describe, expect, test } from "bun:test";
import type { Sources } from "@overseer/protocol";
import { until } from "@overseer/test-support";
import {
  cleanUpRuntimeDatabases,
  FakeOperator,
  operatorFail,
  operatorFinish,
  operatorReply,
  taskCommand,
  voiceTask,
} from "./runtime-fixture.ts";
import { recordSources } from "./source-labels.ts";

afterEach(cleanUpRuntimeDatabases);

const MAIL: Sources = [{ kind: "connector", ref: "mail" }];

/** A call whose own request has ended, and one that was typed there and is being worked on. */
async function typing(sources: Sources = MAIL, more: object = {}) {
  const operator = new FakeOperator();
  const call = await voiceTask(operator);
  const { ledger } = call.runtime;
  const stateOf = (id: string) => ledger.taskDispatchForCommand(id)?.state;
  const spoken = ledger.database
    .query<{ id: string }, []>("SELECT command_id AS id FROM task_dispatches")
    .get()!.id;
  operatorReply(operator, "spoken-reply", "Three files");
  operatorFinish(operator, "spoken-end");
  await until(() => stateOf(spoken) === "completed");

  const given: { key: string; brief: string; sources?: Sources }[] = [];
  const { openAiRealtime } = call;
  const noteWatch = openAiRealtime.noteWatch.bind(openAiRealtime);
  openAiRealtime.noteWatch = (input: Parameters<typeof noteWatch>[0] & { sources?: Sources }) => {
    given.push(input);
    return noteWatch(input);
  };
  call.inbox.socket.send(
    JSON.stringify({
      ...taskCommand("voice-1", call.session.connectionEpoch, "typed"),
      taskId: "task-typed",
      payload: { instruction: "Find the ferry" },
      ...more,
    }),
  );
  await until(() => stateOf("typed") === "active");
  recordSources(ledger.database, "voice-1", "task-typed", sources);
  return {
    ...call,
    operator,
    given: () => given.filter(({ key }) => key === "typed:typed"),
    ended: () => until(() => ["completed", "failed", "cancelled"].includes(stateOf("typed")!)),
  };
}

describe("a request that is typed during a call", () => {
  test("reaches her silently with its answer once it has ended", async () => {
    const c = await typing();
    try {
      expect(c.given()).toEqual([]);
      operatorReply(c.operator, "reply", "The ferry leaves at nine.");
      operatorFinish(c.operator, "end");
      await c.ended();
      const [note, ...others] = c.given();
      expect(note!.brief).toContain("Find the ferry");
      expect(note!.brief).toContain("The answer: The ferry leaves at nine.");
      expect(note).toMatchObject({ sources: MAIL, bare: true });
      expect(others).toEqual([]);
      // Nothing is said of it, and the request made by voice needs no such note.
      expect(c.openAiRealtime.outputs).toHaveLength(1);
      expect(c.openAiRealtime.watched.filter(({ key }) => key.startsWith("typed:"))).toHaveLength(
        1,
      );
    } finally {
      await c.close();
    }
  });

  test("reaches her when it has failed", async () => {
    const c = await typing();
    try {
      // It is tried once more before it counts as failed.
      const tries = c.operator.actions.length;
      operatorFail(c.operator, "end", "The timetable is gone");
      await until(() => c.operator.actions.length > tries);
      operatorFail(c.operator, "end-again", "The timetable is gone");
      await c.ended();
      expect(c.given()[0]!.brief).toContain("has failed");
      expect(c.given()[0]!.brief).toContain("The timetable is gone");
    } finally {
      await c.close();
    }
  });

  test.each([
    ["draws on something private", "kept-out", {}],
    ["is kept out of memory", MAIL, { ingestionPolicy: "exclude" }],
  ] as const)("gives her no words of one that %s", async (_why, sources, more) => {
    const c = await typing(sources as Sources, more);
    try {
      operatorReply(c.operator, "reply", "The ferry leaves at nine.");
      operatorFinish(c.operator, "end");
      await c.ended();
      expect(c.given()).toMatchObject([{ sources: [] }]);
      expect(c.given()[0]!.brief).toContain("has been answered");
      expect(c.given()[0]!.brief).not.toMatch(/ferry/iu);
    } finally {
      await c.close();
    }
  });
});
