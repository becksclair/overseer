import {
  callOutcomeTurnId,
  ownerMessageEventId,
  type PhoneInboxItem,
  type PhoneInboxSnapshot,
  type PhoneLineTranscriptEntry,
} from "@overseer/protocol";
import type { OutsideCall } from "./chat/model.ts";

export const TRANSCRIPT_ROLE_LABELS: Record<PhoneLineTranscriptEntry["role"], string> = {
  caller: "Caller",
  assistant: "Assistant",
  whisper: "Whisper",
  system: "System",
};

/**
 * The chat message in which the daemon tells how this call ended, by the ID it gives it. The message
 * that settles an errand does not name its call, so no card relies on that one.
 */
const outcomeMessage = ({ kind, errandId, dedupeKey }: PhoneInboxItem, callSessionId: string) =>
  ownerMessageEventId(
    // The report of a call that belongs to no errand has the same key in both places.
    errandId
      ? callOutcomeTurnId(
          kind === "callback_update" ? "callback" : "summary",
          errandId,
          callSessionId,
        )
      : dedupeKey,
  );

/** The calls with other people that belong to what this chat shows, as the phone inbox has them. */
export function outsideCalls(
  { items }: PhoneInboxSnapshot,
  belongs: (sessionId: string) => boolean,
  now = Date.now(),
): OutsideCall[] {
  return items.flatMap((item) => {
    const { callSessionId, scrubbedTranscript: entries, summary, openItems = [] } = item;
    if (!callSessionId || !entries || !item.sessionId || !belongs(item.sessionId)) return [];
    if (item.state === "expired" || Date.parse(item.expiresAt) <= now) return [];
    return {
      callSessionId,
      callId: item.itemId,
      title: item.title,
      startedAt: entries[0]?.createdAt ?? item.createdAt,
      endedAt: entries.at(-1)?.createdAt ?? item.createdAt,
      outcome: [
        summary,
        ...openItems.filter((open) => !summary.includes(open)).map((open) => `Still open: ${open}`),
      ].join("\n"),
      toldIn: outcomeMessage(item, callSessionId),
      turns: entries.map(({ id, role, text, createdAt }) => ({
        id,
        role: "assistant" as const,
        verbatim: true as const,
        speaker: TRANSCRIPT_ROLE_LABELS[role],
        text,
        createdAt,
      })),
    };
  });
}

/** Longer timers fire at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

/**
 * Shows these calls for as long as the inbox has them. Nothing is kept or sent: without a snapshot
 * there are none, and one that expires goes even when no newer snapshot arrives.
 */
export function showOutsideCalls(
  belongs: (sessionId: string) => boolean,
  show: (calls: readonly OutsideCall[]) => void,
): (snapshot: PhoneInboxSnapshot | null) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return function update(snapshot) {
    clearTimeout(timer);
    const now = Date.now();
    show(snapshot ? outsideCalls(snapshot, belongs, now) : []);
    const left = (snapshot?.items ?? [])
      .map(({ expiresAt }) => Date.parse(expiresAt) - now)
      .filter((ms) => ms > 0);
    if (left.length)
      timer = setTimeout(() => update(snapshot), Math.min(...left, LONGEST_TIMER_MS));
  };
}
