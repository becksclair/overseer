import type { ObjectiveLinksSource } from "../objectives-api.ts";
import type {
  VoiceLocale,
  ObjectiveRef,
  OperatorSubagent,
  SessionCall,
  SessionRequest,
} from "@overseer/protocol";
import type { TableEdits } from "../table-edits.ts";
import type { RequestReading, Translator } from "./read-aloud.ts";

export function activeSubagent(agent: OperatorSubagent) {
  return agent.status === "pending" || agent.status === "running" || agent.status === "waiting";
}

export interface ChatAsset {
  id: string;
  kind: "image" | "audio" | "video" | "html" | "file";
  title: string;
  mime?: string;
  height?: number;
}

/** The picture or video that a reader has in front of them. */
export interface OpenMedia {
  kind: "image" | "video";
  /** An address of the chat's own files, `https:`, or `data:` for what the chat drew itself. */
  url: string;
  title: string;
  mime?: string;
}

export interface MediaAction {
  label: string;
  icon: "save" | "share" | "copy";
  /** Ends when it is done, with what to say then. Fails with a sentence for the reader. */
  run: (media: OpenMedia) => Promise<string | undefined>;
}

export interface ChatTimelineRow {
  objectives?: readonly ObjectiveRef[];
  id?: string;
  /** `compaction` is a divider: the voice call's context was compacted at this point. */
  role: "user" | "assistant" | "activity" | "error" | "compaction";
  text: string;
  taskId?: string;
  /** The task completed, failed or was cancelled here. A later one can have the same ID. */
  endsTask?: true;
  /** Never shown: that a request began or ended well, which its live sign and its answer say. */
  isMark?: true;
  /** Why a request waits. It goes once there is more of that request. */
  isWaiting?: true;
  createdAt?: string;
  subagent?: OperatorSubagent;
  parentEnded?: boolean;
  forceScroll?: boolean;
  detail?: { kind: "command" | "diff" | "plan"; text: string };
  assets?: readonly ChatAsset[];
  /** The leg that carried these words, for a turn spoken on a call. */
  voiceLeg?: string;
  /** Can hold the words of someone else, so they are shown as they are and never as Markdown. */
  verbatim?: true;
  /** Who said this if it was not the owner or the assistant, or what it is. */
  speaker?: string;
  /** The owner typed this request. */
  typed?: true;
  /** On a typed request: the failed one that it sends again. */
  repeats?: string;
  /** On why a typed request failed: it can be sent again, or some of it may be done already. */
  sendAgain?: "safe" | "check-first";
  /** The leg of the conversation it belongs to, and the event there that it is from. */
  sessionId?: string;
  sequence?: number;
}

/** Something that runs or waits on a leg that another device holds. */
export interface WorkElsewhere {
  taskId: string;
  state: "working" | "queued" | "question" | "approval";
  /** Where it is, like "on your Mac". */
  place: string;
  /** What was asked for, or what waits for an answer. */
  text?: string;
}

export interface GithubPreview {
  kind: "issue" | "pull";
  title: string;
  state: "open" | "closed" | "merged" | "draft";
  author: string;
  authorName?: string;
  avatarUrl?: string;
  createdAt: string;
}

