import { expect, test } from "bun:test";
import { ownClock } from "@overseer/test-support/clock";
import {
  createOutbox,
  Interrupted,
  type UnsentMessage,
  type UnsentStore,
} from "@overseer/ui/outbox";
import { createLegConnection } from "@overseer/ui/leg-connection";
import { CommandRefused, createAndroidCommand, createCommandSender } from "./control.ts";

ownClock();

type Command = ReturnType<typeof createAndroidCommand>;
type Connection = { sessionId: string; connectionEpoch: number; provider: "openai" };

/** Takes commands as the ledger does: once by ID, only of the current epoch, only as they were. */
function createDaemon() {
  const receipts = new Map<string, string>();
  const epochs = new Map<string, number>();
  const daemon = {
    /** The requests that work was started for. */
    dispatched: [] as string[],
    /** What happens to the next answers. */
    answers: [] as ("lost" | "late" | "busy")[],
    connect(sessionId: string): Connection {
      const connectionEpoch = (epochs.get(sessionId) ?? 0) + 1;
      epochs.set(sessionId, connectionEpoch);
      return { sessionId, connectionEpoch, provider: "openai" };
    },
    take(frame: Command | { type: "client.command.lookup"; command: Command }, on: Connection) {
      const isLookup = frame.type === "client.command.lookup";
      const command = isLookup ? (frame as { command: Command }).command : (frame as Command);
      if (command.sessionId !== on.sessionId) throw new Error("Session mismatch");
      const hash = JSON.stringify(command);
      const known = receipts.get(command.commandId);
      if (known !== undefined) {
        if (known !== hash) throw new Error(`command_id_reuse: ${command.commandId}`);
        return { duplicate: true };
      }
      if (isLookup) throw new Error("No committed receipt yet");
      if (command.connectionEpoch !== epochs.get(on.sessionId))
        throw new Error("Stale connection epoch");
      receipts.set(command.commandId, hash);
      daemon.dispatched.push(command.taskId!);
      return { duplicate: false };
    },
  };
  return daemon;
}

function memory() {
  let saved: UnsentMessage[] = [];
  const store = {
    /** The storage refuses everything. */
    isBroken: false,
    load: async () => saved,
    async save(_owner: string, messages: readonly UnsentMessage[]) {
      if (store.isBroken) throw new Error("Aborted");
      saved = messages.map((message) => Object.assign({}, message));
    },
    async clear() {
      saved = [];
    },
  };
  return store satisfies UnsentStore;
}

/** The app from its start on, until it is killed. */
function startApp(daemon: ReturnType<typeof createDaemon>, store: UnsentStore, leg = "phone") {
  let connection: Connection | undefined = daemon.connect(leg);
  let isAlive = true;
  const settled: string[] = [];
  const sender = createCommandSender({
    connection: () => connection,
    async send(message) {
      const on = connection;
      if (!on || !isAlive) return { sent: false };
      await Bun.sleep(20);
      const frame = JSON.parse(JSON.stringify(message));
      const { commandId } = frame.command ?? frame;
      const answer = daemon.answers.shift();
      if (answer === "busy") {
        sender.reject(commandId, new Error("The ledger is busy"));
        return { sent: true };
      }
      let reply: () => void;
      try {
        const { duplicate } = daemon.take(frame, on);
        reply = () => sender.accept(commandId, duplicate, {});
      } catch (error) {
        reply = () => sender.reject(commandId, new CommandRefused((error as Error).message));
      }
      if (answer === "late") setTimeout(reply, 45_000);
      else if (answer !== "lost") reply();
      return { sent: true };
    },
  });
  const outbox = createOutbox({
    store,
    keep: () => false,
    warn() {},
    canSend: () => isAlive && connection !== undefined,
    hasArrived: () => false,
    leg: createLegConnection({
      next: async () => ({
        sessionId: leg,
        provider: "openai",
        mode: "resume",
        afterSequence: 0,
      }),
      async connect() {},
      current: () => connection?.sessionId,
      connection: () => connection,
      named: () => leg,
      held: () => undefined,
      isAllowed: () => isAlive && connection !== undefined,
    }),
    async prepare({ taskId, commandId, text }) {
      const payload = { instruction: text };
      return createAndroidCommand(connection!, "TaskSteer", payload, taskId, commandId);
    },
    deliver: sender.deliver,
    async askElsewhere() {
      throw new Interrupted("This device has only one leg here");
    },
    onSettled: ({ text }, error) => settled.push(error ? `${text}: ${error}` : text),
    onChange() {},
  });
  return {
    outbox,
    settled,
    reconnect() {
      connection = undefined;
      sender.rejectAll("The connection changed");
      connection = daemon.connect(leg);
      void outbox.flush();
    },
    disconnect() {
      connection = undefined;
      sender.rejectAll("The connection is gone");
    },
    kill() {
      isAlive = false;
      connection = undefined;
    },
  };
}
async function started(daemon = createDaemon(), store = memory(), leg?: string) {
  const app = startApp(daemon, store, leg);
  await app.outbox.restore("enrolment");
  return { daemon, store, app };
}

