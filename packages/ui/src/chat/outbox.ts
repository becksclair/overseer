import type { HeldTask } from "../chat-events.ts";

export type UnsentMessage = {
  taskId: string;
  text: string;
  files: File[];
  /** It was on its way once, so it can have arrived although nobody said so. */
  isTried?: boolean;
};

export type UnsentStore = {
  load(): Promise<UnsentMessage[]>;
  save(messages: readonly UnsentMessage[]): Promise<unknown>;
};

const RETRY_MS = 500;

/** The connection went or changed while the message was on its way. It is tried again. */
export class Interrupted extends Error {}

/**
 * What the owner wrote and the daemon does not have yet, in the order they wrote it. A message
 * waits here for the connection, also when the app is closed meanwhile. Call `restore` when the app
 * starts. Nothing is sent or saved before that, so what is stored is neither overtaken nor lost.
 */
export function createOutbox(options: {
  store: UnsentStore;
  /** Whether this message can go now. */
  canSend(message: UnsentMessage): boolean;
  /** Whether the chat already shows a message that was on its way before. */
  hasArrived(message: UnsentMessage): boolean;
  send(message: UnsentMessage): Promise<unknown>;
  /** It arrived, or the daemon refused it with this error. */
  onSettled(message: UnsentMessage, error?: unknown): void;
  onChange(): void;
}) {
  let messages: UnsentMessage[] = [];
  let sending: UnsentMessage | undefined;
  let isFlushing = false;
  let isRestored = false;
  /** Had to wait, so its row stays until it arrived. */
  const waited = new Set<UnsentMessage>();

  function changed() {
    for (const message of messages) if (message !== sending) waited.add(message);
    options.onChange();
  }
  function save() {
    if (isRestored) void options.store.save(messages).catch(() => {});
  }
  function drop(message: UnsentMessage) {
    messages = messages.filter((other) => other !== message);
    waited.delete(message);
    save();
  }

  /** Resolves with whether the message is settled. Otherwise it stays, to be tried again. */
  async function deliver(message: UnsentMessage) {
    let error: unknown;
    if (!message.isTried || !options.hasArrived(message)) {
      sending = message;
      message.isTried = true;
      save();
      options.onChange();
      try {
        await options.send(message);
      } catch (failure) {
        if (!options.hasArrived(message)) error = failure;
      }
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
    if (isFlushing || !isRestored) return;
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
    /** Brings back what was not sent before the app was closed. */
    async restore() {
      const before = await options.store.load().catch((): UnsentMessage[] => []);
      // Cleared meanwhile.
      if (isRestored) return;
      isRestored = true;
      messages = [...before, ...messages];
      save();
      changed();
      void flush();
    },
    add(text: string, files: File[]): UnsentMessage {
      const message = { taskId: crypto.randomUUID(), text, files };
      messages.push(message);
      save();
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
    clear() {
      isRestored = true;
      messages = [];
      waited.clear();
      save();
      options.onChange();
    },
    get sending() {
      return sending;
    },
    has: (taskId: string) => messages.some((message) => message.taskId === taskId),
    waiting: (): HeldTask[] =>
      messages
        .filter((message) => waited.has(message))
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
