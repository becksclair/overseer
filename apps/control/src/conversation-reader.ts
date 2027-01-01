import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  apparitionMarker,
  areNamed,
  CONVERSATION_PAGE_DEFAULT_LIMIT,
  eventEnvelopeSchema,
  type ConversationCall,
  type ConversationDevice,
  type ConversationLeg,
  type ConversationPage,
  type ConversationUpdates,
  type EventEnvelope,
  type SessionCall,
} from "@overseer/protocol";
import { endsTask, LegEvents, type ChatEvent } from "./conversation-events.ts";
import {
  callKey,
  decodeBefore,
  decodeSnapshot,
  encodeBefore,
  encodeSnapshot,
  type Checked,
  type UnsettledCall,
  type Position,
  type Snapshot,
} from "./conversation-snapshot.ts";
import { readEvent } from "./objective-refs.ts";
import { CHAT_MESSAGE_EVENT_SQL } from "./ledger-projections.ts";
import { hasLegs, isKeptLeg, isLeg, isShownLeg } from "./main-conversation.ts";
import type { Work } from "./request-work.ts";
import { RequestStore } from "./requests.ts";
import { HEARD, hasSecretRequest } from "./secret-stretches.ts";
import { canBeRolledBack, readAtOnce } from "./settled-reads.ts";
import { indexAfter, SharedView, type LegView, type ViewedLeg } from "./shared-view.ts";
import { codingWorkSources, helperWorkSources } from "./source-labels.ts";

/** A device of the owner, by its enrollment. The desktop has none. */
export type Reader = { deviceId?: string | undefined };

type Leg = ViewedLeg & { deviceId: string | null };

/** What is never split between two pages: a request, a call with what was asked on it, or a message. */
type Unit = { position: Position; events: ChatEvent[]; callId: string | undefined };

type LegContent = {
  shown: readonly ChatEvent[];
  /** The events of a chat that this reader does not get. */
  hidden: readonly ChatEvent[];
};

/** What a client sent is no position. */
export class PositionError extends Error {}
/** What the position stands for has changed, so only reading anew shows the right chat. */
export class StalePositionError extends Error {}

/** How many events a device that was away gets at once. */
const UPDATE_BATCH = 500;

/** Times are compared as numbers and then by place, so that no two positions are equal. */
const comparePositions = (a: Position, b: Position) =>
  a.at - b.at ||
  compareText(a.sessionId, b.sessionId) ||
  a.sequence - b.sequence ||
  compareText(a.key, b.key);
const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * In time order across the legs. Within a leg the order of its events stays, also where the clock
 * was set back, because the chat builds each request from them one after the other.
 */
function inOrder(events: readonly ChatEvent[]): ChatEvent[] {
  const latest = new Map<number, number>();
  return events
    .toSorted((a, b) => a.leg - b.leg || a.sequence - b.sequence)
    .map((event) => {
      const at = Math.max(event.at, latest.get(event.leg) ?? 0);
      latest.set(event.leg, at);
      return { event, at };
    })
    .toSorted(
      (a, b) =>
        a.at - b.at ||
        compareText(a.event.sessionId, b.event.sessionId) ||
        a.event.sequence - b.event.sequence,
    )
    .map(({ event }) => event);
}

/** How many events of a leg are read at first. Most of them wait for their turn. */
const FIRST_READ = 16;

/** What came in a leg after an event, in the order of `inOrder`. It is read as far as it is taken. */
class News {
  readonly leg: Leg;
  #events: readonly ChatEvent[] = [];
  #index = 0;
  /** What the ledger has after `#events`, and the time of the first of it. */
  #unread: { events: LegEvents; at: number } | undefined;
  #size = FIRST_READ;
  #latest = 0;
  #taken: number;

  constructor(
    leg: Leg,
    after: number,
    from: Pick<LegContent, "shown"> | { events: LegEvents; at: number },
  ) {
    this.leg = leg;
    this.#taken = after;
    if ("shown" in from) {
      this.#events = from.shown;
      this.#index = indexAfter(from.shown, after);
    } else this.#unread = from;
  }

