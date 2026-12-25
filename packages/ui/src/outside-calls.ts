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

/** The chat messages in which the daemon tells how this call ended, by the IDs it gives them. */
function outcomeMessages(
  item: PhoneInboxItem,
  callSessionId: string,
  items: readonly PhoneInboxItem[],
): string[] {
  const { errandId, createdAt } = item;
  if (!errandId) return [];
  if (item.kind !== "callback_update")
    return [ownerMessageEventId(callOutcomeTurnId("summary", errandId, callSessionId))];
  // The one that settles an errand does not name its call, which left nothing open and was the last.
  const settled =
    !item.openItems?.length &&
    !items.some(
      (other) =>
        other.kind === item.kind && other.errandId === errandId && other.createdAt > createdAt,
    );
  return [callSessionId, ...(settled ? ["resolved"] : [])].map((call) =>
    ownerMessageEventId(callOutcomeTurnId("callback", errandId, call)),
  );
}

/** The calls with other people that belong to this conversation, as the phone inbox shows them. */
export function outsideCalls(
  { items }: PhoneInboxSnapshot,
  sessionId: string | undefined,
  now = Date.now(),
): OutsideCall[] {
  return items.flatMap((item) => {
    const { callSessionId, scrubbedTranscript: entries, summary, openItems = [] } = item;
    if (!callSessionId || !entries || !sessionId || item.sessionId !== sessionId) return [];
    if (item.state === "expired" || Date.parse(item.expiresAt) <= now) return [];
    return {
      callId: item.itemId,
      title: item.title,
      startedAt: entries[0]?.createdAt ?? item.createdAt,
      endedAt: entries.at(-1)?.createdAt ?? item.createdAt,
      outcome: [
        summary,
        ...openItems.filter((open) => !summary.includes(open)).map((open) => `Still open: ${open}`),
      ].join("\n"),
      toldIn: outcomeMessages(item, callSessionId, items),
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
  sessionId: () => string | undefined,
  show: (calls: readonly OutsideCall[]) => void,
): (snapshot: PhoneInboxSnapshot | null) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return function update(snapshot) {
    clearTimeout(timer);
    const now = Date.now();
    show(snapshot ? outsideCalls(snapshot, sessionId(), now) : []);
    const left = (snapshot?.items ?? [])
      .map(({ expiresAt }) => Date.parse(expiresAt) - now)
      .filter((ms) => ms > 0);
    if (left.length)
      timer = setTimeout(() => update(snapshot), Math.min(...left, LONGEST_TIMER_MS));
  };
}
