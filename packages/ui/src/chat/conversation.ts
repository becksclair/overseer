import type {
  ConversationCall,
  ConversationControlMessage,
  ConversationDevice,
  ConversationLeg,
  ConversationPage,
  ConversationUpdates,
  EventEnvelope,
  SessionCall,
} from "@overseer/protocol";
import {
  CONVERSATION_PAGE_DEFAULT_LIMIT,
  CONVERSATION_PAGE_MAX_LIMIT,
  resolveVoiceLocale,
  voiceTurnLeg,
} from "@overseer/protocol";
import { cardTexts } from "../card-texts.ts";
import { createChatProjection } from "../chat-events.ts";
import { createHistory, deviceHistory, type HistoryCopy, type HistoryStore } from "./history.ts";
import type { WorkElsewhere } from "./model.ts";
import type { mountChatTimeline } from "./timeline.tsx";

type Timeline = Pick<
  ReturnType<typeof mountChatTimeline>,
  | "addHistory"
  | "append"
  | "clear"
  | "forget"
  | "hasCall"
  | "objectiveMessage"
  | "snapshot"
  | "restoreRows"
  | "readingSince"
  | "rowAt"
  | "setCall"
  | "setElsewhere"
  | "setLegs"
  | "setNotice"
  | "setOlder"
  | "show"
>;

/** Whether the chat can go on: it is out of reach, or the daemon is too old to have it. */
export type Reach = "fine" | "offline" | "outdated";

export interface ConversationOptions {
  timeline: Timeline;
  /** Rejects with a `code` like `HTTP_409` if the daemon answered with an error. */
  page(request: { limit: number; before?: string }): Promise<ConversationPage>;
  updates(after: string): Promise<ConversationUpdates>;
  /**
   * The newest page was read: at first, after each reload and for another leg that has history.
   * `leg` is the one to go on with. `events` are those of the leg that this device writes to, also
   * of its open work and what arrived during the reading. The connection does not send them again.
   */
  onNewest?: (leg: ConversationLeg, events: readonly EventEnvelope[]) => void;
  /**
   * An event of the leg that this device writes to came while it had no connection. The connection
   * goes on after it, so the app hears of it only here.
   */
  onMissed?: (event: EventEnvelope) => void;
  /** What the chat says about its connection, so that nothing beside it says something else. */
  onReach?: (reach: Reach) => void;
  /** The chat has everything up to this sequence. A page reports its cursor without a new event. */
  onReceived?: (sessionId: string, sequence: number, type?: EventEnvelope["type"]) => void;
}

const LOADING = "Loading your conversation…";
const OFFLINE = cardTexts(resolveVoiceLocale(globalThis.navigator?.language)).offline;
const OUTDATED =
  "Overseer needs an update on the computer it runs on before your conversation can appear here. It appears by itself after that, and what you write until then waits.";
const REACH = new Map<string | undefined, Reach>([
  [OFFLINE, "offline"],
  [OUTDATED, "outdated"],
]);

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
/** Something was deleted, so the position that was asked for is gone. */
const isGone = (error: unknown) => codeOf(error) === "HTTP_409";

/** A short break says nothing. */
const BREAK_MS = 4_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const retryAfter = (failures: number) => Math.min(1_000 * 2 ** (failures - 1), 30_000);

const placeOf = cardTexts().place;

type OpenTask = Omit<WorkElsewhere, "place"> & { sessionId: string; request?: string };

/** What the owner still waits for after this event of a task, or nothing once it is over. */
function openTask(event: EventEnvelope, before: OpenTask | undefined): OpenTask | undefined {
  const request = before?.request;
  const task = { taskId: event.taskId!, sessionId: event.sessionId, request };
  switch (event.type) {
    case "TaskAccepted": {
      const { queued, submission, title, wake } = event.payload;
      // An event began it, so the owner only waits for it if it asks them something.
      if (wake) return undefined;
      const text = submission?.text || title;
      return { ...task, state: queued ? "queued" : "working", request: text, text };
    }
    case "TaskProgress":
      if (!before || (before.state === "queued" && !event.payload.started)) return before;
      return { ...task, state: "working", text: request };
    case "TaskQuestion":
      return { ...task, state: "question", text: event.payload.prompt };
    case "TaskApprovalRequired":
      return { ...task, state: "approval", text: event.payload.prompt };
    case "TaskCompleted":
    case "TaskFailed":
    case "TaskCancelled":
      return undefined;
    default:
      return before;
  }
}