  /** The time by which the next one is sorted in, or undefined if none is left. */
  get at(): number | undefined {
    const next = this.#events[this.#index]?.at ?? this.#unread?.at;
    return next === undefined ? undefined : Math.max(this.#latest, next);
  }
  /** Up to where the leg is told once all that was taken is. */
  get through(): number {
    return this.at === undefined ? this.leg.last : this.#taken;
  }

  /** The next one. No more than `room` will be taken after it. */
  take(room: number): ChatEvent {
    this.#latest = this.at!;
    if (this.#index === this.#events.length) this.#read(room + 1);
    const event = this.#events[this.#index++]!;
    this.#taken = event.sequence;
    // Whether anything is left has to be known.
    if (this.#index === this.#events.length) this.#read(room + 1);
    return event;
  }

  #read(limit: number) {
    if (!this.#unread) return;
    const size = Math.min(this.#size, limit);
    this.#events = this.#unread.events.next(size);
    this.#index = 0;
    this.#size *= 2;
    if (this.#events.length < size) this.#unread = undefined;
  }
}

/** The leg whose next event comes first. */
function earliest(news: readonly News[]): News | undefined {
  let first: News | undefined;
  for (const other of news)
    if (
      other.at !== undefined &&
      (!first ||
        (other.at - first.at! || compareText(other.leg.sessionId, first.leg.sessionId)) < 0)
    )
      first = other;
  return first;
}

type Options = {
  database: Database;
  conversationId: () => string | undefined;
  /** The named calls of a session, as far as they can be read. */
  calls: (sessionId: string, callIds: readonly string[]) => SessionCall[];
  call: (sessionId: string, callId: string) => SessionCall | undefined;
  /** The calls that are up, whose brief is being written, or for which something still goes on. */
  unsettledCalls: () => readonly UnsettledCall[];
  /** The leg that a device goes on with. */
  chooseLeg: (reader: Reader) => Omit<ConversationLeg, "afterSequence">;
  onError?: ((error: unknown) => void) | undefined;
};

/** When a leg first and last had an event of the chat. Events never change their time. */
type Times = Map<string, { through: number; first: number; latest: number }>;

/** The calls of a session by their connections, each with the row of its first one. */
type Connected = { first: number; latest: number; calls: Map<string, number> };

/** Nobody's leg, so every one counts as held by another device. */
const NO_DEVICE: Reader = { deviceId: "" };

const isHeldBy = ({ deviceId }: Pick<Leg, "deviceId">, reader: Reader) =>
  deviceId === (reader.deviceId ?? null);

/** What is known of legs that were read before. It holds as long as the ledger agrees. */
type Known = { times: Times; shared: SharedView };

const KINDS = new Map<string | undefined, ConversationDevice["kind"]>(
  (["desktop", "phone", "watch", "ipad"] as const).map((kind) => [kind, kind]),
);

/** What a reader gets of a session. */
type Seen = LegView | "all" | "nothing";
const isShownIn = (seen: Seen, taskId: string): boolean => {
  if (typeof seen === "string") return seen === "all";
  const isOfTask = ({ task }: ChatEvent) => task === taskId;
  return seen.shown.some(isOfTask) && !seen.hidden.some(isOfTask);
};

/** One synchronous read of the conversation for one reader. */
class Read {
  readonly legs: readonly Leg[];
  readonly #reader: Reader;
  readonly #options: Options;
  readonly #database: Database;
  readonly #known: Known;
  readonly #views = new Map<Leg, LegView | undefined>();
  readonly #contents = new Map<Leg, LegContent>();
  readonly #seen = new Map<string, Seen>();
  #connected: Map<string, Connected> | undefined;

  /** Reads one leg if it is named, or all of them. */
  constructor(options: Options, known: Known, reader: Reader, sessionId?: string) {
    this.#options = options;
    this.#database = options.database;
    this.#known = known;
    this.#reader = reader;
    this.legs = this.#readLegs(isShownLeg("leg"), sessionId);
  }

  /** Those of the conversation, or the one that is named. */
  #readLegs(where: string, sessionId?: string): Leg[] {
    const conversationId = this.#options.conversationId();
    if (conversationId === undefined || !hasLegs(this.#database)) return [];
    // SQLite looks a leg up by its name only where the query always has one.
    const byName = sessionId === undefined ? "" : "AND leg.session_id = ?";
    return this.#database
      .query<Leg, string[]>(`
        SELECT leg.rowid AS row, leg.session_id AS sessionId,
          s.last_event_sequence AS last, leg.withheld,
          leg.cleared_through_sequence AS cleared, s.android_device_id AS deviceId,
          ${HEARD("s.session_id")}
        FROM conversation_legs leg JOIN sessions s ON s.session_id = leg.session_id
        WHERE leg.conversation_id = ? ${byName} AND ${where}
        ORDER BY leg.rowid
      `)
      .all(conversationId, ...(sessionId === undefined ? [] : [sessionId]));
  }

  /**
   * What the reader gets of a session in which something was done. That can be the leg of a goal,
   * which no chat shows, or the phone line, which is no leg.
   */
  #seenOf(sessionId: string): Seen {
    let seen = this.#seen.get(sessionId);
    if (!seen) {
      seen = this.#readSeen(sessionId);
      this.#seen.set(sessionId, seen);
    }
    return seen;
  }

  #readSeen(sessionId: string): Seen {
    const leg =
      this.legs.find((other) => other.sessionId === sessionId) ??
      this.#readLegs(isKeptLeg("leg"), sessionId)[0];
    if (leg) return this.view(leg) ?? "all";
    const session = this.#database
      .query<Pick<Leg, "deviceId">, [string]>(
        "SELECT android_device_id AS deviceId FROM sessions WHERE session_id = ?",
      )
      .get(sessionId);
    if (session && isHeldBy(session, this.#reader)) return "all";
    return isLeg(this.#database, sessionId) || hasSecretRequest(this.#database, sessionId, 0)
      ? "nothing"
      : "all";
  }

  /** What the reader gets of a leg, or undefined if that is all of it. */
  view(leg: Leg): LegView | undefined {
    if (!this.#views.has(leg))
      this.#views.set(leg, isHeldBy(leg, this.#reader) ? undefined : this.#known.shared.of(leg));
    return this.#views.get(leg);
  }

  content(leg: Leg): LegContent {
    const view = this.view(leg);
    if (view) return view;
    let content = this.#contents.get(leg);
    if (!content) {
      content = { shown: new LegEvents(this.#database, leg).next(), hidden: [] };
      this.#contents.set(leg, content);
    }
    return content;
  }

  /** What came since in each leg that went on. */
  news(since: Snapshot): News[] {
    const legs = this.legs.flatMap((leg) => {
      const after = since.last.get(leg.row) ?? 0;
      return leg.last > after ? [{ leg, after, view: this.view(leg) }] : [];
    });
    const unread = legs.flatMap(({ leg, after, view }) => (view ? [] : [[leg.sessionId, after]]));
    const firsts = new Map(
      this.#database
        .query(`
          SELECT json_extract(leg.value, '$[0]') AS session, (
            SELECT created_at FROM session_events
            WHERE session_id = json_extract(leg.value, '$[0]')
              AND sequence > json_extract(leg.value, '$[1]')
              AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
            ORDER BY sequence LIMIT 1
          ) AS at FROM json_each(?) leg
        `)
        .values(JSON.stringify(unread)) as [string, string | null][],
    );
    return legs.map(({ leg, after, view }) => {
      const first = firsts.get(leg.sessionId);
      if (view) return new News(leg, after, view);
      return new News(
        leg,
        after,
        first
          ? { events: new LegEvents(this.#database, leg, after), at: Date.parse(first) }
          : { shown: [] },
      );
    });
  }

  /** Those of these calls that can be read. */
  calls(leg: Leg, callIds: ReadonlySet<string>): SessionCall[] {
    return this.#options
      .calls(leg.sessionId, [...callIds])
      .flatMap((call) => (callIds.has(call.callId) ? this.shownCall(leg, call) : []));
  }

  /** The named calls of a leg, without reading the others. */
  callsNamed(leg: Leg, callIds: Iterable<string>): SessionCall[] {
    return Array.from(callIds, (callId) => this.#options.call(leg.sessionId, callId))
      .flatMap((call) => (call ? this.shownCall(leg, call) : []))
      .toSorted((a, b) => compareText(a.startedAt, b.startedAt));
  }

  /** Those of the requests that this reader may see, as seen from this session. */
  shownRequests<T extends { id: string }>(sessionId: string, requests: readonly T[]): T[] {
    const drawnOn = new RequestStore(this.#database).drawnOn(requests.map(({ id }) => id));
    return requests.filter(({ id }) => this.#showsRow(drawnOn.get(id)!, sessionId));
  }

  shownCall({ sessionId }: Pick<Leg, "sessionId">, call: SessionCall): SessionCall {
    const { requests = [], ...card } = call;
    const left = this.shownRequests(sessionId, requests);
    const seen = this.#seenOf(sessionId);
    return {
      ...card,
      // It was written from the whole call, so it goes with anything of it that is kept back.
      ...(typeof seen === "object" &&
        seen.firstHidden(call.callId) && { brief: { state: "none" } }),
      ...(left.length > 0 && { requests: left }),
    };
  }

  /**
   * Whether all that a row says is known to be free of a secret: what they asked for, what came of it,
   * what it left and where it was looked for. Any of that can come from another session than the call,
   * as when a draft was changed there. It is shown as a whole or not at all, because one that is
   * missing something would say that nothing came of it.
   */
  #showsRow(drawnOn: readonly Work[], from: string): boolean {
    return drawnOn.every((work) => {
      switch (work.kind) {
        case "task":
          return isShownIn(this.#seenOf(work.sessionId), work.id);
        case "helper":
        case "coding": {
          const of = this.#threadOf(work.kind, work.id);
          return (
            this.#seenOf(of?.sessionId ?? from) === "all" ||
            (!!of && this.#isFreeWork(work.kind, of))
          );
        }
        // The rest has a place of its own on each of the devices.
        default:
          return true;
      }
    });
  }

  /** Where a helper or a coding job works. Nothing is left of one that was withdrawn. */
  #threadOf(kind: "helper" | "coding", id: string) {
    return this.#database
      .query<{ sessionId: string; thread: string | null }, [string]>(
        kind === "helper"
          ? "SELECT voice_session_id AS sessionId, agent_id AS thread FROM brain_subagents WHERE agent_id = ?"
          : "SELECT session_id AS sessionId, thread_id AS thread FROM coding_worker_jobs WHERE job_id = ?",
      )
      .get(id);
  }

  /** The task that these began for says nothing of what they have read since. */
  #isFreeWork(
    kind: "helper" | "coding",
    { sessionId, thread }: { sessionId: string; thread: string | null },
  ): boolean {
    const sourcesOf = kind === "helper" ? helperWorkSources : codingWorkSources;
    return thread !== null && areNamed(sourcesOf(this.#database, sessionId, thread));
  }

  /** Whether all of a task is shown, or undefined if the owner's chat has no such leg. */
  showsTask(sessionId: string, taskId: string): boolean | undefined {
    const leg = this.legs.find((other) => other.sessionId === sessionId);
    return leg && isShownIn(this.view(leg) ?? "all", taskId);
  }

  snapshot(at: number): Snapshot {
    const { row } = this.#database
      .query<{ row: number }, []>("SELECT COALESCE(max(rowid), 0) AS row FROM voice_call_usage")
      .get()!;
    return {
      at,
      last: new Map(this.legs.map((leg) => [leg.row, leg.last])),
      calls: row,
      open: this.unsettled(),
    };
  }

  /** The calls of these legs that can still change by themselves. */
  unsettled(): UnsettledCall[] {
    const sessions = new Set(this.legs.map(({ sessionId }) => sessionId));
    return this.#options.unsettledCalls().filter(([sessionId]) => sessions.has(sessionId));
  }

  /**
   * A digest of all that a position says, and of what the reader was not shown until then. While it
   * stays the same, nothing that was shown is gone and nothing older has come up. For a later read
   * it has the cards of the calls that were over as well. A page reads those again itself.
   */
  check({ at, last, calls, open }: Snapshot, before?: Position): string {
    const hash = createHash("sha256");
    const add = (...values: unknown[]) => hash.update(JSON.stringify(values));
    add(at, calls, open, before ?? null);
    const sessions = new Set<string>();
    for (const leg of this.legs) {
      const through = last.get(leg.row);
      if (through === undefined) continue;
      sessions.add(leg.sessionId);
      const hidden = this.view(leg)?.hidden ?? [];
      const until = hidden.slice(0, indexAfter(hidden, through));
      add(
        leg.row,
        leg.sessionId,
        through,
        until.map(({ sequence }) => sequence),
      );
    }
    // A call that was over by then changes only if the owner asks for its brief, if it goes on, or if
    // a request of its does, or what one has left.
    const changing = new Set(open.map(([sessionId, callId]) => callKey(sessionId, callId)));
    type Row = [number, string, string, string, string | null, number | null, string | null];
    for (const [row, sessionId, connection, callId, ...card] of this.#database
      .query(`
        SELECT u.rowid, u.voice_session_id, u.provider_session_id,
          COALESCE(u.logical_call_id, u.provider_session_id), r.ended_at, r.brief IS NOT NULL,
          card.requests
        FROM voice_call_usage u LEFT JOIN call_records r ON r.voice_session_id = u.voice_session_id
          AND r.call_id = COALESCE(u.logical_call_id, u.provider_session_id)
        LEFT JOIN call_cards card ON card.voice_session_id = u.voice_session_id
          AND card.call_id = COALESCE(u.logical_call_id, u.provider_session_id)
        WHERE u.rowid <= ? ORDER BY u.rowid
      `)
      .values(calls) as Row[])
      if (sessions.has(sessionId)) {
        const isSettled = !before && !changing.has(callKey(sessionId, callId));
        add(row, sessionId, connection, callId, ...(isSettled ? card : []));
      }
    if (!before) {
      // The reader may have heard live of a leg that began since, and not that it is gone again.
      add(...this.#database.query("SELECT count(*) FROM deletion_operations").values()[0]!);
      // One from before connections were counted has a record only since its brief was written.
      for (const [sessionId, callId, ...card] of this.#database
        .query(`
          SELECT voice_session_id, call_id, r.ended_at, r.brief IS NOT NULL, card.requests
          FROM call_records r FULL JOIN call_cards card USING (voice_session_id, call_id)
          WHERE (r.call_id IS NULL OR r.ended_at IS NOT NULL) AND NOT EXISTS (
            SELECT 1 FROM voice_call_usage u
            WHERE u.voice_session_id = COALESCE(r.voice_session_id, card.voice_session_id)
              AND COALESCE(u.logical_call_id, u.provider_session_id)
                = COALESCE(r.call_id, card.call_id)
          ) ORDER BY voice_session_id, call_id
        `)
        .values() as [string, string, string | null, number, string | null][])
        if (sessions.has(sessionId) && !changing.has(callKey(sessionId, callId)))
          add(sessionId, callId, ...card);
    }
    return hash.digest("base64url").slice(0, 22);
  }

  /** The last event of a leg as the snapshot has it. */
  lastOf({ last }: Snapshot, sessionId: string): number {
    const leg = this.legs.find((other) => other.sessionId === sessionId);
    return (leg && last.get(leg.row)) ?? 0;
  }

  /** Whether all that was shown then is still shown, and no more of that time is. */
  stillHolds({ snapshot, check }: Checked, before?: Position): boolean {
    const known = this.legs.filter(({ row }) => snapshot.last.has(row));
    return (
      known.length === snapshot.last.size &&
      known.every(({ row, last }) => last >= snapshot.last.get(row)!) &&
      this.check(snapshot, before) === check
    );
  }

  /** The newest units below a position, newest first. Reads no more legs than it has to. */
  units(
    snapshot: Snapshot,
    limit: number,
    below: Position | undefined,
  ): { units: Unit[]; isLast: boolean } {
    const legs = this.legs
      // One that began later has nothing on the older pages.
      .filter(({ row }) => snapshot.last.has(row))
      .map((leg) => {
        const { first, latest } = this.timesOf(leg);
        const calls = this.connected().get(leg.sessionId) ?? { first, latest };
        return {
          leg,
          first: Math.min(first, calls.first),
          latest: Math.max(latest, calls.latest),
        };
      })
      // Nothing of a leg moved last before it began.
      .filter(({ first }) => !below || first <= below.at)
      .toSorted((a, b) => b.latest - a.latest);
    let units: Unit[] = [];
    for (const { leg, latest } of legs) {
      // One more than asked for says whether there is an older page.
      if (units.length > limit && units[limit]!.position.at > latest) break;
      const added = this.#unitsOf(leg, snapshot).filter(
        ({ position }) => !below || comparePositions(position, below) < 0,
      );
      if (!added.length) continue;
      units = [...units, ...added]
        .toSorted((a, b) => comparePositions(b.position, a.position))
        .slice(0, limit + 1);
    }
    return { units: units.slice(0, limit), isLast: units.length <= limit };
  }

  #unitsOf(leg: Leg, { last, calls }: Snapshot) {
    const through = last.get(leg.row)!;
    const units = new Map<string, Unit>();
    const place = (key: string, callId?: string): Unit => {
      let unit = units.get(key);
      if (!unit) {
        const position = { at: -Infinity, sessionId: leg.sessionId, sequence: 0, key };
        units.set(key, (unit = { position, events: [], callId }));
      }
      return unit;
    };
    const { shown, hidden } = this.content(leg);
    for (const event of shown) {
      if (event.sequence > through) break;
      const { callId, task, eventId } = event;
      const unit = place(
        callId ? `call:${callId}` : task ? `task:${task}` : `event:${eventId}`,
        callId,
      );
      unit.events.push(event);
      unit.position.at = Math.max(unit.position.at, event.at);
      unit.position.sequence = event.sequence;
    }
    // Nothing was said on these, or nothing that this reader gets.
    const connected = this.connected().get(leg.sessionId);
    const silent = new Set(
      hidden.flatMap(({ sequence, callId }) => (callId && sequence <= through ? callId : [])),
    );
    for (const [callId, row] of connected?.calls ?? []) if (row <= calls) silent.add(callId);
    for (const callId of silent) if (units.has(`call:${callId}`)) silent.delete(callId);
    if (silent.size)
      for (const { callId, startedAt } of this.calls(leg, silent))
        place(`call:${callId}`, callId).position.at = Date.parse(startedAt);
    return [...units.values()];
  }

  /** The calls that began or went on since the connection in this row. */
  connectedSince(row: number): UnsettledCall[] {
    return this.#database
      .query(`
        SELECT DISTINCT voice_session_id, COALESCE(logical_call_id, provider_session_id)
        FROM voice_call_usage WHERE rowid > ?
      `)
      .values(row) as [string, string][];
  }

  /** The calls of each session, and when the first and the last one began. */
  connected(): ReadonlyMap<string, Connected> {
    if (this.#connected) return this.#connected;
    const all = new Map<string, Connected>();
    for (const [sessionId, row, callId, connectedAt, startedAt] of this.#database
      .query(`
        SELECT u.voice_session_id, u.rowid, COALESCE(u.logical_call_id, u.provider_session_id),
          u.first_seen_at, r.started_at
        FROM voice_call_usage u LEFT JOIN call_records r ON r.voice_session_id = u.voice_session_id
          AND r.call_id = COALESCE(u.logical_call_id, u.provider_session_id)
        ORDER BY u.rowid
      `)
      .values() as [string, number, string, string, string | null][]) {
      let session = all.get(sessionId);
      if (!session)
        all.set(sessionId, (session = { first: Infinity, latest: -Infinity, calls: new Map() }));
      const times = [connectedAt, startedAt ?? connectedAt].map((time) => Date.parse(time));
      session.first = Math.min(session.first, ...times);
      session.latest = Math.max(session.latest, ...times);
      if (!session.calls.has(callId)) session.calls.set(callId, row);
    }
    return (this.#connected = all);
  }

  /**
   * The first and latest time in a leg. A clock that was set back can leave a later time before an
   * earlier one, so the last event alone does not tell.
   */
  timesOf({ sessionId, last }: Leg): { first: number; latest: number } {
    let known = this.#known.times.get(sessionId);
    if (known?.through === last) return known;
    if (!known || known.through > last) known = { through: 0, first: Infinity, latest: -Infinity };
    const added = this.#database
      .query<{ first: string | null; latest: string | null }, [string, number]>(`
        SELECT min(created_at) AS first, max(created_at) AS latest FROM session_events
        WHERE session_id = ? AND sequence > ? AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
      `)
      .get(sessionId, known.through)!;
    const times = {
      through: last,
      first: added.first ? Math.min(known.first, Date.parse(added.first)) : known.first,
      latest: added.latest ? Math.max(known.latest, Date.parse(added.latest)) : known.latest,
    };
    this.#known.times.set(sessionId, times);
    return times;
  }

  /** From here on the whole conversation is loaded. */
  beginning({ at }: Snapshot, calls: readonly ConversationCall[]): number {
    return Math.min(
      at,
      ...this.legs.map((leg) => this.timesOf(leg).first),
      ...calls.map(({ call }) => Date.parse(call.startedAt)),
    );
  }

  callsOf(units: readonly Unit[]): ConversationCall[] {
    const calls = new Map<string, ConversationCall>();
    for (const leg of this.legs) {
      const { sessionId } = leg;
      const named = units.flatMap(({ position, callId }) =>
        position.sessionId === sessionId && callId ? callId : [],
      );
      if (named.length)
        for (const call of this.calls(leg, new Set(named)))
          calls.set(callKey(sessionId, call.callId), { sessionId, call });
    }
    return units
      .flatMap(
        ({ position: { sessionId }, callId }) =>
          (callId && calls.get(callKey(sessionId, callId))) || [],
      )
      .toReversed();
  }

  /** What belongs to the requests that still run or wait, and is not on the page. */
  open(snapshot: Snapshot, onPage: ReadonlySet<string>): ChatEvent[] {
    const running = this.#database
      .query(`
        SELECT session_id, task_id FROM task_dispatches
        WHERE state IN ('queued', 'pending', 'dispatching', 'active', 'indeterminate')
      `)
      .values() as [string, string][];
    return inOrder(
      this.legs.flatMap((leg) => {
        const tasks = new Set(
          running.flatMap(([session, task]) => (session === leg.sessionId ? task : [])),
        );
        if (!tasks.size) return [];
        const events = this.content(leg).shown.filter(
          ({ task, sequence }) =>
            task && tasks.has(task) && sequence <= snapshot.last.get(leg.row)!,
        );
        const ended = new Set(events.flatMap(({ type, task }) => (endsTask(type) ? task : [])));
        return events.filter(
          ({ task, callId }) =>
            !ended.has(task) && !onPage.has(callId ? `call:${callId}` : `task:${task}`),
        );
      }),
    );
  }

  envelopes(events: readonly Pick<ChatEvent, "sessionId" | "sequence" | "eventId">[]) {
    const wanted = new Map<string, number[]>();
    for (const { sessionId, sequence } of events) {
      const known = wanted.get(sessionId);
      if (known) known.push(sequence);
      else wanted.set(sessionId, [sequence]);
    }
    const found = new Map<string, EventEnvelope>();
    const query = this.#database.query<{ envelope: string }, [string, string]>(`
      SELECT envelope_json AS envelope FROM session_events
      WHERE session_id = ? AND sequence IN (SELECT value FROM json_each(?))
    `);
    for (const [sessionId, sequences] of wanted)
      for (const { envelope } of query.all(sessionId, JSON.stringify(sequences))) {
        const parsed = eventEnvelopeSchema.safeParse(readEvent(this.#database, envelope));
        // One event of an older version must not take the whole chat with it.
        if (parsed.success) found.set(parsed.data.eventId, parsed.data);
        else this.#options.onError?.(parsed.error);
      }
    return events.flatMap(({ eventId }) => found.get(eventId) ?? []);
  }
}

/**
 * Reads the owner's one conversation across its legs, for any of their devices. It only reads: no
 * leg changes hands, and nothing is acknowledged.
 */
export class ConversationReader {
  readonly #options: Options;
  readonly #known: Known;
  readonly #stopListening: () => void;

  constructor(options: Options) {
    this.#options = options;
    this.#known = { times: new Map(), shared: new SharedView(options.database) };
    this.#stopListening = this.#known.shared.listen();
  }

  /** Nothing is read after this. The ledger can go on without the reader. */
  close(): void {
    this.#stopListening();
  }

  /** Goes over the whole history once, so that the first page after a start does not have to. */
  prepare(): void {
    this.#reading(NO_DEVICE, undefined, (read) => {
      for (const leg of read.legs) {
        read.timesOf(leg);
        this.#known.shared.begin(leg);
      }
    });
  }

  /** False while the move to one conversation could not be made. Every session then works alone. */
  get isAvailable(): boolean {
    return this.#options.conversationId() !== undefined;
  }

  /** Whether this is the desktop or a phone that is still enrolled. */
  isOwnersDevice({ deviceId }: Reader): boolean {
    return (
      deviceId === undefined ||
      this.#options.database
        .query("SELECT 1 FROM android_devices WHERE device_id = ? AND status = 'active'")
        .get(deviceId) !== null
    );
  }

  /** The newest page, or the one before a position. Everything in it is read at one moment. */
  page(
    reader: Reader,
    {
      before,
      limit = CONVERSATION_PAGE_DEFAULT_LIMIT,
    }: { before?: string | undefined; limit?: number | undefined } = {},
  ): ConversationPage {
    return this.#reading(reader, undefined, (read) => {
      const from = before === undefined ? undefined : decodeBefore(before);
      if (before !== undefined && !from) throw new PositionError("This position cannot be read");
      if (from && !read.stillHolds(from, from.position))
        throw new StalePositionError("The conversation has changed since; read it again");
      const snapshot = from?.snapshot ?? read.snapshot(Date.now());

      const { units, isLast } = read.units(snapshot, limit, from?.position);
      const onPage = new Set(units.map(({ position }) => position.key));
      const calls = read.callsOf(units);
      const open = from ? [] : read.open(snapshot, onPage);
      const events = read.envelopes(inOrder(units.flatMap((unit) => unit.events)));
      const openEvents = read.envelopes(open);
      const oldest = units.at(-1);
      const leg = this.#options.chooseLeg(reader);
      const page: ConversationPage = {
        leg: { ...leg, afterSequence: read.lastOf(snapshot, leg.sessionId) },
        events,
        calls,
        devices: this.devices([...events, ...openEvents, ...calls].map((of) => of.sessionId)),
        open: openEvents,
        since: new Date(
          isLast || !oldest ? read.beginning(snapshot, calls) : oldest.position.at,
        ).toISOString(),
        before:
          isLast || !oldest
            ? null
            : encodeBefore(snapshot, oldest.position, read.check(snapshot, oldest.position)),
        through: encodeSnapshot(snapshot, read.check(snapshot)),
      };
      this.#serve(read, reader);
      return page;
    });
  }

  /** What came after a read. Each part reads little more than it returns, however much is left. */
  updates(reader: Reader, through: string): ConversationUpdates {
    return this.#reading(reader, undefined, (read): ConversationUpdates => {
      const position = decodeSnapshot(through);
      if (!position || !read.stillHolds(position)) return { state: "reload" };

      const then = position.snapshot;
      const news = read.news(then);
      const batch: ChatEvent[] = [];
      while (batch.length < UPDATE_BATCH) {
        const next = earliest(news);
        if (!next) break;
        batch.push(next.take(UPDATE_BATCH - batch.length - 1));
      }
      const hasMore = news.some(({ at }) => at !== undefined);
      const told = new Map(news.map((of) => [of.leg.row, of]));
      const next: Snapshot = hasMore
        ? {
            ...then,
            last: new Map(read.legs.map(({ row, last }) => [row, told.get(row)?.through ?? last])),
          }
        : read.snapshot(Date.now());

      const kept = read.legs.map((leg) => {
        const { hidden } = (told.has(leg.row) && read.view(leg)) || { hidden: [] };
        const [from, to] = [then, next].map(({ last }) =>
          indexAfter(hidden, last.get(leg.row) ?? 0),
        );
        return { leg, hidden: hidden.slice(from, to) };
      });
      // The device may have heard of it while it was connected, and not that it was taken back.
      if (kept.some(({ hidden }) => hidden.some((event) => this.#known.shared.isTakenBack(event))))
        return { state: "reload" };

      const connected = read.connectedSince(then.calls);
      // Each part before the last one leaves these to the next.
      const unsettled = hasMore ? [] : [...then.open, ...next.open, ...connected];
      const events = read.envelopes(batch);
      const calls = kept.flatMap(({ leg, hidden }) => {
        const { sessionId, row } = leg;
        // What was said can put a call further down, and what is kept back takes its brief.
        const changed = new Set(
          [...batch, ...hidden].flatMap(({ leg: of, callId }) =>
            of === row && callId ? callId : [],
          ),
        );
        for (const [session, callId] of unsettled) if (session === sessionId) changed.add(callId);
        // The calls of a leg that is new here, but for those that the last part has anyway.
        if (!then.last.has(row)) {
          const later = new Set(
            connected.flatMap(([session, callId]) => (session === sessionId ? callId : [])),
          );
          for (const callId of read.connected().get(sessionId)?.calls.keys() ?? [])
            if (!later.has(callId)) changed.add(callId);
        }
        return read.callsNamed(leg, changed).map((call) => ({ sessionId, call }));
      });
      const updates: ConversationUpdates = {
        state: "current",
        events,
        calls,
        devices: this.devices([...events, ...calls].map((of) => of.sessionId)),
        hasMore,
        through: encodeSnapshot(next, read.check(next)),
      };
      this.#serve(read, reader);
      return updates;
    });
  }

  /** An event as the ledger has it now, unless it was rolled back or this version cannot read it. */
  event(sessionId: string, eventId: string): EventEnvelope | undefined {
    return (
      this.#reading(NO_DEVICE, sessionId, (read) => {
        const found = this.#options.database
          .query<{ sequence: number }, [string, string]>(
            "SELECT sequence FROM session_events WHERE event_id = ? AND session_id = ?",
          )
          .get(eventId, sessionId);
        return found && read.envelopes([{ sessionId, eventId, ...found }])[0];
      }) ?? undefined
    );
  }

  /**
   * Whether the devices that do not hold the leg get an event that they are told of now. The first
   * of a call that is kept back takes the brief of that call with it, so then the call is named.
   */
  tellOthers({ sessionId, eventId, sequence }: EventEnvelope): {
    isShown: boolean;
    lostBrief?: string | undefined;
  } {
    return this.#reading(NO_DEVICE, sessionId, (read) => {
      const [leg] = read.legs;
      if (!leg) return { isShown: false };
      const view = read.view(leg);
      this.#known.shared.serve(sessionId, sequence);
      if (!view || view.isShown(eventId)) return { isShown: true };
      const callId = view.hidden[indexAfter(view.hidden, sequence) - 1]?.callId;
      const isFirst = callId && view.firstHidden(callId)?.eventId === eventId;
      return { isShown: false, ...(isFirst && { lostBrief: callId }) };
    });
  }

  /** Whether something that other devices were served of a leg has changed since the last time. */
  hasChangedForOthers(sessionId: string): boolean {
    return this.#reading(NO_DEVICE, sessionId, (read) =>
      read.legs.some((leg) => this.#known.shared.takeChange(leg)),
    );
  }

  /** Whether a device holds the leg, or undefined if the owner's chat has no such leg. */
  isHolder(reader: Reader, sessionId: string): boolean | undefined {
    return this.#reading(reader, sessionId, ({ legs: [leg] }) => leg && isHeldBy(leg, reader));
  }

  /**
   * Whether this device may show everything about a task, or undefined if the owner's chat has no
   * such leg. Where a secret was opened, that is only what is known to be free of it.
   */
  showsTask(reader: Reader, sessionId: string, taskId: string): boolean | undefined {
    return this.#reading(reader, sessionId, (read) => read.showsTask(sessionId, taskId));
  }

  /**
   * How much of a leg the owner has read, given up to where this device has shown it. What the
   * device did not get is not read, so alerts to it go on.
   */
  readThrough(reader: Reader, sessionId: string, through: number): number | undefined {
    return this.#reading(reader, sessionId, (read) => {
      const [leg] = read.legs;
      if (!leg) return;
      const [kept] = read.view(leg)?.hidden ?? [];
      return Math.min(through, leg.last, (kept?.sequence ?? Infinity) - 1);
    });
  }

  /** A call as it is now and as this reader may see it, if their chat has it. */
  call(reader: Reader, sessionId: string, callId: string): SessionCall | undefined {
    return this.#reading(
      reader,
      sessionId,
      (read) => read.legs.flatMap((leg) => read.callsNamed(leg, [callId]))[0],
    );
  }

  /**
   * These calls of a session as this reader may see them, for the ways by which a card gets to an app
   * without being read from the chat.
   */
  shownCalls(reader: Reader, sessionId: string, calls: readonly SessionCall[]): SessionCall[] {
    return this.#reading(reader, sessionId, (read) =>
      calls.map((call) => read.shownCall({ sessionId }, call)),
    );
  }

  /** Whether this reader may see all that a request of this session says. */
  showsRequest(reader: Reader, sessionId: string, id: string): boolean {
    return this.#reading(
      reader,
      sessionId,
      (read) => read.shownRequests(sessionId, [{ id }]).length > 0,
    );
  }

  /** Only a marker in an assistant message this device can read opens an inline scene. */
  showsScene(reader: Reader, sessionId: string, eventId: string, id: string): boolean {
    return this.#reading(reader, sessionId, (read) => {
      const [leg] = read.legs;
      if (!leg || !this.isOwnersDevice(reader)) return false;
      const view = read.view(leg);
      if (view && !view.isShown(eventId)) return false;
      const row = this.#options.database
        .query<{ envelope: string }, [string, string]>(
          "SELECT envelope_json AS envelope FROM session_events WHERE session_id = ? AND event_id = ?",
        )
        .get(sessionId, eventId);
      if (!row) return false;
      const event = eventEnvelopeSchema.safeParse(JSON.parse(row.envelope)).data;
      if (!event) return false;
      let text: string | undefined;
      switch (event.type) {
        case "AssistantTurnFinal":
          if (event.payload.displayed) return false;
          text = event.payload.text;
          break;
        case "TaskDisplay":
          text = event.payload.text;
          break;
        case "TaskCompleted":
          text = event.payload.summary;
          break;
        case "TaskQuestion":
        case "TaskApprovalRequired":
          text = event.payload.prompt;
          break;
      }
      for (const match of (text ?? "").matchAll(apparitionMarker))
        if (match[1]!.toLowerCase() === id) return true;
      return false;
    });
  }

  /** Whether an event that the reader's chat shows names this file. */
  showsAsset(reader: Reader, sessionId: string, assetId: string): boolean {
    return this.#reading(reader, sessionId, (read) => {
      const [leg] = read.legs;
      if (!leg || !this.isOwnersDevice(reader)) return false;
      const view = read.view(leg);
      return this.#options.database
        .query<{ eventId: string }, [string, string]>(`
          SELECT e.event_id AS eventId FROM session_events e INDEXED BY session_events_type,
            json_each(e.envelope_json, CASE e.event_type
              WHEN 'TaskDisplay' THEN '$.payload.assets' ELSE '$.payload.submission.attachments' END) asset
          WHERE e.session_id = ? AND e.event_type IN ('TaskDisplay', 'TaskAccepted')
            AND json_extract(asset.value, '$.id') = ?
        `)
        .all(sessionId, assetId)
        .some(({ eventId }) => !view || view.isShown(eventId));
    });
  }

  /** Which device holds each of these legs, as far as it is known. */
  devices(sessionIds: Iterable<string>): ConversationDevice[] {
    return this.#options.database
      .query<
        {
          sessionId: string;
          name: string | null;
          personaId: string | null;
          isDesktop: number;
          kinds: string;
        },
        [string]
      >(`
        SELECT s.session_id AS sessionId, d.display_name AS name, p.persona_id AS personaId,
          s.android_device_id IS NULL AND s.owner = 'desktop' AS isDesktop,
          (SELECT json_group_array(DISTINCT e.device_kind) FROM call_episode_summaries e
            WHERE e.voice_session_id = s.session_id AND e.device_kind IS NOT NULL) AS kinds
        FROM sessions s LEFT JOIN android_devices d ON d.device_id = s.android_device_id
          LEFT JOIN session_persona_snapshots p ON p.session_id = s.session_id
        WHERE s.session_id IN (SELECT value FROM json_each(?)) ORDER BY s.session_id
      `)
      .all(JSON.stringify([...new Set(sessionIds)]))
      .flatMap(({ sessionId, name, personaId, isDesktop, kinds }) => {
        // Calls of one leg can come from a watch and from its phone. Then nothing says which it is.
        const [recorded, other] = JSON.parse(kinds) as string[];
        const kind = isDesktop ? "desktop" : other === undefined ? KINDS.get(recorded) : undefined;
        if (!kind && !name) return [];
        return [
          {
            sessionId,
            ...(kind && { kind }),
            ...(name && { name }),
            ...(personaId && { personaId }),
          },
        ];
      });
  }

  /** What the owner's other devices have of the legs now, so a change of that has to be told. */
  #serve(read: Read, reader: Reader): void {
    for (const leg of read.legs)
      if (!isHeldBy(leg, reader)) {
        read.view(leg);
        this.#known.shared.serve(leg.sessionId, leg.last);
      }
  }

  /**
   * Reads all legs or a named one, at one moment. What somebody else's transaction has written may
   * be rolled back, so nothing that is read inside of one is kept for later.
   */
  #reading<T>(reader: Reader, sessionId: string | undefined, work: (read: Read) => T): T {
    const { database } = this.#options;
    const known = canBeRolledBack(database)
      ? { times: new Map(), shared: new SharedView(database) }
      : this.#known;
    return readAtOnce(database, () => {
      const read = new Read(this.#options, known, reader, sessionId);
      if (sessionId === undefined) {
        const sessions = new Set(read.legs.map((leg) => leg.sessionId));
        known.shared.keepOnly(sessions);
        for (const id of known.times.keys()) if (!sessions.has(id)) known.times.delete(id);
      }
      return work(read);
    });
  }
}
