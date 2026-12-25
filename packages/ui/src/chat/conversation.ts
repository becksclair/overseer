import type {
  ConversationCall,
  ConversationControlMessage,
  ConversationDevice,
  ConversationLeg,
  ConversationPage,
  ConversationUpdates,
  EventEnvelope,
} from "@overseer/protocol";
import { CONVERSATION_PAGE_DEFAULT_LIMIT, CONVERSATION_PAGE_MAX_LIMIT } from "@overseer/protocol";
import { createChatProjection } from "../chat-events.ts";
import type { WorkElsewhere } from "./model.ts";
import type { mountChatTimeline } from "./timeline.tsx";

type Timeline = Pick<
  ReturnType<typeof mountChatTimeline>,
  | "addHistory"
  | "append"
  | "clear"
  | "forget"
  | "hasCall"
  | "readingSince"
  | "rowAt"
  | "setCall"
  | "setElsewhere"
  | "setLegs"
  | "setNotice"
  | "setOlder"
  | "show"
>;

export interface ConversationOptions {
  timeline: Timeline;
  page(request: { limit: number; before?: string }): Promise<ConversationPage>;
  updates(after: string): Promise<ConversationUpdates>;
  /**
   * The newest page was read: at first, after each reload and for another leg that has history.
   * `leg` is the one to go on with. `events` are those of the leg that this device writes to, also
   * of its open work and what arrived during the reading. The connection does not send them again.
   */
  onNewest?: (leg: ConversationLeg, events: readonly EventEnvelope[]) => void;
  /** The chat has everything of this leg up to this event. */
  onReceived?: (sessionId: string, sequence: number) => void;
}

const LOADING = "Loading your conversation…";
const OUT_OF_REACH =
  "Overseer is out of reach right now. Your conversation is safe and appears as soon as the connection is back.";
const OFFLINE = "Offline. New messages appear as soon as the connection is back.";

/** A short break says nothing. */
const BREAK_MS = 4_000;
const retryAfter = (failures: number) => Math.min(1_000 * 2 ** (failures - 1), 30_000);

const KINDS: Record<NonNullable<ConversationDevice["kind"]>, string> = {
  desktop: "on your computer",
  phone: "on your phone",
  ipad: "on your iPad",
  watch: "on your watch",
};
const placeOf = (device: Omit<ConversationDevice, "sessionId"> | undefined) =>
  device?.name ? `on ${device.name}` : device?.kind ? KINDS[device.kind] : "on another device";

type OpenTask = Omit<WorkElsewhere, "place"> & { sessionId: string; request?: string };

