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
import { voiceNoteTag } from "./voice-note.ts";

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
    /** What she was given of its end. */
    ending: () => given.filter(({ key }) => key === "typed:typed").slice(1),
    ended: () => until(() => ["completed", "failed", "cancelled"].includes(stateOf("typed")!)),
  };
}

describe("a request that is typed during a call", () => {
  test("reaches her silently as it comes in, and with its answer once it has ended", async () => {
    const c = await typing();
    try {
      const [came, ...more] = c.given();
      expect(came!.brief).toContain(
        'The owner has just typed a request in this chat: "Find the ferry"',
      );
      expect(came).toMatchObject({ sources: [], bare: true });
      expect(more).toEqual([]);
      operatorReply(c.operator, "reply", "The ferry leaves at nine.");
      operatorFinish(c.operator, "end");
      await c.ended();
      const [note, ...others] = c.ending();
      expect(note!.brief).toContain("Find the ferry");
      expect(note!.brief).toEndWith("What it wrote: The ferry leaves at nine.");
      expect(note).toMatchObject({ sources: MAIL, bare: true });
      expect(others).toEqual([]);
      // Nothing is said of it, and the request made by voice needs no such note.
      expect(c.openAiRealtime.outputs).toHaveLength(1);
      expect(c.openAiRealtime.watched.filter(({ key }) => key.startsWith("typed:"))).toHaveLength(
        2,
      );
    } finally {
      await c.close();
    }
  });

  test.each([
    ["with an answer", "The ferry leaves at nine.\n"],
    ["without one", ""],
  ])("tells her what in the answer was left for her to deal with, %s", async (_, answer) => {
    const c = await typing();
    const tag = voiceNoteTag("voice-1");
    const left = "The assistant has the shared calendar and can say when the tuner comes.";
    try {
      operatorReply(c.operator, "reply", `${answer}<${tag}>${left}</${tag}>`);
      operatorFinish(c.operator, "end");
      await c.ended();
      const { brief } = c.ending()[0]!;
      const [read, hers] = brief.split("this was written for you to deal with");
      expect(read).toContain(`What it wrote: ${answer}${left}`);
      expect(hers).toContain(`“${left}”`);
      expect(hers).not.toContain("ferry");
      // The chat holds every word of it, because no call waited for this answer.
      const { messages } = c.runtime.ledger.sessionChatMessages("voice-1");
      expect(messages.at(-1)!.text).toBe(`${answer}${left}`);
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
      expect(c.ending()[0]!.brief).toContain("has failed");
      expect(c.ending()[0]!.brief).toContain("The timetable is gone");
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
      const tag = voiceNoteTag("voice-1");
      operatorReply(c.operator, "reply", `The ferry leaves.\n<${tag}>Ferry at nine.</${tag}>`);
      operatorFinish(c.operator, "end");
      await c.ended();
      expect(c.ending()).toMatchObject([{ sources: [] }]);
      expect(c.ending()[0]!.brief).toContain("The chat has written back there");
      expect(c.ending()[0]!.brief).not.toMatch(/ferry/iu);
      // As it comes in there are only their own words, unless it is private from the start.
      if (more !== undefined && "ingestionPolicy" in more)
        expect(c.given()[0]!.brief).not.toMatch(/ferry/iu);
    } finally {
      await c.close();
    }
  });

  test("reaches her once if it ends while a new call is starting", async () => {
    const c = await typing();
    const calls = (method: "POST" | "DELETE") =>
      fetch(`http://127.0.0.1:${c.runtime.port}/v1/openai/calls`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: c.session.connectionEpoch,
          ...(method === "POST" && { sdp: "v=0\r\n" }),
        }),
      });
    try {
      expect((await calls("DELETE")).ok).toBe(true);
      const { openAiRealtime } = c;
      const createCall = openAiRealtime.createCall.bind(openAiRealtime);
      const connected = Promise.withResolvers<void>();
      let listed: string | undefined;
      openAiRealtime.createCall = async (input) => {
        listed = input.contextSnapshot.tasks.find(
          ({ title }) => title === "Find the ferry",
        )?.status;
        await connected.promise;
        return createCall(input);
      };
      const answer = calls("POST");
      await until(() => listed !== undefined);
      // What the call starts with has been put together, and still lists it as open.
      expect(listed).toBe("accepted");
      operatorReply(c.operator, "reply", "The ferry leaves at nine.");
      operatorFinish(c.operator, "end");
      await c.ended();
      expect(c.ending()).toEqual([]);
      connected.resolve();
      expect((await answer).status).toBe(200);
      await until(() => c.ending().length > 0);
      expect(c.ending()).toEqual([
        expect.objectContaining({ brief: expect.stringContaining("The ferry leaves at nine.") }),
      ]);
    } finally {
      await c.close();
    }
  });
});
