/**
 * The chat and the work of calls go on at once, and nothing that happens to one touches the other.
 * On the real daemon runtime with scripted models.
 */
import { describe, expect, spyOn, test } from "bun:test";
import type { FunctionCall } from "@overseer/provider-openai";
import { until } from "@overseer/test-support";
import { AttachmentStore } from "./attachments.ts";
import { useBrainDaemon } from "./brain-driver-daemon.ts";
import { command, task } from "./brain-driver-fixture.ts";
import { MAC, note, session, working } from "./chat-lane-fixture.ts";
import { addDiagnosticSink } from "./diagnostic-note.ts";
import { reset } from "./main-conversation-fixture.ts";
import {
  FakePhoneLines,
  FakePhoneRealtime,
  openCall,
  toolDefinition,
} from "./phone-runtime-fixture.ts";
import { createPhoneTrustGate } from "./phone-trust-gate.ts";
import type { OperatorRuntimeOptions } from "./runtime.ts";
import { openAiCall, resetCommand } from "./runtime-fixture.ts";
import { type Call, waitsAgain, write } from "./typed-work-fixture.ts";

useBrainDaemon();

async function both(options: Parameters<typeof session>[0] = {}) {
  const all = await session(options);
  const { work } = all;
  /** The requests that have not ended, by lane. */
  const open = () =>
    Object.fromEntries(
      work.ledger.database
        .query<{ lane: string; state: string }, []>(
          "SELECT lane, state FROM task_dispatches WHERE completed_at IS NULL ORDER BY lane",
        )
        .all()
        .map(({ lane, state }) => [lane, state]),
    );
  const ENDS = new Set(["TaskCompleted", "TaskFailed", "TaskCancelled"]);
  const ends = () =>
    work.ledger
      .replay(MAC, 0)
      .events.map(({ type }) => type)
      .filter((type) => ENDS.has(type));
  /** Types something that a helper of the chat then works on. */
  const typeWorking = async (id: string, what: string) => {
    const owner = await all.owner();
    const before = all.helpers().length;
    work.follow([working(what)]);
    owner.socket.send({ ...task(MAC, owner.socket.epoch, id, `Note ${what}`), source: "desktop" });
    await until(() => all.helpers().length > before);
    return owner;
  };
  const states = () => Object.fromEntries(all.helpers().map(({ name, status }) => [name, status]));
  return { ...all, work, open, ends, typeWorking, states };
}

type Both = Awaited<ReturnType<typeof both>>;

/** Has a helper write to Nora once the request for it is over, and returns the card for that. */
async function cardLeft({ work, typed, owner }: Both) {
  const release = work.holdWorkers();
  const [spawn, asks] = write("See you at eight");
  await typed("Tell Nora about eight", "I will.", [[spawn, { ...asks, timeout_ms: 1_000 }]]);
  release();
  return (await owner()).card();
}

/** The same while the request is still at work. */
async function writing({ work, owner: device }: Both) {
  const owner = await device();
  work.follow([write("See you at eight"), waitsAgain]);
  const input = task(MAC, owner.socket.epoch, "nora", "Tell Nora about eight");
  owner.socket.send({ ...input, source: "desktop" });
  return owner.card();
}

/** A call, and what it can stop: the ID of each by its request or name. */
async function calling(all: Both) {
  const { runtime } = all.work;
  const { hangUp } = await all.begin();
  const jobs = () =>
    Object.fromEntries(
      runtime.openWork(MAC)!.flatMap(({ job }) => (job?.request ? [[job.request, job.id]] : [])),
    );
  const send = (name: "cancel_operator_task" | "delegate_to_operator", more: object) =>
    runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: crypto.randomUUID(),
      name,
      ...more,
    });
  return {
    hangUp,
    jobs,
    delegate: (instruction: string) => send("delegate_to_operator", { instruction }),
    stop: (taskId?: string) => send("cancel_operator_task", { taskId }),
    heard: () => all.realtime.outputs.map(({ output }) => (output as { status: string }).status),
  };
}

/** A call on another device, which `begin` opens if it is no plain one. */
async function callFrom(all: Both, sessionId: string, begin?: (epoch: number) => Promise<void>) {
  const { runtime } = all.work;
  const { socket } = await all.work.owner(sessionId, undefined, { conversationCards: 1 });
  await (begin ? begin(socket.epoch) : openCall(runtime, sessionId, socket.epoch));
  const told = () =>
    all.realtime.outputs
      .filter(({ voiceSessionId }) => voiceSessionId === sessionId)
      .map(({ output }) => output as { status: string; what?: string });
  return {
    socket,
    hangUp: () => openAiCall(runtime, "DELETE", { sessionId, connectionEpoch: socket.epoch }),
    /** Cancel in the app there, on a job of the Mac. */
    cancelInApp: (commandId: string, taskId: string) =>
      socket.send({
        type: "conversation.answer",
        command: {
          ...command(MAC, socket.epoch, commandId),
          source: "desktop",
          type: "TaskCancel",
          taskId,
          payload: {},
        },
      }),
    jobs: () => (runtime.openWork(sessionId) ?? []).flatMap(({ job }) => job ?? []),
    stop: (taskId: string) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: sessionId,
        providerSessionId: `rtc_${sessionId}`,
        providerCallId: crypto.randomUUID(),
        name: "cancel_operator_task",
        taskId,
      }),
    heard: () => told().map(({ status }) => status),
    told,
  };
}

/** What else is told of the same end is told before anything new is read. */
const atOnce = () => Bun.sleep(0);
/**
 * Another device has asked to stop a helper that still sends what they approved. `answer` lets the
 * messenger finish.
 */
