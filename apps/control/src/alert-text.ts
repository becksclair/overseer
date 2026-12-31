import { plainText } from "@overseer/operator-contract/display";
import {
  type InboxAlert,
  isCodingQuestion,
  type PhoneDecisionCard,
  type PhoneInboxItem,
} from "@overseer/protocol";
import { ownerPersona } from "./card-language.ts";
import type { Ledger } from "./ledger.ts";

/** Android keeps this much of what a notification says, and would cut the rest in the middle of a word. */
const ALERT_TEXT_MAX = 1_024;

function shorten(text: string): string {
  if (text.length <= ALERT_TEXT_MAX) return text;
  const room = text.slice(0, ALERT_TEXT_MAX - 1).replace(/\p{Surrogate}$/u, "");
  const at = Math.max(room.lastIndexOf(" "), room.lastIndexOf("\n"));
  return `${(at > 0 ? room.slice(0, at) : room).trimEnd()}…`;
}

/** These come from somebody else or from a device, so their own title says from whom. */
const NOT_HERS: ReadonlySet<PhoneInboxItem["kind"]> = new Set([
  "whatsapp",
  "device_health",
  "auth_alert",
]);

function itemAlert(ledger: Ledger, item: PhoneInboxItem): InboxAlert {
  const { kind, job, title, summary, sessionId } = item;
  if (NOT_HERS.has(kind)) return { title, text: shorten(summary) };
  const isJob = kind === "job_result";
  // The inbox shows the others as they were written, too.
  const text = isJob && !isCodingQuestion(item) ? plainText(summary) : summary;
  // The outcome of a call, and a failure that she did not write about, do not say what it was about.
  const needsTitle = !isJob || (job?.status === "failed" && !job.eventSequence);
  return {
    title: ownerPersona(ledger, sessionId).displayName,
    text: shorten(needsTitle ? `${title}\n${text}` : text || title),
  };
}

const cardAlert = (ledger: Ledger, { sessionId, question }: PhoneDecisionCard): InboxAlert => ({
  title: ownerPersona(ledger, sessionId).displayName,
  text: shorten(question),
});

type Alerted<Entry> = Entry & { alert?: InboxAlert };
/**
 * Adds what the notification of each entry says: who wrote, and what. Only this decides that, for the
 * apps of every device. An item that alerts nobody stays as it is.
 */
export function withAlerts<
  Inbox extends {
    items: readonly { itemId: string }[];
    pendingDecisions: readonly { cardId: string }[];
  },
>(ledger: Ledger, inbox: Inbox) {
  const { phoneErrands } = ledger;
  return {
    ...inbox,
    items: inbox.items.map((shown: Inbox["items"][number]): Alerted<typeof shown> => {
      // A row holds all that came of a request. The alert is about the item that it goes by.
      const item = phoneErrands.inboxItem(shown.itemId);
      const alerts =
        item?.state === "unread" &&
        (item.priority === "high" || item.priority === "critical") &&
        // The decision card itself is announced.
        !item.decisionCardId;
      return alerts ? { ...shown, alert: itemAlert(ledger, item) } : shown;
    }),
    pendingDecisions: inbox.pendingDecisions.map(
      (shown: Inbox["pendingDecisions"][number]): Alerted<typeof shown> => {
        const card = phoneErrands.getDecisionCard(shown.cardId);
        return card ? { ...shown, alert: cardAlert(ledger, card) } : shown;
      },
    ),
  };
}
