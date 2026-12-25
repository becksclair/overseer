import type { CommandEnvelope } from "@overseer/protocol";
import type { HeldTask } from "../chat-events.ts";
import type { LegConnection, Route } from "./leg-connection.ts";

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
  /** It comes from the draft, which can hold only the names of its files. */
  lostFiles?: string[];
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
  /** Removes those of all enrolments. */
  clear(): Promise<unknown>;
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
const NO_FILES =
  "The files of this message were lost. Add them again or remove them, then send it.";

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
  /** The way out for messages, which decides to which leg they go. */
  leg: Pick<LegConnection, "send" | "resend" | "isOn" | "forget">;
  /** Whether the chat already shows a message that was on its way before. */
  hasArrived(message: UnsentMessage): boolean;
  /**
   * Makes the command that sends this message over the connection of now, and uploads its files.
   * Calls `route.check()` right before each upload.
   */
  prepare(message: UnsentMessage, route: Route): Promise<MessageCommand>;
  /**
   * Sends a command over the connection of now, for the first time or again, and resolves once the
   * daemon has it. Rejects with `Interrupted`, with `NeverArrived`, or with the reason why the
   * daemon refused it.
   *
   * Other commands can go first, so it has to call `begin` in its turn, with nothing between that
   * and the sending. If `begin` throws, the command must not go. Without the call a message that
   * went out counts as one that did not, and can go twice.
   */
  deliver(command: MessageCommand, begin: () => void): Promise<unknown>;
  /** The same for a command that another leg can have already, in a visit to that leg. */
  askElsewhere(command: MessageCommand): Promise<unknown>;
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
  /** Its turn has come. It can still wait for its leg. */
  let going: UnsentMessage | undefined;
  /** It is on its way, so it cannot be taken back. */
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
    isRead || !message.lostFiles?.length || message.command !== undefined;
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
    for (const message of messages) if (message !== going) waited.add(message);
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

  /** Sends a message for the first time. Until its leg is certain, it can be taken back. */
  const sendNew = (message: UnsentMessage, begin: () => boolean) =>
    options.leg.send(async (route, confirm) => {
      if (!begin()) return;
      let command: MessageCommand;
      try {
        command = await options.prepare(message, route);
      } catch (error) {
        // Without the connection it did not get far, whatever the error says.
        route.check();
        throw error;
      }
      // Cleared meanwhile.
      if (!messages.includes(message)) return;
      message.command = command;
      let isOut = false;
      try {
        // The app can be closed before the answer. The message goes also if nothing can keep it:
        // with its ID the daemon still takes it only once.
        keep();
        await Promise.race([save(), sleep(STORING_MS)]);
        // The files can have taken long.
        if (message.files.length) await confirm();
        if (!messages.includes(message)) return;
        await options.deliver(command, () => {
          route.check();
          isOut = true;
        });
      } catch (error) {
        if (isOut) throw error;
        // It certainly never went out, so it is prepared again and can go to another leg.
        message.command = undefined;
        void save();
        throw new Interrupted("The message could not go yet", { cause: error });
      }
    });
  async function transmit(message: UnsentMessage, begin: () => boolean) {
    const { command, lostFiles } = message;
    if (!command) {
      if (lostFiles?.length) throw new Error(NO_FILES);
      return sendNew(message, begin);
    }
    if (!begin()) return;
    const { sessionId } = command;
    if (!options.leg.isOn(sessionId)) return options.askElsewhere(command);
    return options.leg.resend(sessionId, () => options.deliver(command, () => {}));
  }
  /** Resolves with whether the message is settled. Otherwise it stays, to be tried again. */
  async function deliver(message: UnsentMessage) {
    const began = life;
    let error: unknown;
    if (!arrived(message)) {
      going = message;
      const late = setTimeout(() => {
        waited.add(message);
        refresh();
      }, UNNOTICED_MS);
      const begin = () => {
        if (began !== life || !due().includes(message)) return false;
        sending = message;
        refresh();
        return true;
      };
      try {
        await transmit(message, begin);
      } catch (failure) {
        if (failure instanceof NeverArrived) message.command = undefined;
        if (!arrived(message)) error = failure;
      }
      clearTimeout(late);
      if (began !== life) return true;
      going = sending = undefined;
      // Taken back before it went.
      if (!due().includes(message)) return true;
      if (error instanceof Interrupted || error instanceof NeverArrived) return false;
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
        if (message.lostFiles?.length) {
          message.files = found.files;
          message.lostFiles = undefined;
        }
        message.command ??= found.command;
        return message;
      });
    messages = [...older, ...messages.filter(({ taskId }) => !stored.has(taskId))];
  }
  function end() {
    life = {};
    options.leg.forget();
    clearTimeout(again);
    clearTimeout(goOn);
    for (const { resolve } of cancelled.values()) resolve(true);
    cancelled.clear();
    waited.clear();
    messages = [];
    stored = new Map();
    dropped = new Set();
    noted = new Set();
    going = sending = owner = undefined;
    failures = 0;
    isFlushing = isRead = mayGo = hasWarned = false;
  }

  /** The next enrolment that stores something removes it, too. */
  async function wipe() {
    const began = life;
    for (let tries = 1; ; tries++) {
      const isGone = await options.store.clear().then(
        () => true,
        () => false,
      );
      if (isGone) return;
      await sleep(retryAfter(tries));
      if (began !== life) return;
    }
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
      if (owner === undefined) life = {};
      else end();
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
        waited.add(message);
        dropped.add(taskId);
        refresh();
        void save();
      }
      return ending.promise;
    },
    /**
     * Forgets all of it, trying until nothing is stored any more. Call it at sign-out, and when the
     * app starts without an enrolment, because it can have been closed before that worked.
     */
    clear() {
      end();
      void wipe();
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
  // In order, so that an earlier state never replaces a later one.
  function write<T>(work: (store: IDBObjectStore) => IDBRequest<T>) {
    const result = saved.then(() => run("readwrite", work));
    saved = result.catch(() => {});
    return result;
  }
  return {
    load: async (owner) => (await run("readonly", (store) => store.get(owner))) ?? [],
    save(owner, messages) {
      const copy = messages.map((message) => ({ ...message }));
      return write((store) => {
        store.clear();
        return store.put(copy, owner);
      });
    },
    clear: () => write((store) => store.clear()),
  };
}