async function stopping(getCard: (all: Both) => ReturnType<typeof cardLeft>) {
  const all = await both({ helperStopMs: 1 });
  const answer = all.work.holdAnswers();
  const card = await getCard(all);
  (await all.owner()).approve(card);
  await until(() => all.work.notes.length === 1);
  const from = await callFrom(all, "kitchen");
  const [job] = from.jobs();
  await from.stop(job!.id);
  expect(from.heard()).toEqual(["cancellation_requested"]);
  return { all, answer, from, job: job! };
}

/** One request of the chat and one of the call, each with a helper at it. */
async function twoJobs() {
  const all = await both();
  const release = all.work.holdWorkers();
  await all.typeWorking("ferns", "Ferns");
  const call = await calling(all);
  all.work.follow([working("Cat")]);
  await call.delegate("Note Cat");
  await until(() => all.helpers().length === 2);
  expect(all.open()).toEqual({ chat: "active", work: "active" });
  expect(Object.keys(call.jobs()).toSorted()).toEqual(["Note Cat", "Note Ferns"]);
  return { ...all, ...call, release };
}

test("a typed question is answered while a job that a call left is at work", async () => {
  const { leaveWorking, typed, open, ends, states } = await both();
  const release = await leaveWorking("Cat");
  expect(open()).toEqual({ work: "active" });

  await typed("Do the ferns need water?", "They do.");
  await typed("And the cactus?", "It does not.");
  expect(open()).toEqual({ work: "active" });
  expect(ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  expect(states()).toEqual({ Cat: "running" });

  release();
  await until(() => ends().length === 3);
  expect(open()).toEqual({});
  expect(states()).toEqual({ Cat: "completed" });
});

describe("a Cancel", () => {
  test("of the chat leaves the job of a call and its helper alone", async () => {
    const { leaveWorking, typeWorking, open, ends, states } = await both();
    const release = await leaveWorking("Cat");
    const owner = await typeWorking("ferns", "Ferns");
    expect(open()).toEqual({ chat: "active", work: "active" });

    owner.cancel("ferns");
    await until(() => ends().length === 1);
    expect(ends()).toEqual(["TaskCancelled"]);
    expect(open()).toEqual({ work: "active" });
    await until(() => states().Ferns === "cancelled");
    expect(states().Cat).toBe("running");

    release();
    await until(() => ends().length === 2);
    expect(ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
  });

  test("of the job leaves the chat and its helper alone", async () => {
    const { work, leaveWorking, typeWorking, open, ends, states } = await both();
    const release = await leaveWorking("Cat");
    const owner = await typeWorking("ferns", "Ferns");
    const job = work.ledger.database
      .query<{ id: string }, []>("SELECT task_id AS id FROM task_dispatches WHERE lane = 'work'")
      .get()!.id;

    owner.cancel("job", job);
    await until(() => ends().length === 1);
    expect(ends()).toEqual(["TaskCancelled"]);
    expect(open()).toEqual({ chat: "active" });
    await until(() => states().Cat === "cancelled");
    expect(states().Ferns).toBe("running");

    release();
    await until(() => ends().length === 2);
    expect(ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
  });

  test("stops the helper of its own request, and not one that an earlier request left", async () => {
    const { work, typed, typeWorking, ends, states } = await both();
    const release = work.holdWorkers();
    await typed("Note the cat", "On it.", [note("Cat")]);
    const owner = await typeWorking("ferns", "Ferns");
    owner.cancel("ferns");
    await until(() => ends().length === 2);
    await until(() => states().Ferns === "cancelled");
    expect(states().Cat).toBe("running");
    release();
    await until(() => states().Cat === "completed");
  });

  test("stops a helper that it uses again, whoever started that", async () => {
    const { work, ledger, helpers, owner: device, typed, ends, states } = await both();
    await typed("Note the cat", "Noted.", [working("Cat")]);
    const [cat] = helpers();
    const release = work.holdWorkers();
    const owner = await device();
    // She does not wait for it, so nothing but its request leads to it.
    work.follow([
      ["send_input", { target: cat!.id, message: "Note the dog", timeout_ms: 1_000 }],
      working("Ferns"),
    ]);
    owner.socket.send({
      ...task(MAC, owner.socket.epoch, "dog", "And the dog"),
      source: "desktop",
    });
    await until(() => states().Ferns === "running");
    expect(states().Cat).toBe("running");
    owner.cancel("dog");
    await until(() => states().Cat === "cancelled");
    expect(ends()).toEqual(["TaskCompleted", "TaskCancelled"]);
    release();
    expect(ledger.subagents.sessionsAtWork()).toEqual([]);
  });
});

test("the chat ends when its provider refuses it, and the job goes on", async () => {
  const { work, leaveWorking, owner: device, typed, open, ends, states } = await both();
  const release = await leaveWorking("Cat");
  const { socket } = await device();
  work.follow(["fails", "fails"]);
  socket.send({
    ...task(MAC, socket.epoch, "lost", "Do the ferns need water?"),
    source: "desktop",
  });
  await until(() => ends().length === 1);
  expect(ends()).toEqual(["TaskFailed"]);
  expect([open(), states()]).toEqual([{ work: "active" }, { Cat: "running" }]);
  await typed("Do the ferns need water?", "They do.");
  release();
  await until(() => ends().length === 3);
  expect(ends()).toEqual(["TaskFailed", "TaskCompleted", "TaskCompleted"]);
});

test("each lane has a kernel of its own, and ends only that with its turn", async () => {
  const used: string[] = [];
  const kernel = (lane: string) => ({
    available: true,
    getStatus: () => ({ available: true, running: false }),
    bind: () => ({
      tools: [toolDefinition("node_repl")],
      async invoke() {
        used.push(`${lane} runs`);
        return { kind: "completed", data: "1" };
      },
    }),
    endTurn: async () => void used.push(`${lane} ends`),
    closeSession: async () => {},
    close: async () => {},
  });
  const nodeRepl = { chat: kernel("chat"), work: kernel("work") } as unknown as NonNullable<
    OperatorRuntimeOptions["nodeRepl"]
  >;
  const { leaveWorking, typed, ends } = await both({ nodeRepl });
  const release = await leaveWorking("Cat");
  await typed("What is one?", "One.", [["node_repl"]]);
  expect(used).toEqual(["chat runs", "chat ends"]);
  release();
  await until(() => ends().length === 2);
  await until(() => used.length === 3);
  expect(used.at(-1)).toBe("work ends");
});

test("the end of a call at the computer leaves the chat and its helper at work", async () => {
  let isWatched = false;
  const all = await both({
    ownsMac: true,
    desktop: {
      installed: () => true,
      open: () => {
        throw new Error("Nothing opens the Mac here");
      },
      preview: {
        start: () => void (isWatched = true),
        stop: () => void (isWatched = false),
        latest: () => undefined,
      },
    },
  });
  const { ends, states, open, work } = all;
  const release = work.holdWorkers();
  await all.typeWorking("ferns", "Ferns");
  const { hangUp } = await calling(all);
  const ids = { voiceSessionId: MAC, providerSessionId: `rtc_${MAC}` };
  expect(work.runtime.engageDesktop(ids)).toBe(true);
  expect(isWatched).toBe(true);

  await hangUp();
  await until(() => !isWatched);
  expect([open(), states(), ends()]).toEqual([{ chat: "active" }, { Ferns: "running" }, []]);
  release();
  await until(() => ends().length === 1);
  expect(ends()).toEqual(["TaskCompleted"]);
});

describe("by voice", () => {
  test("a call begins work while a typed request is at work, and stops either", async () => {
    for (const [request, helper, lane] of [
      ["Note Ferns", "Ferns", "work"],
      ["Note Cat", "Cat", "chat"],
    ] as const) {
      const c = await twoJobs();
      await c.stop(c.jobs()[request]);
      await until(() => c.states()[helper] === "cancelled");
      expect(c.ends()).toEqual(["TaskCancelled"]);
      expect(c.open()).toEqual({ [lane]: "active" });
      expect(Object.values(c.states()).toSorted()).toEqual(["cancelled", "running"]);
      c.release();
      await until(() => c.ends().length === 2);
      expect(c.ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
      expect(Object.values(c.states()).toSorted()).toEqual(["cancelled", "completed"]);
    }
  });

  test("it stops both, one after the other", async () => {
    const c = await twoJobs();
    await Promise.all(Object.values(c.jobs()).map((id) => c.stop(id)));
    await until(() => c.ends().length === 2);
    expect(c.ends()).toEqual(["TaskCancelled", "TaskCancelled"]);
    await until(() => Object.values(c.states()).every((state) => state === "cancelled"));
    expect(c.jobs()).toEqual({});
  });

  test("a stop that names nothing is for the work of the call alone", async () => {
    const c = await twoJobs();
    await c.stop();
    await until(() => c.ends().length === 1);
    expect(c.open()).toEqual({ chat: "active" });
    // The chat goes on, and is not what a call means without naming it.
    await expect(c.stop()).rejects.toThrow("No matching active task to cancel");
    expect(c.runtime.activeTaskInstruction(MAC)).toBeUndefined();
    c.release();
  });

  test("a call on another device stops either, and says so once it has stopped", async () => {
    for (const [request, helper, lane] of [
      ["Note Ferns", "Ferns", "work"],
      ["Note Cat", "Cat", "chat"],
    ] as const) {
      const c = await twoJobs();
      const id = c.jobs()[request]!;
      const from = await callFrom(c, "kitchen");
      expect(from.jobs().map((job) => [job.id, job.isOutOfReach])).toContainEqual([id, undefined]);
      const epoch = c.work.ledger.currentSessionConnection(MAC)!.connectionEpoch;
      await from.stop(id);
      expect(from.told()).toEqual([{ status: "stopped", what: request }]);
      expect(c.ends()).toEqual(["TaskCancelled"]);
      expect(c.open()).toEqual({ [lane]: "active" });
      await until(() => c.states()[helper] === "cancelled");
      expect(Object.values(c.states()).toSorted()).toEqual(["cancelled", "running"]);
      // The other device is still connected as it was.
      expect(c.work.ledger.currentSessionConnection(MAC)!.connectionEpoch).toBe(epoch);
      c.release();
      await until(() => c.ends().length === 2);
    }
  });

  test("a call on another device calls off a message that waits its turn there", async () => {
    const c = await twoJobs();
    await (await c.owner()).leave("cactus", "Water the cactus", []);
    const from = await callFrom(c, "kitchen");
    const held = from.jobs().filter(({ isHeld }) => isHeld);
    expect(held).toMatchObject([{ request: "Water the cactus" }]);
    await from.stop(held[0]!.id);
    expect(from.heard()).toEqual(["stopped"]);
    expect(from.jobs().some(({ isHeld }) => isHeld)).toBe(false);
    expect(Object.values(c.states())).toEqual(["running", "running"]);
    c.release();
  });

  test("a stop that names nothing leaves a typed message that waits its turn", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    const owner = await all.typeWorking("ferns", "Ferns");
    await owner.leave("cactus", "Water the cactus", []);
    const { stop } = await calling(all);
    await expect(stop()).rejects.toThrow("No matching active task to cancel");
    expect(all.work.state("cactus")).toBe("queued");
    release();
  });

  test("a typed message that waited its turn is not what the call holds, also as it starts", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    const owner = await all.typeWorking("ferns", "Ferns");
    await owner.leave("cactus", "Water the cactus", []);
    const { stop } = await calling(all);
    const goOn = all.work.holdRequests();
    release();
    await until(() => all.work.state("cactus") === "dispatching");
    // A stop that names nothing would be for what this returns.
    expect(all.runtime.waitingTask(MAC)).toBeUndefined();
    await expect(stop()).rejects.toThrow("No matching active task to cancel");
    goOn();
    await until(() => all.work.state("cactus") === "completed");
  });

  test("a stop for what a helper was at does not stop what it was given since", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    await all.typed("Note the cat", "On it.", [note("Cat")]);
    const from = await callFrom(all, "kitchen");
    const [before] = from.jobs();
    release();
    await until(() => all.states().Cat === "completed");

    const releaseAgain = all.work.holdWorkers();
    const again = { target: all.helpers()[0]!.id, message: "Note the dog", timeout_ms: 1_000 };
    await all.typed("And the dog", "On it.", [["send_input", again]]);
    await expect(from.stop(before!.id)).rejects.toThrow("No matching active task to cancel");
    expect(all.states()).toEqual({ Cat: "running" });
    // The list has it by another name, which does stop it.
    await from.stop(from.jobs()[0]!.id);
    expect(from.heard()).toEqual(["stopped"]);
    expect(all.states()).toEqual({ Cat: "cancelled" });
    releaseAgain();
  });

  test.each([
    ["with its request at work", writing],
    ["alone", cardLeft],
  ])(
    "a helper %s has stopped only once a message that they approved is out",
    async (_, getCard) => {
      const all = await both({ helperStopMs: 1 });
      const answer = all.work.holdAnswers();
      const card = await getCard(all);
      const owner = await all.owner();
      owner.approve(card);
      await until(() => all.work.notes.length === 1);

      const from = await callFrom(all, "kitchen");
      await from.stop(from.jobs()[0]!.id);
      expect(from.heard()).toEqual(["cancellation_requested"]);
      expect(all.states()).toEqual({ "Write to Nora": "running" });
      answer();
      await until(() => from.heard().length === 2);
      expect(from.heard()).toEqual(["cancellation_requested", "stopped"]);
      expect(all.states()["Write to Nora"]).not.toBe("running");
    },
  );

  describe("while a helper that is to stop still sends what they approved", () => {
    test("it is listed as stopping, and said to have stopped once", async () => {
      const { answer, from, job, all } = await stopping(cardLeft);
      expect(all.runtime.openWork("kitchen")).toMatchObject([
        { by: "helper", state: "stopping", job: { id: job.id } },
      ]);
      await from.stop(job.id);
      expect(from.heard()).toEqual(["cancellation_requested", "cancellation_requested"]);
      answer();
      await until(() => from.heard().includes("stopped"));
      await atOnce();
      expect(from.heard().filter((status) => status === "stopped")).toHaveLength(1);
    });

    test("one stop of its request and one of the helper are confirmed once", async () => {
      const { answer, from, job, all } = await stopping(writing);
      await until(() => all.ends().length === 1);
      const [helper] = from.jobs();
      expect(helper).toMatchObject({ by: "helper" });
      expect(helper!.id).not.toBe(job.id);
      await from.stop(helper!.id);
      answer();
      await until(() => from.heard().includes("stopped"));
      await atOnce();
      expect(from.heard()).toEqual(["cancellation_requested", "cancellation_requested", "stopped"]);
    });

    test.each([
      ["its device", MAC],
      ["that of the call", "kitchen"],
    ])("it is not named once %s has left the conversation", async (_, sessionId) => {
      const { answer, from, job, all } = await stopping(writing);
      expect(job.request).toBe("Tell Nora about eight");
      all.work.ledger.conversation.leave(sessionId);
      answer();
      await until(() => from.heard().includes("stopped"));
      expect(from.told().at(-1)).toEqual({ status: "stopped" });
    });

    test("nothing is said to a call that has ended", async () => {
      const { all, answer, from, job } = await stopping(cardLeft);
      const other = await callFrom(all, "hall");
      await other.stop(job.id);
      await from.hangUp();
      answer();
      await until(() => other.heard().includes("stopped"));
      await atOnce();
      expect(from.heard()).toEqual(["cancellation_requested"]);
    });
  });

  test("a call on another device stops a helper that outlived its request", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    await all.typed("Note the cat", "On it.", [note("Cat")]);
    const from = await callFrom(all, "kitchen");
    const [helper] = from.jobs();
    expect(helper).toMatchObject({ by: "helper", askedOn: {} });
    await from.stop(helper!.id);
    expect(from.told()).toEqual([
      { status: "stopped", ...(helper!.request && { what: helper!.request }) },
    ]);
    expect(all.states()).toEqual({ Cat: "cancelled" });
    release();
  });

  test("a call outside of the conversation is told that a helper is one, and no name", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    await all.typed("Note the cat", "On it.", [note("Cat")]);
    const from = await callFrom(all, "kitchen", async (epoch) => {
      await openCall(all.work.runtime, "kitchen", epoch);
      all.work.ledger.conversation.leave("kitchen");
    });
    expect(from.jobs()).toEqual([
      { id: expect.any(String), by: "helper", askedOn: {}, isOutOfReach: true },
    ]);
    release();
  });

  test.each([
    [
      "with somebody else",
      async ({ work }: Both, epoch: number) => void (await work.phoneCall("kitchen", epoch)),
    ],
    [
      "outside of the conversation",
      async ({ work }: Both, epoch: number) => {
        await openCall(work.runtime, "kitchen", epoch);
        work.ledger.conversation.leave("kitchen");
      },
    ],
  ])("a call %s stops nothing of it", async (_, begin) => {
    const c = await twoJobs();
    const from = await callFrom(c, "kitchen", (epoch) => begin(c, epoch));
    expect(from.jobs().every(({ isOutOfReach }) => isOutOfReach)).toBe(true);
    for (const id of Object.values(c.jobs()))
      await expect(from.stop(id)).rejects.toThrow("No matching active task to cancel");
    expect(c.open()).toEqual({ chat: "active", work: "active" });
    c.release();
  });

  test("a request that somebody on the phone made is not theirs to stop from elsewhere", async () => {
    const all = await both();
    const { socket } = await all.owner();
    const hangUp = await all.work.phoneCall(MAC, socket.epoch);
    all.work.keepBusy();
    await all.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: "caller",
      name: "delegate_to_operator",
      instruction: "Note Cat",
    });
    await until(() => all.open().work === "active");
    await hangUp();
    // From then on the session is the owner's again.
    await (await all.begin()).hangUp();
    const [{ task_id: id }] = all.work.ledger.database
      .query<{ task_id: string }, []>("SELECT task_id FROM task_dispatches")
      .all() as [{ task_id: string }];
    const from = await callFrom(all, "kitchen");
    await expect(from.stop(id)).rejects.toThrow("No matching active task to cancel");
    from.cancelInApp("stop", id);
    await until(() => from.socket.errors.length === 1);
    expect(all.open()).toEqual({ work: "active" });
  });

  test("the app on another device can stop one too, and only once", async () => {
    const c = await twoJobs();
    const { socket, cancelInApp } = await callFrom(c, "kitchen");
    const receipts = () => socket.messages.filter(({ type }) => type === "command");
    const ferns = c.jobs()["Note Ferns"]!;
    cancelInApp("stop", ferns);
    await until(() => c.ends().length === 1);
    cancelInApp("stop", ferns);
    await until(() => receipts().length === 2);
    expect(receipts()).toMatchObject([{ duplicate: false }, { duplicate: true }]);
    expect(c.open()).toEqual({ work: "active" });
    cancelInApp("nothing", "task-nobody-knows");
    await until(() => socket.errors.length === 1);
    expect(c.open()).toEqual({ work: "active" });
    c.release();
  });

  test("a helper that outlived its request is stopped by itself, and only it", async () => {
    const all = await both();
    const release = all.work.holdWorkers();
    await all.typed("Note the cat", "On it.", [note("Cat")]);
    await all.typeWorking("ferns", "Ferns");
    const { jobs, stop } = await calling(all);
    // That of the ferns goes with its request.
    expect(Object.keys(jobs()).toSorted()).toEqual(["Cat", "Note Ferns"]);

    await stop(jobs().Cat);
    expect(all.realtime.outputs.map(({ output }) => output)).toEqual([
      { status: "stopped", what: "Cat" },
    ]);
    expect(all.states()).toEqual({ Cat: "cancelled", Ferns: "running" });
    expect(all.open()).toEqual({ chat: "active" });
    release();
    await until(() => all.ends().length === 2);
    expect(all.states()).toEqual({ Cat: "cancelled", Ferns: "completed" });
    expect(all.work.notes).toHaveLength(1);
  });
});

