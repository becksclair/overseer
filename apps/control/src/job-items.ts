import {
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneInboxItem,
} from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

/** Puts what the owner has to know of a job into the inbox, from where it alerts their devices. */
export function saveJobItem(
  store: PhoneErrandStore,
  {
    sessionId,
    dedupeKey,
    title,
    text,
    priority = "high",
    ...job
  }: Pick<PhoneInboxItem, "dedupeKey" | "title"> &
    NonNullable<PhoneInboxItem["job"]> & {
      sessionId: string;
      text: string;
      /** Only a high one alerts a device. */
      priority?: "high" | "normal";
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
    summary: shorten(
      text,
      PHONE_INBOX_SUMMARY_MAX,
      "…\n\nThis is only the beginning. The rest is in the conversation.",
    ),
    job,
    lockScreenSummary: {
      needs_decision: "A job needs your decision.",
      failed: "A job could not be finished.",
      finished: "A job is finished.",
    }[job.status],
    actions: [],
    deepLink: `overseer://phone-inbox/${itemId}`,
    createdAt: at,
    updatedAt: at,
    expiresAt: new Date(now + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
    dedupeKey,
  });
}

/** Cuts at a whole character and says that it did. */
function shorten(text: string, max: number, note: string): string {
  if (text.length <= max) return text;
  return text.slice(0, max - note.length).replace(/\p{Surrogate}$/u, "") + note;
}
