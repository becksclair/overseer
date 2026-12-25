import type { CommandEnvelope } from "@overseer/protocol";
import type { HeldTask } from "../chat-events.ts";

/** The command that brings a message. */
export type MessageCommand = Extract<CommandEnvelope, { type: "TaskSteer" }>;

export type UnsentMessage = {
  taskId: string;
  text: string;
  files: File[];
  /** The only leg that may get it, because it changes something that came from there. */
  sessionId?: string;
  /**
   * The command it was sent with. It can have arrived although nobody said so, and the daemon
   * recognizes only exactly this one.
   */
  command?: MessageCommand;
};

export type UnsentStore = {
  load(): Promise<UnsentMessage[]>;
  save(messages: readonly UnsentMessage[]): Promise<unknown>;
};

const RETRY_MS = 500;
const retryAfter = (failures: number) => Math.min(RETRY_MS * 2 ** (failures - 1), 30_000);
/** A message that is on its way for longer has a row until it arrived. */
const UNNOTICED_MS = 400;

/** Nobody knows whether the command arrived. Exactly the same one is sent again. */
export class Interrupted extends Error {}
/** The command did not arrive and cannot any more, so the message goes with a new one. */
export class NeverArrived extends Error {}

/**
 * What the owner wrote and the daemon does not have yet, in the order they wrote it. A message
 * waits here for the connection, also when the app is closed meanwhile. Call `restore` when the app
 * starts. Nothing is saved before what is stored was read, so that is never overwritten.
 */