/** Keeps the next request from being sent, once its turn has come, until `goOn`. */
function holdPreparing() {
  const reached = Promise.withResolvers<void>();
  const goesOn = Promise.withResolvers<void>();
  const { resolve } = AttachmentStore.prototype;
  const held = spyOn(AttachmentStore.prototype, "resolve").mockImplementationOnce(async function (
    this: AttachmentStore,
    id,
  ) {
    held.mockRestore();
    reached.resolve();
    await goesOn.promise;
    return resolve.call(this, id);
  });
  return { reached: reached.promise, goOn: goesOn.resolve };
}

test("what the owner asks for is not sent into a phone call that begins meanwhile", async () => {
  const all = await both({ realtime: new FakePhoneLines() });
  const { hangUp } = await all.begin();
  const { reached, goOn } = holdPreparing();
  const asked = all.work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: "line-1",
    providerCallId: "letter",
    name: "delegate_to_operator",
    instruction: "Read me the letter from Nora",
  });
  await reached;
  await hangUp();
  const { socket } = await all.owner();
  const callEnds = await all.work.phoneCall(MAC, socket.epoch);
  goOn();
  await asked;
  await until(() => Object.keys(all.open()).length === 0);
  expect(all.work.requests).toEqual([]);
  expect(all.ends()).toEqual(["TaskFailed"]);
  await callEnds();
  // Whoever is on the phone hears nothing of it.
  const { outputs, delivered, backgrounds } = all.realtime;
  expect([outputs, delivered, backgrounds]).toEqual([[], [], []]);
});

