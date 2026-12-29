import {
  alertedCard,
  inboxRowLink,
  PHONE_INBOX_PRIORITIES,
  PHONE_INBOX_SUMMARY_MAX,
  type PhoneInboxItem,
  type VoiceLocale,
} from "@overseer/protocol";
import { codingJobOf } from "./coding-ends.ts";
import { personaLanguage } from "@overseer/personas";
import { isPageAmong, taskOfItem } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import { recipients } from "./plugin-approvals.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { MadeNow } from "./requests.ts";
import { spokenTime } from "./voice-reminders.ts";
import { codingQuestionOf } from "./worker-jobs.ts";

/** A row of the inbox, and the items that it stands for. */
export type InboxRow = { row: PhoneInboxItem; items: readonly PhoneInboxItem[] };

type OfRequest = {
  id: string;
  sessionId: string;
  /** What came of it. The first is the one that alerts a device, and the row shows it on top. */
  results: PhoneInboxItem[];
  /** Cards and questions that are over. What came of them is in the results. */
  settled: PhoneInboxItem[];
};

const isUnread = ({ state }: PhoneInboxItem) => state === "unread";
const createdMs = ({ createdAt }: PhoneInboxItem) => Date.parse(createdAt);
const newestFirst = (a: PhoneInboxItem, b: PhoneInboxItem) => createdMs(b) - createdMs(a);
/** What alerts a device goes first, then what else is unread. */
const rank = (item: PhoneInboxItem) =>
  !isUnread(item) ? 2 : item.priority === "critical" || item.priority === "high" ? 0 : 1;
const byRank = (a: PhoneInboxItem, b: PhoneInboxItem) => rank(a) - rank(b) || newestFirst(a, b);
/** What else the row of an item stands for, but nothing unread that can have come after they saw it. */
function othersSeenWith(itemId: string, rows: readonly InboxRow[]): PhoneInboxItem[] {
  for (const { items } of rows) {
    const seen = items.find((item) => item.itemId === itemId);
    if (seen)
      return items.filter(
        (item) => item !== seen && (!isUnread(item) || createdMs(item) <= createdMs(seen)),
      );
  }
  return [];
}

const quoted = (text: string) => text.replace(/^/gm, "> ");
const paragraphs = (text: string) => text.split(/\n{2,}/).map((part) => part.trim());
/** Whether each paragraph of what is `said` stands in the text already. */
const says = (text: string, said: string) => {
  const known = new Set(["", ...paragraphs(text)]);
  return paragraphs(said).every((part) => known.has(part));
};

/**
 * The inbox as the owner reads it. All that came of one request stands in one row, however often it
 * was answered, with what it left somewhere as that is now. The ledger keeps every item as it is, and
 * this only puts them together, so being told, read or corrected takes nothing away.
 */
export class InboxRows {
  constructor(private readonly options: { ledger: Ledger; timeZone: () => string | undefined }) {}