/** What the daemon says about the leg to go on with. */
type NamedLeg = {
  leg: ConversationLeg;
  /** So many questions were asked when the last answer came. Only a later one is surely newer. */
  until: number;
  /** Two questions that were open at the same time got different answers, so it has to say again. */
  isDisputed: boolean;
};

/** How much is known of what was asked for on a call. It only ever grows. */
const knownOf = ({ requests = [] }: SessionCall) =>
  requests.reduce(
    (count, { results, isTold }) => count + 1 + results.length + Number(isTold !== undefined),
    0,
  );
/** Whether a call has got further than in the other account of it, whenever they were given. */
const isFurther = (call: SessionCall, than: SessionCall) =>
  (call.endedAt !== null && than.endedAt === null) ||
  call.legs.length > than.legs.length ||
  knownOf(call) > knownOf(than) ||
  (call.brief.state === "ready" && than.brief.state !== "ready");

/** Rejects what waits for something that will not come any more. */
function createEnd() {
  let reject!: (error: Error) => void;
  const promise = new Promise<never>((_, fail) => (reject = fail));
  promise.catch(() => {});
  return { promise, reject };
}

const bySequence = (events: readonly EventEnvelope[]) =>
  Array.from(new Map(events.map((event) => [event.eventId, event])).values()).toSorted(
    (a, b) => a.sequence - b.sequence,
  );
/** Everything later than this is loaded once this page is. */
const completeSince = (page: ConversationPage) =>
  page.before === null ? Number.NEGATIVE_INFINITY : Date.parse(page.since);

/**
 * The owner's one conversation in this chat: the newest page, older ones as the reader gets there,
 * and everything that any device adds. The app brings what arrives on its own connection.
 */