test("the owner's work is not sent back into a phone call that has begun meanwhile", async () => {
  const judged = Promise.withResolvers<void>();
  const verdict = Promise.withResolvers<"partial">();
  const LETTERS = "Read me the letter from Nora, and the one from Tom";
  const all = await both({
    realtime: new FakePhoneLines(),
    judgeReply({ asked }) {
      if (asked[0] !== LETTERS) return Promise.resolve("complete");
      judged.resolve();
      return verdict.promise;
    },
  });
  const ask = (line: string, instruction: string) =>
    all.work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: line,
      providerCallId: line,
      name: "delegate_to_operator",
      instruction,
    });
  // The thread began for a caller, so it takes what is sent on another phone call.
  const first = await all.owner();
  const firstEnds = await all.work.phoneCall(MAC, first.socket.epoch);
  all.work.follow([{ says: "It opens at nine." }]);
  await ask("line-1", "When does the museum open?");
  await until(() => all.ends().length === 1);
  await firstEnds();

  const { hangUp } = await all.begin();
  all.work.follow([{ says: "She will be here at six." }]);
  await ask("line-2", LETTERS);
  await judged.promise;
  await hangUp();
  const { socket } = await all.owner();
  const callEnds = await all.work.phoneCall(MAC, socket.epoch);
  const asked = all.work.requests.length;
  verdict.resolve("partial");
  // The reply stands as the result, which the owner still gets.
  await until(() => all.ends().length === 2);
  expect(all.ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  expect(all.work.requests).toHaveLength(asked);
  await callEnds();
});

