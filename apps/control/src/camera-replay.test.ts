import { expect, test } from "bun:test";
import { stoppedClock } from "@overseer/test-support/clock";
import { readBtwContextSnapshot } from "./btw-mode.ts";
import { readArchivedText, writeArchive } from "./conversation-archive.ts";
import { append, pointerTools, startSession } from "./main-conversation-fixture.ts";
import { FakeOperator } from "./runtime-fixture.ts";
import { isHiddenReply, recordedSources } from "./source-labels.ts";
import { conversation } from "./spoken-conversation-fixture.ts";

/**
 * A morning in which she looks once through a camera, and ordinary calls after it, through the real
 * gateway, runtime and ledger. Her Brain thread keeps what it saw, so its later answers are kept out
 * too. No ordinary call may lose its recap for that, and what was seen may reach no later model.
 */
const CALLS = 15;
const SESSION = "sess-ordinary";

/** A session on the real gateway, runtime and ledger, with calls that delegate work. */
async function calls(timers: ReturnType<typeof stoppedClock>, { isCoding = false } = {}) {
  const operator = new FakeOperator();
  const host = await conversation({
    judgeScreen: async () => "ordinary",
    classify: async () => "none",
    operator,
    isCoding,
  });
  const { ledger } = host;
  let at = 0;
  /** Says something to the operator and waits until it has it. Returns the task it is for. */
  async function ask(name: "delegate_to_operator" | "steer_operator", instruction: string) {
    const before = operator.actions.length;
    await timers.through(
      host.runtime.handleOpenAiFunctionCall({
        ...host.ids(),
        providerCallId: `call-${before}`,
        name,
        instruction,
      }),
    );
    await timers.until(() => operator.actions.length > before);
    return ledger.replay(SESSION, 0).events.findLast(({ type }) => type === "TaskAccepted")!
      .taskId!;
  }
  /** Hands a task to the operator, which answers it. */
  async function delegate(instruction: string, answer: string, sources?: "kept-out" | []) {
    const before = operator.actions.length;
    const taskId = await ask("delegate_to_operator", instruction);
    const reply = {
      kind: "assistant-text",
      threadId: "operator-session",
      finalized: true,
    } as const;
    const id = `reply-${before}`;
    operator.emit({ ...reply, eventId: id, messageID: id, text: answer, sources });
    await timers.pass(20);
    operator.emit({ kind: "completed", eventId: `done-${before}`, threadId: "operator-session" });
    await timers.until(() =>
      ledger
        .replay(SESSION, 0)
        .events.some((event) => event.type === "TaskCompleted" && event.taskId === taskId),
    );
    return taskId;
  }
  return {
    host,
    ledger,
    operator,
    async say(role: "input" | "output", text: string) {
      host.say(role, text, (at += 1_000));
      await timers.pass(80);
    },
    async post() {
      const attempt = { desktopAttemptId: crypto.randomUUID() };
      const posted = host.call("POST", attempt);
      await timers.pass(1_100);
      expect((await timers.through(posted)).ok).toBe(true);
      return attempt;
    },
    async hangUp(attempt: object) {
      expect((await timers.through(host.call("DELETE", attempt))).ok).toBe(true);
    },
    ask,
    delegate,
  };
}

/**
 * Which of the places that a later model reads hold one of these words. Also moves the session into
 * the archive, as the move to one conversation does with a session from before it.
 */
async function readers(
  { host, ledger }: Awaited<ReturnType<typeof calls>>,
  words: readonly string[],
  more: Record<string, unknown>,
) {
  startSession(ledger, "friday");
  const pointers = ledger.contextPointers.listPointers("friday", { limit: 100 });
  const tools = pointerTools(ledger, "friday");
  const opened = [];
  for (const { pointerId } of pointers) opened.push(await tools.peek(pointerId));

  ledger.database
    .query(`
      UPDATE conversation_legs SET joined_at = ?2, archived_through_sequence =
        (SELECT last_event_sequence FROM sessions WHERE session_id = ?1)
      WHERE session_id = ?1
    `)
    .run(SESSION, new Date(Date.now() + 1_000).toISOString());
  // Written, and written again as after a change of what it may hold.
  expect(writeArchive(ledger.database, SESSION)).toBe(true);
  expect(writeArchive(ledger.database, SESSION)).toBe(true);
  const archived = readArchivedText(ledger.database, SESSION)!;

  const places = {
    ...more,
    recap: ledger.database.query("SELECT summary FROM call_episode_summaries").all(),
    "side question": readBtwContextSnapshot(ledger.database, SESSION, 500),
    "pointer index": pointers,
    "opened pointer": opened,
    archive: [archived, ledger.contextPointers.listPointers("friday", { limit: 100 })],
    memory: host.remember(),
  };
  return {
    pointers,
    archived,
    leaks: Object.entries(places)
      .filter(([, text]) => words.some((word) => JSON.stringify(text)?.includes(word)))
      .map(([where]) => where),
    /** What an archive search for these words finds. */
    async search(query: string) {
      return JSON.stringify(await tools.search(query));
    },
  };
}