export function createConversation(options: ConversationOptions) {
  const { timeline } = options;
  type Projection = ReturnType<typeof createChatProjection>;
  /** For what goes on. A page of the history has projections of its own. */
  let projections = new Map<string, Projection>();
  /** The last event of each leg that the chat has. */
  let known = new Map<string, number>();
  let tasks = new Map<string, OpenTask>();
  /** What waits for the owner on another device and says so itself, with its card. */
  let carded = { tasks: new Set<string>(), legs: new Set<string>() };
  /** Every request that the chat has something of. */
  const requests = new Set<string>();
  const devices = new Map<string, ConversationDevice>();
  /** The last account of each call, and which one of all accounts that was. */
  const heard = new Map<string, { call: ConversationCall; count: number }>();
  let accounts = 0;
  /** The provider connections of the calls that the chat has heard of. */
  const voices = new Set<string>();
  /** Some of each leg's events that are here, by which it is known how far back they go. */
  const loaded = new Map<string, { sequence: number; at: number }[]>();
  /** Counts the questions whose answers name a leg. */
  let questions = 0;
  /** The leg that the daemon named last. */
  let newest: NamedLeg | undefined;
  /** The leg this device writes to: the one it is connected to, or else the one it was given. */
  let own: string | undefined;
  /** All that it wrote to since the app was opened. */
  const mine = new Set<string>();
  /** The leg whose events the app got last. */
  let told: string | undefined;
  let connected = false;
  /**
   * The leg was named while the chat was still read, after so many questions. The page has to reach
   * as far as this.
   */
  let named: { leg: ConversationLeg; questions: number } | undefined;
  /** Nobody looks at the app. */
  let isAway = false;
  let through: string | undefined;
  let before: string | null = null;
  let since = Number.NEGATIVE_INFINITY;

  /** What arrived while the chat did not have everything before it, or while it is read anew. */
  let waiting: ConversationControlMessage[] = [];
  let isBehind = true;
  /** Changes when the chat is read anew, so that an answer to an earlier question is dropped. */
  let reading = 0;
  /** Changes when this device is signed out. */
  let lives = 0;
  let signedOut = createEnd();
  let loading: Promise<void> | undefined;
  let catchingUp: Promise<void> | undefined;
  let readingOlder: Promise<boolean> | undefined;
  let olderFailed = false;
  /** The daemon refused the last position it was asked for. */
  let isRefused = false;
  /** It refused two after another, and the second is never asked for again either. */
  let isStale = false;
  /** So often in a row it did not take the position after which updates were asked for. */
  let refusals = 0;
  let again: (() => void) | undefined;
  let notice: string | undefined;
  let isOutdated = false;
  /** Why there is no connection on purpose. */
  let resting: string | undefined;
  let breakTimer: ReturnType<typeof setTimeout> | undefined;

  let history: ReturnType<typeof createHistory> | undefined;
  let keepSince = Infinity;
  let cached: HistoryCopy | undefined;

  function saveRows(rows: readonly { id: string }[]) {
    if (!history || through === undefined) return;
    for (const entry of timeline.snapshot(rows)) history.row(entry);
  }

  async function restore(owner: string, store: HistoryStore = deviceHistory) {
    const current = createHistory(owner, store);
    history = current;
    const copy = current.read().catch(() => undefined);
    if (through !== undefined) {
      current.replace();
      current.page(timeline.snapshot());
      for (const device of devices.values()) current.device(device);
      for (const { call } of heard.values())
        if (timeline.hasCall(call.call.callId)) current.call(call);
      current.position({ since, before, through, own });
    }
    const saved = await copy;
    if (history !== current || !saved) return;
    keepSince = Math.min(keepSince, saved.since);
    if (through !== undefined) return fillHistory(saved);
    cached = saved;
    learnDevices(saved.devices);
    timeline.restoreRows(saved.entries);
    timeline.addHistory([], saved.calls, saved.since);
    timeline.setLegs(own ?? saved.own);
    if (notice === LOADING) say(undefined);
  }

  async function fillHistory(saved?: HistoryCopy) {
    if (since <= keepSince) return;
    const run = reading;
    if (saved && history) {
      const changes = await options.updates(saved.through).catch(() => undefined);
      // The timeline asks for the next page as soon as the newest is there.
      for (let pending = readingOlder; pending; pending = readingOlder) await pending;
      if (run !== reading || since <= keepSince) return;
      if (
        changes?.state === "current" &&
        !changes.hasMore &&
        changes.events.every(({ sessionId, sequence }) =>
          loaded.get(sessionId)?.some((item) => item.sequence === sequence),
        ) &&
        changes.calls.every(({ call }) => timeline.hasCall(call.callId)) &&
        !readingOlder
      ) {
        const earlier = saved.calls.filter(({ call }) => !timeline.hasCall(call.callId));
        before = saved.before;
        since = saved.since;
        learnDevices(saved.devices.filter((device) => !devices.has(device.sessionId)));
        const missing = timeline.restoreRows(saved.entries);
        timeline.addHistory(
          [],
          earlier.map((account) => newestOf(account)),
          since,
        );
        timeline.setOlder(before === null ? undefined : "more");
        history.page(missing);
        for (const account of earlier) history.call(account);
        for (const device of devices.values()) history.device(device);
        history.position({ since, before, through: through!, own });
        return;
      }
    }
    for (;;) {
      if (run !== reading || since <= keepSince || !(await older(true))) return;
    }
  }

  /** Every question to the daemon goes through here. */
  async function ask<T>(question: Promise<T>): Promise<T> {
    const life = lives;
    try {
      const answer = await question;
      if (life === lives) isOutdated = false;
      return answer;
    } catch (error) {
      // It is reachable and does not know the conversation at all.
      if (life === lives) isOutdated = codeOf(error) === "HTTP_404";
      throw error;
    }
  }
  const askPage = (request: { limit: number; before?: string }) => ask(options.page(request));
  /** Answers can come in any order, and nothing says in which the daemon gave them. */
  function learnLeg(leg: ConversationLeg, question: number) {
    const isOverlapping = newest !== undefined && question <= newest.until;
    const isOther = newest?.isDisputed || newest?.leg.sessionId !== leg.sessionId;
    newest = { leg, until: questions, isDisputed: isOverlapping && isOther };
  }
  /** A page from the end of the conversation, which also names the leg to go on with. */
  async function askNewest(limit: number) {
    const life = lives;
    const question = ++questions;
    const page = await askPage({ limit });
    if (life === lives) learnLeg(page.leg, question);
    return { page, question };
  }

  function project(from: Map<string, Projection>, event: EventEnvelope) {
    let projection = from.get(event.sessionId);
    if (!projection) from.set(event.sessionId, (projection = createChatProjection()));
    const { sessionId, sequence } = event;
    return projection
      .rows(event)
      .map((row) => Object.assign(row, { id: row.id!, sessionId, sequence }));
  }
  function follow(event: EventEnvelope) {
    if (event.taskId === undefined) return;
    requests.add(event.taskId);
    const next = openTask(event, tasks.get(event.taskId));
    if (next) tasks.set(event.taskId, next);
    else tasks.delete(event.taskId);
  }
  /** An earlier leg of this device is not elsewhere, as far as its name can tell. */
  function isHere(sessionId: string) {
    if (mine.has(sessionId)) return true;
    const device = devices.get(sessionId);
    const here = own === undefined ? undefined : devices.get(own);
    return Boolean(device?.name) && device?.name === here?.name && device?.kind === here?.kind;
  }
  function elsewhere(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined || own === undefined || isHere(sessionId)) return;
    return placeOf(devices.get(sessionId));
  }
  const hasCard = ({ taskId, state, sessionId }: OpenTask) =>
    (state === "question" || state === "approval") &&
    (carded.tasks.has(taskId) || carded.legs.has(sessionId));
  function showElsewhere() {
    timeline.setElsewhere(
      Array.from(tasks.values())
        .filter((task) => own !== undefined && task.sessionId !== own && !hasCard(task))
        .map(({ taskId, state, text, sessionId }) => ({
          taskId,
          state,
          text,
          // Another device can have the same name.
          place: mine.has(sessionId) ? "on this device" : placeOf(devices.get(sessionId)),
        })),
    );
  }
  function setOwn(sessionId: string | undefined) {
    own = sessionId;
    if (own !== undefined) mine.add(own);
    timeline.setLegs(own);
    showElsewhere();
  }
  /** The app has none of the open work of this leg yet. */
  const isNewToApp = (sessionId: string) => sessionId !== told && known.has(sessionId);
  /** Returns whether anything is new, so that rows that name a device can be shown again. */
  function learnDevices(found: readonly ConversationDevice[]) {
    let isNew = false;
    for (const device of found) {
      const last = devices.get(device.sessionId);
      if (
        last?.name === device.name &&
        last?.kind === device.kind &&
        last?.personaId === device.personaId
      )
        continue;
      devices.set(device.sessionId, device);
      if (through !== undefined) history?.device(device);
      isNew = true;
    }
    return isNew;
  }
  /** Shows a new event, unless the chat has it. Returns whether it is new. */
  function take(event: EventEnvelope): boolean {
    if (event.sequence <= (known.get(event.sessionId) ?? 0)) return false;
    known.set(event.sessionId, event.sequence);
    remember([event]);
    follow(event);
    const rows = project(projections, event);
    for (const row of rows) timeline.append(row);
    saveRows(rows);
    options.onReceived?.(event.sessionId, event.sequence, event.type);
    return true;
  }
  function remember(events: readonly EventEnvelope[]) {
    for (const { sessionId, sequence, createdAt } of events) {
      const of = loaded.get(sessionId) ?? [];
      of.push({ sequence, at: Date.parse(createdAt) });
      loaded.set(sessionId, of);
    }
  }
  /** Whether everything of this leg from this event on is here. A leg's events go by time. */
  const reachesBack = (sessionId: string, to: number) =>
    loaded.get(sessionId)?.some(({ sequence, at }) => sequence <= to && at > since) ?? false;

  /**
   * Keeps the newest account of a call and returns it. One that was asked for before the last one
   * came, after so many accounts, can be older than that.
   */
  function newestOf(call: ConversationCall, asked = Infinity): ConversationCall {
    const { callId, legs } = call.call;
    const last = heard.get(callId);
    if (last && last.count > asked && !isFurther(call.call, last.call.call)) return last.call;
    heard.set(callId, { call, count: ++accounts });
    for (const voice of legs) voices.add(voice);
    return call;
  }
  /** A call that was over before what is loaded comes with its own page. */
  function showCall({ sessionId, call }: ConversationCall) {
    const { callId, startedAt, endedAt } = call;
    if (timeline.hasCall(callId) || endedAt === null || Date.parse(endedAt ?? startedAt) > since) {
      timeline.setCall(call, sessionId);
      if (through !== undefined) history?.call({ sessionId, call });
    }
  }
  const takeCall = (call: ConversationCall, asked?: number) => showCall(newestOf(call, asked));
  /** Words of a call that began before all that is loaded. Its card has to come with them. */
  async function findCall({ eventId }: EventEnvelope) {
    const voice = voiceTurnLeg(eventId);
    if (voice === undefined || voices.has(voice) || loading) return;
    voices.add(voice);
    const run = reading;
    const asked = accounts;
    // It has just moved, so it is on the newest page.
    const page = await askPage({ limit: CONVERSATION_PAGE_DEFAULT_LIMIT }).catch(() => undefined);
    const found = page?.calls.find(({ call }) => call.legs.includes(voice));
    if (run !== reading) return;
    // The next words ask again, unless the daemon has no such call.
    if (!page) voices.delete(voice);
    if (!found) return;
    const { legs } = found.call;
    const said = page!.events.filter((event) => legs.includes(voiceTurnLeg(event.eventId) ?? ""));
    const into = new Map<string, Projection>();
    const rows = bySequence(said).flatMap((event) => project(into, event));
    const account = newestOf(found, asked);
    timeline.addHistory(rows, [account], since);
    saveRows(rows);
    history?.call(account);
  }
  function receive(message: ConversationControlMessage) {
    if (message.type === "conversation.event") {
      take(message.event);
      void findCall(message.event);
    } else if (message.type === "conversation.call")
      // An answer that came while it waited can have more.
      showCall(heard.get(message.call.callId)?.call ?? message);
  }

  /** Returns the events in the order in which the projections need them. The chat sorts by time. */
  function addPage(page: ConversationPage, asked: number, into = new Map<string, Projection>()) {
    before = page.before;
    since = completeSince(page);
    const events = bySequence([...page.open, ...page.events]);
    const rows = events.flatMap((event) => project(into, event));
    if (learnDevices(page.devices)) setOwn(own);
    remember(events);
    const calls = page.calls.map((call) => newestOf(call, asked));
    timeline.addHistory(rows, calls, since);
    if (history) {
      keepSince = Math.min(keepSince, since);
      history.page(timeline.snapshot(rows));
      for (const call of calls) history.call(call);
      for (const device of page.devices) history.device(device);
      history.position({ since, before, through: page.through, own: page.leg.sessionId });
    }
    timeline.setOlder(before === null ? undefined : "more");
    return events;
  }
  function forget() {
    projections = new Map();
    known = new Map();
    tasks = new Map();
    loaded.clear();
    voices.clear();
  }
  function addNewest(page: ConversationPage, asked: number) {
    history?.replace();
    timeline.forget();
    forget();
    through = page.through;
    const events = addPage(page, asked, projections);
    for (const event of events) {
      known.set(event.sessionId, event.sequence);
      follow(event);
    }
    const { sessionId, afterSequence } = page.leg;
    known.set(sessionId, Math.max(known.get(sessionId) ?? 0, afterSequence));
    const { leg } = newest!;
    setOwn(connected ? own : leg.sessionId);
    const arrived = waiting
      .flatMap((message) => (message.type === "conversation.event" ? message.event : []))
      .filter((event) => event.sessionId === own);
    arrived.forEach(take);
    told = own;
    options.onNewest?.(
      leg,
      bySequence([...events, ...arrived]).filter((event) => event.sessionId === own),
    );
    for (const received of known) options.onReceived?.(...received);
  }

  /** Waits longer after each failure, or until `retry` is called. */
  const pause = (failures: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, retryAfter(failures));
      function done() {
        clearTimeout(timer);
        if (again === done) again = undefined;
        resolve();
      }
      again = done;
    });
  function say(next: string | undefined) {
    clearTimeout(breakTimer);
    breakTimer = undefined;
    notice = next;
    timeline.setNotice(notice, notice === OFFLINE);
    options.onReach?.(REACH.get(notice) ?? "fine");
  }
  function outOfReach() {
    if (isAway) return say(through === undefined && !cached ? LOADING : undefined);
    say(isOutdated ? OUTDATED : OFFLINE);
  }
  function expectConnection() {
    clearTimeout(breakTimer);
    breakTimer = setTimeout(sayWhy, BREAK_MS);
  }
  /** Why nothing arrives. While the chat is read, that says what is happening. */
  function sayWhy() {
    if (resting === undefined) outOfReach();
    else if (!loading) say(resting);
  }
  /** A question was answered. Without a connection new messages still do not arrive. */
  function settled() {
    tryOlderAgain();
    if (connected) return say(undefined);
    if (resting !== undefined) return say(resting);
    if (notice === OFFLINE) return;
    say(undefined);
    expectConnection();
  }
  function tryOlderAgain() {
    if (!olderFailed) return;
    olderFailed = false;
    timeline.setOlder("more");
  }

  /**
   * Everything else comes with the updates that are asked for next. The connection sends each event
   * of its own leg only once.
   */
  function keepOwnWaiting() {
    waiting = waiting.filter(
      (message) => message.type === "conversation.event" && message.event.sessionId === own,
    );
  }

  /** Whether this page has all that the connection to the named leg does not send. */
  function reachesNamed({ leg, events, open }: ConversationPage, question: number) {
    // Asked after the leg was named, a page has everything up to then.
    if (!named || question > named.questions) return true;
    const { sessionId, afterSequence } = named.leg;
    if (afterSequence === 0) return true;
    if (leg.sessionId === sessionId && leg.afterSequence >= afterSequence) return true;
    return [...events, ...open].some(
      (event) => event.sessionId === sessionId && event.sequence >= afterSequence,
    );
  }

  /**
   * Reads the conversation anew, back to where the reader is, and at first waits as after so many
   * failures. Tries until it works. Until then the chat keeps what it has.
   */
  function load(failed = 0): Promise<void> {
    const run = ++reading;
    isBehind = true;
    readingOlder = undefined;
    isStale = false;
    named = undefined;
    loading = (async () => {
      if (through === undefined && keepSince === Infinity) say(LOADING);
      if (failed) await pause(failed);
      if (run !== reading) return;
      for (let failures = 1; ; failures++) {
        const asked = accounts;
        // All of it is older than what is read now, so it is on that page or was taken back.
        waiting = [];
        try {
          const { page: last, question } = await askNewest(CONVERSATION_PAGE_DEFAULT_LIMIT);
          const pages: ConversationPage[] = [];
          const reached = () => pages.at(-1) ?? last;
          for (;;) {
            if (run !== reading) return;
            const at = timeline.readingSince();
            const next = reached().before;
            if (at === undefined || next === null || completeSince(reached()) < at) break;
            pages.push(await askPage({ limit: CONVERSATION_PAGE_MAX_LIMIT, before: next }));
            isRefused = false;
          }
          if (!reachesNamed(last, question)) continue;
          addNewest(last, asked);
          for (const page of pages) addPage(page, asked);
          // What came while it was read is newer than the pages.
          for (const { call, count } of heard.values()) if (count > asked) showCall(call);
          break;
        } catch (error) {
          if (run !== reading) return;
          // Something was deleted between two pages. That is no outage.
          if (!isGone(error)) outOfReach();
          else if (failures === 1) continue;
          await pause(failures);
          if (run !== reading) return;
        }
      }
      loading = undefined;
      void fillHistory(cached);
      cached = undefined;
      settled();
      if (connected) void catchUp();
    })();
    return loading;
  }

  /** Reading anew does not help if the position it gives is refused again, so that gets rarer. */
  function refused() {
    history?.replace();
    void load(refusals++);
  }
  async function readUpdates(run: number) {
    for (;;) {
      const asked = accounts;
      const updates = await ask(options.updates(through!));
      if (run !== reading) return;
      if (updates.state === "reload") return refused();
      refusals = 0;
      if (learnDevices(updates.devices)) setOwn(own);
      // The connection sends its own leg itself, also what the shared history leaves out.
      for (const event of updates.events) {
        const isOwn = event.sessionId === own;
        if (isOwn && connected) continue;
        const isNew = take(event);
        if (isOwn && isNew && told === own) options.onMissed?.(event);
      }
      for (const call of updates.calls) takeCall(call, asked);
      for (const event of updates.events) void findCall(event);
      through = updates.through;
      if (!updates.hasMore) break;
    }
    showElsewhere();
    if (connected) {
      isBehind = false;
      const arrived = waiting;
      waiting = [];
      arrived.forEach(receive);
      showElsewhere();
    }
    settled();
  }
  /** Asks for what came while this device was away. While it is connected it tries until it works. */
  function catchUp(): Promise<void> {
    if (loading || through === undefined) return loading ?? load();
    const run = reading;
    const wasConnected = connected;
    const current = (async () => {
      // The answer to an earlier question can be from before the connection.
      await catchingUp?.catch(() => {});
      for (let failures = 1; ; failures++) {
        if (run !== reading) return;
        try {
          return await readUpdates(run);
        } catch (error) {
          if (run !== reading) return;
          if (isGone(error)) return refused();
          outOfReach();
          if (!wasConnected) throw error;
          if (!connected) return;
          await pause(failures);
        }
      }
    })();
    catchingUp = current;
    return current;
  }

  function older(all: boolean): Promise<boolean> {
    if (readingOlder) return readingOlder;
    if (before === null || loading) return Promise.resolve(false);
    if (isStale) {
      void load();
      return Promise.resolve(false);
    }
    const run = reading;
    const asked = accounts;
    timeline.setOlder("reading");
    const limit = all ? CONVERSATION_PAGE_MAX_LIMIT : CONVERSATION_PAGE_DEFAULT_LIMIT;
    const current = askPage({ limit, before }).then(
      (page) => {
        if (run !== reading) return false;
        readingOlder = undefined;
        olderFailed = isRefused = false;
        addPage(page, asked);
        return true;
      },
      (error: unknown) => {
        if (run !== reading) return false;
        readingOlder = undefined;
        if (isGone(error) && !isRefused) {
          isRefused = true;
          void load();
          return false;
        }
        isStale = isGone(error);
        olderFailed = true;
        timeline.setOlder("failed");
        return false;
      },
    );
    readingOlder = current;
    return current;
  }

  /** Where to connect to this leg, so that the chat misses nothing of it. */
  function positionIn(leg: ConversationLeg): ConversationLeg {
    const { sessionId, afterSequence } = leg;
    const applied = known.get(sessionId);
    if (!connected) setOwn(sessionId);
    if (!loading) {
      const isMissing =
        applied === undefined ? afterSequence > 0 : !connected && isNewToApp(sessionId);
      if (isMissing) void load();
      // Going on does not wait for what other legs have. A connection asks for it again.
      else void catchUp().catch(() => {});
    }
    if (loading) named = { leg, questions };
    // The page that is read now has all up to where the named leg was. Otherwise the leg can have
    // moved on after the chat was brought up to date, and that has to come over the connection.
    if (applied === undefined || (loading && applied < afterSequence)) return leg;
    return { ...leg, afterSequence: applied };
  }
  async function nextLeg(signal?: AbortSignal): Promise<ConversationLeg> {
    const life = lives;
    if (through === undefined && !loading) void load();
    let failures = 0;
    do {
      signal?.throwIfAborted();
      const current = loading;
      try {
        await askNewest(1);
        failures = 0;
      } catch (error) {
        if (life === lives && !current) {
          if (!connected) outOfReach();
          throw error;
        }
        // While the chat is read, that says what is wrong and tries until it works.
        await Promise.race([current, sleep(retryAfter(++failures))]);
      }
      if (life !== lives) throw new Error("This device was signed out");
    } while (failures || newest!.isDisputed);
    return positionIn(newest!.leg);
  }

  return {
    restore,
    /** Shows the conversation, once it can be read. Call it when the app opens. */
    open: () => load(),
    /** The chat needs what is older, for the reader or with `all` for a search. */
    older,
    /** Where a leg is if this device does not write to it. For `elsewhere` of the timeline. */
    elsewhere,
    /** Who talks with the owner in a leg, once the daemon has said so. */
    personaOf: (sessionId: string | undefined) => devices.get(sessionId ?? "")?.personaId,
    /**
     * The leg to go on with, and where to connect to it. Ask when the app comes back or something
     * changed that the daemon chooses the leg by. Stops asking once the signal says so.
     */
    next: (signal?: AbortSignal): Promise<ConversationLeg> =>
      // The answer to a question from before can take long, and nobody waits for it any more.
      Promise.race([nextLeg(signal), signedOut.promise]),
    /** The leg that the daemon named last, unless it has to be asked again. */
    named: () => (newest?.isDisputed ? undefined : newest?.leg.sessionId),
    /** The connection to this leg is ready. */
    connected(sessionId: string) {
      connected = true;
      resting = undefined;
      isBehind = true;
      setOwn(sessionId);
      keepOwnWaiting();
      again?.();
      return !loading && isNewToApp(sessionId) ? load() : catchUp();
    },
    /** The connection is gone, so messages of other legs are missed from now on. */
    lost() {
      if (!connected) return;
      connected = false;
      isBehind = true;
      if (loading) keepOwnWaiting();
      else waiting = [];
      if (breakTimer === undefined) expectConnection();
    },
    /** Nobody looks at the app now, so it does not say that the connection is gone. */
    away() {
      isAway = true;
      if (notice !== undefined) outOfReach();
    },
    /** The app is in front again. A connection that is quickly back is not worth a word. */
    back() {
      isAway = false;
      again?.();
      tryOlderAgain();
      if (connected) return;
      if (resting === undefined) expectConnection();
      else sayWhy();
    },
    /**
     * This device stays without a connection until its owner uses it again. The chat says why, in
     * place of being offline. `next` still brings what is new.
     */
    rest(because: string) {
      resting = because;
      if (!connected && !loading) settled();
    },
    /** Tries at once what failed, for example when the network is back. */
    retry() {
      again?.();
      tryOlderAgain();
    },
    /**
     * An event of the leg this device is connected to. Returns whether it is new. One that the chat
     * has already is part of the work that the app heard of with `onNewest` or `onMissed`.
     */
    event(event: EventEnvelope): boolean {
      // Reading anew forgets it, and the page may be older than it.
      if (loading) waiting.push({ type: "conversation.event", event });
      const isNew = take(event);
      void findCall(event);
      return isNew;
    },
    /** A call of the leg this device is connected to. */
    call(call: ConversationCall) {
      takeCall(call);
    },
    /** What the connection says about other legs. */
    message(message: ConversationControlMessage) {
      if (message.type === "conversation.reload") {
        history?.replace();
        isRefused = false;
        return void load();
      }
      if (message.device && learnDevices([message.device])) setOwn(own);
      if (message.type === "conversation.call") newestOf(message);
      if (isBehind) return void waiting.push(message);
      receive(message);
      showElsewhere();
    },
    /** The app shows cards for these tasks, and one that cannot be answered here for these legs. */
    cards(shown: { tasks: readonly string[]; withheldLegs: readonly string[] }) {
      carded = { tasks: new Set(shown.tasks), legs: new Set(shown.withheldLegs) };
      showElsewhere();
    },
    /** Whether the chat has something of this request, so that it arrived. */
    hasRequest: (taskId: string) => requests.has(taskId),
    /** What the task of this device's leg does now, in a few words. */
    caption: (taskId: string | undefined) =>
      own === undefined ? undefined : projections.get(own)?.caption(taskId),
    /**
     * Goes to where something was said, loading as much as that takes. It can be gone, or out of
     * reach for now.
     */
    async find(place: {
      sessionId: string;
      at: number;
      sequence?: number;
    }): Promise<"shown" | "gone" | "unreachable"> {
      for (;;) {
        await loading;
        const row = timeline.rowAt(place);
        const { sessionId, sequence, at } = place;
        // It can have been reported long after it was said.
        const isLoaded =
          before === null ||
          (sequence === undefined ? since < at : reachesBack(sessionId, sequence));
        if (row && (row.isExact || isLoaded) && timeline.show(row.id)) return "shown";
        if (before === null || (isLoaded && !row)) return "gone";
        if (!(await older(true)) && !loading) return "unreachable";
      }
    },
    /** Only jump if the owner is still looking at the same question once its page arrives. */
    async findObjective(
      id: string,
      eventId?: string,
    ): Promise<"gone" | "unreachable" | (() => boolean)> {
      const life = lives;
      for (;;) {
        await loading;
        if (life !== lives) return "gone";
        const row = timeline.objectiveMessage(id, eventId);
        if (row) return () => life === lives && timeline.show(row, { openTranscript: true });
        if (before === null) return "gone";
        if (!(await older(true)) && !loading) return "unreachable";
      }
    },
    /** Nothing of it may stay, because this device was signed out. */
    clear(message?: string) {
      reading++;
      lives++;
      signedOut.reject(new Error("This device was signed out"));
      signedOut = createEnd();
      loading = catchingUp = readingOlder = undefined;
      again?.();
      say(undefined);
      forget();
      devices.clear();
      requests.clear();
      heard.clear();
      mine.clear();
      refusals = 0;
      isOutdated = isRefused = isStale = false;
      newest = named = through = own = told = undefined;
      before = null;
      since = Number.NEGATIVE_INFINITY;
      resting = undefined;
      connected = olderFailed = false;
      isBehind = true;
      waiting = [];
      timeline.setLegs(undefined);
      timeline.clear(message);
      keepSince = Infinity;
      cached = undefined;
      const clearing = history?.clear() ?? (globalThis.indexedDB && deviceHistory.clear());
      history = undefined;
      return clearing?.catch((error) =>
        console.error("Could not clear conversation history", error),
      );
    },
  };
}
export type Conversation = ReturnType<typeof createConversation>;