describe("on a later call, while the work of an earlier one goes on", () => {
  const BOTH = "Stop looking for a cat sitter, and from now on ask for Tom.";
  const RULE = "When you look for a sitter, ask for Tom.";

  /** Call 1 has left a job with a helper at it, and the owner has typed another one since. */
  async function later() {
    const all = await both({
      realtime: new FakePhoneLines(),
      judgeRuleChange: async () => true,
      lastWordsWaitMs: 1,
    });
    const { runtime, ledger } = all.work;
    const release = all.work.holdWorkers();
    const send = (line: string, name: "delegate_to_operator" | "steer_operator", more: object) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: line,
        providerCallId: `${line}-${name}`,
        name,
        ...more,
      });
    const { hangUp } = await all.begin();
    all.work.follow([working("Gardener")]);
    await send("line-1", "delegate_to_operator", { instruction: "Note Gardener" });
    await until(() => all.helpers().length === 1);
    await hangUp();
    await all.typeWorking("sitter", "Sitter");

    const call = await all.begin();
    const jobs = () => runtime.openWork(MAC)!.filter(({ job }) => job && !job.by);
    const jobNamed = (request: string) => jobs().find(({ job }) => job!.request === request);
    const rules = () => ledger.standingInstructions.list().map(({ text }) => text);
    const asked = all.work.requests.length;
    return {
      ...all,
      ...call,
      release,
      jobNamed,
      rules,
      /** Stops the sitter and hands over the same words, as the call does. */
      async says(more: Pick<FunctionCall, "afterHangUp" | "promised"> = {}) {
        all.work.follow([
          { says: "A gardener is found." },
          ["add_standing_instruction", { text: RULE }],
          { says: "Tom it is." },
        ]);
        const said = [{ providerSessionId: "line-2", role: "user" as const, startMs: 1_000 }];
        runtime.recordVoiceTurn({ voiceSessionId: MAC, ...said[0]!, text: BOTH, sources: [] });
        await runtime.handleOpenAiFunctionCall({
          voiceSessionId: MAC,
          providerSessionId: "line-2",
          providerCallId: "stop",
          name: "cancel_operator_task",
          taskId: jobNamed("Note Sitter")!.job!.id,
          ...(more.afterHangUp && { afterHangUp: true }),
        });
        await send("line-2", "steer_operator", { instruction: BOTH, said, ...more });
      },
      /** What the threads were given since, and the rules once all is over. */
      async finishes() {
        // Nothing of it went to the work of the other call.
        expect(jobNamed(BOTH)?.state).toBe("held");
        expect(all.open()).toMatchObject({ work: expect.any(String) });
        expect(all.work.requests.slice(asked).some(({ text }) => text.includes(BOTH))).toBe(false);
        release();
        await until(() => rules().length > 0 && Object.keys(all.open()).length === 0);
        expect(rules()).toEqual([RULE]);
        expect(all.ends()).toEqual(["TaskCancelled", "TaskCompleted", "TaskCompleted"]);
        expect(ledger.delegationSteers()).toEqual([]);
      },
    };
  }

  test.each([
    ["a correction beside a stop", {}],
    [
      "what she has promised",
      { promised: [{ at: 1_000, reply: "I'll note that.", isDropped: false }] },
    ],
  ])("%s is a request of its own, which comes after that work", async (_, more) => {
    const c = await later();
    await c.says(more);
    const heard = c.realtime.outputs.filter(({ providerCallId }) => providerCallId !== "stop");
    const receipt = { status: "queued_after_work", what: BOTH, running: "Note Gardener" };
    expect(heard).toMatchObject([{ providerSessionId: "line-2", output: receipt }]);
    await c.finishes();
    await until(() =>
      c.realtime.outputs.some(({ output }) => JSON.stringify(output).includes("Tom it is")),
    );
  });

  test("it keeps its rights though they hang up before its turn comes", async () => {
    const c = await later();
    await c.says();
    await c.hangUp();
    await c.finishes();
  });

  test("it waits until somebody else's phone call in the session is over", async () => {
    const c = await later();
    await c.says();
    await c.hangUp();
    const { socket } = await c.owner();
    const hangUp = await c.work.phoneCall(MAC, socket.epoch);
    c.release();
    await until(() => c.ends().length === 2);
    // A request from another device passes it meanwhile, though it is newer.
    await callFrom(c, "kitchen");
    c.work.follow([{ says: "It opens at nine." }]);
    await c.work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: "kitchen",
      providerSessionId: "line-1",
      providerCallId: "museum",
      name: "delegate_to_operator",
      instruction: "When does the museum open?",
    });
    const events = () => c.work.ledger.replay("kitchen", 0).events;
    await until(() => events().some(({ type }) => type === "TaskCompleted"));
    expect(c.ends()).toEqual(["TaskCancelled", "TaskCompleted"]);
    expect(c.open()).toEqual({ work: "queued" });
    c.work.follow([{ says: "Tom it is." }]);
    await hangUp();
    await until(() => c.ends().length > 2);
    expect(c.ends().at(-1)).toBe("TaskCompleted");
    expect(c.work.requests.at(-1)!.text).toContain(BOTH);
  });

  test.each(["gets no line", "is let go"])(
    "it starts by itself once a phone call that has the session %s",
    async (ending) => {
      const c = await later();
      await c.says();
      await c.hangUp();
      const { socket } = await c.owner();
      const { runtime } = c.work;
      const taken = Promise.withResolvers<void>();
      const fails = Promise.withResolvers<never>();
      let failed: Promise<void> | undefined;
      if (ending === "is let go")
        runtime.registerPhoneTrustGate(
          MAC,
          await createPhoneTrustGate({
            callId: "call",
            callerId: "+34600111222",
            ownerPhoneNumbers: ["+34600000000"],
            verifier: {
              hasPassphrase: async () => true,
              verifySpokenUtterance: async () => false,
              scrubPassphrase: async (text) => text,
            },
          }),
        );
      else {
        c.realtime.createCall = () => {
          taken.resolve();
          return fails.promise;
        };
        failed = expect(c.work.phoneCall(MAC, socket.epoch)).rejects.toThrow();
        await taken.promise;
      }
      c.release();
      await until(() => c.ends().length === 2);
      await Bun.sleep(50);
      expect(c.open()).toEqual({ work: "queued" });

      if (ending === "is let go") runtime.unregisterPhoneTrustGate(MAC);
      else fails.reject(new Error("No line"));
      await failed;
      await until(() => c.ends().length > 2);
      expect(c.ends().at(-1)).toBe("TaskCompleted");
      expect(c.work.requests.at(-1)!.text).toContain(BOTH);
    },
  );

  test("it waits for that too if the phone call begins as it is about to be sent", async () => {
    const c = await later();
    await c.says();
    await c.hangUp();
    const { socket } = await c.owner();
    const { reached, goOn } = holdPreparing();
    c.release();
    await reached;
    const hangUp = await c.work.phoneCall(MAC, socket.epoch);
    const asked = c.work.requests.length;
    goOn();
    await until(() => c.open().work !== "dispatching");
    expect(c.open()).toEqual({ work: "queued" });
    expect(c.work.requests).toHaveLength(asked);
    await hangUp();
    await until(() => c.ends().length > 2);
    expect(c.ends().at(-1)).toBe("TaskCompleted");
    const { text, tools } = c.work.requests.at(-1)!;
    expect(text).toContain(BOTH);
    // It has the tools of the call that it was asked on.
    expect(tools).toContain("add_standing_instruction");
  });

  test("it waits as well while that work has a card open", async () => {
    const all = await both({ realtime: new FakePhoneLines() });
    const { runtime } = all.work;
    const send = (line: string, name: FunctionCall["name"], instruction: string) =>
      runtime.handleOpenAiFunctionCall({
        voiceSessionId: MAC,
        providerSessionId: line,
        providerCallId: `${line}-${name}`,
        name,
        instruction,
      });
    const { hangUp } = await all.begin();
    all.work.follow([
      write("See you at eight"),
      waitsAgain,
      { says: "Sent." },
      { says: "Tom it is." },
    ]);
    await send("line-1", "delegate_to_operator", "Tell Nora about eight");
    await hangUp();
    const card = await (await all.owner()).card();
    await all.begin();
    await send("line-2", "steer_operator", "From now on ask for Tom.");
    expect(all.realtime.outputs.at(-1)!.output).toEqual({ status: "queued_behind_card" });
    (await all.owner()).approve(card);
    await until(() => all.ends().length === 2);
    expect(all.ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  });

  test("so is one while a typed request holds the only lane", async () => {
    const all = await both({ isOn: false });
    const release = all.work.holdWorkers();
    await all.typeWorking("sitter", "Sitter");
    await all.begin();
    all.work.follow([{ says: "A sitter is found." }, { says: "Tom it is." }]);
    await all.work.runtime.handleOpenAiFunctionCall({
      voiceSessionId: MAC,
      providerSessionId: `rtc_${MAC}`,
      providerCallId: "wish",
      name: "steer_operator",
      instruction: "From now on ask for Tom.",
    });
    const output = { status: "queued_after_work", running: "Note Sitter" };
    expect(all.realtime.outputs).toMatchObject([{ output }]);
    expect(all.ends()).toEqual([]);
    release();
    await until(() => all.ends().length === 2);
    expect(all.ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
    expect(all.work.requests.at(-1)!.text).toContain("From now on ask for Tom.");
  });

  test("so is a correction said as they hang up", async () => {
    const c = await later();
    // What is said on this one is not added to it.
    expect(c.jobNamed("Note Gardener")?.takesWordsOf).toBe("line-1");
    await c.hangUp();
    await c.says({ afterHangUp: true });
    await c.finishes();
  });
});

