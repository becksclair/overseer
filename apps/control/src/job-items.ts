import {
  assistantMessageLink,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneInboxItem,
} from "@overseer/protocol";
import type { PhoneErrandStore } from "./phone-errand-store.ts";

type Job = NonNullable<PhoneInboxItem["job"]>;
export type JobStatus = Job["status"];

const LOCK_SCREEN: Record<JobStatus, string> = {
  needs_decision: "A job needs your decision.",
  failed: "A job could not be finished.",
  finished: "A job is finished.",
};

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
  }: Pick<PhoneInboxItem, "dedupeKey" | "title"> &
    Pick<Job, "eventSequence"> & {
      sessionId: string;
      text: string;
      /** How the job stands. Without it, the apps only say that there is an update. */
      status?: JobStatus | undefined;
      /** A chat message with its own destination and a public title. */
      message?: { sequence: number };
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