  /** Without what a newer item about the same request stands for, which alerts instead of it. */
  newest(items: readonly PhoneInboxItem[]): PhoneInboxItem[] {
    const earlier = new Set(this.#requestsIn(items).flatMap(({ results }) => results.slice(1)));
    return items.filter((item) => !earlier.has(item));
  }

  /** Whether the inbox has something of one of these requests. */
  has(requests: readonly string[]): boolean {
    const { items } = this.options.ledger.phoneErrands.getInboxSnapshot();
    return this.#requestsIn(items).some(({ id }) => requests.includes(id));
  }

  /**
   * The rows of whoever sees these items. `mayShow`: whether they may see all that a request says,
   * as what it has left can come from another conversation.
   */
  of(
    items: readonly PhoneInboxItem[],
    mayShow: (sessionId: string, request: string) => boolean,
  ): InboxRow[] {
    const rows = new Map<PhoneInboxItem, InboxRow>();
    const joined = new Set<PhoneInboxItem>();
    for (const request of this.#requestsIn(items)) {
      const row = this.#rowOf(request, mayShow(request.sessionId, request.id));
      rows.set(request.results[0]!, row);
      for (const item of row.items) joined.add(item);
    }
    return items.flatMap(
      (item) => rows.get(item) ?? (joined.has(item) ? [] : { row: item, items: [item] }),
    );
  }

  /** The owner has read the row that they see under this item. False if there is no such item. */
  read(itemId: string, rows: readonly InboxRow[]): boolean {
    const { phoneErrands } = this.options.ledger;
    for (const other of othersSeenWith(itemId, rows))
      if (isUnread(other)) phoneErrands.markInboxItemReviewed(other.itemId, "read");
    return phoneErrands.markInboxItemReviewed(itemId, "read") !== undefined;
  }

  /** The owner has removed the row that they see under this item. */
  remove(itemId: string, rows: readonly InboxRow[]): void {
    const { phoneErrands } = this.options.ledger;
    for (const other of othersSeenWith(itemId, rows)) phoneErrands.removeInboxItem(other.itemId);
    phoneErrands.removeInboxItem(itemId);
  }

  #rowOf({ id, sessionId, results, settled }: OfRequest, isShown: boolean): InboxRow {
    const { ledger, timeZone } = this.options;
    const [lead, ...others] = results as [PhoneInboxItem, ...PhoneInboxItem[]];
    const locale = this.#localeOf(sessionId);
    const zone = timeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const dated = (item: PhoneInboxItem) => {
      const at = spokenTime(createdMs(item), zone, locale === "en" ? undefined : locale);
      return `**${at}**\n\n${item.summary}`;
    };
    let summary = lead.summary;
    const show = (text: string) => {
      if (text.length > PHONE_INBOX_SUMMARY_MAX) return false;
      summary = text;
      return true;
    };

    // What was written about it can say how it was before, so that comes below and with its time.
    const made = isShown ? ledger.requests.made(id) : [];
    const now = made
      .map((one) => this.#asItIsNow(one, locale, zone))
      .filter((text) => !says(lead.summary, text));
    if (now.length)
      show([`**${controlPrompts(locale).asItIsNow}**`, ...now, dated(lead)].join("\n\n"));

    // One that does not fit any more keeps a row of its own.
    const shown = others
      .toSorted(newestFirst)
      .filter((item) => says(summary, item.summary) || show(`${summary}\n\n${dated(item)}`));

    const items = [lead, ...shown, ...settled].toSorted(byRank);
    if (items.length === 1 && summary === lead.summary) return { row: lead, items };
    const unread = items.filter(isUnread);
    const isWaiting =
      unread.some(({ job }) => job?.status === "needs_decision") &&
      ledger.requests.get(id)?.state === "waiting";
    const status = isWaiting ? "needs_decision" : lead.job?.status;
    const priority = PHONE_INBOX_PRIORITIES.find((one) =>
      unread.some((item) => item.priority === one),
    );
    return {
      items,
      row: {
        ...lead,
        // The first result is named after the request itself, and a later one can be after a change.
        title: [lead, ...shown].toSorted(newestFirst).at(-1)!.title,
        summary,
        ...(priority && { priority }),
        ...(status && { job: { ...lead.job, status } }),
        deepLink: inboxRowLink(items.map(({ itemId }) => itemId)),
      },
    };
  }

  #requestsIn(items: readonly PhoneInboxItem[]): OfRequest[] {
    const requests = new Map<string, OfRequest>();
    const keys = new Set(items.map(({ dedupeKey }) => dedupeKey));
    for (const item of items) {
      const { sessionId, dedupeKey } = item;
      const id = this.#requestOf(item);
      const state = this.#questionState(item);
      // What waits for the owner is a row of its own, which says what it waits for. So is each page
      // of a text that is too long for one.
      if (!id || !sessionId || state === "open" || isPageAmong(dedupeKey, keys)) continue;
      const request = requests.get(id) ?? { id, sessionId, results: [], settled: [] };
      request[state ? "settled" : "results"].push(item);
      requests.set(id, request);
    }
    const found = [...requests.values()].filter(({ results }) => results.length > 0);
    for (const { results } of found) results.sort(byRank);
    return found;
  }

  /** The request that an item is about, unless its work was for several. */
  #requestOf({ kind, sessionId, dedupeKey }: PhoneInboxItem): string | undefined {
    if (kind !== "job_result" || !sessionId) return;
    const { requests } = this.options.ledger;
    const task = taskOfItem(dedupeKey);
    if (task !== undefined) return requests.onlyOneOf({ kind: "task", id: task, sessionId });
    const job = codingJobOf(dedupeKey);
    return job && requests.onlyOneOf({ kind: "coding", id: job });
  }

  /** Whether the item asks the owner something, and still does. */
  #questionState(item: PhoneInboxItem): "open" | "over" | undefined {
    if (alertedCard(item) !== undefined) return item.state === "acted" ? "over" : "open";
    return codingQuestionOf(this.options.ledger.database, item.dedupeKey);
  }

  #asItIsNow(made: MadeNow, locale: VoiceLocale, zone: string): string {
    const { leftBehind, savedForOwner } = controlPrompts(locale);
    const { reminders } = this.options.ledger;
    switch (made.kind) {
      case "draft": {
        const { message, plugin, stands } = made;
        const to = (message && recipients(message)) ?? "";
        const line = leftBehind({ kind: "draft", app: plugin.replaceAll("-", " "), to, stands });
        return message?.text ? `${line}\n\n${quoted(message.text)}` : line;
      }
      case "rule":
        return made.text === undefined
          ? leftBehind({ kind: "rule" })
          : savedForOwner({ kind: "rule", did: "saved", id: made.id, text: made.text });
      case "reminder": {
        const reminder = [...reminders.scheduled(), ...reminders.paused()].find(
          ({ id }) => id === made.id,
        );
        if (reminder) return savedForOwner({ kind: "reminder", did: "saved", reminder });
        const { title, wentOffAt } = made;
        const wentOff = wentOffAt === undefined ? undefined : { at: wentOffAt, timezone: zone };
        return leftBehind({ kind: "reminder", title, wentOff });
      }
    }
  }

  #localeOf(sessionId: string): VoiceLocale {
    try {
      return personaLanguage(this.options.ledger.personaSnapshot(sessionId)) ?? "en";
    } catch {
      return "en";
    }
  }
}