export interface ChatTimelineOptions {
  language?: () => VoiceLocale | undefined;
  offline?: boolean;
  /** Offers to read a message aloud, in the voice of its conversation. */
  readAloud?: {
    request: RequestReading;
    /** Why nothing can be read aloud now, like that a call is going on. */
    blocked?: () => string | undefined;
    /** Who can read a message of this leg in another language. */
    translators?: (sessionId: string | undefined) => readonly Translator[];
  };
  /** The menu of a message opened or closed. `overseer-back` on the window closes it. */
  onMenuOpen?: (open: boolean) => void;
  objectives?: ObjectiveLinksSource;
  apparition?: (
    input: import("@overseer/protocol").ApparitionRequest,
    signal?: AbortSignal,
    source?: import("@overseer/protocol").DeviceSceneRequest["source"],
  ) => Promise<unknown>;
  /** A mobile shell can cover the feed, lose its connection or start a voice call. */
  sceneActivity?: {
    read(): { connection?: object; covered: boolean; onCall: boolean };
    subscribe(notify: () => void): () => void;
    onConversationChange(notify: () => void): () => void;
    /** A short reference to one observed in-call layout on the current socket. */
    watchLayout?(
      watch: string,
      changed: () => void,
      seen: () => void,
    ): { renew(): Promise<boolean>; stop(): void };
    refused(error: unknown): boolean;
  };
  githubPreview?: (href: string) => Promise<GithubPreview | null>;
  resolveAssetUrl?: (id: string, sessionId?: string) => string;
  downloadAsset?: (asset: ChatAsset, sessionId?: string) => void;
  /** What this device can do with a picture or video. */
  mediaActions?: (media: OpenMedia) => MediaAction[];
  openLink?: (url: string) => void;
  composer?: HTMLElement;
  /** Opens the search. It is hidden while there is nothing to find. */
  searchButton?: HTMLElement;
  onPinnedChange?: (pinned: boolean) => void;
  /** The chat scrolled, so that another part of it is in view. */
  onMoved?: () => void;
  /** Submit an edited `editable-table` card back into the conversation, to the leg it came from. */
  onSubmitEditableTable?: (markdown: string, sessionId?: string) => void | Promise<void>;
  /**
   * An edited table that the chat cannot show or send any more, with a sentence for the owner. The
   * app puts it where they can go on with it.
   */
  onLostTable?: (markdown: string, because: string) => void;
  /** What is edited in tables now. The timeline keeps it. */
  tableEdits?: TableEdits;
  /** Sends a failed typed request again, with its files. */
  onSendAgain?: (request: SendableAgain) => void;
  /** Shows what was said without a way to change it or to send it again. */
  readOnly?: boolean;
  assistantName?: string;
  recording?: import("@overseer/protocol").RecordingApi;
  /** Asks for the missing brief of a call. The changed call arrives through `setCall`. */
  onRetryBrief?: (callId: string, sessionId?: string) => Promise<void>;
  /**
   * The reader comes close to the oldest row there is, or, with `all`, a search needs what is older.
   * Asked again as long as `setOlder` says that there is more.
   */
  onOlder?: (all: boolean) => void;
  /**
   * Whether this device writes to this leg now. Tables of any other can only be read, also of an
   * earlier one of the same device. The timeline knows it from `setLegs`.
   */
  writesTo?: (sessionId: string | undefined) => boolean;
  /** Says where a leg is if another device holds it, like "on your Mac". */
  elsewhere?: (sessionId: string | undefined) => string | undefined;
}

export type IdentifiedRow = ChatTimelineRow & {
  id: string;
  /** `createdAt` when the row first appeared. Later updates to a work row keep its place. */
  firstCreatedAt?: string;
  /** Orders a row without `createdAt` against calls. Never shown. */
  seenAt?: number;
};
export interface TimeDivider {
  kind: "time";
  id: string;
  at: number;
  newDay: boolean;
}
/** Something that came of a request, as rows of the chat. */
export type CallResult = SessionRequest["results"][number] & {
  rows: IdentifiedRow[];
  /** Its place is the card. The messages of any other are read in the chat, and only there. */
  isHere: boolean;
};
/** What the owner asked for on a call. */
export interface CallRequest extends Omit<SessionRequest, "results"> {
  results: CallResult[];
}
/** The row or card that a search led to, and the words it was for. A new choice is a new object. */
export interface Found {
  id: string;
  terms: readonly string[];
}
export interface CallCard {
  kind: "call";
  id: string;
  call: SessionCall;
  requests: CallRequest[];
}
/** The messages that have their place in a card and not in the chat. */
export const messagesIn = ({ requests }: Pick<CallCard, "requests">): IdentifiedRow[] =>
  requests.flatMap(({ results }) =>
    results.flatMap(({ isHere, eventIds, rows }) => (isHere && eventIds ? rows : [])),
  );
