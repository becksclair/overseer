import {
  alertedCard,
  assistantMessageSequence,
  inboxQuestionLink,
  inboxRowLink,
  PHONE_INBOX_SUMMARY_MAX,
  readInboxRef,
  type PhoneInboxItem,
  type VoiceLocale,
} from "@overseer/protocol";
import { cardLanguage } from "./card-language.ts";
import { beginningOf, isAside, isPageAmong, LOCK_SCREEN } from "./job-items.ts";
import type { Ledger } from "./ledger.ts";
import { asItIsNow, cameOfCard, settledCards } from "./made-now.ts";
import { addressesOf } from "./owner-asked.ts";
import { controlPrompts } from "./prompts/index.ts";
import type { AppNames, MadeNow } from "./requests.ts";
import type { RequestState } from "./request-work.ts";
import { spokenTime } from "./spoken-clock.ts";
import { codingQuestionOf } from "./worker-jobs.ts";
import { draftLeft } from "./worker-results.ts";

/**
 * Leaves out a draft that gave way to a later one to the same address, which says how it is now.
 * The same name can be another person's.
 */
const isNotReplaced = (one: MadeNow, index: number, made: readonly MadeNow[]) => {
  if (one.kind !== "draft" || one.stands || one.wasSent) return true;
  const to = one.message ? addressesOf(one.message) : [];
  if (!to.length) return true;
  return !made
    .slice(index + 1)
    .some(
      (later) =>
        later.kind === "draft" &&
        later.plugin === one.plugin &&
        (later.stands || later.wasSent) &&
        later.message &&
        Bun.deepEquals(addressesOf(later.message), to),
    );
};

/** A row of the inbox, and the items that it stands for. */
export type InboxRow = { row: PhoneInboxItem; items: readonly PhoneInboxItem[] };

type OfRequest = {
  id: string;
  sessionId: string;
  /** How it stands. Unknown to whoever may not see all of it. */
  state: RequestState | undefined;
  /** What came of it. The first says how it stands now, and the others go back from the newest. */
  results: [PhoneInboxItem, ...PhoneInboxItem[]];
  /** The newest card or question that still waits for the owner. */
  question: PhoneInboxItem | undefined;
  /** Cards and questions that are over. What came of them is in the results. */
  over: PhoneInboxItem[];
};

const isUnread = ({ state }: PhoneInboxItem) => state === "unread";
const isLoud = ({ priority }: PhoneInboxItem) => priority === "critical" || priority === "high";
const createdMs = ({ createdAt }: PhoneInboxItem) => Date.parse(createdAt);
const newestFirst = (a: PhoneInboxItem, b: PhoneInboxItem) => createdMs(b) - createdMs(a);
/** For what is unread. What was read has the time of that instead. */
const lastSavedFirst = (a: PhoneInboxItem, b: PhoneInboxItem) =>
  Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const fits = (text: string) => text.length <= PHONE_INBOX_SUMMARY_MAX;
const linkTo = (items: readonly PhoneInboxItem[], message?: number) =>
  inboxRowLink(
    items.map(({ itemId }) => itemId),
    message,
  );

const paragraphs = (text: string) => text.split(/\n{2,}/).map((part) => part.trim());
/** Whether each paragraph of what is `said` stands in the text already. */
const says = (text: string, said: string) => {
  const known = new Set(["", ...paragraphs(text)]);
  return paragraphs(said).every((part) => known.has(part));
};

/** What an answer says by itself of a draft that its work has left. */
const ownLine = (made: MadeNow, locale: VoiceLocale) =>
  made.kind === "draft" && made.stands
    ? draftLeft({ state: "saved", message: made.message }, locale)
    : undefined;

/**
 * The inbox as the owner reads it. All that came of one request stands in one row, however often it
 * was answered, with what it left somewhere as that is now. The ledger keeps every item as it is, and
 * this only puts them together, so being told, read or corrected takes nothing away.
 *
 * Only this says what belongs to a request, what stands on top and how the request stands. What the
 * apps show, what alerts a device, and what is read or removed all go by the same rows.
 */
export class InboxRows {
  constructor(
    private readonly options: {
      ledger: Ledger;
      timeZone: () => string | undefined;
      appName?: AppNames | undefined;
    },
  ) {}

  /** Whether the inbox has something of one of these requests. */
  has(requests: readonly string[]): boolean {
    const { items } = this.options.ledger.phoneErrands.getInboxSnapshot();
    return this.#requestsIn(items, () => false).some(({ id }) => requests.includes(id));
  }