test.each(["lost", "late", "busy"] as const)(
  "a message whose receipt is %s on a live connection is worked on once",
  async (answer) => {
    const { daemon, app } = await started();
    daemon.answers = [answer];
    const { taskId } = app.outbox.add("Book the ferry", []);
    await Bun.sleep(100_000);
    expect(app.settled).toEqual(["Book the ferry"]);
    expect(daemon.dispatched).toEqual([taskId]);
  },
);

test.each([true, false])(
  "a message is worked on once if the daemon was restarted meanwhile (it had it: %p)",
  async (hadIt) => {
    const { daemon, app } = await started();
    daemon.answers = ["lost"];
    if (!hadIt) app.disconnect();
    const { taskId } = app.outbox.add("Book the ferry", []);
    await Bun.sleep(1_000);
    expect(daemon.dispatched).toEqual(hadIt ? [taskId] : []);
    daemon.answers = [];

    app.reconnect();
    await Bun.sleep(5_000);
    expect(app.settled).toEqual(["Book the ferry"]);
    expect(daemon.dispatched).toEqual([taskId]);
  },
);

test("a message that never reached the daemon goes with a new command", async () => {
  const { daemon, app } = await started();
  const take = daemon.take;
  daemon.take = () => ({ duplicate: false });
  daemon.answers = ["lost"];
  const { taskId } = app.outbox.add("Book the ferry", []);
  await Bun.sleep(1_000);
  daemon.take = take;

  app.reconnect();
  await Bun.sleep(5_000);
  expect(daemon.dispatched).toEqual([taskId]);
  expect(app.settled).toEqual(["Book the ferry"]);
});

test("an app that was killed before the receipt does not start the same work again", async () => {
  const { daemon, store, app } = await started();
  daemon.answers = ["lost"];
  const { taskId } = app.outbox.add("Book the ferry", []);
  await Bun.sleep(1_000);
  app.kill();

  const restarted = await started(daemon, store);
  await Bun.sleep(5_000);
  expect(restarted.app.settled).toEqual(["Book the ferry"]);
  expect(daemon.dispatched).toEqual([taskId]);
});

test("a text that is sent again after the app was killed with a broken storage is the same work", async () => {
  const { daemon, store, app } = await started();
  store.isBroken = true;
  daemon.answers = ["lost"];
  // The draft had these IDs already while it was typed.
  const ids = { taskId: "task", commandId: "command" };
  app.outbox.add("Book the ferry", [], { ids });
  await Bun.sleep(1_000);
  expect(daemon.dispatched).toEqual(["task"]);
  app.kill();

  for (const leg of ["phone", "next leg"]) {
    const { app: restarted } = await started(daemon, memory(), leg);
    restarted.outbox.add("Book the ferry", [], { ids });
    await Bun.sleep(5_000);
    expect(restarted.settled).toEqual(["Book the ferry"]);
    expect(daemon.dispatched).toEqual(["task"]);
  }
});

test("a refused message is handed back at once", async () => {
  const { daemon, app } = await started();
  daemon.take = () => {
    throw new Error("Too long");
  };
  app.outbox.add("A novel", []);
  await Bun.sleep(1_000);
  expect(app.settled).toEqual(["A novel: Error: Too long"]);
});

test("the last check of a message runs in its turn, after the commands before it", async () => {
  const connection = { sessionId: "phone", connectionEpoch: 1, provider: "openai" as const };
  const sent: string[] = [];
  const sender = createCommandSender({
    connection: () => connection,
    async send(message) {
      sent.push(message.type);
      return { sent: true };
    },
  });
  const stopped = sender.send("TaskCancel", { reason: "Stopped from chat" }, "task");
  await Bun.sleep(1);
  let isOpen = true;
  const message = createAndroidCommand(connection, "TaskSteer", { instruction: "Hello" }, "next");
  const delivered = sender.deliver(message, () => {
    if (!isOpen) throw new Error("The conversation goes on elsewhere");
  });
  isOpen = false;
  sender.rejectAll("The Stop is over");
  await expect(stopped).rejects.toThrow("The Stop is over");
  await expect(delivered).rejects.toThrow(Interrupted);
  expect(sent).toEqual(["TaskCancel"]);
});

test("main.ts joins Send again to its outbox and its timeline", async () => {
  // The app cannot be run here, so this holds the lines that the feature hangs on.
  const app = (await Bun.file(new URL("./main.ts", import.meta.url)).text()).replace(/\s+/g, " ");
  for (const line of [
    "onSendAgain({ taskId, text }) { outbox.sendAgain(taskId, text);",
    "onChange() { updateComposer(); chatTimeline.sendingAgain(outbox.repeating()); },",
    "if (!message.repeats) putBackIntoComposer(message);",
    "...(repeats && { repeats }), }",
  ])
    expect(app).toContain(line);
});