/** A call between the assistant and someone else, from the phone inbox. */
export interface OutsideCall {
  callSessionId?: string;
  callId: string;
  /** Who it was with. */
  title: string;
  /** When the first and the last words were said, which is what the inbox knows. */
  startedAt: string;
  endedAt: string;
  outcome: string;
  /** The message that tells the outcome of exactly this call as well. */
  toldIn?: string;
  turns: readonly IdentifiedRow[];
}
export interface OutsideCallCard {
  kind: "outside-call";
  id: string;
  call: OutsideCall;
  /** The chat shows a message with the outcome. */
  told: boolean;
}
export type FeedEntry = IdentifiedRow | TimeDivider | CallCard | OutsideCallCard;
type AgentGroup = { kind: "agents"; rows: (IdentifiedRow & { subagent: OperatorSubagent })[] };
export type FeedItem =
  | AgentGroup
  | TimeDivider
  | CallCard
  | OutsideCallCard
  | { kind: "row"; row: IdentifiedRow }
  | { kind: "work"; rows: IdentifiedRow[]; taskId?: string };

/**
 * What she said last, what came in after it, and each answer that nothing shows they have heard. What
 * came of a card is with them also from before that, because she can have answered without it.
 */
export function latestResults({ results }: CallRequest): CallResult[] {
  const answered = results.findLastIndex(({ by }) => by === "answer");
  return results.filter(
    ({ isTold, isRecord }, index) => index >= answered || isTold === false || isRecord,
  );
}

/**
 * What it asks them stands open, and so does what nothing shows that they have heard, unless they
 * called it off.
 */
export const standsOpen = (request: CallRequest) =>
  request.asks !== undefined ||
  (request.isTold === false &&
    request.state !== "stopped" &&
    latestResults(request).some(({ isHere }) => isHere));

/** Without case and accents, which nobody types into a search. */
export const foldText = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    // The same letter at the end of a word.
    .replace(/ς/gu, "σ");

export const cardId = ({ callId }: Pick<SessionCall, "callId">) => `call:${callId}`;

/** A failed typed request that can be sent again, by the row that says why it failed. */
export interface SendableAgain {
  taskId: string;
  text: string;
  checkFirst: boolean;
}

/**
 * The failures that still offer their request again: not one that was sent again, from this device
 * or another, or that is on its way from here (`sending`).
 */
export function sendableAgain(
  rows: readonly IdentifiedRow[],
  sending: ReadonlySet<string>,
): ReadonlyMap<string, SendableAgain> {
  const offered = new Map<string, SendableAgain>();
  if (!rows.some((row) => row.sendAgain)) return offered;
  const words = new Map<string, string>();
  const repeated = new Set(sending);
  for (const { typed, taskId, text, repeats } of rows) {
    if (typed && taskId) words.set(taskId, text);
    if (repeats) repeated.add(repeats);
  }
  for (const { id, taskId, sendAgain } of rows) {
    const text = taskId === undefined ? undefined : words.get(taskId);
    if (sendAgain && text !== undefined && !repeated.has(taskId!))
      offered.set(id, { taskId: taskId!, text, checkFirst: sendAgain === "check-first" });
  }
  return offered;
}

/** Whether the row shows what someone said or sent, and not only that work went on. */
export const isMessage = ({ role, subagent, assets }: ChatTimelineRow) =>
  !subagent && role !== "compaction" && (role !== "activity" || Boolean(assets?.length));

const DIVIDER_GAP_MS = 3 * 60 * 60 * 1000;