/** The snapshots that the newest calls started with. */
const snapshots = (ledger: Awaited<ReturnType<typeof calls>>["ledger"], newest: number) =>
  ledger.database
    .query("SELECT snapshot_json FROM context_snapshots ORDER BY rowid DESC LIMIT ?")
    .all(newest);

test.each([
  { look: "a look that showed nothing", tasks: false },
  { look: "a look that showed nothing", tasks: true },
  { look: "a look that showed a picture", tasks: false },
  { look: "a look that showed a picture", tasks: true },
  { look: "no camera, only a task from before labels", tasks: false },
  { look: "no camera, only a task from before labels", tasks: true },
])(
  "after $look, ordinary calls (with tasks: $tasks) keep their recaps",
  async ({ look, tasks }) => {
    using timers = stoppedClock();
    const run = await calls(timers);
    const { host, ledger, operator, say, post, hangUp, delegate } = run;
    const camera = !look.startsWith("no camera");

    try {
      // Work from before the update, which nobody labelled.
      const old = { taskId: "old" };
      append(ledger, SESSION, {
        ...old,
        type: "TaskAccepted",
        payload: { title: "Count the jars" },
      });
      const jars = "There are two walrus jars.";
      append(ledger, SESSION, {
        ...old,
        type: "AssistantTurnFinal",
        payload: { turnId: "old-reply", text: jars },
      });
      append(ledger, SESSION, { ...old, type: "TaskCompleted", payload: { summary: jars } });

      if (camera) {
        const morning = await post();
        await say("input", "What is on the workbench? Have a look.");
        const seen = "A marzipan submarine is on the workbench.";
        const taskId = await delegate("Look at the workbench", seen, "kept-out");
        if (look.endsWith("a picture"))
          append(ledger, SESSION, {
            taskId,
            type: "TaskDisplay",
            payload: { text: "The marzipan on the workbench", assets: [] },
            ingestionPolicy: "exclude",
          });
        host.gateway.addBackground({ ...host.ids(), brief: seen, sources: "kept-out" });
        await timers.pass(80);
        await say("output", "There is a marzipan submarine on it.");
        await hangUp(morning);
      }

      const later: unknown[] = [];
      for (let n = 1; n <= CALLS; n++) {
        const creations = host.created.length;
        const sends = host.sent.length;
        const attempt = await post();
        await say("input", `Plan ${n}: what shall we plant first?`);
        await say("output", `Plan ${n}: start with the shelves.`);
        if (tasks) {
          await delegate(
            `Check the shed for plan ${n}`,
            `Plan ${n}: nine boards are there.`,
            camera ? "kept-out" : [],
          );
          await say("output", `Plan ${n}: the shed answered.`);
        }
        await hangUp(attempt);
        later.push(host.created.slice(creations), host.sent.slice(sends));
      }

      const recaps = ledger.database
        .query<{ summary: string }, []>("SELECT summary FROM call_episode_summaries")
        .all()
        .filter(({ summary }) => summary.includes("what shall we plant"));
      const withReply = recaps.filter(({ summary }) => summary.includes("start with the shelves"));
      // Her replies after a task answered in the same call.
      const after = ledger
        .replay(SESSION, 0)
        .events.filter(
          (event) =>
            event.type === "AssistantTurnFinal" && event.payload.text.includes("shed answered"),
        );
      const hidden = after.filter(({ eventId }) =>
        isHiddenReply(ledger.database, SESSION, eventId),
      );
      const read = await readers(run, camera ? ["marzipan"] : [], {
        "instructions and dialogue of a later call": later,
        "dialogue and snapshot tasks": snapshots(ledger, CALLS),
        "transcript of a later task": operator.actions.slice(camera ? 1 : 0),
      });

      expect({
        recaps: recaps.length,
        withHerReply: withReply.length,
        leaks: read.leaks,
        pointers: read.pointers.length > 0,
        saidAfterAnAnswer: after.length,
        // What is left: a thread that saw a camera stays kept out until Reset, and so does a call
        // once such an answer reaches it.
        thenHidden: hidden.length,
        // An answer from before labels is kept with its words, and found and read as before.
        oldWordsFound: (await read.search("walrus")).includes(SESSION),
        oldWordsRead: read.archived.includes(jars),
      }).toEqual({
        recaps: CALLS,
        withHerReply: CALLS,
        leaks: [],
        pointers: true,
        saidAfterAnAnswer: tasks ? CALLS : 0,
        thenHidden: tasks && camera ? CALLS : 0,
        oldWordsFound: true,
        oldWordsRead: true,
      });
      // The owner's own history keeps every word.
      if (camera)
        expect(
          JSON.stringify(ledger.conversationHistory({ kind: "admin" }, { limit: 200 })),
        ).toContain("A marzipan submarine is on the workbench.");
    } finally {
      await host.close();
    }
  },
  120_000,
);