  /**
   * The rows of whoever sees these items. `mayShow`: whether they may see all that a request says,
   * as what it has left can come from another conversation. A question that still waits stays the item
   * that it is, because it is answered and alerts by itself. Its link says that it leads the row of its
   * request. Another one of the same request stands alone, so that each has its own answer.
   */
  of(
    items: readonly PhoneInboxItem[],
    mayShow: (sessionId: string, request: string) => boolean,
  ): InboxRow[] {
    const rows = new Map<PhoneInboxItem, InboxRow>();
    for (const request of this.#requestsIn(items, mayShow)) {
      const row = this.#rowOf(request, mayShow(request.sessionId, request.id));
      for (const item of row.items) rows.set(item, row);
      const { question } = request;
      if (!question) continue;
      const deepLink = inboxQuestionLink(question.itemId, row.row.itemId);
      rows.set(question, { row: { ...question, deepLink }, items: [question] });
    }
    // One that has no place in the row of its request can get it while a device still shows it alone.
    const alone = (item: PhoneInboxItem): InboxRow => {
      const deepLink =
        this.options.ledger.requests.ofItem(item) && linkTo([item], assistantMessageSequence(item));
      return { row: deepLink ? { ...item, deepLink } : item, items: [item] };
    };
    return [...new Set(items.map((item) => rows.get(item) ?? alone(item)))];
  }

  /** The owner has read what a device showed them under this reference. False if none of it is left. */
  read(ref: string, rows: readonly InboxRow[]): boolean {
    const { phoneErrands } = this.options.ledger;
    const { itemId, others } = this.#heldBy(ref, rows);
    for (const other of others.filter(isUnread))
      phoneErrands.markInboxItemReviewed(other.itemId, "read");
    return phoneErrands.markInboxItemReviewed(itemId, "read") !== undefined || others.length > 0;
  }

  /** The owner has removed what a device showed them under this reference. */
  remove(ref: string, rows: readonly InboxRow[]): void {
    const { phoneErrands } = this.options.ledger;
    const { itemId, others } = this.#heldBy(ref, rows);
    for (const other of [itemId, ...others.map((item) => item.itemId)])
      phoneErrands.removeInboxItem(other);
  }

