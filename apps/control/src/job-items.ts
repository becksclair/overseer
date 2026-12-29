import {
  assistantMessageLink,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneInboxItem,
} from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

type Job = NonNullable<PhoneInboxItem["job"]>;
export type JobStatus = Job["status"];

export const LOCK_SCREEN: Record<JobStatus, string> = {
  needs_decision: "A job needs your decision.",
  failed: "A job could not be finished.",
  finished: "A job is finished.",
};

/** Kept only to look it up: found out of date, or of a request that they called off. */
export type Aside = "aside" | "off";
/**
 * The task that an item with this key tells of. The rest of the key says what of it: a card, what its
 * helpers found, or the answer in the conversation.
 */
export const taskOfItem = (key: string): string | undefined =>
  /^job:(.+?):(?:card:|workers(?::|$)|\d+(?::aside|:off)?$)/s.exec(key)?.[1];
export const isAside = (key: string): boolean => /^job:.*:aside$/s.test(key);

/** What the row of a request adds to a text of its own: when it was written, and what stands now. */
const ROOM_IN_ROW = 4_000;
export const JOB_TEXT_MAX = PHONE_INBOX_SUMMARY_MAX - ROOM_IN_ROW;

/** Puts what the owner has to know of a job into the inbox, from where it alerts their devices. */
export function saveJobItem(
  store: PhoneErrandStore,
  {
    sessionId,
    dedupeKey,
    title,
    text,
    status,
    eventSequence,
    message,
    priority = "high",
    happenedAt,
  }: Pick<PhoneInboxItem, "dedupeKey" | "title"> &
    Pick<Job, "eventSequence"> & {
      sessionId: string;
      text: string;
      /** How the job stands. Without it, the apps only say that there is an update. */
      status?: JobStatus | undefined;
      /** A chat message with its own destination and a public title. */
      message?: { sequence: number };
      /** Only from high on it alerts a device. A critical one stays on top until it is read. */
      priority?: "critical" | "high" | "normal";
      /** When it was written or found, if it is saved later than that. */
      happenedAt?: string | undefined;
    },
): PhoneInboxItem {
  const itemId = crypto.randomUUID();
  const now = Date.now();
  const at = new Date(now).toISOString();
  return store.upsertInboxItem({
    itemId,
    kind: "job_result",
    priority,
    state: "unread",
    sessionId,
    title: shorten(title, 160, "…"),
    summary: beginningOf(text, JOB_TEXT_MAX),
    ...(status && { job: { status, ...(eventSequence && { eventSequence }) } }),
    lockScreenSummary: message
      ? title
      : status
        ? LOCK_SCREEN[status]
        : "Open Overseer to review this update.",
    actions: [],
    deepLink: message
      ? assistantMessageLink(itemId, message.sequence)
      : `overseer://phone-inbox/${itemId}`,
    createdAt: happenedAt ?? at,
    updatedAt: at,
    expiresAt: new Date(now + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
    dedupeKey,
  });
}

/**
 * The same for a text that they can read nowhere else. If it is too long for one item, it goes on in
 * the next, and only the first alerts them, which comes first here as well.
 */
export function saveJobPages(
  store: PhoneErrandStore,
  item: Omit<Parameters<typeof saveJobItem>[1], "eventSequence" | "message">,
): PhoneInboxItem[] {
  const pages = pagesOf(item.text, JOB_TEXT_MAX);
  if (pages.length === 1) return [saveJobItem(store, item)];
  // The first one is saved last, so that it stands on top.
  return [...pages.entries()]
    .toReversed()
    .map(([index, text]) =>
      saveJobItem(store, {
        ...item,
        dedupeKey: index ? pageKey(item.dedupeKey, index + 1) : item.dedupeKey,
        title: `(${index + 1}/${pages.length}) ${item.title}`,
        text,
        ...(index > 0 && { priority: "normal" as const }),
      }),
    )
    .toReversed();
}

const pageKey = (key: string, page: number) => `${key}:${page}`;
/** Whether an item is only a part of its text. `keys` are those of all that there are. */
export const isPageAmong = (key: string, keys: ReadonlySet<string>) =>
  /:workers.*:\d+$/s.test(key) || keys.has(pageKey(key, 2));

/** The text in pieces of at most this length, cut between lines or words where it can be. */
function pagesOf(text: string, max: number): string[] {
  const pages: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const room = rest.slice(0, max).replace(/\p{Surrogate}$/u, "");
    const at = Math.max(room.lastIndexOf("\n"), room.lastIndexOf(" ")) + 1 || room.length;
    pages.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  // An item cannot be empty, and space alone tells nothing.
  const written = [...pages, rest].filter((page) => page.trim());
  return written.length ? written : [text];
}

/** A text that the conversation has as well, cut to this length if it is longer. */
export const beginningOf = (text: string, max: number) =>
  shorten(text, max, "…\n\nThis is only the beginning. The rest is in the conversation.");

/** Cuts at a whole character and says that it did. */
function shorten(text: string, max: number, note: string): string {
  if (text.length <= max) return text;
  return text.slice(0, max - note.length).replace(/\p{Surrogate}$/u, "") + note;
}
