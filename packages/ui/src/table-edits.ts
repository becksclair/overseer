import { serializeEditableMarkdownTable, type EditableMarkdownTable } from "@overseer/protocol";

/** The table of a message, and where that message belongs. */
export interface TablePlace {
  key: string;
  rowId?: string;
  sessionId?: string;
  /** When the message was said. */
  at?: number;
}
export interface TableEdit {
  readonly place: TablePlace;
  readonly draft: EditableMarkdownTable;
  readonly state: "editing" | "submitting" | "submitted";
  readonly error?: string;
}

const GONE =
  "This table can’t be sent from the chat any more, so your version is in the message box.";
const notSent = (reason: string) => `${reason} Your version of the table is in the message box.`;

/**
 * What the owner changed in tables of the chat. It outlives their cards, which come and go while
 * the chat scrolls or is read anew.
 */
export function createTableEdits({
  onLost,
}: {
  /** No card can show this any more, for the reason given. Without it the edit is kept. */
  onLost?: (markdown: string, because: string) => void;
} = {}) {
  let edits = new Map<string, TableEdit>();
  /** The cards that are there now. */
  const cards = new Map<string, Set<() => void>>();

  function put(key: string, edit: TableEdit | undefined) {
    if (edit) edits.set(key, edit);
    else edits.delete(key);
    cards.get(key)?.forEach((show) => show());
  }
  function lose(edit: TableEdit, because: string) {
    if (!onLost) return;
    put(edit.place.key, undefined);
    onLost(serializeEditableMarkdownTable(edit.draft), because);
  }

  return {
    /** For a card, as long as it is there. */
    watch(key: string, show: () => void) {
      const of = cards.get(key) ?? new Set();
      cards.set(key, of.add(show));
      return () => {
        of.delete(show);
        if (!of.size) cards.delete(key);
      };
    },
    get: (key: string) => edits.get(key),
    edit: (place: TablePlace, draft: EditableMarkdownTable) =>
      put(place.key, { place, draft, state: "editing" }),
    reset: (key: string) => put(key, undefined),
    /** Goes on also if the card is gone meanwhile. What fails then is lost, not unseen. */
    async submit(
      place: TablePlace,
      draft: EditableMarkdownTable,
      send: (markdown: string) => void | Promise<void>,
    ) {
      const { key } = place;
      if (edits.get(key)?.state === "submitting") return;
      const own = edits;
      const submission: TableEdit = { place, draft, state: "submitting" };
      put(key, submission);
      try {
        await send(serializeEditableMarkdownTable(draft));
        if (own === edits) put(key, { ...submission, state: "submitted" });
      } catch (failure) {
        if (own !== edits) return;
        const reason = failure instanceof Error ? failure.message : "The table was not sent.";
        if (onLost && !cards.has(key)) return lose(submission, notSent(reason));
        put(key, { ...submission, state: "editing", error: reason });
      }
    },
    /** Lets go of what the owner still edits in tables that nothing can be sent from any more. */
    release(isGone: (place: TablePlace) => boolean) {
      for (const edit of edits.values())
        if (edit.state !== "submitting" && isGone(edit.place)) {
          if (edit.state === "editing") lose(edit, GONE);
          else put(edit.place.key, undefined);
        }
    },
    /** Forgets all of it, also what is on its way. */
    clear() {
      edits = new Map();
    },
  };
}
export type TableEdits = ReturnType<typeof createTableEdits>;
