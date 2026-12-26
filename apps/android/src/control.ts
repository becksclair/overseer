import { parseCommandEnvelope, type CommandEnvelope, type VoiceProvider } from "@overseer/protocol";
import type { ControlMessage } from "./control-messages.ts";
import { Interrupted, NeverArrived } from "@overseer/ui/outbox";

export type AndroidControlIdentity = {
  sessionId: string;
  connectionEpoch: number;
  provider: VoiceProvider;
};

export class VoiceStartupFence {
  #generation = 0;

  get generation() {
    return this.#generation;
  }

  begin(): number {
    this.#generation += 1;
    return this.#generation;
  }

  invalidate(): void {
    this.#generation += 1;
  }

  isCurrent(generation: number): boolean {
    return generation === this.#generation;
  }

  assertCurrent(generation: number): void {
    if (!this.isCurrent(generation)) throw new Error("Voice startup was cancelled");
  }
}

export type Cleanup = () => void | Promise<void>;

export class PendingCleanup {
  #current: Cleanup | undefined;

  install(cleanup: Cleanup): void {
    this.#current = cleanup;
  }

  clear(cleanup: Cleanup): void {
    if (this.#current === cleanup) this.#current = undefined;
  }

  async cancel(): Promise<void> {
    const cleanup = this.#current;
    this.#current = undefined;
    await cleanup?.();
  }
}

/** A command that this app sends. */
export type AndroidCommand = Extract<CommandEnvelope, ControlMessage>;

export function createAndroidCommand<T extends AndroidCommand["type"]>(
  identity: AndroidControlIdentity,
  type: T,
  payload: unknown,
  taskId?: string,
  commandId: string = crypto.randomUUID(),
): Extract<AndroidCommand, { type: T }> {
  return parseCommandEnvelope({
    protocolVersion: 1,
    sessionId: identity.sessionId,
    provider: identity.provider,
    connectionEpoch: identity.connectionEpoch,
    eventId: `android:${commandId}`,
    commandId,
    source: "android",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type,
    payload,
    ...(taskId ? { taskId } : {}),
  }) as Extract<AndroidCommand, { type: T }>;
}

export type AndroidCommandReceipt = {
  sent: true;
  duplicate: boolean;
  outcome: unknown;
};

type PendingReceipt = {
  resolve(value: AndroidCommandReceipt): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

/** The daemon answered that it does not take this command. */
export class CommandRefused extends Error {}

export class AndroidCommandReceipts {
  readonly #pending = new Map<string, PendingReceipt>();

  wait(commandId: string, timeoutMs = 8_000): Promise<AndroidCommandReceipt> {
    if (!commandId || this.#pending.has(commandId))
      throw new Error("Control command is already pending");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(commandId);
        reject(new Error("Control command outcome is uncertain; refresh and retry verification"));
      }, timeoutMs);
      this.#pending.set(commandId, { resolve, reject, timer });
    });
  }

  accept(commandId: string, duplicate: boolean, outcome: unknown): boolean {
    return this.#settle(commandId, ({ resolve }) => resolve({ sent: true, duplicate, outcome }));
  }

  reject(commandId: string, error: Error): boolean {
    return this.#settle(commandId, ({ reject }) => reject(error));
  }

  rejectAll(message: string): void {
    for (const commandId of this.#pending.keys()) this.reject(commandId, new Error(message));
  }

  #settle(commandId: string, answer: (pending: PendingReceipt) => void): boolean {
    const pending = this.#pending.get(commandId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.#pending.delete(commandId);
    answer(pending);
    return true;
  }
}

/** Sends commands one after the other over the connection of now, and waits for their receipts. */
export function createCommandSender(options: {
  /** The connection of now. Another one is another object. */
  connection(): AndroidControlIdentity | undefined;
  send(message: ControlMessage): Promise<{ sent: boolean }>;
}) {
  const receipts = new AndroidCommandReceipts();
  /** What waits for its receipt. */
  const awaited = new Map<string, AndroidCommand>();
  let last: Promise<unknown> = Promise.resolve();

  async function transmit(message: ControlMessage) {
    const { sent } = await options.send(message);
    if (!sent) throw new Error("Control command was not sent");
  }
  /** What the daemon can have from an earlier connection, it only looks up. */
  const isEarlier = ({ sessionId, connectionEpoch }: AndroidCommand) => {
    const now = options.connection();
    return now?.sessionId === sessionId && connectionEpoch < now.connectionEpoch;
  };
  const frameOf = (command: AndroidCommand) =>
    isEarlier(command) ? { type: "client.command.lookup" as const, command } : command;

  async function exchange(command: AndroidCommand): Promise<AndroidCommandReceipt> {
    if (command.type === "ClientAck") {
      await transmit(command);
      return { sent: true, duplicate: false, outcome: undefined };
    }
    const { commandId } = command;
    const receipt = receipts.wait(commandId, 30_000);
    awaited.set(commandId, command);
    transmit(frameOf(command)).catch((error: unknown) =>
      receipts.reject(commandId, error instanceof Error ? error : new Error(String(error))),
    );
    try {
      return await receipt;
    } finally {
      awaited.delete(commandId);
    }
  }
  function next<T>(work: () => Promise<T>): Promise<T> {
    const owner = options.connection();
    const operation = last.then(() => {
      if (!owner || owner !== options.connection()) throw new Error("Control connection changed");
      return work();
    });
    last = operation.catch(() => undefined);
    return operation;
  }

  return {
    async send(type: AndroidCommand["type"], payload: unknown, taskId?: string) {
      const owner = options.connection();
      if (!owner) throw new Error("Not connected right now. Try again in a moment.");
      return next(() => exchange(createAndroidCommand(owner, type, payload, taskId)));
    },
    /**
     * Sends a message of the outbox, for the first time or again, as `send` of `createOutbox`
     * says. The connection has to be one to the leg of the command. `begin` runs in its turn, after
     * the commands before it, and can still stop it.
     */
    async deliver(command: AndroidCommand, begin = () => {}) {
      try {
        return await next(async () => {
          begin();
          return exchange(command);
        });
      } catch (error) {
        if (!(error instanceof CommandRefused))
          throw new Interrupted("The connection was lost. Try again in a moment.", {
            cause: error,
          });
        // Sent again after the app was closed, the message can have another command around it. The
        // daemon has one with this ID, so it arrived.
        if (error.message === `command_id_reuse: ${command.commandId}`) return undefined;
        if (isEarlier(command)) throw new NeverArrived(error.message, { cause: error });
        throw error;
      }
    },
    /** Asks over a new connection what became of the commands of the one before. */
    async reconcile() {
      for (const command of awaited.values())
        if (isEarlier(command)) await transmit(frameOf(command));
    },
    accept: receipts.accept.bind(receipts),
    reject: receipts.reject.bind(receipts),
    rejectAll: receipts.rejectAll.bind(receipts),
  };
}