export function createOutbox(options: {
  store: UnsentStore;
  /** Whether this message can go now. */
  canSend(message: UnsentMessage): boolean;
  /** Whether the chat already shows a message that was on its way before. */
  hasArrived(message: UnsentMessage): boolean;
  /** Makes the command that sends this message and its files over the connection of now. */
  prepare(message: UnsentMessage): Promise<MessageCommand>;
  /**
   * Sends a command, for the first time or again, and resolves once the daemon has it. Rejects
   * with `Interrupted`, with `NeverArrived`, or with the reason why the daemon refused it.
   */
  send(command: MessageCommand): Promise<unknown>;
  /** It arrived, or the daemon refused it with this error. */
  onSettled(message: UnsentMessage, error?: unknown): void;
  onChange(): void;
}) {
  let messages: UnsentMessage[] = [];
  let sending: UnsentMessage | undefined;
  let isFlushing = false;
  let isRestored = false;
  /** Storage cannot be read for now, so what is new goes on without it. */
  let isUnreadable = false;
  /** Changes when the device is signed out. */
  let lives = 0;
  /** What storage has, and with which command. */
  let stored = new Map<UnsentMessage, MessageCommand | undefined>();
  let failures = 0;
  let again: ReturnType<typeof setTimeout> | undefined;
  /** Had to wait, so its row stays until it arrived. */
  const waited = new Set<UnsentMessage>();

  function changed() {
    for (const message of messages) if (message !== sending) waited.add(message);
    options.onChange();
  }
  /** Resolves with whether storage has all of it now. If not, it tries again by itself. */
  async function save(): Promise<boolean> {
    if (!isRestored) return false;
    clearTimeout(again);
    const saved = new Map(messages.map((message) => [message, message.command]));
    try {
      await options.store.save(messages);
    } catch {
      clearTimeout(again);
      again = setTimeout(() => void save(), retryAfter(++failures));
      return false;
    }
    failures = 0;
    stored = saved;
    options.onChange();
    return true;
  }
  function drop(message: UnsentMessage) {
    messages = messages.filter((other) => other !== message);
    waited.delete(message);
    void save();
  }

  async function transmit(message: UnsentMessage) {
    if (!message.command) {
      const command = await options.prepare(message);
      // Cleared meanwhile.
      if (!messages.includes(message)) return;
      message.command = command;
      // Started again without this command, the app would send the message a second time.
      if (!(await save()) && stored.has(message)) {
        message.command = undefined;
        throw new Interrupted("This device could not store the message.");
      }
      if (!messages.includes(message)) return;
    }
    try {
      await options.send(message.command);
    } catch (error) {
      if (!(error instanceof NeverArrived)) throw error;
      message.command = undefined;
      throw new Interrupted(error.message, { cause: error });
    }
  }
  /** Resolves with whether the message is settled. Otherwise it stays, to be tried again. */
  async function deliver(message: UnsentMessage) {
    let error: unknown;
    if (!message.command || !options.hasArrived(message)) {
      sending = message;
      options.onChange();
      const late = setTimeout(() => {
        waited.add(message);
        options.onChange();
      }, UNNOTICED_MS);
      try {
        await transmit(message);
      } catch (failure) {
        if (!options.hasArrived(message)) error = failure;
      }
      clearTimeout(late);
      sending = undefined;
      // Cleared meanwhile.
      if (!messages.includes(message)) return true;
      if (error instanceof Interrupted) return false;
    }
    drop(message);
    options.onSettled(message, error);
    return true;
  }
  async function flush() {
    if (isFlushing || (!isRestored && !isUnreadable)) return;
    isFlushing = true;
    for (;;) {
      const message = messages[0];
      if (!message || !options.canSend(message)) break;
      if (await deliver(message)) continue;
      changed();
      // The app may hear only now that the connection is gone.
      await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    }
    isFlushing = false;
    changed();
  }

  return {
    /** Brings back what was not sent before the app was closed. Tries until it can be read. */
    async restore() {
      const life = lives;
      for (let tries = 1; ; tries++) {
        const before = await options.store.load().catch(() => undefined);
        if (isRestored || life !== lives) return;
        if (before) {
          isRestored = true;
          messages = [...before, ...messages];
          stored = new Map(before.map((message) => [message, message.command]));
          break;
        }
        isUnreadable = true;
        void flush();
        await new Promise((resolve) => setTimeout(resolve, retryAfter(tries)));
      }
      void save();
      changed();
      void flush();
    },
    /** With a `sessionId` no other leg may get it. */
    add(text: string, files: File[], sessionId?: string): UnsentMessage {
      const message: UnsentMessage = { taskId: crypto.randomUUID(), text, files, sessionId };
      messages.push(message);
      void save();
      void flush();
      changed();
      return message;
    },
    /** Sends what can go now. */
    flush,
    /** Takes a message back. One that is on its way cannot be. */
    cancel(taskId: string) {
      const message = messages.find((other) => other.taskId === taskId);
      if (!message || message === sending) return false;
      drop(message);
      changed();
      return true;
    },
    /** Forgets all of it. Resolves with whether storage did as well. */
    clear(): Promise<boolean> {
      lives++;
      isRestored = true;
      messages = [];
      waited.clear();
      const cleared = save();
      options.onChange();
      return cleared;
    },
    has: (taskId: string) => messages.some((message) => message.taskId === taskId),
    /** What would be lost if the app was closed now. The draft of the owner has to keep it. */
    unstored: () => messages.filter((message) => !stored.has(message)),
    waiting: (): HeldTask[] =>
      messages
        .filter((message) => waited.has(message) && !options.hasArrived(message))
        .map(({ taskId, text }) => ({ taskId, title: text })),
  };
}

const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("overseer-unsent", 1);
    request.addEventListener("upgradeneeded", () => request.result.createObjectStore("unsent"));
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction("unsent", mode);
      const request = work(transaction.objectStore("unsent"));
      transaction.addEventListener("complete", () => resolve(request.result));
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
  } finally {
    database.close();
  }
}

/** Keeps the messages with their files in this app's own storage. */
export function deviceUnsentStore(): UnsentStore {
  let saved: Promise<unknown> = Promise.resolve();
  return {
    load: async () => (await run("readonly", (store) => store.get("messages"))) ?? [],
    save(messages) {
      const copy = messages.map((message) => ({ ...message }));
      // In order, so that an earlier state never replaces a later one.
      saved = saved
        .catch(() => {})
        .then(() => run("readwrite", (store) => store.put(copy, "messages")));
      return saved;
    },
  };
}
