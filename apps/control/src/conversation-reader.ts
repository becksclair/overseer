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
import { resetConnections } from "./call-limits.ts";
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
import { CHAT_MESSAGE_EVENT_SQL } from "./ledger-projections.ts";
import { hasLegs, isFreeOfSecrets, isShownLeg } from "./main-conversation.ts";
import { SecretStretches, type SecretStretch, type StretchedLeg } from "./secret-stretches.ts";

/** A device of the owner, by its enrollment. The desktop has none. */
export type Reader = { deviceId?: string | undefined };

type Leg = StretchedLeg & { row: number; deviceId: string | null };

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
  hidden: Shown[];
};

/** What a client sent is no position. */
export class PositionError extends Error {}
/** What the position stands for has changed, so only reading anew shows the right chat. */
export class StalePositionError extends Error {}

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
  call: (sessionId: string, callId: string) => SessionCall | undefined;
  /** The calls that are up, or whose brief is being written. */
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

const isHeldBy = ({ deviceId }: Leg, reader: Reader) => deviceId === (reader.deviceId ?? null);

/** What was known when the other devices were last told of a leg with a secret. */
type KeptBack = { through: number; hidden: readonly number[] };
const until = (events: readonly number[], through: number) =>
  events.filter((event) => event <= through);
const isSame = (a: readonly number[], b: readonly number[]) => a.join() === b.join();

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
  readonly #secrets: SecretStretches;
  readonly #contents = new Map<Leg, LegContent>();
  readonly #calls = new Map<Leg, SessionCall[]>();
  #connected: Map<string, Connected> | undefined;

  /** Reads one leg if it is named, or all of them. */
  constructor(
    options: Options,
    times: Times,
    secrets: SecretStretches,
    reader: Reader,
    sessionId?: string,
  ) {
    this.#options = options;
    this.#database = options.database;
    this.#times = times;
    this.#secrets = secrets;
    this.#reader = reader;
    const conversationId = options.conversationId();
    this.legs =
      conversationId === undefined || !hasLegs(this.#database)
        ? []
        : this.#database
            .query<Leg, [string, string | null]>(`
              SELECT leg.rowid AS row, leg.session_id AS sessionId,
                s.last_event_sequence AS last, leg.withheld,
                leg.cleared_through_sequence AS cleared, s.android_device_id AS deviceId
              FROM conversation_legs leg JOIN sessions s ON s.session_id = leg.session_id
              WHERE leg.conversation_id = ?1 AND (?2 IS NULL OR leg.session_id = ?2)
                AND ${isShownLeg("leg")}
              ORDER BY leg.rowid
            `)
            .all(conversationId, sessionId ?? null);
  }

  /** Where the events of a leg may repeat a secret that this reader must not get from it. */
  secrets(leg: Leg): readonly SecretStretch[] {
    return isHeldBy(leg, this.#reader) ? [] : this.#secrets.of(leg);
  }

  content(leg: Leg): LegContent {
    let content = this.#contents.get(leg);
    if (!content) this.#contents.set(leg, (content = this.#content(leg)));
    return content;
  }

  /** What came in a leg since, or the first `limit` events of it. */
  added(leg: Leg, since: Snapshot, limit: number): LegContent {
    const after = since.last.get(leg.row) ?? 0;
    if (leg.last <= after) return { shown: [], hidden: [] };
    // What was opened earlier decides what of the later events is free of it.
    if (!this.secrets(leg).length) return this.#content(leg, after, limit);
    const { shown, hidden } = this.content(leg);
    const isAdded = ({ sequence }: Shown) => sequence > after;
    return { shown: shown.filter(isAdded).slice(0, limit), hidden: hidden.filter(isAdded) };
  }

  calls(leg: Leg): SessionCall[] {
    let calls = this.#calls.get(leg);
    if (!calls) {
      calls = this.#options.calls(leg.sessionId).map((call) => this.shownCall(leg, call));
      this.#calls.set(leg, calls);
    }
    return calls;
  }

  /** The named calls of a leg, without reading the others. */
  callsNamed(leg: Leg, callIds: Iterable<string>): SessionCall[] {
    return Array.from(callIds, (callId) => this.#options.call(leg.sessionId, callId))
      .flatMap((call) => (call ? this.shownCall(leg, call) : []))
      .toSorted((a, b) => compareText(a.startedAt, b.startedAt));
  }

  /** A brief was written from the whole call, so it goes with anything of it that is kept back. */
  shownCall(leg: Leg, call: SessionCall): SessionCall {
    if (!this.secrets(leg).length) return call;
    const { shown, hidden } = this.content(leg);
    if (!hidden.some(({ callId }) => callId === call.callId)) return call;
    const { answers, ...card } = call;
    const ids = new Set(shown.map(({ eventId }) => eventId));
    const left = answers?.filter(({ eventIds }) => eventIds.every((id) => ids.has(id)));
    return { ...card, brief: { state: "none" }, ...(left?.length && { answers: left }) };
  }

  /** The events of a leg, or those after one of them, up to a number of events. */
  #content(leg: Leg, after = 0, limit = -1): LegContent {
    const { sessionId } = leg;
    const rows = this.#database
      .query<Omit<EventRow, "at"> & { createdAt: string }, [string, number, number]>(`
        SELECT sequence, event_id AS eventId, event_type AS type, created_at AS createdAt,
          json_extract(envelope_json, '$.taskId') AS taskId,
          json_extract(envelope_json, '$.source') AS source,
          json_extract(envelope_json, '$.payload.queued') AS queued,
          json_extract(envelope_json, '$.payload.started') AS started
        FROM session_events
        WHERE session_id = ? AND sequence > ? AND event_type IN (${CHAT_MESSAGE_EVENT_SQL})
        ORDER BY sequence LIMIT ?
      `)
      .all(sessionId, after, limit);
    const events = this.#withTasks(sessionId, rows, after === 0);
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
        .query(`
          SELECT task_id, provider_session_id FROM delegations
          WHERE session_id = ? AND task_id IN (SELECT value FROM json_each(?))
        `)
        .values(
          sessionId,
          JSON.stringify([...new Set(events.flatMap(({ task }) => task ?? []))]),
        ) as [string, string][],
    );

    const mayRepeatSecret = this.#secretsIn(leg, callOf);
    const free = new Map<string, boolean>();
    const shown: Shown[] = [];
    const hidden: Shown[] = [];
    for (const { createdAt, task, ...row } of events) {
      const connection = voiceTurnLeg(row.eventId) ?? (task && askedOn.get(task));
      const callId = connection && (callOf.get(connection) ?? connection);
      const event = { ...row, at: Date.parse(createdAt), leg, task, callId };
      if (!mayRepeatSecret?.(event)) {
        shown.push(event);
        continue;
      }
      // Most of a request has no label of its own, and its label is the same for all of it.
      const id = row.type === "AssistantTurnFinal" || !task ? row.eventId : task;
      let isFree = free.get(id);
      if (isFree === undefined) {
        isFree = isFreeOfSecrets(this.#database, sessionId, { eventId: row.eventId, taskId: task });
        free.set(id, isFree);
      }
      (isFree ? shown : hidden).push(event);
    }
    return { shown, hidden };
  }

  /** The chat counts a reply that names no request to the one that runs. */
  #withTasks<Row extends Omit<EventRow, "at">>(
    sessionId: string,
    rows: readonly Row[],
    isBeginning: boolean,
  ): (Row & { task: string | undefined })[] {
    let active: string | undefined;
    let isKnown = isBeginning;
    return rows.map((row) => {
      const own = row.taskId ?? undefined;
      const isNameless = !own && row.type === "AssistantTurnFinal" && row.source === "operator";
      if (isNameless && !isKnown) {
        active = this.#runningAt(sessionId, row.sequence);
        isKnown = true;
      }
      if (
        (row.type === "TaskAccepted" && !row.queued) ||
        (row.type === "TaskProgress" && row.started)
      ) {
        active = own;
        isKnown = true;
      }
      const task = own ?? (isNameless ? active : undefined);
      if (own === active && ENDS_TASK.has(row.type)) active = undefined;
      return { ...row, task };
    });
  }

  /** The request that ran when an event came, as a read from the beginning would find it. */
  #runningAt(sessionId: string, sequence: number): string | undefined {
    type Start = { sequence: number; taskId: string | null };
    const latest = (type: string, isStart: string, after: number) =>
      this.#database
        .query<Start, [string, string, number, number]>(`
          SELECT sequence, json_extract(envelope_json, '$.taskId') AS taskId
          FROM session_events INDEXED BY session_events_type
          WHERE session_id = ? AND event_type = ? AND sequence > ? AND sequence < ?
            AND ${isStart}
          ORDER BY sequence DESC LIMIT 1
        `)
        .get(sessionId, type, after, sequence);
    const accepted = latest(
      "TaskAccepted",
      "COALESCE(json_extract(envelope_json, '$.payload.queued'), 0) = 0",
      0,
    );
    const started = "json_extract(envelope_json, '$.payload.started') = 1";
    const start = latest("TaskProgress", started, accepted?.sequence ?? 0) ?? accepted;
    if (!start?.taskId) return;
    const hasEnded = this.#database
      .query(`
        SELECT 1 FROM session_events INDEXED BY session_events_task_projection
        WHERE session_id = ? AND event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
          AND json_extract(envelope_json, '$.taskId') = ? AND sequence > ? AND sequence < ? LIMIT 1
      `)
      .get(sessionId, start.taskId, start.sequence, sequence);
    return hasEnded ? undefined : start.taskId;
  }

  /**
   * Tells, for one event of a leg after the other, whether it may repeat a secret: where one was
   * opened, and later in the requests and calls that go on from there. A call still knows what it
   * heard before a Reset. Undefined if this reader may have all of the leg.
   */
  #secretsIn(leg: Leg, callOf: ReadonlyMap<string, string>) {
    const stretches = this.secrets(leg);
    if (!stretches.length) return;
    const going = new Set<string>();
    const connected = resetConnections(this.#database, leg.sessionId).map(
      ({ connection, after }) => ({ callId: callOf.get(connection) ?? connection, after }),
    );
    return ({ sequence, task, callId }: Shown) => {
      const names = [...(task ? [`task:${task}`] : []), ...(callId ? [`call:${callId}`] : [])];
      const isWithin = stretches.some(
        ({ after, through }) => sequence > after && sequence <= through,
      );
      if (isWithin) for (const name of names) going.add(name);
      return (
        isWithin ||
        names.some((name) => going.has(name)) ||
        connected.some(
          (call) =>
            call.callId === callId &&
            stretches.some(({ through }) => through >= call.after && through < sequence),
        )
      );
    };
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
      const hidden = this.secrets(leg).length
        ? this.content(leg).hidden.flatMap(({ sequence }) => (sequence <= through ? sequence : []))
        : [];
      add(leg.row, leg.sessionId, through, hidden);
    }
    // A call that was over by then changes only if the owner asks for its brief, or if it goes on.
    const changing = new Set(open.map(([sessionId, callId]) => callKey(sessionId, callId)));
    type Row = [number, string, string, string, string | null, number | null];
    for (const [row, sessionId, connection, callId, ...card] of this.#database
      .query(`
        SELECT u.rowid, u.voice_session_id, u.provider_session_id,
          COALESCE(u.logical_call_id, u.provider_session_id), r.ended_at, r.brief IS NOT NULL
        FROM voice_call_usage u LEFT JOIN call_records r ON r.voice_session_id = u.voice_session_id
          AND r.call_id = COALESCE(u.logical_call_id, u.provider_session_id)
        WHERE u.rowid <= ? ORDER BY u.rowid
      `)
      .values(calls) as Row[])
      if (sessions.has(sessionId)) {
        const isSettled = !before && !changing.has(callKey(sessionId, callId));
        add(row, sessionId, connection, callId, ...(isSettled ? card : []));
      }
    if (!before)
      // One from before connections were counted has a record only since its brief was written.
      for (const [sessionId, callId, ...card] of this.#database
        .query(`
          SELECT r.voice_session_id, r.call_id, r.ended_at, r.brief IS NOT NULL FROM call_records r
          WHERE r.ended_at IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM voice_call_usage u WHERE u.voice_session_id = r.voice_session_id
              AND COALESCE(u.logical_call_id, u.provider_session_id) = r.call_id
          ) ORDER BY r.voice_session_id, r.call_id
        `)
        .values() as [string, string, string, number][])
        if (sessions.has(sessionId) && !changing.has(callKey(sessionId, callId)))
          add(sessionId, callId, ...card);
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
      for (const { callId, startedAt } of this.calls(leg))
        if (silent.has(callId)) place(`call:${callId}`, callId).position.at = Date.parse(startedAt);
    return [...units.values()];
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
    return { ...then, last };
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
  readonly #secrets: SecretStretches;
  readonly #keptBack = new Map<string, KeptBack>();
  /** The last part of a long catch-up that goes on, and the state of the ledger it was read in. */
  #part: { read: Read; deviceId: string | undefined; state: string } | undefined;

  constructor(options: Options) {
    this.#options = options;
    this.#secrets = new SecretStretches(options.database);
  }

  /** Goes over the whole history once, so that the first page after a start does not have to. */
  prepare(): void {
    const read = this.#read(NO_DEVICE);
    for (const leg of read.legs) {
      read.timesOf(leg);
      this.#learn(read, leg);
    }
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
      return {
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
    })();
  }

  /** What came after a read. */
  updates(reader: Reader, through: string): ConversationUpdates {
    return this.#options.database.transaction((): ConversationUpdates => {
      const position = decodeSnapshot(through);
      const state = this.#state();
      const last = this.#part;
      this.#part = undefined;
      // A leg with a secret has to be read as a whole, which one read can do for all parts.
      const read =
        last?.state === state && last.deviceId === reader.deviceId ? last.read : this.#read(reader);
      if (!position || !read.stillHolds(position)) return { state: "reload" };

      const then = position.snapshot;
      const now = read.snapshot(Date.now());
      // A part is the first of all that is new, so it needs no more than this of any leg.
      const news = read.legs.map((leg) => ({ leg, ...read.added(leg, then, UPDATE_BATCH + 1) }));
      const added = inOrder(news.flatMap(({ shown }) => shown));
      const batch = added.slice(0, UPDATE_BATCH);
      const hasMore = batch.length < added.length;
      const next = hasMore ? read.partOf(then, batch, added) : now;
      if (hasMore) this.#part = { read, deviceId: reader.deviceId, state };

      const events = read.envelopes(batch);
      const inBatch = new Set(batch);
      const unsettled = [...then.open, ...now.open];
      const calls = news.flatMap(({ leg, shown, hidden }) => {
        const { sessionId, row } = leg;
        const isNew = !then.last.has(row);
        const changed = new Set([
          ...unsettled.flatMap(([open, callId]) => (open === sessionId ? callId : [])),
          // What was said can put a call further down, and what is kept back takes its brief.
          ...shown.flatMap((event) => (event.callId && inBatch.has(event) ? event.callId : [])),
          ...hidden.flatMap(({ callId }) => callId ?? []),
        ]);
        for (const [callId, connection] of read.connected().get(sessionId)?.calls ?? [])
          if (isNew || connection > then.calls) changed.add(callId);
        return read.callsNamed(leg, changed).map((call) => ({ sessionId, call }));
      });
      return {
        state: "current",
        events,
        calls,
        devices: this.devices([...events, ...calls].map((of) => of.sessionId)),
        hasMore,
        through: encodeSnapshot(next, read.check(next)),
      };
    })();
  }

  /**
   * What a device that does not hold the leg gets of an event that has just come. What is known of
   * a request grows while it runs, so in a leg with a secret something earlier can turn out to be
   * free of it, or not. Then only reading again shows the right chat. What is kept back takes the
   * brief of its call with it, so that call is named.
   */
  forOtherDevices({ sessionId, sequence }: EventEnvelope): {
    what: "event" | "reload" | "nothing";
    callId?: string | undefined;
  } {
    const read = this.#read(NO_DEVICE, sessionId);
    const [leg] = read.legs;
    if (!leg) return { what: "nothing" };
    if (this.#learn(read, leg, sequence)) return { what: "reload" };
    if (!read.secrets(leg).length) return { what: "event" };
    const kept = read.content(leg).hidden.find((other) => other.sequence === sequence);
    return kept ? { what: "nothing", callId: kept.callId } : { what: "event" };
  }

  /** Whether other devices would now see something else of what they were told of a leg. */
  hasChangedForOthers(sessionId: string): boolean {
    const read = this.#read(NO_DEVICE, sessionId);
    return read.legs.some((leg) => this.#learn(read, leg));
  }

  /**
   * Keeps what is kept back of a leg up to a new event, or up to where it was known. Returns
   * whether that is something else than before for what came until then.
   */
  #learn(read: Read, leg: Leg, sequence?: number): boolean {
    const { sessionId } = leg;
    const known = this.#keptBack.get(sessionId);
    if (!known && !read.secrets(leg).length) return false;
    const hidden = read.secrets(leg).length
      ? read.content(leg).hidden.map((event) => event.sequence)
      : [];
    const through = Math.max(known?.through ?? 0, sequence ?? (known ? 0 : leg.last));
    this.#keptBack.set(sessionId, { through, hidden: until(hidden, through) });
    // Until a secret was opened in a leg, nothing of it was kept back.
    const told = Math.min(known?.through ?? Infinity, (sequence ?? Infinity) - 1);
    return !isSame(until(hidden, told), until(known?.hidden ?? [], told));
  }

  /** Whether the ledger has this event, which is not so after its transaction was rolled back. */
  hasEvent({ sessionId, sequence, eventId }: EventEnvelope): boolean {
    return (
      this.#options.database
        .query(
          "SELECT 1 FROM session_events WHERE session_id = ? AND sequence = ? AND event_id = ?",
        )
        .get(sessionId, sequence, eventId) !== null
    );
  }

  /** Whether a device holds the leg, or undefined if the owner's chat has no such leg. */
  isHolder(reader: Reader, sessionId: string): boolean | undefined {
    const [leg] = this.#read(reader, sessionId).legs;
    return leg && isHeldBy(leg, reader);
  }

  /**
   * Whether this device may show everything about a task, or undefined if the owner's chat has no
   * such leg. Where a secret was opened, that is only what is known to be free of it.
   */
  showsTask(reader: Reader, sessionId: string, taskId: string): boolean | undefined {
    const read = this.#read(reader, sessionId);
    const [leg] = read.legs;
    if (!leg) return;
    if (!read.secrets(leg).length) return true;
    const { shown, hidden } = read.content(leg);
    const isOfTask = ({ task }: Shown) => task === taskId;
    return shown.some(isOfTask) && !hidden.some(isOfTask);
  }

  /**
   * How much of a leg the owner has read, given up to where this device has shown it. What the
   * device did not get is not read, so alerts to it go on.
   */
  readThrough(reader: Reader, sessionId: string, through: number): number | undefined {
    const read = this.#read(reader, sessionId);
    const [leg] = read.legs;
    if (!leg) return;
    const [kept] = read.secrets(leg).length ? read.content(leg).hidden : [];
    return Math.min(through, leg.last, (kept?.sequence ?? Infinity) - 1);
  }

  /** A call as it is now and as this reader may see it, if their chat has it. */
  call(reader: Reader, sessionId: string, callId: string): SessionCall | undefined {
    const read = this.#read(reader, sessionId);
    return read.legs.flatMap((leg) => read.callsNamed(leg, [callId]))[0];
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
    if (!named.length || !read.secrets(leg).length) return named.length > 0;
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

  /** Something else after each change in the ledger, by this connection or by another one. */
  #state(): string {
    return ["SELECT total_changes()", "PRAGMA data_version"]
      .flatMap((query) => this.#options.database.query(query).values())
      .join();
  }

  #read(reader: Reader, sessionId?: string): Read {
    const read = new Read(this.#options, this.#times, this.#secrets, reader, sessionId);
    if (sessionId === undefined) {
      const sessions = new Set(read.legs.map((leg) => leg.sessionId));
      this.#secrets.keepOnly(sessions);
      for (const known of [this.#times, this.#keptBack])
        for (const id of known.keys()) if (!sessions.has(id)) known.delete(id);
    }
    return read;
  }
}