export function calendarDayIndex(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

/** The time that a row shows. */
export const rowTime = (row: IdentifiedRow): number | undefined => {
  const at = Date.parse(row.firstCreatedAt ?? row.createdAt ?? "");
  return Number.isFinite(at) ? at : undefined;
};

/** Which messages belong to the results of each call, and which of these its card has by now. */
function placeAnswers(rows: readonly IdentifiedRow[], calls: readonly SessionCall[]) {
  const resultOf = new Map(
    calls.flatMap(({ callId, requests = [] }) =>
      requests.flatMap(({ results }) =>
        results.flatMap((result) =>
          (result.eventIds ?? []).map((id) => [id, { callId, result }] as const),
        ),
      ),
    ),
  );
  const messages = new Map<string, IdentifiedRow>();
  const taken = new Map<string, string>();
  if (!resultOf.size) return { messages, taken };

  // An answer that came after they had gone on in the chat is news there, however old the call is.
  // It is all in one place, so one part that stays there keeps the others.
  const staying = new Set<SessionRequest["results"][number]>();
  const left = new Set<string>();
  const ended = calls.flatMap(({ callId, endedAt }) =>
    endedAt === null ? [] : [{ callId, at: Date.parse(endedAt) }],
  );
  for (const row of rows) {
    const of = resultOf.get(row.id);
    if (of && row.role === "assistant") {
      messages.set(row.id, row);
      if (of.result.isTold === undefined || left.has(of.callId)) staying.add(of.result);
    } else if (row.voiceLeg === undefined && isMessage(row)) {
      const at = rowTime(row) ?? row.seenAt;
      for (const call of ended) if (at !== undefined && at > call.at) left.add(call.callId);
    }
  }

  const tasks = new Map<string, { lines: string[]; messages: string[] }>();
  for (const row of rows) {
    const { callId, result } = resultOf.get(row.id) ?? {};
    if (callId !== undefined && messages.has(row.id) && !staying.has(result!))
      taken.set(row.id, callId);
    if (row.taskId === undefined) continue;
    const task = tasks.get(row.taskId) ?? { lines: [], messages: [] };
    tasks.set(row.taskId, task);
    const isRunning = row.subagent && !row.parentEnded && activeSubagent(row.subagent);
    (row.role === "activity" && !isRunning ? task.lines : task.messages).push(row.id);
    if (!row.endsTask) continue;
    tasks.delete(row.taskId);
    if (callId !== undefined && task.messages.every((id) => taken.get(id) === callId))
      for (const id of task.lines) taken.set(id, callId);
  }
  return { messages, taken };
}

/**
 * What was asked for on each call, and by row the call that has it instead of the chat. The work
 * lines of a completed task go where all of its messages went. They stay around any message that the
 * chat still shows, and a task that runs, failed or was cancelled always keeps them.
 */
function callRequests(rows: readonly IdentifiedRow[], calls: readonly SessionCall[]) {
  const { messages, taken } = placeAnswers(rows, calls);
  const requests = new Map(
    calls.map(({ callId, requests: asked = [] }) => [
      callId,
      asked.map(({ results, ...request }): CallRequest => {
        const shown = results.flatMap((result, index): CallResult[] => {
          const { eventIds, text, at } = result;
          if (!eventIds) {
            const id = `request:${request.id}:${index}`;
            return text
              ? [
                  {
                    ...result,
                    rows: [{ id, role: "assistant", text, createdAt: at }],
                    isHere: true,
                  },
                ]
              : [];
          }
          const found = eventIds.flatMap((id) => messages.get(id) ?? []);
          const last = found.at(-1);
          // An ending that is a message of its own repeats everything before it.
          return last
            ? [{ ...result, rows: last.endsTask ? [last] : found, isHere: taken.has(last.id) }]
            : [];
        });
        return { ...request, results: shown };
      }),
    ]),
  );
  return { requests, taken };
}

/**
 * Puts one card where each call began, in place of what was spoken on it and of what came of the
 * requests that were made there. Until the call was read, their answers are messages as well.
 * Everything else that happened during the call keeps its own place. Without
 * the call, all of it stays as it was. A call with someone else gets a card and replaces nothing. If
 * nothing was said on it, it only has the time of its report, so it goes right before that message.
 */
export function withCallCards(
  rows: readonly IdentifiedRow[],
  calls: readonly SessionCall[],
  outsideCalls: readonly OutsideCall[] = [],
): (IdentifiedRow | CallCard | OutsideCallCard)[] {
  const spoken = new Set(calls.flatMap((call) => call.legs));
  const { requests, taken } = callRequests(rows, calls);
  const shown = outsideCalls.length ? new Set(rows.map(({ id }) => id)) : undefined;
  const others = outsideCalls.map((call) => ({
    kind: "outside-call" as const,
    id: cardId(call),
    call,
    told: call.toldIn !== undefined && shown!.has(call.toldIn),
  }));
  const silent = others.filter(({ call, told }) => told && !call.turns.length);
  const waiting: (CallCard | OutsideCallCard)[] = [
    ...calls.map((call) => ({
      kind: "call" as const,
      id: cardId(call),
      call,
      requests: requests.get(call.callId)!,
    })),
    ...others.filter((card) => !silent.includes(card)),
  ].toSorted((a, b) => Date.parse(a.call.startedAt) - Date.parse(b.call.startedAt));
  const result: (IdentifiedRow | CallCard | OutsideCallCard)[] = [];
  const cardsThrough = (time: number) => {
    while (waiting.length && Date.parse(waiting[0]!.call.startedAt) <= time)
      result.push(waiting.shift()!);
  };
  for (const row of readable(rows)) {
    if ((row.voiceLeg !== undefined && spoken.has(row.voiceLeg)) || taken.has(row.id)) continue;
    const at = rowTime(row) ?? row.seenAt;
    if (at !== undefined) cardsThrough(at);
    result.push(...silent.filter(({ call }) => call.toldIn === row.id), row);
  }
  cardsThrough(Number.POSITIVE_INFINITY);
  return result;
}

/** The rows that there is something to read in. */
export function readable(rows: readonly IdentifiedRow[]): readonly IdentifiedRow[] {
  const goesOn = new Set<string | undefined>();
  return rows
    .toReversed()
    .filter(({ taskId, isMark, isWaiting }) => {
      const isPast = isWaiting && goesOn.has(taskId);
      goesOn.add(taskId);
      return !isMark && !isPast;
    })
    .toReversed();
}

/** When an entry took its place in the chat. */
const entryTime = (entry: IdentifiedRow | CallCard | OutsideCallCard) =>
  "role" in entry ? (rowTime(entry) ?? entry.seenAt) : Date.parse(entry.call.startedAt);

/** What is said on such a call now is in its card, wherever that is. */
const lastsBeyond = (entry: IdentifiedRow | CallCard | OutsideCallCard, time: number) =>
  "kind" in entry &&
  entry.kind === "call" &&
  (entry.call.endedAt === null || Date.parse(entry.call.endedAt) > time);

/**
 * Leaves out what is not later than `since`. A request that began long ago and moved just now is
 * known from the start, but what happened around its beginning is not loaded yet.
 */
export function entriesSince<T extends IdentifiedRow | CallCard | OutsideCallCard>(
  entries: readonly T[],
  since: number,
): readonly T[] {
  if (since === Number.NEGATIVE_INFINITY) return entries;
  const first = entries.findIndex((entry) => (entryTime(entry) ?? Infinity) > since);
  return entries.filter(
    (entry, index) => (first >= 0 && index >= first) || lastsBeyond(entry, since),
  );
}

/**
 * What was said on a call, with its answers and everything that reached the chat of its leg while it
 * lasted.
 */
export function callTranscript(
  rows: readonly IdentifiedRow[],
  call: SessionCall,
  sessionId?: string,
): readonly IdentifiedRow[] {
  const from = Date.parse(call.startedAt);
  const to = call.endedAt === null ? Number.POSITIVE_INFINITY : Date.parse(call.endedAt);
  const { taken } = placeAnswers(rows, [call]);
  return readable(rows).filter((row) => {
    if (taken.has(row.id)) return true;
    if (row.voiceLeg !== undefined) return call.legs.includes(row.voiceLeg);
    if (sessionId !== undefined && row.sessionId !== undefined && row.sessionId !== sessionId)
      return false;
    const at = rowTime(row) ?? row.seenAt;
    return at !== undefined && at >= from && at <= to;
  });
}

/** Places a heading over each local day, and a divider at each silence of three hours or more. */
export function withTimeDividers(
  entries: readonly (IdentifiedRow | CallCard | OutsideCallCard)[],
): FeedEntry[] {
  const result: FeedEntry[] = [];
  let previous: number | undefined;
  for (const entry of entries) {
    const at = "role" in entry ? rowTime(entry) : Date.parse(entry.call.startedAt);
    if (at !== undefined) {
      const later = previous === undefined || at > previous;
      const newDay =
        previous === undefined ||
        (later && calendarDayIndex(new Date(at)) !== calendarDayIndex(new Date(previous)));
      const silence = previous !== undefined && at - previous >= DIVIDER_GAP_MS;
      if (newDay || silence) result.push({ kind: "time", id: `time:${entry.id}`, at, newDay });
      if (later) previous = at;
      // The silence that counts is the one after they hung up.
      if (!("role" in entry) && entry.call.endedAt)
        previous = Math.max(previous ?? at, Date.parse(entry.call.endedAt));
    }
    result.push(entry);
  }
  return result;
}

export function groupRows(
  rows: readonly IdentifiedRow[],
): Exclude<FeedItem, TimeDivider | CallCard | OutsideCallCard>[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[];
export function groupRows(entries: readonly FeedEntry[]): FeedItem[] {
  const result: FeedItem[] = [];
  const agentsByTask = new Map<string, AgentGroup>();
  let dividers: TimeDivider[] = [];
  function push(item: FeedItem) {
    result.push(...dividers, item);
    dividers = [];
  }
  for (const entry of entries) {
    if (!("role" in entry)) {
      if (entry.kind === "time") dividers.push(entry);
      else push(entry);
      continue;
    }
    const row = entry;
    if (row.subagent) {
      const group = row.taskId && agentsByTask.get(row.taskId);
      const child = { ...row, subagent: row.subagent };
      if (group) group.rows.push(child);
      else {
        const widget: AgentGroup = { kind: "agents", rows: [child] };
        push(widget);
        if (row.taskId) agentsByTask.set(row.taskId, widget);
      }
      continue;
    }
    if (row.role !== "activity" || row.assets?.length) {
      push({ kind: "row", row });
      continue;
    }
    const previous = result.at(-1);
    if (!dividers.length && previous?.kind === "work" && previous.taskId === row.taskId)
      previous.rows.push(row);
    else push({ kind: "work", rows: [row], taskId: row.taskId });
  }
  return result;
}

export function assetId(source: string) {
  return source.startsWith("overseer-asset:") ? source.slice("overseer-asset:".length) : undefined;
}

/** Names an item for as long as it stands for the same thing. */
export const itemKey = (item: FeedItem): string =>
  "id" in item ? item.id : item.kind === "row" ? item.row.id : item.rows[0]!.id;

/** Whether this item shows the row or card. */
export function showsRow(item: FeedItem, id: string): boolean {
  if ("id" in item)
    return (
      item.id === id || (item.kind === "call" && messagesIn(item).some((row) => row.id === id))
    );
  return item.kind === "row" ? item.row.id === id : item.rows.some((row) => row.id === id);
}

/**
 * What shows this row: itself, or the card of the call that it was said on or told on. Nothing if it
 * is not in the chat, for example because it is not loaded that far back.
 */
export function shownIn(
  entries: readonly (IdentifiedRow | CallCard | OutsideCallCard)[],
  row: IdentifiedRow,
): string | undefined {
  for (const entry of entries) {
    if (entry.id === row.id) return row.id;
    if (!("role" in entry) && entry.kind === "call") {
      const { call } = entry;
      if (row.voiceLeg !== undefined && call.legs.includes(row.voiceLeg)) return entry.id;
      const told = messagesIn(entry);
      if (told.some(({ id }) => id === row.id)) return row.id;
      if (row.role === "activity" && told.some(({ taskId }) => taskId && taskId === row.taskId))
        return entry.id;
    }
  }
}
