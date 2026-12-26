import { expect, test } from "bun:test";
import type { CommandEnvelope } from "@overseer/protocol";
import { ownClock } from "@overseer/test-support/clock";
import { createLegConnection } from "@overseer/ui/leg-connection";
import {
  createOutbox,
  Interrupted,
  type MessageCommand,
  type UnsentMessage,
} from "@overseer/ui/outbox";
import { createCommandDelivery, type SendResult } from "./command-delivery.ts";
import { createDesktopCommand } from "./desktop-state.ts";

ownClock();

/** Keeps receipts as the ledger does, on connections that can lose a command or its answer. */
function setup() {
  const owner = { sessionId: "shared", provider: "openai" as const, connectionEpoch: 1 };
  const receipts = new Map<string, string>();
  const daemon = {
    owner,
    ran: [] as CommandEnvelope[],
    reconnected: [] as string[],
    /** The connections over which a message got no answer. */
    unanswered: [] as number[],
    /** What happens to the next commands. */
    losing: [] as ("command" | "answer" | "busy")[],
    /** Runs a command that was still on its way. */
    commit(command: CommandEnvelope): SendResult {
      const receipt = receipts.get(command.commandId);
      const envelope = JSON.stringify(command);
      if (receipt === envelope) return { sent: true, duplicate: true };
      if (receipt)
        return {
          sent: false,
          code: "command_id_reuse",
          reason: `command_id_reuse: ${command.commandId}`,
        };
      if (command.connectionEpoch !== owner.connectionEpoch)
        return { sent: false, reason: `Stale connection epoch ${command.connectionEpoch}` };
      receipts.set(command.commandId, envelope);
      daemon.ran.push(command);
      return { sent: true };
    },
  };
  const delivery = createCommandDelivery({
    async send(message) {
      const lost = daemon.losing.shift();
      if (lost === "command") return { sent: false, uncertain: true };
      if (lost === "busy") return { sent: false, code: "unavailable", reason: "Busy" };
      const { type, command } = message as { type: string; command: CommandEnvelope };
      const result =
        type !== "client.command.lookup"
          ? daemon.commit(message as CommandEnvelope)
          : receipts.has(command.commandId)
            ? { sent: true, duplicate: true }
            : { sent: false, reason: "no receipt" };
      return lost === "answer" ? { sent: false, uncertain: true } : result;
    },
    async reconnect({ sessionId }) {
      daemon.reconnected.push(sessionId);
      owner.connectionEpoch += 1;
      return owner;
    },
    unanswered: (epoch) => void daemon.unanswered.push(epoch),
  });
  const command = createDesktopCommand(
    { ...owner },
    "TaskSteer",
    { instruction: "Book the table", attachmentIds: [] },
    "table",
  );
  return { daemon, delivery, command };
}

const unclear = () => new Error("Ask again");

test("a command whose answer was lost runs once and is settled where it was sent", async () => {
  const { daemon, delivery, command } = setup();
  daemon.losing = ["answer"];
  expect(await delivery.deliver(command)).toEqual({ sent: true, duplicate: true });
  expect(daemon.reconnected).toEqual(["shared"]);
  expect(daemon.ran).toEqual([command]);
});

test("a command that never arrived is sent on the new connection", async () => {
  const { daemon, delivery, command } = setup();
  daemon.losing = ["command"];
  expect((await delivery.deliver(command)).sent).toBe(true);
  expect(daemon.ran).toEqual([{ ...command, connectionEpoch: 2 }]);
});

test("a command that arrives late, after all, is not run again", async () => {
  const { daemon, delivery, command } = setup();
  daemon.losing = ["command"];
  const { commit } = daemon;
  daemon.commit = (sent) => {
    const result = commit(sent);
    // The first one gets through right after the daemon said that it knows nothing of it.
    if (result.reason?.includes("Stale")) {
      daemon.owner.connectionEpoch = 1;
      commit(command);
      daemon.owner.connectionEpoch = 2;
    }
    return result;
  };
  await expect(delivery.deliver(command)).rejects.toThrow("command_id_reuse");
  expect(daemon.ran).toEqual([command]);
});

test("a command is not sent to another leg than the one it was for", async () => {
  const { daemon, delivery, command } = setup();
  daemon.losing = ["command"];
  daemon.owner.sessionId = "next";
  await expect(delivery.deliver(command)).rejects.toThrow("The connection changed");
  expect(daemon.ran).toEqual([]);
});

test("an answer to an approval is only looked up after a lost receipt", async () => {
  const arrived = setup();
  arrived.daemon.losing = ["answer"];
  expect((await arrived.delivery.deliverOnce(arrived.command, unclear)).sent).toBe(true);
  expect(arrived.daemon.ran).toHaveLength(1);

  const gone = setup();
  gone.daemon.losing = ["command"];
  await expect(gone.delivery.deliverOnce(gone.command, unclear)).rejects.toThrow("Ask again");
  expect(gone.daemon.ran).toEqual([]);
});

