import { inTime, NotStored, transact } from "./device-storage.ts";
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
  /** It comes from the draft, which had only the names of these files. */
  lostFiles?: string[];
  /** The only leg that may get it, because it changes something that came from there. */
  sessionId?: string;
  /** The failed request that this one sends again. The daemon has its files. */
  repeats?: string;
  /** Later messages already delivered while this file was uploading. */
  followedBy?: string[];
  /**
   * The command it was sent with. It can have arrived although nobody said so, and the daemon
   * confirms exactly this one.
   */
  command?: MessageCommand;
};

/** Each enrolment has messages of its own. Saving those of one removes those of all others. */
export type UnsentStore = {
  load(owner: string): Promise<UnsentMessage[]>;
  /** A successful write can still omit unreadable files, listed by task. */
  save(
    owner: string,
    messages: readonly UnsentMessage[],
  ): Promise<void | ReadonlyMap<string, string[]>>;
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
  /** Upload independently of the connection. Only the ready message takes a turn on the leg. */
  stage?(
    message: UnsentMessage,
    signal: AbortSignal,
    progress: (value: string, filename: string, multipleParts?: boolean) => void,
  ): Promise<void>;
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
  let missingFiles: ReadonlyMap<string, string[]> = new Map();
  let readFailed = false;
  const failedWrites = new Set<string>();
  const pending = new Set<Map<string, MessageCommand | undefined>>();
  /** A transaction without an answer may have committed. The next successful write replaces it. */
  const uncertain = new Set<string>();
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
  /** The message that was tried last, and how often in a row. */
  let tried: UnsentMessage | undefined;
  let attempts = 0;
  /** The app says that it can go now, which it may do before the last attempt has failed. */
  let isCalled = false;
  let wake: (() => void) | undefined;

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
      const { taskId } = message;
      const isGone =
        isRead &&
        !stored.has(taskId) &&
        !uncertain.has(taskId) &&
        !Array.from(pending).some((write) => write.has(taskId)) &&
        !noted.has(taskId);
      if (!isKept && !isGone) continue;
      cancelled.delete(message);
      forget(message);
      resolve(true);
    }
    return isKept;
  }
  const staging = new Map<
    UnsentMessage,
    {
      controller: AbortController;
      progress: string;
      filename: string;
      ready: boolean;
      multipleParts: boolean;
      delayed: boolean;
    }
  >();
  function ready(message: UnsentMessage) {
    if (!isComplete(message)) return false;
    if (!options.stage || message.command || !message.files.length || message.lostFiles?.length)
      return true;
    const existing = staging.get(message);
    if (existing) return existing.ready;
    const state = {
      controller: new AbortController(),
      progress: "",
      filename: "",
      ready: false,
      multipleParts: false,
      delayed: false,
    };
    const { signal } = state.controller;
    staging.set(message, state);
    waited.add(message);
    // Give even a large file time to go through on a fast connection. A photo
    // or a single part always keeps its place, including after a reconnect.
    const timer = setTimeout(() => {
      state.delayed = true;
      if (state.multipleParts) void flush();
    }, 5000);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    const progress = (value: string, filename: string, multipleParts = false) => {
      if (signal.aborted) return;
      state.progress = value;
      state.filename = filename;
      if (multipleParts && !state.multipleParts) {
        state.multipleParts = true;
        if (state.delayed) void flush();
      }
      quietly(options.onChange, undefined);
    };
    void options.stage(message, signal, progress).then(
      () => {
        if (signal.aborted) return;
        clearTimeout(timer);
        state.ready = true;
        progress("", "");
        void flush();
      },
      (error) => {
        if (signal.aborted || cancelled.has(message)) return;
        clearTimeout(timer);
        if (error instanceof Interrupted) {
          staging.delete(message);
          setTimeout(() => void flush(), RETRY_MS);
        } else {
          quietly(() => options.onSettled(message, error), undefined);
          drop(message);
          changed();
          void flush();
        }
      },
    );
    return false;
  }
  function forget(message: UnsentMessage) {
    staging.get(message)?.controller.abort();
    staging.delete(message);
    messages = messages.filter((other) => other !== message);
    waited.delete(message);
    if (tried === message) tried = undefined;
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
    const batch = due();
    const saved = new Map(batch.map(({ taskId, command }) => [taskId, command]));
    const gone = Array.from(dropped);
    pending.add(saved);
    const result = await options.store.save(owner, batch).then(
      (missing) => ({ ok: true as const, missing }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    if (began !== life) return false;
    pending.delete(saved);
    if (result.ok) {
      failures = 0;
      stored = saved;
      missingFiles = result.missing ?? new Map();
      uncertain.clear();
      failedWrites.clear();
      for (const taskId of gone) dropped.delete(taskId);
    } else {
      for (const taskId of saved.keys()) {
        if (!stored.has(taskId)) failedWrites.add(taskId);
        if (!(result.error instanceof NotStored)) uncertain.add(taskId);
      }
      clearTimeout(again);
      again = setTimeout(() => void save(), retryAfter(++failures));
    }
    const isKept = refresh();
    if (!result.ok && !isKept && !hasWarned && unstored().messages.length) {
      hasWarned = true;
      quietly(() => options.warn(UNKEPT), undefined);
    }
    return result.ok;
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
      const earlier = due();
      const uploading = earlier.slice(0, earlier.indexOf(message)).flatMap((before) => {
        const state = staging.get(before);
        return state
          ? [
              {
                taskId: before.taskId,
                files: before.files.map((file) => file.name),
                progress: state.progress || "finishing",
              },
            ]
          : [];
      });
      if (uploading.length) command.payload.uploading = uploading;
      if (message.followedBy) command.payload.followedBy = message.followedBy;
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
    if (!error && options.stage) {
      for (const { taskId } of message.command?.payload.uploading ?? []) {
        const earlier = messages.find((item) => item.taskId === taskId);
        if (earlier) (earlier.followedBy ??= []).push(message.taskId);
      }
    }
    quietly(() => options.onSettled(message, error), undefined);
    drop(message);
    return true;
  }
  /** Waits longer after each attempt, unless the app calls or the message is taken back. */
  async function pause() {
    // The app may hear only now that the connection is gone.
    await sleep(RETRY_MS);
    if (isCalled) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, retryAfter(attempts) - RETRY_MS);
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });
  }
  function call() {
    isCalled = true;
    wake?.();
  }
  async function flush() {
    if (isFlushing) return call();
    if (!mayGo) return;
    const began = life;
    isFlushing = true;
    try {
      for (;;) {
        let message: UnsentMessage | undefined;
        for (const next of due()) {
          if (ready(next)) {
            message = next;
            break;
          }
          const state = staging.get(next);
          if (state && !(state.multipleParts && state.delayed)) break;
        }
        if (!message || !quietly(() => options.canSend(message), false)) break;
        attempts = message === tried ? attempts + 1 : 1;
        tried = message;
        isCalled = false;
        const isSettled = await deliver(message);
        if (began !== life) break;
        if (isSettled) continue;
        changed();
        await pause();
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
    missingFiles = omittedFiles(before);
    stored = new Map(before.map(({ taskId, command }) => [taskId, command]));
    const older = before
      .filter(({ taskId }) => !dropped.has(taskId))
      .map((found) => {
        const message = known.get(found.taskId);
        if (!message) return found;
        if (message.lostFiles?.length) {
          message.files = found.files;
          message.lostFiles = found.lostFiles;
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
    for (const state of staging.values()) state.controller.abort();
    staging.clear();
    waited.clear();
    messages = [];
    stored = new Map();
    missingFiles = new Map();
    readFailed = false;
    failedWrites.clear();
    pending.clear();
    uncertain.clear();
    dropped = new Set();
    noted = new Set();
    going = sending = tried = owner = undefined;
    failures = 0;
    wake?.();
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
      for (let tries = 1; ; tries++) {
        before = await options.store.load(enrolment).catch(() => undefined);
        if (began !== life) return [];
        if (before) break;
        if (!readFailed) {
          readFailed = true;
          quietly(options.onChange, undefined);
        }
        await sleep(retryAfter(tries));
        if (began !== life) return [];
      }
      readFailed = false;
      merge(before);
      clearTimeout(goOn);
      isRead = mayGo = true;
      changed();
      void save();
      void flush();
      return before;
    },
    /** With a `sessionId` no other leg may get it. `ids` are those that its draft had. */
    add(
      text: string,
      files: File[],
      { sessionId, repeats, ids = newMessageIds() }: AddOptions = {},
    ) {
      const message: UnsentMessage = { ...ids, text, files, sessionId, repeats };
      messages.push(message);
      // First of all, so that nothing is lost and nothing has another ID later.
      keep();
      void save();
      void flush();
      changed();
      return message;
    },
    /**
     * Sends a failed request again, never twice at once, also before its button is gone. The daemon
     * has its files.
     */
    sendAgain(taskId: string, text: string) {
      if (!messages.some(({ repeats }) => repeats === taskId))
        this.add(text, [], { repeats: taskId });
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
        void flush();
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
    /** Nothing waits, and nothing is on its way. */
    isEmpty: () => messages.length === 0,
    /** The failed requests that are on their way to be sent again. */
    repeating: (): ReadonlySet<string> => new Set(messages.flatMap(({ repeats }) => repeats ?? [])),
    waiting: (): HeldTask[] =>
      messages
        .filter((message) => waited.has(message) && !arrived(message))
        .map((message) => ({
          taskId: message.taskId,
          title:
            message.text.trim() ||
            [...message.files.map((file) => file.name), ...(message.lostFiles ?? [])].join(", "),
          uploading: staging.get(message)?.filename,
          progress: staging.get(message)?.progress,
          isEnding: cancelled.has(message),
          // The draft has at most their names or references.
          isLosingFiles:
            missingFiles.has(message.taskId) ||
            (message.files.length > 0 && (readFailed || failedWrites.has(message.taskId))),
          unstoredFiles: missingFiles.get(message.taskId),
        })),
  };
}
type AddOptions = { sessionId?: string; repeats?: string; ids?: MessageIds };

function omittedFiles(messages: readonly { taskId: string; lostFiles?: string[] }[]) {
  const missing = new Map<string, string[]>();
  for (const { taskId, lostFiles } of messages) {
    if (lostFiles?.length) missing.set(taskId, lostFiles);
  }
  return missing;
}

/** Not every WebKit can store a `File`, and all can store its bytes. */
type StoredFile = { name: string; type: string; lastModified: number; data: ArrayBuffer };
type StoredMessage = Omit<UnsentMessage, "files"> & { files: StoredFile[] };
const fileOf = ({ data, name, type, lastModified }: StoredFile) =>
  new File([data], name, { type, lastModified });

/** All messages of an enrolment, in their order. */
const allOf = (owner: string) => IDBKeyRange.bound([owner, 0], [owner, Infinity]);

/**
 * Keeps the messages with their files in this app's own storage. Each is a record of its own,
 * because browsers limit how large one can be.
 */
export function deviceUnsentStore(): UnsentStore {
  let saved: Promise<unknown> = Promise.resolve();
  /** Changes when all is removed, and what was to be saved before that is not any more. */
  let life = {};
  /** The bytes of each file, which is read only once, or nothing if it cannot be read. */
  const read = new WeakMap<File, Promise<StoredFile | undefined>>();
  function bytesOf(file: File) {
    let stored = read.get(file);
    if (!stored) {
      const { name, type, lastModified } = file;
      stored = file.arrayBuffer().then(
        (data) => ({ name, type, lastModified, data }),
        () => undefined,
      );
      read.set(file, stored);
    }
    return stored;
  }
  async function storedForm(message: UnsentMessage): Promise<StoredMessage> {
    const found = await Promise.all(message.files.map(bytesOf));
    const lost = message.files.filter((_, at) => !found[at]).map(({ name }) => name);
    return {
      ...message,
      files: found.filter((file) => file !== undefined),
      lostFiles: [...(message.lostFiles ?? []), ...lost],
    };
  }
  // In order, so that an earlier state never replaces a later one.
  function inOrder<T>(work: () => Promise<T>) {
    const result = saved.then(work);
    saved = result.catch(() => {});
    return result;
  }
  return {
    async load(owner) {
      const messages: StoredMessage[] = await transact("unsent", "readonly", (store) =>
        store.getAll(allOf(owner)),
      );
      return messages.map((message) =>
        Object.assign(message, { files: message.files.map(fileOf) }),
      );
    },
    save(owner, messages) {
      const began = life;
      // As they are now. A transaction ends while anything else is awaited, so the files come first.
      const copy = Promise.all(messages.map(storedForm));
      return inOrder(async () => {
        const stored = await inTime(copy).catch((error: unknown) => {
          throw new NotStored(error);
        });
        await transact("unsent", "readwrite", (store) => {
          if (began !== life) throw new Error("All was removed meanwhile");
          const cleared = store.clear();
          stored.forEach((message, position) => store.put(message, [owner, position]));
          return cleared;
        });
        return omittedFiles(stored);
      });
    },
    clear() {
      life = {};
      // Saves from before can wait for a file, and nobody waits for them.
      saved = Promise.resolve();
      return inOrder(() => transact("unsent", "readwrite", (store) => store.clear()));
    },
  };
}
