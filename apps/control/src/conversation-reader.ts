import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  CONVERSATION_PAGE_DEFAULT_LIMIT,
  eventEnvelopeSchema,
  voiceTurnLeg,
  type ConversationCall,
  type ConversationDevice,
  type ConversationLeg,
  type ConversationPage,
  type ConversationUpdates,
  type EventEnvelope,
  type SessionCall,
} from "@overseer/protocol";
import {
  callKey,
  decodeBefore,
  decodeSnapshot,
  encodeBefore,
  encodeSnapshot,
  type UnsettledCall,
  type Position,
  type Snapshot,
} from "./conversation-snapshot.ts";
import { CHAT_MESSAGE_EVENT_SQL } from "./ledger-projections.ts";
import { hasLegs, isFreeOfSecrets, isShownLeg } from "./main-conversation.ts";

/** A device of the owner, by its enrollment. The desktop has none. */
export type Reader = { deviceId?: string | undefined };

type Leg = {
  row: number;
  sessionId: string;
  /** Its last event. */
  last: number;
  withheld: number;
  deviceId: string | null;
};

/** What decides where an event goes, without its text. */
type EventRow = {
  sequence: number;
  eventId: string;
  type: string;
  at: number;
  taskId: string | null;
  source: string;
  queued: number | null;
  started: number | null;
};

/** An event with the request it belongs to, and the call that carried it. */
type Shown = EventRow & { leg: Leg; task: string | undefined; callId: string | undefined };

/** What is never split between two pages: a request, a call with what was asked on it, or a message. */
type Unit = { position: Position; events: Shown[]; callId: string | undefined };

type LegContent = {
  shown: Shown[];
  /** The events of a chat that this reader does not get. */
  hidden: number[];
};

export class PositionError extends Error {}

/** How many events a device that was away gets at once. */
const UPDATE_BATCH = 500;

const ENDS_TASK = new Set(["TaskCompleted", "TaskFailed", "TaskCancelled"]);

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
function inOrder<E extends { leg: Leg; sequence: number; at: number }>(events: readonly E[]): E[] {
  const latest = new Map<Leg, number>();
  return events
    .toSorted((a, b) => a.leg.row - b.leg.row || a.sequence - b.sequence)
    .map((event) => {
      const at = Math.max(event.at, latest.get(event.leg) ?? 0);
      latest.set(event.leg, at);
      return { event, at };
    })
    .toSorted(
      (a, b) =>
        a.at - b.at ||
        compareText(a.event.leg.sessionId, b.event.leg.sessionId) ||
        a.event.sequence - b.event.sequence,
    )
    .map(({ event }) => event);
}

type Options = {
  database: Database;
  conversationId: () => string | undefined;
  calls: (sessionId: string) => SessionCall[];
  /** The calls that are up, or whose brief is being written. */
  unsettledCalls: () => readonly UnsettledCall[];
  /** The leg that a device goes on with. */
  chooseLeg: (reader: Reader) => Omit<ConversationLeg, "afterSequence">;
  onError?: ((error: unknown) => void) | undefined;
};

/** When a leg first and last had an event of the chat. Events never change their time. */
type Times = Map<string, { through: number; first: number; latest: number }>;

/** Nobody's leg, so every one counts as held by another device. */
const NO_DEVICE: Reader = { deviceId: "" };

const isHeldBy = ({ deviceId }: Leg, reader: Reader) => deviceId === (reader.deviceId ?? null);

/** Whether a secret was opened in a leg that another device holds. */
const isKeptBack = (leg: Leg, reader: Reader) => leg.withheld === 1 && !isHeldBy(leg, reader);

const isAfter = ({ leg, sequence }: Shown, { last }: Snapshot) =>
  sequence > (last.get(leg.row) ?? 0);

const KINDS = new Map<string | undefined, ConversationDevice["kind"]>(
  (["desktop", "phone", "watch", "ipad"] as const).map((kind) => [kind, kind]),
);