/** The app from its start on, with what an earlier start stored. */
async function startApp(
  { daemon, delivery }: ReturnType<typeof setup>,
  stored: { messages: UnsentMessage[] },
) {
  const settled: string[] = [];
  const app = {
    isConnected: true,
    isAlive: true,
    /** What another leg can have already. */
    askedElsewhere: [] as CommandEnvelope[],
  };
  const current = () => daemon.owner.sessionId;
  const leg = createLegConnection({
    next: async () => ({
      sessionId: current(),
      provider: "openai",
      mode: "resume",
      afterSequence: 0,
    }),
    connect: async () => {},
    current,
    connection: () => daemon.owner,
    named: current,
    held: () => undefined,
    isAllowed: () => app.isConnected && app.isAlive,
  });
  const outbox = createOutbox({
    store: {
      load: async () => stored.messages,
      save: async (_owner, messages) =>
        void (stored.messages = messages.map((item) => ({ ...item }))),
      clear: async () => void (stored.messages = []),
    },
    keep: () => false,
    warn: (text) => settled.push(text),
    canSend: () => app.isConnected && app.isAlive,
    hasArrived: () => false,
    async prepare({ taskId, commandId, text }) {
      const payload = { instruction: text, attachmentIds: [] };
      return createDesktopCommand(
        { ...daemon.owner },
        "TaskSteer",
        payload,
        taskId,
        commandId,
      ) as MessageCommand;
    },
    leg,
    deliver: (command, begin) =>
      delivery.deliverMessage(command, daemon.owner.connectionEpoch, begin),
    async askElsewhere(command) {
      app.askedElsewhere.push(command);
      throw new Interrupted("Nobody answers there");
    },
    onSettled: ({ text }, error) => settled.push(error ? `${text}: ${error}` : text),
    onChange() {},
  });
  await outbox.restore("this-overseer");
  return { app, outbox, settled };
}

test.each(["answer", "command", "busy"] as const)(
  "a message is worked on once although the %s was lost, on the same connection",
  async (lost) => {
    const place = setup();
    const { outbox, settled } = await startApp(place, { messages: [] });
    place.daemon.losing = [lost];
    const { taskId } = outbox.add("Book the ferry", []);
    await Bun.sleep(5_000);
    expect(settled).toEqual(["Book the ferry"]);
    expect(place.daemon.ran.map((command) => command.taskId)).toEqual([taskId]);
    expect(place.daemon.unanswered).toEqual(lost === "busy" ? [] : [1]);
  },
);

test.each(["answer", "command"] as const)(
  "a message is worked on once although the %s was lost and the app was closed",
  async (lost) => {
    const place = setup();
    const { daemon } = place;
    const stored = { messages: [] as UnsentMessage[] };
    const before = await startApp(place, stored);
    daemon.losing = [lost];
    const { taskId } = before.outbox.add("Book the ferry", []);
    before.app.isConnected = false;
    await Bun.sleep(5_000);
    expect(before.settled).toEqual([]);
    before.app.isAlive = false;

    daemon.owner.connectionEpoch += 1;
    const after = await startApp(place, stored);
    await Bun.sleep(5_000);
    expect(after.settled).toEqual(["Book the ferry"]);
    expect(daemon.ran.map((command) => command.taskId)).toEqual([taskId]);
    expect(stored.messages).toEqual([]);
  },
);

test("a message that the daemon refuses is not tried again", async () => {
  const { daemon, delivery, command } = setup();
  daemon.commit = () => ({ sent: false, code: "invalid_message", reason: "Too long" });
  const refusal = await delivery
    .deliverMessage(command as MessageCommand, 1, () => {})
    .catch((error: unknown) => error);
  expect(refusal).toEqual(new Error("Too long"));
  expect(refusal).not.toBeInstanceOf(Interrupted);
});

test("a message arrived if the daemon has had its command ID already", async () => {
  const { daemon, delivery, command } = setup();
  const message = command as MessageCommand;
  await delivery.deliverMessage(message, 1, () => {});
  await delivery.deliverMessage({ ...message, createdAt: "2026-12-01T10:00:00.000Z" }, 1, () => {});
  expect(daemon.ran).toEqual([message]);
});

test("a message that went out does not go to the next leg when its answer is lost", async () => {
  const place = setup();
  const { daemon } = place;
  const { app, outbox, settled } = await startApp(place, { messages: [] });
  daemon.losing = ["answer"];
  outbox.add("Book the ferry", []);
  await Bun.sleep(100);
  expect(daemon.ran).toHaveLength(1);
  daemon.owner.sessionId = "next";
  daemon.owner.connectionEpoch += 1;
  await Bun.sleep(5_000);
  expect(daemon.ran).toHaveLength(1);
  expect(app.askedElsewhere[0]).toEqual(daemon.ran[0]!);
  expect(settled).toEqual([]);
});

test("a message is not sent if its way closed before its turn", async () => {
  const { daemon, delivery, command } = setup();
  const closed = delivery.deliverMessage(command as MessageCommand, 1, () => {
    throw new Interrupted("The conversation goes on elsewhere");
  });
  await expect(closed).rejects.toThrow("elsewhere");
  expect(daemon.ran).toEqual([]);
});

test("desktop-app.ts joins Send again to its outbox and its timeline", async () => {
  // The app cannot be run here, so this holds the lines that the feature hangs on.
  const app = (await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text()).replace(
    /\s+/g,
    " ",
  );
  for (const line of [
    "onSendAgain({ taskId, text }) { outbox.sendAgain(taskId, text);",
    "onChange() { updateComposerAvailability(); chatTimeline.sendingAgain(outbox.repeating()); },",
    "if (!message.repeats) putBackIntoComposer(message);",
    "{ instruction: text, attachmentIds, ...(repeats && { repeats }) }",
  ])
    expect(app).toContain(line);
});
