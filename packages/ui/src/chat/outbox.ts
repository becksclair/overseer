import type { CommandEnvelope } from "@overseer/protocol";
import type { HeldTask } from "../chat-events.ts";

/** The command that brings a message. */
export type MessageCommand = Extract<CommandEnvelope, { type: "TaskSteer" }>;

/** A message has these from the moment it is begun, so the daemon knows it again in any case. */
export type MessageIds = { taskId: string; commandId: string };
export const newMessageIds = (): MessageIds => ({
  taskId: crypto.randomUUID(),
  commandId: crypto.randomUUID(),
});

export type UnsentMessage = MessageIds & {
  text: string;
  files: File[];
  /** It comes from the draft, which cannot hold its files. */
  isWithoutFiles?: boolean;
  /** The only leg that may get it, because it changes something that came from there. */
  sessionId?: string;
  /**
   * The command it was sent with. It can have arrived although nobody said so, and the daemon
   * confirms exactly this one.
   */
  command?: MessageCommand;
};

/** Each enrolment has messages of its own. Saving those of one removes those of all others. */
export type UnsentStore = {
  load(owner: string): Promise<UnsentMessage[]>;
  save(owner: string, messages: readonly UnsentMessage[]): Promise<unknown>;
};
/** What the storage does not have yet, so the draft of the owner has to keep it. */
export type Unstored = {
  messages: UnsentMessage[];
  /** Sent or cancelled, and possibly still in the storage. */
  dropped: string[];
};

const RETRY_MS = 500;
const retryAfter = (failures: number) => Math.min(RETRY_MS * 2 ** (failures - 1), 30_000);
/** A message that is on its way for longer has a row until it arrived. */
const UNNOTICED_MS = 400;
/** A message goes without being stored if the storage takes longer than this. */
const STORING_MS = 3_000;
/** For so long what is new waits for older messages that cannot be read. */
const READING_MS = 10_000;

const UNREAD =
  "Messages from before could not be read yet. New ones go first, and the older ones follow.";
const UNKEPT =
  "This device cannot store your message right now. Keep the app open until it was sent.";
const NO_FILES = "The files of this message were lost. Add them again before you send it.";

/** Nobody knows whether the command arrived. Exactly the same one is sent again. */
export class Interrupted extends Error {}
/** The command did not arrive and cannot any more, so the message goes with a new one. */
export class NeverArrived extends Error {}

/** What the app does with a message never stops the queue. */
function quietly<T>(work: () => T, otherwise: T): T {
  try {
    return work();
  } catch (error) {
    console.error(error);
    return otherwise;
  }
}
/** A promise that something else resolves. */
function createEnding() {
  let resolve!: (isOver: boolean) => void;
  const promise = new Promise<boolean>((done) => (resolve = done));
  return { promise, resolve };
}
type Ending = ReturnType<typeof createEnding>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What the owner wrote and the daemon does not have yet, in the order they wrote it. A message
 * waits here for the connection, also when the app is closed meanwhile. Call `restore` when the app
 * starts. Nothing is saved before what is stored was read, so that is never overwritten.
 */