test("each goes on by itself after a kill, and none is done twice", async () => {
  const { work, leaveWorking, typeWorking, open, ends } = await both();
  await leaveWorking("Cat");
  await typeWorking("ferns", "Ferns");
  expect(open()).toEqual({ chat: "active", work: "active" });

  await work.kill();
  await until(() => ends().length === 2);
  expect(ends()).toEqual(["TaskCompleted", "TaskCompleted"]);
  expect(open()).toEqual({});
});

test("work that waits for the approval of a message holds up nobody, and the cards take turns", async () => {
  const { work, owner: device, begin, open, ends, typed } = await both();
  const { hangUp } = await begin();
  const waitsFor = 180_000;
  /** Her request goes on after the message, so it waits for the answer to the card. */
  const waitsLong = (request: string): Call => {
    const [name, targets] = waitsAgain(request);
    return [name, { ...targets, timeout_ms: waitsFor }];
  };
  work.follow([write("See you at eight"), waitsLong]);
  await work.runtime.handleOpenAiFunctionCall({
    voiceSessionId: MAC,
    providerSessionId: `rtc_${MAC}`,
    providerCallId: "write",
    name: "delegate_to_operator",
    instruction: "Tell Nora that we meet at eight",
  });
  const first = await (await device()).card();
  await until(() => work.requests.length === 2);
  await hangUp();
  await typed("Do the ferns need water?", "They do.");
  expect(open()).toEqual({ work: "active" });

  const owner = await device();
  work.follow([write("Bring the ferns"), waitsLong]);
  let isQueued = false;
  const stopListening = addDiagnosticSink({
    record: (type) => (isQueued ||= type === "approval.queued"),
    protect: () => {},
  });
  const asked = work.requests.length;
  owner.socket.send({ ...task(MAC, owner.socket.epoch, "ferns", "Ask her"), source: "desktop" });
  await until(() => isQueued && work.requests.length === asked + 2);
  stopListening();
  // Both have asked, and only the one whose card is up waits for the owner.
  const shown = await owner.card();
  expect(shown.approvalId).toBe(first.approvalId);
  const asking = work.runtime.openWork(MAC)!.filter(({ state }) => state === "waits_for_approval");
  expect(asking.filter(({ by }) => by === "helper")).toHaveLength(1);
  expect(work.runtime.isThreadAtRest(`${MAC}/1`)).toBe(false);
  // The other one's request does not give up on it, however long the owner takes.
  const now = performance.now.bind(performance);
  using clock = spyOn(performance, "now").mockImplementation(() => now() + 2 * waitsFor);
  await Bun.sleep(1_000);
  expect(clock).toHaveBeenCalled();
  expect(open()).toEqual({ work: "active", chat: "active" });
  owner.approve(shown);
  owner.approve(await owner.card(shown));
  await until(() => ends().length === 3);
  expect(work.notes.toSorted()).toEqual([
    "send_message Bring the ferns",
    "send_message See you at eight",
  ]);
});