/** One synchronous read of the conversation for one reader. */
class Read {
  readonly legs: readonly Leg[];
  readonly #reader: Reader;
  readonly #options: Options;
  readonly #database: Database;
  readonly #times: Times;
  readonly #contents = new Map<Leg, LegContent>();
  readonly #calls = new Map<Leg, SessionCall[]>();
  #callTimes: Map<string, { first: number; latest: number }> | undefined;

  /** Reads one leg if it is named, or all of them. */
  constructor(options: Options, times: Times, reader: Reader, sessionId?: string) {
    this.#options = options;
    this.#database = options.database;
    this.#times = times;
    this.#reader = reader;
    const conversationId = options.conversationId();
    this.legs =
      conversationId === undefined || !hasLegs(this.#database)
        ? []
        : this.#database
            .query<Leg, [string, string | null]>(`
              SELECT leg.rowid AS row, leg.session_id AS sessionId,
                s.last_event_sequence AS last, leg.withheld, s.android_device_id AS deviceId
              FROM conversation_legs leg JOIN sessions s ON s.session_id = leg.session_id
              WHERE leg.conversation_id = ?1 AND (?2 IS NULL OR leg.session_id = ?2)
                AND ${isShownLeg("leg")}
              ORDER BY leg.rowid
            `)
            .all(conversationId, sessionId ?? null);
  }

  content(leg: Leg): LegContent {
    let content = this.#contents.get(leg);
    if (!content) this.#contents.set(leg, (content = this.#content(leg)));
    return content;
  }

  calls(leg: Leg): SessionCall[] {
    let calls = this.#calls.get(leg);
    if (!calls) {
      calls = this.#options.calls(leg.sessionId).map((call) => this.shownCall(leg, call));
      this.#calls.set(leg, calls);
    }
    return calls;
  }

  /** A brief was written from the whole call, so it goes with anything that is kept back. */
  shownCall(leg: Leg, call: SessionCall): SessionCall {
    if (!isKeptBack(leg, this.#reader)) return call;
    const { shown, hidden } = this.content(leg);
    if (!hidden.length) return call;
    const { answers, ...card } = call;
    const ids = new Set(shown.map(({ eventId }) => eventId));
    const left = answers?.filter(({ eventIds }) => eventIds.every((id) => ids.has(id)));
    return { ...card, brief: { state: "none" }, ...(left?.length && { answers: left }) };
  }

  #content(leg: Leg): LegContent {
    const { sessionId } = leg;
    const rows = this.#database
      .query<Omit<EventRow, "at"> & { createdAt: string }, [string]>(`
        SELECT sequence, event_id AS eventId, event_type AS type, created_at AS createdAt,
          json_extract(envelope_json, '$.taskId') AS taskId,
          json_extract(envelope_json, '$.source') AS source,
          json_extract(envelope_json, '$.payload.queued') AS queued,
          json_extract(envelope_json, '$.payload.started') AS started
        FROM session_events
        WHERE session_id = ? AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
        ORDER BY sequence
      `)
      .all(sessionId);
    const callOf = new Map(
      this.#database
        .query<[string, string], [string]>(`
          SELECT provider_session_id, COALESCE(logical_call_id, provider_session_id)
          FROM voice_call_usage WHERE voice_session_id = ?
        `)
        .values(sessionId) as [string, string][],
    );
    const askedOn = new Map(
      this.#database
        .query("SELECT task_id, provider_session_id FROM delegations WHERE session_id = ?")
        .values(sessionId) as [string, string][],
    );

    const free = new Map<string, boolean>();
    const isKept = isKeptBack(leg, this.#reader);
    const shown: Shown[] = [];
    const hidden: number[] = [];
    let active: string | undefined;
    for (const { createdAt, ...row } of rows) {
      const own = row.taskId ?? undefined;
      if (
        (row.type === "TaskAccepted" && !row.queued) ||
        (row.type === "TaskProgress" && row.started)
      )
        active = own;
      // The chat counts a reply that names no request to the one that runs.
      const task =
        own ??
        (row.type === "AssistantTurnFinal" && row.source === "operator" ? active : undefined);
      if (own === active && ENDS_TASK.has(row.type)) active = undefined;

      if (isKept) {
        // Most of a request has no label of its own, and its label is the same for all of it.
        const id = row.type === "AssistantTurnFinal" || !task ? row.eventId : task;
        let isFree = free.get(id);
        if (isFree === undefined) {
          isFree = isFreeOfSecrets(this.#database, sessionId, {
            eventId: row.eventId,
            taskId: task,
          });
          free.set(id, isFree);
        }
        if (!isFree) {
          hidden.push(row.sequence);
          continue;
        }
      }
      const spokenOn = voiceTurnLeg(row.eventId) ?? (task && askedOn.get(task));
      shown.push({
        ...row,
        at: Date.parse(createdAt),
        leg,
        task,
        callId: spokenOn && (callOf.get(spokenOn) ?? spokenOn),
      });
    }
    return { shown, hidden };
  }

  snapshot(at: number): Snapshot {
    const sessions = new Set(this.legs.map(({ sessionId }) => sessionId));
    const base = {
      at,
      last: new Map(this.legs.map(({ row, last }) => [row, last])),
      open: this.#options.unsettledCalls().filter(([sessionId]) => sessions.has(sessionId)),
    };
    return { ...base, settled: this.#settled(base) };
  }

  #settled({ at, last, open }: Omit<Snapshot, "settled">): string {
    const hash = createHash("sha256");
    const sessions = new Set<string>();
    for (const leg of this.legs) {
      const through = last.get(leg.row);
      if (through === undefined) continue;
      sessions.add(leg.sessionId);
      const hidden = isKeptBack(leg, this.#reader)
        ? this.content(leg).hidden.filter((sequence) => sequence <= through)
        : [];
      hash.update(JSON.stringify([leg.row, leg.sessionId, hidden]));
    }
    // A call that was over by then changes only if the owner asks for its brief, or if it goes on.
    const changing = new Set(open.map(([sessionId, callId]) => callKey(sessionId, callId)));
    for (const call of this.#database
      .query<[string, string, string | null, number], [string]>(`
        SELECT voice_session_id, call_id, ended_at, brief IS NOT NULL FROM call_records
        WHERE started_at < ? ORDER BY voice_session_id, call_id
      `)
      .values(new Date(at).toISOString()) as [string, string, string | null, number][])
      if (sessions.has(call[0]) && !changing.has(callKey(call[0], call[1])))
        hash.update(JSON.stringify(call));
    return hash.digest("base64url").slice(0, 16);
  }

  /** The last event of a leg as the snapshot has it. */
  lastOf({ last }: Snapshot, sessionId: string): number {
    const leg = this.legs.find((other) => other.sessionId === sessionId);
    return (leg && last.get(leg.row)) ?? 0;
  }

  /** Whether all that was shown then is still shown, and no more of that time is. */
  stillHolds({ settled, ...then }: Snapshot): boolean {
    const known = this.legs.filter(({ row }) => then.last.has(row));
    return (
      known.length === then.last.size &&
      known.every(({ row, last }) => last >= then.last.get(row)!) &&
      this.#settled(then) === settled
    );
  }

  /** The newest units below a position, newest first. Reads no more legs than it has to. */
  units(
    snapshot: Snapshot,
    limit: number,
    below: Position | undefined,
  ): { units: Unit[]; isLast: boolean } {
    const legs = this.legs
      // Where a later leg took the row of a deleted one, all of it lies above the position.
      .filter(({ row }) => snapshot.last.has(row))
      .map((leg) => {
        const { first, latest } = this.timesOf(leg);
        const calls = this.callTimes().get(leg.sessionId) ?? { first, latest };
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

  #unitsOf(leg: Leg, { at, last }: Snapshot) {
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
    for (const event of this.content(leg).shown) {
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
    // Nothing was said on these.
    if (this.callTimes().has(leg.sessionId))
      for (const { callId, startedAt } of this.calls(leg)) {
        const started = Date.parse(startedAt);
        if (!units.has(`call:${callId}`) && started <= at)
          place(`call:${callId}`, callId).position.at = started;
      }
    return [...units.values()];
  }

  /** When the first and the last call of each session began. */
  callTimes(): ReadonlyMap<string, { first: number; latest: number }> {
    this.#callTimes ??= new Map(
      (
        this.#database
          .query(`
            SELECT session_id, min(at), max(at) FROM (
              SELECT voice_session_id AS session_id, first_seen_at AS at FROM voice_call_usage
              UNION ALL SELECT voice_session_id, started_at FROM call_records
            ) GROUP BY session_id
          `)
          .values() as [string, string, string][]
      ).map(([sessionId, first, latest]) => [
        sessionId,
        { first: Date.parse(first), latest: Date.parse(latest) },
      ]),
    );
    return this.#callTimes;
  }

  /**
   * The first and latest time in a leg. A clock that was set back can leave a later time before an
   * earlier one, so the last event alone does not tell.
   */
  timesOf({ sessionId, last }: Leg): { first: number; latest: number } {
    let known = this.#times.get(sessionId);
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
    this.#times.set(sessionId, times);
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
    const legs = new Map(this.legs.map((leg) => [leg.sessionId, leg]));
    return units
      .flatMap(({ position: { sessionId }, callId }) => {
        const call =
          callId && this.calls(legs.get(sessionId)!).find((other) => other.callId === callId);
        return call ? [{ sessionId, call }] : [];
      })
      .toReversed();
  }

  /** What belongs to the requests that still run or wait, and is not on the page. */
  open(snapshot: Snapshot, onPage: ReadonlySet<string>): Shown[] {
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
        const ended = new Set(
          events.flatMap(({ type, task }) => (ENDS_TASK.has(type) ? task : [])),
        );
        return events.filter(
          ({ task, callId }) =>
            !ended.has(task) && !onPage.has(callId ? `call:${callId}` : `task:${task}`),
        );
      }),
    );
  }

  /** The position after a first part of what is new, which is a first part of each leg. */
  partOf(then: Snapshot, batch: readonly Shown[], added: readonly Shown[]): Snapshot {
    const waiting = new Set(added.slice(batch.length).map(({ leg }) => leg));
    const last = new Map(
      this.legs.map((leg) => [
        leg.row,
        waiting.has(leg) ? (then.last.get(leg.row) ?? 0) : leg.last,
      ]),
    );
    for (const { leg, sequence } of batch) if (waiting.has(leg)) last.set(leg.row, sequence);
    // The calls of the whole stretch are told again with each part, so none is missed.
    const part = { at: then.at, last, open: then.open };
    return { ...part, settled: this.#settled(part) };
  }

  envelopes(events: readonly Shown[]): EventEnvelope[] {
    const wanted = new Map<string, number[]>();
    for (const { leg, sequence } of events) {
      const known = wanted.get(leg.sessionId);
      if (known) known.push(sequence);
      else wanted.set(leg.sessionId, [sequence]);
    }
    const found = new Map<string, EventEnvelope>();
    const query = this.#database.query<{ envelope: string }, [string, string]>(`
      SELECT envelope_json AS envelope FROM session_events
      WHERE session_id = ? AND sequence IN (SELECT value FROM json_each(?))
    `);
    for (const [sessionId, sequences] of wanted)
      for (const { envelope } of query.all(sessionId, JSON.stringify(sequences))) {
        const parsed = eventEnvelopeSchema.safeParse(JSON.parse(envelope));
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
  readonly #times: Times = new Map();
  /** What was kept back in each leg with a secret, up to the last event that was sent. */
  readonly #keptBack = new Map<string, string>();

  constructor(options: Options) {
    this.#options = options;
  }

  /** Goes over the whole history once, so that the first page after a start does not have to. */
  prepare(): void {
    const read = this.#read(NO_DEVICE);
    for (const leg of read.legs) read.timesOf(leg);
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
    return this.#options.database.transaction(() => {
      const from = before === undefined ? undefined : decodeBefore(before);
      if (before !== undefined && !from) throw new PositionError("This position cannot be read");
      const read = this.#read(reader);
      const snapshot = from?.snapshot ?? read.snapshot(Date.now());

      const { units, isLast } = read.units(snapshot, limit, from?.position);
      const onPage = new Set(units.map(({ position }) => position.key));
      const calls = read.callsOf(units);
      const open = from ? [] : read.open(snapshot, onPage);
      const events = read.envelopes(inOrder(units.flatMap((unit) => unit.events)));
      const openEvents = read.envelopes(open);
      const oldest = units.at(-1);
      const leg = this.#options.chooseLeg(reader);
      return {
        leg: { ...leg, afterSequence: read.lastOf(snapshot, leg.sessionId) },
        events,
        calls,
        devices: this.devices([...events, ...openEvents, ...calls].map((of) => of.sessionId)),
        open: openEvents,
        since: new Date(
          isLast || !oldest ? read.beginning(snapshot, calls) : oldest.position.at,
        ).toISOString(),
        before: isLast || !oldest ? null : encodeBefore(snapshot, oldest.position),
        through: encodeSnapshot(snapshot),
      };
    })();
  }

  /** What came after a read. */
  updates(reader: Reader, through: string): ConversationUpdates {
    return this.#options.database.transaction((): ConversationUpdates => {
      const then = decodeSnapshot(through);
      const read = this.#read(reader);
      if (!then || !read.stillHolds(then)) return { state: "reload" };

      const now = read.snapshot(Date.now());
      const added = inOrder(
        read.legs
          .filter((leg) => leg.last > (then.last.get(leg.row) ?? 0))
          .flatMap((leg) => read.content(leg).shown.filter((e) => isAfter(e, then))),
      );
      const batch = added.slice(0, UPDATE_BATCH);
      const hasMore = batch.length < added.length;
      const next = hasMore ? read.partOf(then, batch, added) : now;

      const events = read.envelopes(batch);
      const unsettled = [...then.open, ...now.open];
      const changed = new Set([
        ...unsettled.map(([sessionId, callId]) => callKey(sessionId, callId)),
        ...batch.flatMap(({ leg, callId }) => (callId ? callKey(leg.sessionId, callId) : [])),
      ]);
      const calls = read.legs
        .filter(
          ({ sessionId }) =>
            (read.callTimes().get(sessionId)?.latest ?? 0) >= then.at ||
            unsettled.some(([open]) => open === sessionId) ||
            batch.some(({ leg, callId }) => callId && leg.sessionId === sessionId),
        )
        .flatMap((leg) =>
          read
            .calls(leg)
            .filter(
              (call) =>
                changed.has(callKey(leg.sessionId, call.callId)) ||
                Date.parse(call.startedAt) >= then.at,
            )
            .map((call) => ({ sessionId: leg.sessionId, call })),
        );
      return {
        state: "current",
        events,
        calls,
        devices: this.devices([...events, ...calls].map((of) => of.sessionId)),
        hasMore,
        through: encodeSnapshot(next),
      };
    })();
  }

  /**
   * What a device that does not hold the leg gets of an event that has just come. What is known of
   * a request grows while it runs, so in a leg with a secret something earlier can turn out to be
   * free of it, or not. Then only reading again shows the right chat.
   */
  forOtherDevices({ sessionId, sequence }: EventEnvelope): "event" | "reload" | "nothing" {
    const read = this.#read(NO_DEVICE, sessionId);
    const [leg] = read.legs;
    if (!leg) return "nothing";
    if (!leg.withheld) return "event";
    const { shown, hidden } = read.content(leg);
    const known = this.#keptBack.get(sessionId);
    this.#keptBack.set(sessionId, hidden.filter((other) => other <= sequence).join());
    if (known !== hidden.filter((other) => other < sequence).join()) return "reload";
    return shown.some((other) => other.sequence === sequence) ? "event" : "nothing";
  }

  /** Whether a device holds the leg, or undefined if the owner's chat has no such leg. */
  isHolder(reader: Reader, sessionId: string): boolean | undefined {
    const [leg] = this.#read(reader, sessionId).legs;
    return leg && isHeldBy(leg, reader);
  }

  /**
   * Whether this device may show everything about a task, or undefined if the owner's chat has no
   * such leg. In a leg with a secret, that is only what is known to be free of it.
   */
  showsTask(reader: Reader, sessionId: string, taskId: string): boolean | undefined {
    const [leg] = this.#read(reader, sessionId).legs;
    if (!leg) return;
    const { database } = this.#options;
    return (
      !isKeptBack(leg, reader) || isFreeOfSecrets(database, sessionId, { eventId: taskId, taskId })
    );
  }

  /**
   * How much of a leg the owner has read, given up to where this device has shown it. What the
   * device did not get is not read, so alerts to it go on.
   */
  readThrough(reader: Reader, sessionId: string, through: number): number | undefined {
    const read = this.#read(reader, sessionId);
    const [leg] = read.legs;
    if (!leg) return;
    const [firstHidden = Infinity] = isKeptBack(leg, reader) ? read.content(leg).hidden : [];
    return Math.min(through, leg.last, firstHidden - 1);
  }

  /** The calls of a leg as this reader may see them. */
  calls(reader: Reader, sessionId: string): SessionCall[] {
    const read = this.#read(reader, sessionId);
    return read.legs.flatMap((leg) => read.calls(leg));
  }

  /** The call as this reader may see it, or undefined if their chat does not have it. */
  shownCall(reader: Reader, sessionId: string, call: SessionCall): SessionCall | undefined {
    const read = this.#read(reader, sessionId);
    return read.legs[0] && read.shownCall(read.legs[0], call);
  }

  /** Whether an event that the reader's chat shows names this file. */
  showsAsset(reader: Reader, sessionId: string, assetId: string): boolean {
    const read = this.#read(reader, sessionId);
    const [leg] = read.legs;
    if (!leg || !this.isOwnersDevice(reader)) return false;
    const named = this.#options.database
      .query<{ sequence: number }, [string, string]>(`
        SELECT e.sequence FROM session_events e INDEXED BY session_events_type,
          json_each(e.envelope_json, CASE e.event_type
            WHEN 'TaskDisplay' THEN '$.payload.assets' ELSE '$.payload.submission.attachments' END) asset
        WHERE e.session_id = ? AND e.event_type IN ('TaskDisplay', 'TaskAccepted')
          AND json_extract(asset.value, '$.id') = ?
      `)
      .all(sessionId, assetId);
    if (!named.length || !isKeptBack(leg, reader)) return named.length > 0;
    const shown = new Set(read.content(leg).shown.map(({ sequence }) => sequence));
    return named.some(({ sequence }) => shown.has(sequence));
  }

  /** Which device holds each of these legs, as far as it is known. */
  devices(sessionIds: Iterable<string>): ConversationDevice[] {
    return this.#options.database
      .query<
        { sessionId: string; name: string | null; isDesktop: number; kinds: string },
        [string]
      >(`
        SELECT s.session_id AS sessionId, d.display_name AS name,
          s.android_device_id IS NULL AND s.owner = 'desktop' AS isDesktop,
          (SELECT json_group_array(DISTINCT e.device_kind) FROM call_episode_summaries e
            WHERE e.voice_session_id = s.session_id AND e.device_kind IS NOT NULL) AS kinds
        FROM sessions s LEFT JOIN android_devices d ON d.device_id = s.android_device_id
        WHERE s.session_id IN (SELECT value FROM json_each(?)) ORDER BY s.session_id
      `)
      .all(JSON.stringify([...new Set(sessionIds)]))
      .flatMap(({ sessionId, name, isDesktop, kinds }) => {
        // Calls of one leg can come from a watch and from its phone. Then nothing says which it is.
        const [recorded, other] = JSON.parse(kinds) as string[];
        const kind = isDesktop ? "desktop" : other === undefined ? KINDS.get(recorded) : undefined;
        return kind || name ? [{ sessionId, ...(kind && { kind }), ...(name && { name }) }] : [];
      });
  }

  #read(reader: Reader, sessionId?: string): Read {
    return new Read(this.#options, this.#times, reader, sessionId);
  }
}
