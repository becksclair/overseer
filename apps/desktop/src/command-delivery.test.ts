import { expect, test } from "bun:test";
import type { CommandEnvelope } from "@overseer/protocol";
import { createCommandDelivery, type SendResult } from "./command-delivery.ts";
import { createDesktopCommand } from "./desktop-state.ts";

/** Keeps receipts as the ledger does, on connections that can lose a command or its answer. */
function setup() {
  const owner = { sessionId: "shared", provider: "openai" as const, connectionEpoch: 1 };
  const receipts = new Map<string, string>();
  const daemon = {
    owner,
    ran: [] as CommandEnvelope[],
    reconnected: [] as string[],
    /** What happens to the next commands. */
    losing: [] as ("command" | "answer")[],
    /** Runs a command that was still on its way. */
    commit(command: CommandEnvelope): SendResult {
      const receipt = receipts.get(command.commandId);
      const envelope = JSON.stringify(command);
      if (receipt === envelope) return { sent: true, duplicate: true };
      if (receipt) return { sent: false, reason: `command_id_reuse: ${command.commandId}` };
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
  });
  const command = createDesktopCommand(
    { ...owner },
    "TaskSteer",
    { instruction: "Book the table", attachmentIds: [] },
    "table",
  );
  return { daemon, delivery, command };
}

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
  const unclear = () => new Error("Ask again");
  const arrived = setup();
  arrived.daemon.losing = ["answer"];
  expect((await arrived.delivery.deliverOnce(arrived.command, unclear)).sent).toBe(true);
  expect(arrived.daemon.ran).toHaveLength(1);

  const gone = setup();
  gone.daemon.losing = ["command"];
  await expect(gone.delivery.deliverOnce(gone.command, unclear)).rejects.toThrow("Ask again");
  expect(gone.daemon.ran).toEqual([]);
});