test("the card of a call is followed there from when it opens, behind one of the chat", async () => {
  type Followed = Parameters<
    NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["followResult"]>
  >[1];
  const followed: Followed[] = [];
  class Line extends FakePhoneRealtime {
    noteWatch() {
      return true;
    }
    followResult(_call: object, result: Followed) {
      followed.push(result);
    }
  }
  const all = await both({ realtime: new Line() });
  const desk = await all.owner();
  all.work.follow([write("The roses are not")]);
  desk.socket.send({ ...task(MAC, desk.socket.epoch, "roses", "Tell her"), source: "desktop" });
  const typed = await desk.card();
  await until(() => all.work.state("roses") === "completed");

  const { delegate } = await calling(all);
  let isQueued = false;
  const stopListening = addDiagnosticSink({
    record: (type) => (isQueued ||= type === "approval.queued"),
    protect: () => {},
  });
  all.work.follow([write("The tulips are fine")]);
  await delegate("Tell Nora that the tulips are fine");
  await until(() => isQueued);
  stopListening();
  // That one was up before the call.
  expect(followed).toMatchObject([{ request: "Tell her" }]);

  const owner = await all.owner();
  owner.approve(typed);
  const asked = await owner.card(typed);
  await until(() => followed.length > 1);
  expect(followed[1]).toMatchObject({ request: "Tell Nora that the tulips are fine" });
  expect(followed.map(({ isPending }) => isPending!())).toEqual([false, true]);
  owner.approve(asked, "deny");
  await until(() => !followed[1]!.isPending!());
  expect(followed).toHaveLength(2);
});