test("a coding result reaches the next call, unless it was asked after a camera look", async () => {
  using timers = stoppedClock();
  const run = await calls(timers, { isCoding: true });
  const { host, ledger, operator, say, post, hangUp, delegate } = run;
  try {
    const first = await post();
    await say("input", "Please fix the failing test.");
    await say("output", "I will hand that over.");
    const ordinary = await delegate("Fix the failing test", "The pelican test passes now.");
    await hangUp(first);

    const second = await post();
    await say("input", "Look at the bench and add that part to the list.");
    host.gateway.addBackground({
      ...host.ids(),
      brief: "A marzipan submarine is on the bench.",
      sources: "kept-out",
    });
    await timers.pass(80);
    await say("output", "I see it, a marzipan submarine.");
    // The worker sees no camera, and repeats what it was told.
    const afterLook = await delegate("Add the part to the list", "Added the marzipan submarine.");
    await hangUp(second);
    expect(recordedSources(ledger.database, SESSION, ordinary)).toEqual([]);
    expect(recordedSources(ledger.database, SESSION, afterLook)).toBe("kept-out");

    const creations = host.created.length;
    const sends = host.sent.length;
    const actions = operator.actions.length;
    const third = await post();
    await say("input", "Where are we?");
    await say("output", "The test passes, and the list has a new line.");
    await delegate("Tidy the branch", "Tidied.");
    const next = [host.created.slice(creations), host.sent.slice(sends)];
    await hangUp(third);
    expect(JSON.stringify(next)).toContain("The pelican test passes now.");
    expect(JSON.stringify(snapshots(ledger, 1))).toContain("The pelican test passes now.");

    const read = await readers(run, ["marzipan"], {
      "instructions and dialogue of the next call": next,
      "dialogue and snapshot tasks": snapshots(ledger, 1),
      "transcript of a later task": operator.actions.slice(actions),
    });
    expect(read.leaks).toEqual([]);
    expect(read.archived).toContain("The pelican test passes now.");
  } finally {
    await host.close();
  }
}, 120_000);

test("a task started by a call that was given unrecorded work stays out of memory", async () => {
  using timers = stoppedClock();
  const run = await calls(timers, { isCoding: true });
  const { host, ledger, say, post, hangUp, ask } = run;
  try {
    const old = { taskId: "old" };
    append(ledger, SESSION, {
      ...old,
      type: "TaskAccepted",
      payload: { title: "Count the jars" },
    });
    append(ledger, SESSION, {
      ...old,
      type: "TaskCompleted",
      payload: { summary: "There are two walrus jars." },
    });
    const attempt = await post();
    await say("input", "Label those jars.");
    const taskId = await ask("delegate_to_operator", "Label the two walrus jars");
    expect(recordedSources(ledger.database, SESSION, taskId)).toBe("unknown");
    // What is added later cannot make it count as drawing on nothing.
    await ask("steer_operator", "In green, please");
    expect(recordedSources(ledger.database, SESSION, taskId)).toBe("unknown");
    await hangUp(attempt);
  } finally {
    await host.close();
  }
}, 120_000);

test.each(["an addition", "an answer to its question"] as const)(
  "%s after a camera look keeps the worker's task out",
  async (told) => {
    using timers = stoppedClock();
    const run = await calls(timers, { isCoding: true });
    const { host, ledger, operator, say, post, hangUp, ask } = run;
    try {
      const attempt = await post();
      await say("input", "Please fix the failing test.");
      const taskId = await ask("delegate_to_operator", "Fix the failing test");
      expect(recordedSources(ledger.database, SESSION, taskId)).toEqual([]);
      if (told === "an answer to its question") {
        operator.emit({
          kind: "question",
          eventId: "question",
          threadId: "operator-session",
          requestId: "request-1",
          prompt: "Which part?",
          questions: [{ header: "Part", question: "Which part?", options: [] }],
          verbatim: {},
        });
        await timers.pass(80);
      }
      host.gateway.addBackground({
        ...host.ids(),
        brief: "A marzipan submarine is on the bench.",
        sources: "kept-out",
      });
      await timers.pass(80);
      await ask("steer_operator", "The marzipan submarine");
      expect(recordedSources(ledger.database, SESSION, taskId)).toBe("kept-out");
      await hangUp(attempt);
    } finally {
      await host.close();
    }
  },
  120_000,
);
