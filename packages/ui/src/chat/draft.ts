import {
  newMessageIds,
  type MessageCommand,
  type MessageIds,
  type UnsentMessage,
  type Unstored,
} from "./outbox.ts";

type KeptMessage = MessageIds & {
  text: string;
  sessionId?: string;
  repeats?: string;
  command?: MessageCommand;
  /** Names of all its files, so that an older app also misses those it cannot read. */
  files: string[];
  /** All that there is of files that are only references. They are the last of the names. */
  references?: Pick<File, "name" | "type">[];
};
type Kept = MessageIds & {
  owner: string;
  text: string;
  files: string[];
  messages: KeptMessage[];
  dropped: string[];
};

/**
 * What the owner typed and did not send, with the messages that the storage does not have. All of
 * it is written at once, so a message is never in both, and it belongs to one enrolment. The text
 * has the IDs of its message already: sent again after the app was closed at a bad moment, it is
 * the same message for the daemon.
 *
 * Files do not fit in here. Their names do, so that nothing goes without them unnoticed. A file
 * that is only a reference does fit, and its message goes with it also if nothing else kept it.
 */
export function createDraft(options: {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  key: string;
  /** What is typed now. */
  text(): string;
  /** The names of the files that are added now, and of those that were lost and still missed. */
  files(): string[];
  /** The files of a message are empty. Their type says which ones they stand for. */
  filesAreReferences?: boolean;
}) {
  let owner: string | undefined;
  let ids = newMessageIds();
  /** What was typed before the app was closed, which can have been sent since. */
  let restored: string | undefined;

  function read(): Kept | null | undefined {
    try {
      return JSON.parse(options.storage.getItem(options.key) ?? "null") as Kept | null;
    } catch {
      return undefined;
    }
  }
  /** A text that is not the one from before any more is another message. */
  function compare(text: string) {
    if (restored === undefined || text.trim() === restored.trim()) return;
    restored = undefined;
    ids = newMessageIds();
  }
  return {
    /** Warn before forgetting a draft without showing another computer its contents. */
    hasUnsentForAnotherOwner(enrolment: string | undefined): boolean {
      const kept = read();
      return (
        !!kept &&
        kept.owner !== enrolment &&
        !!(kept.text || kept.files?.length || kept.messages?.length)
      );
    },
    /**
     * Returns what this enrolment left, with the names of the files that were with the text. What
     * another one left never shows.
     */
    open(enrolment: string): Unstored & { text: string; lostFiles: string[] } {
      const saved = read();
      const kept = saved?.owner === enrolment ? saved : undefined;
      owner = enrolment;
      ids = kept?.text ? { taskId: kept.taskId, commandId: kept.commandId } : newMessageIds();
      restored = kept?.text || undefined;
      return {
        text: kept?.text ?? "",
        lostFiles: kept?.files ?? [],
        messages: (kept?.messages ?? []).map(
          ({ files, references = [], ...message }): UnsentMessage =>
            Object.assign(message, {
              files: references.map(({ name, type }) => new File([], name, { type })),
              lostFiles: files.slice(0, files.length - references.length),
            }),
        ),
        dropped: kept?.dropped ?? [],
      };
    },
    /** Returns whether it is written. */
    save({ messages, dropped }: Unstored): boolean {
      if (owner === undefined) return false;
      const text = options.text();
      const names = options.files();
      compare(text);
      try {
        if (!text && !names.length && !messages.length && !dropped.length)
          options.storage.removeItem(options.key);
        else {
          const kept: Kept = {
            owner,
            ...ids,
            text,
            files: names,
            messages: messages.map(({ files, lostFiles = [], ...message }) =>
              Object.assign(
                message,
                { files: [...lostFiles, ...files.map(({ name }) => name)] },
                options.filesAreReferences && {
                  references: files.map(({ name, type }) => ({ name, type })),
                },
              ),
            ),
            dropped,
          };
          options.storage.setItem(options.key, JSON.stringify(kept));
        }
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Forgets a text that was sent before the app was closed, going by what the storage had.
     * Returns whether it is still what is typed.
     */
    dropSent(stored: readonly MessageIds[]): boolean {
      if (restored === undefined || !stored.some(({ taskId }) => taskId === ids.taskId))
        return false;
      const isTyped = options.text() === restored;
      restored = undefined;
      ids = newMessageIds();
      return isTyped;
    },
    /** The IDs for the message that is sent now. */
    take(sent: string): MessageIds {
      compare(sent);
      const taken = ids;
      ids = newMessageIds();
      restored = undefined;
      return taken;
    },
    forget() {
      owner = restored = undefined;
      ids = newMessageIds();
      try {
        options.storage.removeItem(options.key);
      } catch {
        // It belongs to an enrolment that is over, so nothing reads it.
      }
    },
  };
}
