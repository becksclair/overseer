import type { CommandEnvelope } from "@overseer/protocol";
import { Interrupted, NeverArrived, type MessageCommand } from "@overseer/ui/outbox";
import type { ControlIdentity } from "./desktop-state.ts";

export type SendResult = Awaited<ReturnType<typeof window.overseer.control.send>>;

/**
 * The daemon has no receipt for a command that began on an earlier connection. With a receipt it
 * would have repeated the outcome.
 */
const isUnknownThere = ({ reason }: SendResult) => !!reason?.includes("Stale connection epoch");

/** The daemon did not get to it, or nobody heard what it said. */
const isUndecided = ({ uncertain, code }: SendResult) =>
  uncertain || code === "disconnected" || code === "unavailable";

/**
 * Sends commands so that a lost answer never runs one twice. The daemon keeps a receipt for each
 * command ID and repeats the outcome for exactly the same envelope. So the first one is asked about
 * again, in the leg it was sent to, before anything new is sent.
 */
export function createCommandDelivery(options: {
  send(message: unknown): Promise<SendResult>;
  /** A new connection to the leg that a command was sent to. */
  reconnect(command: CommandEnvelope): Promise<ControlIdentity>;
  /**
   * A message got no answer over the connection of this epoch, which may be dead without anybody
   * having heard of it.
   */
  unanswered(epoch: number): void;
}) {
  const { send } = options;

  async function reconnect(command: CommandEnvelope) {
    const owner = await options.reconnect(command);
    if (owner.sessionId !== command.sessionId) throw new Error("The connection changed");
    return owner;
  }

  return {
    /** Resolves once the daemon has the command. Rejects with its refusal, or if that is unclear. */
    async deliver(command: CommandEnvelope): Promise<SendResult> {
      const first = await send(command);
      if (first.sent) return first;
      if (!first.uncertain) throw new Error(first.reason ?? "Control command was not sent");

      const { connectionEpoch } = await reconnect(command);
      const again = await send(command);
      if (again.sent) return again;
      if (!isUnknownThere(again))
        throw new Error(again.reason ?? "Unable to reconcile control command");
      // The same ID. If the first one still arrives, the daemon refuses the second.
      const result = await send({ ...command, connectionEpoch });
      if (!result.sent) throw new Error(result.reason ?? "Control command retry failed");
      return result;
    },
    /** Like `deliver` for what is never sent again. After a lost answer it only looks for a receipt. */
    async deliverOnce(command: CommandEnvelope, unclear: (reason?: string) => Error) {
      const first = await send(command);
      if (first.sent) return first;
      if (!first.uncertain) throw new Error(first.reason ?? "Control command was not sent");

      await reconnect(command);
      const receipt = await send({ type: "client.command.lookup", command });
      if (!receipt.sent) throw unclear(receipt.reason);
      return receipt;
    },
    /**
     * Sends a message of the outbox, for the first time or again, as `send` of `createOutbox` says.
     * `epoch` is that of the connection of now, which has to be one to the leg of the command. If
     * `begin` throws, the message does not go. Nothing may come between that and the sending.
     */
    async deliverMessage(command: MessageCommand, epoch: number, begin: () => void): Promise<void> {
      // What the daemon can have from an earlier connection, it only looks up.
      const isEarlier = command.connectionEpoch < epoch;
      begin();
      const result = await send(isEarlier ? { type: "client.command.lookup", command } : command);
      // Each message has a command ID of its own, so a command that has it already is this message.
      if (result.sent || result.code === "command_id_reuse") return;
      const reason = result.reason ?? "Your message could not be sent.";
      if (result.uncertain) options.unanswered(epoch);
      if (isUndecided(result)) throw new Interrupted(reason);
      throw isEarlier ? new NeverArrived(reason) : new Error(reason);
    },
  };
}