  /**
   * What they saw, and not what else the row holds by now. An app from before there were rows names
   * only the item that the row goes by, and means the row by that.
   */
  #heldBy(ref: string, rows: readonly InboxRow[]) {
    const { requests } = this.options.ledger;
    const { itemId, holds, isList } = readInboxRef(ref);
    const items = rows.flatMap((one) => one.items);
    const named = items.find((item) => item.itemId === itemId);
    const request = named && requests.ofItem(named);
    const held = isList
      ? // The list has only the beginning of each ID, which something of another request can share.
        items.filter((item) => holds(item.itemId) && (!named || requests.ofItem(item) === request))
      : (rows.find(({ row }) => row.itemId === itemId)?.items ?? []);
    return { itemId, others: held.filter((item) => item.itemId !== itemId) };
  }

  #rowOf({ id, sessionId, state, results, question, over }: OfRequest, isShown: boolean): InboxRow {
    const { ledger, timeZone, appName } = this.options;
    const [lead, ...others] = results;
    const locale = cardLanguage(ledger, sessionId);
    const zone = timeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    /** Without the lines that are `said` above it. */
    const dated = (item: PhoneInboxItem, said: ReadonlySet<string | undefined>) => {
      const at = spokenTime(createdMs(item), zone, locale === "en" ? undefined : locale);
      const lines = item.summary.split("\n");
      const unsaid = lines.filter((line) => !said.has(line));
      const text = unsaid.length < lines.length ? unsaid.join("\n").trim() : item.summary;
      return text && `**${at}**\n\n${text}`;
    };

    // What was written about it can say how it was before, so that comes below and with its time. So
    // does what stands below a question, which can be newer or older.
    const made = isShown ? ledger.requests.made(id).filter(isNotReplaced) : [];
    const cards = isShown ? settledCards(ledger.requests.cards([id]), state) : [];
    // That all of it went out is what the answers say. Whatever else came of a card, they may not.
    const came = cards.every(({ state: end }) => end === "done")
      ? []
      : cards.map((card) => cameOfCard(card, { locale, appName }));
    const known = new Set(lead.summary.split("\n"));
    const outcomes = came.every((line) => known.has(line)) ? [] : came;
    const withState = (left: readonly MadeNow[], isWhole: boolean) => {
      const now = left
        .map((one) => ({
          one,
          text: asItIsNow(one, { ledger, locale, zone, appName }, isWhole),
        }))
        .filter(({ text }) => !says(lead.summary, text));
      const said = new Set([...now.map(({ one }) => ownLine(one, locale)), ...outcomes]);
      const lines = [...now.map(({ text }) => text), ...outcomes];
      if (lines.length === 0 && !question) return { text: lead.summary, said };
      const heading = lines.length > 0 ? [`**${controlPrompts(locale).asItIsNow}**`] : [];
      const parts = [...heading, ...lines, dated(lead, said)];
      return { text: parts.filter(Boolean).join("\n\n"), said };
    };
    const short = withState([], false);
    const top = [withState(made, true), withState(made, false), short].find(({ text }) =>
      fits(text),
    );
    const { said } = top ?? short;
    // Only the row says what came of a card. The rest of what was written is in the conversation.
    const cut = () =>
      outcomes.length > 0 ? beginningOf(short.text, PHONE_INBOX_SUMMARY_MAX, locale) : lead.summary;
    let summary = top?.text ?? cut();

    const isFailed = state === "failed" && lead.job?.status === "finished";
    /** What she wrote to them is still that in its row. */
    const message = isFailed ? undefined : assistantMessageSequence(lead);
    // One that does not fit any more keeps a row of its own.
    const shown = [lead];
    for (const item of others) {
      const text = says(summary, item.summary) ? "" : dated(item, said);
      const longer = text ? `${summary}\n\n${text}` : summary;
      if (!fits(longer) || !linkTo([...shown, item], message)) continue;
      summary = longer;
      shown.push(item);
    }
    const items = [...shown];
    for (const item of over) if (linkTo([...items, item], message)) items.push(item);

    // It alerts by what was saved last of what they have not read. That can be about something from
    // before the newest, such as a correction of what they were told on a call.
    const unread = items.filter(isUnread);
    const [alerting] = shown
      .filter((item) => isUnread(item) && isLoud(item))
      .toSorted(lastSavedFirst);
    const { itemId, dedupeKey } = alerting ?? lead;
    const { reviewedAt, ...asSaved } = lead;
    return {
      items,
      row: {
        ...asSaved,
        itemId,
        dedupeKey,
        // The first result is named after the request itself, and a later one can be after a change.
        title: shown.toSorted(newestFirst).at(-1)!.title,
        summary,
        ...(isFailed && {
          job: { ...lead.job, status: "failed" },
          lockScreenSummary: LOCK_SCREEN[locale].failed,
        }),
        ...(unread.length > 0
          ? {
              state: "unread",
              priority: !alerting
                ? "normal"
                : unread.some(({ priority }) => priority === "critical")
                  ? "critical"
                  : "high",
            }
          : reviewedAt && { reviewedAt }),
        deepLink: linkTo(
          [alerting ?? lead, ...items.filter((item) => item.itemId !== itemId)],
          message,
        )!,
      },
    };
  }

  #requestsIn(
    items: readonly PhoneInboxItem[],
    mayShow: (sessionId: string, request: string) => boolean,
  ): OfRequest[] {
    const { requests, database } = this.options.ledger;
    type Found = Record<"results" | "open" | "over", PhoneInboxItem[]> & { sessionId: string };
    const found = new Map<string, Found>();
    const keys = new Set(items.map(({ dedupeKey }) => dedupeKey));
    for (const item of items) {
      const { sessionId, dedupeKey } = item;
      const id = requests.ofItem(item);
      // Each page of a text that is too long for one row has a row of its own.
      if (!id || !sessionId || isPageAmong(dedupeKey, keys)) continue;
      const request = found.get(id) ?? { sessionId, results: [], open: [], over: [] };
      const isCard = alertedCard(item) !== undefined;
      const asks = isCard
        ? item.state === "acted"
          ? "over"
          : "open"
        : codingQuestionOf(database, dedupeKey);
      // It says what was answered, which nothing else in the row does.
      if (!isCard && asks === "over" && !item.job) continue;
      request[asks ?? "results"].push(item);
      found.set(id, request);
    }
    return [...found].flatMap(([id, { sessionId, results, open, over }]) => {
      const state = mayShow(sessionId, id) ? requests.get(id)?.state : undefined;
      const [question] = open.toSorted(newestFirst);
      const inOrder = this.#inOrder(id, state, results);
      return inOrder ? { id, sessionId, state, results: inOrder, question, over } : [];
    });
  }

  /**
   * On top is what still asks them something, or else what failed if the request did, or else the
   * newest. How loud something is says nothing of that. What was found out of date is never on top.
   */
  #inOrder(
    id: string,
    state: RequestState | undefined,
    results: readonly PhoneInboxItem[],
  ): OfRequest["results"] | undefined {
    const { requests } = this.options.ledger;
    const sorted = results.toSorted(newestFirst);
    const current = sorted.filter(({ dedupeKey }) => !isAside(dedupeKey));
    const asks = current.find(
      ({ job, createdAt }) =>
        job?.status === "needs_decision" && !requests.wentOnAfter(id, createdAt),
    );
    const failed =
      state === "failed" ? current.find(({ job }) => job?.status === "failed") : undefined;
    const lead = asks ?? failed ?? current[0] ?? sorted[0];
    return lead && [lead, ...sorted.filter((item) => item !== lead)];
  }
}