/** What the owner still waits for after this event of a task, or nothing once it is over. */
function openTask(event: EventEnvelope, before: OpenTask | undefined): OpenTask | undefined {
  const request = before?.request;
  const task = { taskId: event.taskId!, sessionId: event.sessionId, request };
  switch (event.type) {
    case "TaskAccepted": {
      const { queued, submission, title } = event.payload;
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
  /** Every request that the chat has something of. */
  const requests = new Set<string>();
  const devices = new Map<string, ConversationDevice>();
  let leg: ConversationLeg | undefined;
  /** The leg this device writes to: the one it is connected to, or else the one it was given. */
  let own: string | undefined;
  /** The leg whose events the app got last. */
  let told: string | undefined;
  let connected = false;
  /** The leg was named while the chat was still read, so the page has to reach as far as this. */
  let named: ConversationLeg | undefined;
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
  let loading: Promise<void> | undefined;
  let catchingUp: Promise<void> | undefined;
  let readingOlder: Promise<boolean> | undefined;
  let olderFailed = false;
  let again: (() => void) | undefined;
  let notice: string | undefined;
  /** Why there is no connection on purpose. */
  let resting: string | undefined;
  let breakTimer: ReturnType<typeof setTimeout> | undefined;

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
  /** An earlier leg of this device is not elsewhere. */
  function isHere(sessionId: string) {
    if (sessionId === own) return true;
    const device = devices.get(sessionId);
    const mine = own === undefined ? undefined : devices.get(own);
    return Boolean(device?.name) && device?.name === mine?.name && device?.kind === mine?.kind;
  }
  function elsewhere(sessionId: string | undefined): string | undefined {
    if (sessionId === undefined || own === undefined || isHere(sessionId)) return;
    return placeOf(devices.get(sessionId));
  }
  function showElsewhere() {
    timeline.setElsewhere(
      Array.from(tasks.values())
        .filter(({ sessionId }) => own !== undefined && sessionId !== own)
        .map(({ taskId, state, text, sessionId }) => ({
          taskId,
          state,
          text,
          place: elsewhere(sessionId) ?? "on this device",
        })),
    );
  }
  function setOwn(sessionId: string | undefined) {
    own = sessionId;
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
      if (last?.name === device.name && last?.kind === device.kind) continue;
      devices.set(device.sessionId, device);
      isNew = true;
    }
    return isNew;
  }
  /** Shows a new event, unless the chat has it. */
  function take(event: EventEnvelope) {
    if (event.sequence <= (known.get(event.sessionId) ?? 0)) return;
    known.set(event.sessionId, event.sequence);
    follow(event);
    for (const row of project(projections, event)) timeline.append(row);
    options.onReceived?.(event.sessionId, event.sequence);
  }
  /** A call that belongs to a page that is not loaded comes with it. */
  function takeCall({ sessionId, call }: ConversationCall) {
    if (timeline.hasCall(call.callId) || Date.parse(call.startedAt) > since)
      timeline.setCall(call, sessionId);
  }
  function receive(message: ConversationControlMessage) {
    if (message.type === "conversation.event") take(message.event);
    else if (message.type === "conversation.call") takeCall(message);
  }

  /** Returns the events in the order in which the projections need them. The chat sorts by time. */
  function addPage(page: ConversationPage, into = new Map<string, Projection>()) {
    before = page.before;
    since = completeSince(page);
    const events = bySequence([...page.open, ...page.events]);
    const rows = events.flatMap((event) => project(into, event));
    if (learnDevices(page.devices)) setOwn(own);
    timeline.addHistory(rows, page.calls, since);
    timeline.setOlder(before === null ? undefined : "more");
    return events;
  }
  function forget() {
    projections = new Map();
    known = new Map();
    tasks = new Map();
  }
  function addNewest(page: ConversationPage) {
    timeline.forget();
    forget();
    leg = page.leg;
    through = page.through;
    const events = addPage(page, projections);
    for (const event of events) {
      known.set(event.sessionId, event.sequence);
      follow(event);
    }
    const { sessionId, afterSequence } = leg;
    known.set(sessionId, Math.max(known.get(sessionId) ?? 0, afterSequence));
    setOwn(connected ? own : sessionId);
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
        again = undefined;
        resolve();
      }
      again = done;
    });
  function say(next: string | undefined) {
    clearTimeout(breakTimer);
    breakTimer = undefined;
    notice = next;
    timeline.setNotice(notice);
  }
  function outOfReach() {
    if (isAway) return say(through === undefined ? LOADING : undefined);
    say(through === undefined ? OUT_OF_REACH : OFFLINE);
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
   * Everything else that arrived so far is on the page that is read next, or it was deleted. The
   * connection sends each event of its own leg only once.
   */
  function keepOwnWaiting() {
    waiting = waiting.filter(
      (message) => message.type === "conversation.event" && message.event.sessionId === own,
    );
  }

  /** Whether this page has all that the connection to the named leg does not send. */
  function reachesNamed({ leg: found, events, open }: ConversationPage) {
    if (!named) return true;
    const { sessionId, afterSequence } = named;
    if (found.sessionId === sessionId && found.afterSequence >= afterSequence) return true;
    return [...events, ...open].some(
      (event) => event.sessionId === sessionId && event.sequence >= afterSequence,
    );
  }
  async function readNewest() {
    const limit = CONVERSATION_PAGE_DEFAULT_LIMIT;
    const page = await options.page({ limit });
    // Asked after the leg was named, a page has everything up to then.
    return reachesNamed(page) ? page : options.page({ limit });
  }

  /** Reads the conversation anew, back to where the reader is. Tries until it works. */
  function load(): Promise<void> {
    const run = ++reading;
    isBehind = true;
    readingOlder = undefined;
    named = undefined;
    keepOwnWaiting();
    loading = (async () => {
      if (through === undefined) say(LOADING);
      for (let failures = 1; ; failures++) {
        try {
          const newest = await readNewest();
          const pages: ConversationPage[] = [];
          const reached = () => pages.at(-1) ?? newest;
          for (;;) {
            if (run !== reading) return;
            const at = timeline.readingSince();
            const next = reached().before;
            if (at === undefined || next === null || completeSince(reached()) < at) break;
            pages.push(await options.page({ limit: CONVERSATION_PAGE_MAX_LIMIT, before: next }));
          }
          addNewest(newest);
          for (const page of pages) addPage(page);
          break;
        } catch {
          if (run !== reading) return;
          outOfReach();
          await pause(failures);
          if (run !== reading) return;
        }
      }
      loading = undefined;
      settled();
      if (connected) void catchUp();
    })();
    return loading;
  }

  async function readUpdates(run: number) {
    for (;;) {
      const updates = await options.updates(through!);
      if (run !== reading) return;
      if (updates.state === "reload") return void load();
      if (learnDevices(updates.devices)) setOwn(own);
      // The connection sends its own leg itself, also what the shared history leaves out.
      for (const event of updates.events) if (!connected || event.sessionId !== own) take(event);
      for (const call of updates.calls) takeCall(call);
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
    const run = reading;
    timeline.setOlder("reading");
    const current = options
      .page({ limit: all ? CONVERSATION_PAGE_MAX_LIMIT : CONVERSATION_PAGE_DEFAULT_LIMIT, before })
      .then(
        (page) => {
          if (run !== reading) return false;
          readingOlder = undefined;
          olderFailed = false;
          addPage(page);
          return true;
        },
        () => {
          if (run !== reading) return false;
          readingOlder = undefined;
          olderFailed = true;
          timeline.setOlder("failed");
          return false;
        },
      );
    readingOlder = current;
    return current;
  }

  return {
    /** Shows the conversation, once it can be read. Call it when the app opens. */
    open: load,
    /** The chat needs what is older, for the reader or with `all` for a search. */
    older,
    /** Where a leg is if this device does not write to it. For `elsewhere` of the timeline. */
    elsewhere,
    /**
     * The leg to go on with, and where to connect to it. Ask when the app comes back or something
     * changed that the daemon chooses the leg by.
     */
    async next(): Promise<ConversationLeg> {
      const life = lives;
      if (!leg || loading) {
        // Going on does not wait for the whole page.
        if (!loading) void load();
        const found = await options.page({ limit: 1 }).then(
          (page) => page.leg,
          () => undefined,
        );
        if (life === lives && found && loading) {
          leg = named = found;
          if (!connected) setOwn(found.sessionId);
        }
      } else {
        const [newest] = await Promise.all([options.page({ limit: 1 }), catchUp()]);
        if (life === lives && !loading) {
          leg = newest.leg;
          // Events of a leg that is new here can be later than the updates that were just read.
          if (!known.has(leg.sessionId)) await catchUp();
          if (!connected) {
            setOwn(leg.sessionId);
            if (isNewToApp(leg.sessionId)) await load();
          }
        }
      }
      for (;;) {
        if (life !== lives) throw new Error("This device was signed out");
        if (leg && (!loading || leg === named)) break;
        await (loading ?? load());
      }
      const { sessionId, afterSequence } = leg;
      return { ...leg, afterSequence: Math.max(known.get(sessionId) ?? 0, afterSequence) };
    },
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
    /** An event of the leg this device is connected to. */
    event(event: EventEnvelope) {
      // Reading anew forgets it, and the page may be older than it.
      if (loading) waiting.push({ type: "conversation.event", event });
      take(event);
    },
    /** A call of the leg this device is connected to. */
    call(call: ConversationCall) {
      if (loading) waiting.push({ type: "conversation.call", ...call });
      takeCall(call);
    },
    /** What the connection says about other legs. */
    message(message: ConversationControlMessage) {
      if (message.type === "conversation.reload") return void load();
      if (message.device && learnDevices([message.device])) setOwn(own);
      if (isBehind) return void waiting.push(message);
      receive(message);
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
        const isLoaded = before === null || since < place.at;
        if (row && (row.isExact || isLoaded) && timeline.show(row.id)) return "shown";
        if (before === null || (isLoaded && !row)) return "gone";
        if (!(await older(true)) && !loading) return "unreachable";
      }
    },
    /** Nothing of it may stay, because this device was signed out. */
    clear(message?: string) {
      reading++;
      lives++;
      loading = catchingUp = readingOlder = undefined;
      again?.();
      say(undefined);
      forget();
      devices.clear();
      requests.clear();
      leg = named = through = own = told = undefined;
      before = null;
      since = Number.NEGATIVE_INFINITY;
      resting = undefined;
      connected = olderFailed = false;
      isBehind = true;
      waiting = [];
      timeline.setLegs(undefined);
      timeline.clear(message);
    },
  };
}
export type Conversation = ReturnType<typeof createConversation>;