test("a request that waits behind the card of a scene goes on when that card is withdrawn", async () => {
  const {
    work,
    owner: device,
    ends,
  } = await both({
    apparition: {
      callReadOnlyTool: () => Promise.reject(new Error("Unused")),
      async callTool(server, name, args, options) {
        await options?.authorize?.({
          ...server,
          tool: { name, inputSchema: {} },
          arguments: args as Record<string, unknown>,
          decision: "require_approval",
          permissionTier: "ask",
        });
        throw new Error("Not approved");
      },
    },
  });
  const owner = await device();
  const page = new AbortController();
  const tap = fetch(`http://127.0.0.1:${work.runtime.port}/v1/plugins/apparition/scene`, {
    method: "POST",
    signal: page.signal,
    headers: {
      "x-session-id": MAC,
      "x-client-id": `client-${MAC}`,
      "x-connection-epoch": String(owner.socket.epoch),
    },
    body: JSON.stringify({
      id: crypto.randomUUID(),
      revision: 1,
      type: "action",
      itemId: "one",
      actionId: "play",
    }),
  }).catch(() => undefined);
  const scene = await owner.card();
  expect(scene.taskId).toBe("apparition");

  let isQueued = false;
  const stopListening = addDiagnosticSink({
    record: (type) => (isQueued ||= type === "approval.queued"),
    protect: () => {},
  });
  work.follow([write("Bring the ferns")]);
  owner.socket.send({ ...task(MAC, owner.socket.epoch, "ferns", "Ask her"), source: "desktop" });
  await until(() => isQueued);
  stopListening();
  page.abort();
  await tap;
  owner.approve(await owner.card(scene));
  await until(() => ends().length === 1 && work.notes.length > 0);
  expect(work.notes).toEqual(["send_message Bring the ferns"]);
});

test("a Reset waits until neither has anything open", async () => {
  const { work, leaveWorking, typeWorking, ends } = await both();
  const release = await leaveWorking("Cat");
  await typeWorking("ferns", "Ferns");
  expect(() => reset(work.ledger, MAC)).toThrow();
  release();
  await until(() => ends().length === 2);
  await until(() => !work.ledger.operatorSettling());
  expect(() => reset(work.ledger, MAC)).not.toThrow();
});

test("a Reset stops what nobody knows the state of, in both", async () => {
  const c = await both();
  c.work.loseReceipts();
  c.work.keepBusy();
  const { hangUp, delegate } = await calling(c);
  await delegate("Find the ferry");
  await until(() => c.open().work === "indeterminate");
  await hangUp();
  c.work.keepBusy();
  const { socket } = await c.owner();
  socket.send({ ...task(MAC, socket.epoch, "ferns", "Water the ferns"), source: "desktop" });
  await until(() => c.open().chat === "indeterminate");
  expect(c.open()).toEqual({ chat: "indeterminate", work: "indeterminate" });
  socket.send(resetCommand(MAC, socket.epoch));
  await until(() => c.ends().length === 2 || socket.errors.length > 0);
  expect(socket.errors).toEqual([]);
  expect(c.ends()).toEqual(["TaskCancelled", "TaskCancelled"]);
  await until(() => c.work.ledger.operatorGeneration(MAC)!.contextEpoch > 1);
});