export function createOutbox(options: {
  store: UnsentStore;
  /**
   * Keeps in the draft what the storage does not have. Returns whether it is kept. Called with each
   * change, before anything is sent.
   */
  keep(unstored: Unstored): boolean;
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
  /** Something that the owner has to know about their messages. */
  warn(text: string): void;
}) {
  /** Changes with the enrolment. Whatever began before that has no effect any more. */
  let life = {};
  let owner: string | undefined;
  let messages: UnsentMessage[] = [];
  let sending: UnsentMessage | undefined;
  let isFlushing = false;
  let isRead = false;
  /** All older messages are known, or it took too long. */
  let mayGo = false;
  let goOn: ReturnType<typeof setTimeout> | undefined;
  /** What storage has, and with which command. */
  let stored = new Map<string, MessageCommand | undefined>();
  let dropped = new Set<string>();
  /** What the draft has. */
  let noted = new Set<string>();
  /** Taken back by the owner, which holds once nothing can bring them back. */
  const cancelled = new Map<UnsentMessage, Ending>();
  let failures = 0;
  let again: ReturnType<typeof setTimeout> | undefined;
  /** Had to wait, so its row stays until it arrived. */
  const waited = new Set<UnsentMessage>();
  let hasWarned = false;

  /** All that still has to go. */
  const due = () => messages.filter((message) => !cancelled.has(message));
  /** Its files can still be read. */
  const isComplete = (message: UnsentMessage) =>
    isRead || !message.isWithoutFiles || message.command !== undefined;
  const isStored = ({ taskId, command }: UnsentMessage) =>
    stored.has(taskId) && stored.get(taskId) === command;
  const unstored = (): Unstored => ({
    messages: due().filter((message) => !isStored(message)),
    dropped: Array.from(dropped),
  });
  const arrived = (message: UnsentMessage) => quietly(() => options.hasArrived(message), false);

  /** Brings the draft up to date, and ends what was cancelled. Returns whether the draft has it. */
  function keep() {
    const now = unstored();
    const isKept = quietly(() => options.keep(now), false);
    if (isKept) noted = new Set(now.messages.map(({ taskId }) => taskId));
    for (const [message, { resolve }] of cancelled) {
      const isGone = isRead && !stored.has(message.taskId) && !noted.has(message.taskId);
      if (!isKept && !isGone) continue;
      cancelled.delete(message);
      forget(message);
      resolve(true);
    }
    return isKept;
  }
  function forget(message: UnsentMessage) {
    messages = messages.filter((other) => other !== message);
    waited.delete(message);
  }
  function refresh() {
    const isKept = keep();
    quietly(options.onChange, undefined);
    return isKept;
  }
  function changed() {
    for (const message of messages) if (message !== sending) waited.add(message);
    refresh();
  }
  /** Resolves with whether storage has all of it now. If not, it tries again by itself. */
  async function save(): Promise<boolean> {
    if (!isRead || owner === undefined) return false;
    clearTimeout(again);
    const began = life;
    const saved = new Map(due().map(({ taskId, command }) => [taskId, command]));
    const gone = Array.from(dropped);
    const isSaved = await options.store.save(owner, due()).then(
      () => true,
      () => false,
    );
    if (began !== life) return false;
    if (isSaved) {
      failures = 0;
      stored = saved;
      for (const taskId of gone) dropped.delete(taskId);
    } else {
      clearTimeout(again);
      again = setTimeout(() => void save(), retryAfter(++failures));
    }
    const isKept = refresh();
    if (!isSaved && !isKept && !hasWarned && unstored().messages.length) {
      hasWarned = true;
      quietly(() => options.warn(UNKEPT), undefined);
    }
    return isSaved;
  }
  function drop(message: UnsentMessage) {
    forget(message);
    dropped.add(message.taskId);
    keep();
    void save();
  }

  async function transmit(message: UnsentMessage) {
    if (!message.command) {
      if (message.isWithoutFiles) throw new Error(NO_FILES);
      const command = await options.prepare(message);
      // Cleared meanwhile.
      if (!messages.includes(message)) return;
      message.command = command;
      // The app can be closed before the answer. The message goes also if nothing can keep it: with
      // its ID the daemon still takes it only once.
      keep();
      await Promise.race([save(), sleep(STORING_MS)]);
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
    const began = life;
    let error: unknown;
    if (!arrived(message)) {
      sending = message;
      refresh();
      const late = setTimeout(() => {
        waited.add(message);
        refresh();
      }, UNNOTICED_MS);
      try {
        await transmit(message);
      } catch (failure) {
        if (!arrived(message)) error = failure;
      }
      clearTimeout(late);
      if (began !== life) return true;
      sending = undefined;
      if (error instanceof Interrupted) return false;
    }
    quietly(() => options.onSettled(message, error), undefined);
    drop(message);
    return true;
  }
  async function flush() {
    if (isFlushing || !mayGo) return;
    const began = life;
    isFlushing = true;
    try {
      for (;;) {
        const message = due().find(isComplete);
        if (!message || !quietly(() => options.canSend(message), false)) break;
        const isSettled = await deliver(message);
        if (began !== life) break;
        if (isSettled) continue;
        changed();
        // The app may hear only now that the connection is gone.
        await sleep(RETRY_MS);
        if (began !== life) break;
      }
    } finally {
      if (began === life) {
        isFlushing = false;
        changed();
      }
    }
  }

  /** Puts what storage has before what is new. What both have is the same message. */
  function merge(before: readonly UnsentMessage[]) {
    const known = new Map(messages.map((message) => [message.taskId, message]));
    stored = new Map(before.map(({ taskId, command }) => [taskId, command]));
    const older = before
      .filter(({ taskId }) => !dropped.has(taskId))
      .map((found) => {
        const message = known.get(found.taskId);
        if (!message) return found;
        if (message.isWithoutFiles) {
          message.files = found.files;
          message.isWithoutFiles = false;
        }
        message.command ??= found.command;
        return message;
      });
    messages = [...older, ...messages.filter(({ taskId }) => !stored.has(taskId))];
  }
  function end() {
    life = {};
    clearTimeout(again);
    clearTimeout(goOn);
    for (const { resolve } of cancelled.values()) resolve(true);
    cancelled.clear();
    waited.clear();
    messages = [];
    stored = new Map();
    dropped = new Set();
    noted = new Set();
    sending = owner = undefined;
    failures = 0;
    isFlushing = isRead = mayGo = hasWarned = false;
  }

  return {
    /**
     * Brings back what this enrolment did not send before the app was closed, from the storage and
     * from its draft. Tries until it can be read, and resolves with what the storage had.
     */
    async restore(
      enrolment: string,
      draft: Unstored = { messages: [], dropped: [] },
    ): Promise<readonly UnsentMessage[]> {
      if (enrolment === owner) return [];
      if (owner !== undefined) end();
      const began = life;
      owner = enrolment;
      messages = [...draft.messages, ...messages];
      dropped = new Set(draft.dropped);
      noted = new Set(draft.messages.map(({ taskId }) => taskId));
      changed();
      goOn = setTimeout(() => {
        mayGo = true;
        quietly(() => options.warn(UNREAD), undefined);
        void flush();
      }, READING_MS);
      let before: UnsentMessage[] | undefined;
      for (let tries = 1; !before; tries++) {
        before = await options.store.load(enrolment).catch(() => undefined);
        if (!before) await sleep(retryAfter(tries));
        if (began !== life) return [];
      }
      merge(before);
      clearTimeout(goOn);
      isRead = mayGo = true;
      changed();
      void save();
      void flush();
      return before;
    },
    /** With a `sessionId` no other leg may get it. `ids` are those that its draft had. */
    add(text: string, files: File[], { sessionId, ids = newMessageIds() }: AddOptions = {}) {
      const message: UnsentMessage = { ...ids, text, files, sessionId };
      messages.push(message);
      // First of all, so that nothing is lost and nothing has another ID later.
      keep();
      void save();
      void flush();
      changed();
      return message;
    },
    /** Sends what can go now. */
    flush,
    /**
     * Takes a message back. Resolves with `true` once that holds also after a restart, and until
     * then the message has its row and does not go. One that is on its way cannot be taken back.
     */
    async cancel(taskId: string): Promise<boolean> {
      const message = messages.find((other) => other.taskId === taskId);
      if (!message || message === sending) return false;
      let ending = cancelled.get(message);
      if (!ending) {
        ending = createEnding();
        cancelled.set(message, ending);
        dropped.add(taskId);
        refresh();
        void save();
      }
      return ending.promise;
    },
    /** Forgets all of it. What cannot be deleted belongs to no enrolment that comes later. */
    clear() {
      const last = owner;
      end();
      if (last !== undefined) void options.store.save(last, []).catch(() => {});
      quietly(options.onChange, undefined);
    },
    has: (taskId: string) => messages.some((message) => message.taskId === taskId),
    unstored,
    waiting: (): HeldTask[] =>
      messages
        .filter((message) => waited.has(message) && !arrived(message))
        .map((message) => ({
          taskId: message.taskId,
          title: message.text,
          isEnding: cancelled.has(message),
        })),
  };
}
type AddOptions = { sessionId?: string; ids?: MessageIds };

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
    load: async (owner) => (await run("readonly", (store) => store.get(owner))) ?? [],
    save(owner, messages) {
      const copy = messages.map((message) => ({ ...message }));
      // In order, so that an earlier state never replaces a later one.
      saved = saved
        .catch(() => {})
        .then(() =>
          run("readwrite", (store) => {
            store.clear();
            return store.put(copy, owner);
          }),
        );
      return saved;
    },
  };
}
