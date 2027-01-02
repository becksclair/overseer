import type { Database } from "bun:sqlite";
import {
  areNamed,
  fromStored,
  holdsOutsideText,
  joinSources,
  OWN_KINDS,
  sourcesSchema,
  voiceTurnLeg,
  type ContextSnapshot,
  type SourceKind,
  type Sources,
} from "@overseer/protocol";
import type { AmbientItem, AmbientSource } from "./ambient-context.ts";
import { callLimit, keptOutLimits, liftLimit, replyLimit } from "./call-limits.ts";
import { withdrawPointer } from "./leg-reads.ts";
import { withoutNumbers } from "./looked-up-passwords.ts";
import { isOwnPost } from "./own-post-events.ts";
import { UsageStore } from "./usage-store.ts";

/** What plugins read that have a kind of their own. */
const PLUGIN_KINDS: Readonly<Record<string, SourceKind>> = {
  "cam-kontrol": "shown",
  "sky-cua": "shown",
  whatsapp: "whatsapp",
  "whatsapp-mcp": "whatsapp",
  fastmail: "mail",
  gmail: "mail",
  "google-calendar": "calendar",
  "google-contacts": "contacts",
  "google-drive": "files",
  obsidian: "notes",
  "obsidian-mcp": "notes",
};
/** These plugins can carry secrets. */
const KEPT_OUT_PLUGINS: ReadonlySet<string> = new Set(["onepassword"]);

/** What a result of this plugin's tools comes from. */
export const pluginSources = (plugin: string): Sources =>
  KEPT_OUT_PLUGINS.has(plugin)
    ? "kept-out"
    : [{ kind: PLUGIN_KINDS[plugin] ?? "connector", ref: plugin }];

/** What the calls of the owner are told of their own accord. */
const AMBIENT_KINDS: Readonly<Record<AmbientSource, readonly SourceKind[]>> = {
  card: [],
  recall: [],
  rules: [],
  reminders: [],
  episodes: [],
  results: [],
  reference: ["notes"],
  now: ["notes"],
  groceries: ["notes"],
  shopping: ["notes"],
  calendar: ["calendar"],
  deviceCalendar: ["calendar"],
  work: ["coding"],
  threads: ["coding"],
  whatsapp: ["whatsapp"],
};

/** What an ambient source of a call comes from. */
export const ambientKinds = (source: AmbientSource) => AMBIENT_KINDS[source];

/**
 * The labels of what another session drew on. A label outlives what it stands for, and that session
 * can take back whose chat it was.
 */
export const lentSources = (sources: Sources): Sources =>
  areNamed(sources)
    ? joinSources([
        sources.map(({ kind, isCarried }) => ({ kind, ...(isCarried && { isCarried }) })),
      ])
    : sources;

/** The owner's own: their memory and their other sessions. */
export const OWNERS_OWN: ReadonlySet<SourceKind> = new Set(OWN_KINDS);
/** Nothing private of the owner's, such as public pages and the places around them. */
export const PUBLIC_KINDS: ReadonlySet<SourceKind> = new Set(["web", "location"]);
/** The owner's own and what they keep themselves. Each call starts with some of it. */
export const OWNERS_RECORDS: ReadonlySet<SourceKind> = new Set([...OWN_KINDS, "calendar", "notes"]);
/** What the owner keeps for themselves, beside what is public. */
export const KEPT_BY_OWNER: ReadonlySet<SourceKind> = new Set([...PUBLIC_KINDS, ...OWNERS_RECORDS]);
/** The rest of its labels, when the owner's memory and their other sessions do not matter. */
export const withoutOwn = (sources: Sources): Sources =>
  areNamed(sources) ? sources.filter(({ kind }) => !OWNERS_OWN.has(kind)) : sources;
/** Whether they say where everything comes from, and all of it is of these kinds. */
export const areOnly = (sources: Sources, kinds: ReadonlySet<SourceKind>): boolean =>
  areNamed(sources) && sources.every(({ kind }) => kinds.has(kind));
/**
 * The labels of a text whose trust says that it is outside text. Whoever is given the text gets only
 * these, so they say it too.
 */
export const asOutside = (sources: Sources): Sources =>
  areNamed(sources) && !holdsOutsideText(sources) ? [...sources, { kind: "outside" }] : sources;

/** A device location can carry into the next call without becoming an instruction or losing its label. */
const CALL_CONTEXT: readonly SourceKind[] = [...OWN_KINDS, "location"];
export const holdsOutsideCallText = (sources: Sources) =>
  areNamed(sources) && sources.some(({ kind }) => !CALL_CONTEXT.includes(kind));

/** Recaps of calls with the owner that turn out to hold the words of someone else. */
const MARK_OUTSIDE = `
  UPDATE context_pointers SET trust = 'untrusted_external', forkable = 0
  WHERE kind IN ('episode', 'live_fork') AND trust = 'owner_memory'
`;
/**
 * For recaps saved with their labels but before those decided their trust. Each start asks again,
 * which finds nothing once they are marked.
 */
export function markOutsideRecaps(database: Database): void {
  if (!hasSourceLabels(database)) return;
  database
    .query(`
      ${MARK_OUTSIDE} AND EXISTS (
        SELECT 1 FROM json_each(sources) AS label
        WHERE json_extract(sources, label.fullkey || '.kind')
          NOT IN (SELECT value FROM json_each(?))
          -- A memory with a name, as in fromStored.
          OR (json_extract(sources, label.fullkey || '.kind') = 'memory'
            AND json_extract(sources, label.fullkey || '.name') IS NOT NULL)
      )
    `)
    .run(JSON.stringify(CALL_CONTEXT));
}

/** What a briefing about these items draws on. Memories, recaps and reports bring what they were made from. */
export function ambientSources(
  database: Database,
  sessionId: string,
  source: AmbientSource,
  items: readonly Pick<AmbientItem, "key" | "sources" | "isOwn">[],
): Sources {
  if (items.length && items.every(({ isOwn }) => isOwn)) return [];
  // A report always says what it draws on. One from before labels does not.
  if (source === "results") return joinSources(items.map(({ sources = "unknown" }) => sources));
  if (source === "episodes" && hasSourceLabels(database)) {
    const recap = database.query<
      { sources: string | null; isOutside: number; isOwn: number },
      [string, string]
    >(`
      SELECT sources, trust != 'owner_memory' AS isOutside, parent_session_id = ? AS isOwn
      FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND ref_id = ?
    `);
    return joinSources(
      items.map(({ key }) => {
        const found = recap.get(sessionId, key);
        // The owner's own recaps never ended the capture of replies, so one from before labels,
        // which says nothing, does not either. One written since can say that it is unknown.
        if (!found) return [];
        const known = found.sources === null ? [] : parseSources(found.sources);
        const sources = found.isOutside ? asOutside(known) : known;
        return found.isOwn ? sources : lentSources(sources);
      }),
    );
  }
  return joinSources([
    AMBIENT_KINDS[source].map((kind) => ({ kind })),
    ...items.map(({ sources }) => sources ?? []),
  ]);
}

/**
 * Whether a briefing with these recaps tells someone else's words. That goes by the trust of each
 * recap, because its labels do not always say so: a memory that someone else wrote is a memory.
 */
export const tellsOutsideRecap = (
  database: Database,
  items: readonly Pick<AmbientItem, "key">[] = [],
): boolean =>
  database
    .query(`
      SELECT 1 FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND trust != 'owner_memory'
        AND ref_id IN (SELECT value FROM json_each(?)) LIMIT 1
    `)
    .get(JSON.stringify(items.map(({ key }) => key))) !== null;

/**
 * The outside sources behind each task, spoken turn, helper and saved Brain message. Pointers keep
 * the sources of the work they stand for, because a call reads many of them.
 */
export function createSourceLabels(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS source_labels (
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      -- A task or spoken turn, by the ID that work_sources has for it, or one of the names below.
      source TEXT NOT NULL,
      -- As JSON. Without a row it is unknown, as before there were labels.
      labels TEXT NOT NULL CHECK (json_valid(labels)),
      PRIMARY KEY (session_id, source)
    ) STRICT, WITHOUT ROWID;
  `);
  const isLabelled = database
    .query("SELECT 1 FROM pragma_table_info('context_pointers') WHERE name = 'sources'")
    .get();
  // Null is unknown too: something behind the pointer is from before labels.
  if (!isLabelled)
    database.exec(
      "ALTER TABLE context_pointers ADD COLUMN sources TEXT CHECK (sources IS NULL OR json_valid(sources))",
    );
}

export const helperSource = (agentId: string) => `subagent:${agentId}`;
/** Matches the join in `BrainTranscriptStore`. */
export const brainMessageSource = (threadGeneration: number, sequence: number) =>
  `brain:${threadGeneration}:${sequence}`;

/** Databases known to have the table, which is never removed. */
const ready = new WeakSet<Database>();

/** A ledger whose move to the main conversation failed has no labels. */
export function hasSourceLabels(database: Database): boolean {
  if (ready.has(database)) return true;
  const isThere =
    database.query("SELECT 1 FROM sqlite_master WHERE name = 'source_labels'").get() !== null;
  if (isThere) ready.add(database);
  return isThere;
}

/** Reads a column of labels. One that cannot be read says nothing that memory could go by. */
export function parseSources(labels: string | null): Sources {
  if (labels === null) return "unknown";
  try {
    return fromStored(sourcesSchema.parse(JSON.parse(labels)));
  } catch {
    return "kept-out";
  }
}

/**
 * For SQL over an attached ledger, where `d` is a task's dispatch: its words are not kept from a
 * later model. A ledger without labels has nothing recorded that would keep them.
 */
export const isToldTask = (database: Database): string =>
  database.query("SELECT 1 FROM ledger.sqlite_schema WHERE name = 'source_labels'").get()
    ? `NOT EXISTS (SELECT 1 FROM ledger.source_labels l WHERE l.session_id = d.session_id
        AND l.source = d.task_id AND l.labels = '"kept-out"')`
    : "TRUE";

const readLabels = (database: Database, sessionId: string, source: string): string | null =>
  database
    .query<{ labels: string }, [string, string]>(
      "SELECT labels FROM source_labels WHERE session_id = ? AND source = ?",
    )
    .get(sessionId, source)?.labels ?? null;

/** What was recorded for a task, spoken turn, helper or message itself. */
export const ownSources = (database: Database, sessionId: string, source: string): Sources =>
  hasSourceLabels(database) ? parseSources(readLabels(database, sessionId, source)) : "unknown";

/**
 * What a task, spoken turn, helper or message drew on. Unknown if nobody recorded it. A reply from
 * after a limit of its call draws on what the limit says too.
 */
export function recordedSources(database: Database, sessionId: string, source: string): Sources {
  const limit = replyLimit(database, sessionId, source);
  const own = ownSources(database, sessionId, source);
  return limit ? joinSources([limit, own]) : own;
}

/** What a turn or a task said, without a number that it looked up in the password store. */
export const withoutLookedUp = (
  database: Database,
  sessionId: string,
  source: string,
  text: string,
): string => withoutNumbers(text, sessionId, () => recordedSources(database, sessionId, source));

export const TITLE_ONLY = "title:";

/**
 * A link from a piece of work to a task of which it holds only the title. Keeping the task out
 * later still hides the work, but what the task drew on is not what the work drew on.
 */
export const titleOnly = (taskId: string) => `${TITLE_ONLY}${taskId}`;

/**
 * What to link a recap to, given all that it was written from. One that was written from no words,
 * as when a Reset cleared them all, draws on nothing, which a recap without a source cannot say.
 */
export function recapLinks(
  database: Database,
  sessionId: string,
  sources: readonly string[],
): readonly string[] {
  if (sources.some((source) => !source.startsWith(TITLE_ONLY))) return sources;
  recordSources(database, sessionId, "nothing", []);
  return [...sources, "nothing"];
}

/** What a later reader finds in the place of words that it does not get. */
export const REPLY_NOT_SHOWN = "(This reply is not shown here.)";
/**
 * Stands behind words of the owner. Nothing tells how much is missing, when it was said or what. Nor
 * does it say who spoke: the words of a caller on the phone line are kept out in the same way.
 */
export const LATER_WORDS_NOT_SHOWN = "(Something was said after this that is not shown here.)";
/** Stands for something that the voice said and that is on no record, before what followed it. */
export const SAID_IN_PRIVATE =
  "(The voice said something private here. It is not shown, and it may have been a question.)";

/** The call that a connection belongs to. One from before logical calls is its own. */
export const callOf = (database: Database, sessionId: string, leg: string): string =>
  new UsageStore(database).logicalCallForLeg(sessionId, leg) ?? leg;

/*
 * What a model that reads after a call does not get, as it may repeat a private source: a spoken reply, or what a task said about its work, that is
 * `kept-out`. What nobody recorded anything for, as before there were labels, is told as before.
 * The request and the title stay, and the owner's own history keeps every word. A recap leaves the
 * title out too, because her voice wrote it and other sessions read it. The call that goes on,
 * `currentCallId`, keeps what it said.
 */

/** The connection that asked for a task by voice. */
const askingLeg = (database: Database, sessionId: string, taskId: string): string | undefined =>
  database
    .query<{ leg: string }, [string, string]>(
      "SELECT provider_session_id AS leg FROM delegations WHERE session_id = ? AND task_id = ?",
    )
    .get(sessionId, taskId)?.leg;

/** Whether an event from a connected app began this task, and no request of the owner's. */
const isBegunByEvent = (database: Database, sessionId: string, taskId: string): boolean =>
  database
    .query(`
      SELECT 1 FROM session_events
      WHERE session_id = ? AND event_type = 'TaskAccepted'
        AND json_extract(envelope_json, '$.taskId') = ?
        AND json_extract(envelope_json, '$.payload.wake') IS NOT NULL
    `)
    .get(sessionId, taskId) !== null;

/**
 * Whether the replies, summary and other words of a task are kept from such a reader. What she told
 * the owner after an event never is, like a post of her own: they have read it, so she has to know it.
 */
export function isHiddenTask(
  database: Database,
  sessionId: string,
  taskId: string,
  currentCallId?: string,
): boolean {
  if (recordedSources(database, sessionId, taskId) !== "kept-out") return false;
  if (isBegunByEvent(database, sessionId, taskId)) return false;
  if (currentCallId === undefined) return true;
  const leg = askingLeg(database, sessionId, taskId);
  return leg === undefined || callOf(database, sessionId, leg) !== currentCallId;
}

/** Whether a call asked for any of the work of a helper, and so keeps what that says. */
export function isHelperOfCall(
  database: Database,
  sessionId: string,
  agentId: string,
  callId: string,
): boolean {
  return database
    .query<{ leg: string }, [string, string]>(`
      SELECT d.provider_session_id AS leg FROM work_sources w
      JOIN delegations d ON d.session_id = w.session_id AND d.task_id = w.source
      WHERE w.session_id = ? AND w.kind = 'subagent' AND w.ref_id = ?
    `)
    .all(sessionId, agentId)
    .some(({ leg }) => callOf(database, sessionId, leg) === callId);
}

/**
 * What a worker is told when a call asks it for something. It sees no camera or screen itself, so
 * it can only repeat this: `kept-out` if the call is limited by then, `unknown` if it was given
 * something from before sources were recorded, and otherwise what the turns of that connection
 * drew on.
 */
export function askedSources(database: Database, sessionId: string, leg: string): Sources {
  const call = callOf(database, sessionId, leg);
  const limit = callLimit(database, sessionId, call);
  if (limit.keptOut < Infinity) return "kept-out";
  if (limit.assistant < Infinity) return "unknown";
  const turns = database
    .query<{ eventId: string }, [string, string, string]>(`
      SELECT event_id AS eventId FROM session_events
      WHERE session_id = ? AND event_id >= ? AND event_id < ?
    `)
    .all(sessionId, `voice:${leg}:`, `voice:${leg};`);
  return joinSources(
    turns
      .map(({ eventId }) => recordedSources(database, sessionId, eventId))
      .filter((sources) => sources !== "unknown"),
  );
}

/**
 * Whether a recap leaves out what a task was called. Her voice wrote that, so it can say what a call
 * saw before the task has a step of its own to show it. That holds for all tasks of such a call,
 * because a reply can be saved after the work that it asks for. What a call drew on is read here
 * once for all its tasks, so this is good for one synchronous read.
 */
export function untitledTasks(database: Database, sessionId: string): (taskId: string) => boolean {
  const legs = new Map<string, boolean>();
  return (taskId) => {
    if (isHiddenTask(database, sessionId, taskId)) return true;
    const leg = askingLeg(database, sessionId, taskId);
    if (leg === undefined) return false;
    const isKeptOut = legs.get(leg) ?? askedSources(database, sessionId, leg) === "kept-out";
    legs.set(leg, isKeptOut);
    return isKeptOut;
  };
}

/** Whether the words of this event are kept from such a reader. The owner's words never are. */
export function isHiddenReply(
  database: Database,
  sessionId: string,
  eventId: string,
  currentCallId?: string,
): boolean {
  const leg = voiceTurnLeg(eventId);
  if (leg !== undefined)
    return (
      recordedSources(database, sessionId, eventId) === "kept-out" &&
      (currentCallId === undefined || callOf(database, sessionId, leg) !== currentCallId)
    );
  const taskId = database
    .query<{ taskId: string | null }, [string]>(`
      SELECT json_extract(envelope_json, '$.taskId') AS taskId FROM session_events
      WHERE event_id = ? AND event_type NOT IN ('UserTurnFinal', 'TaskAccepted')
    `)
    .get(eventId)?.taskId;
  return !!taskId && isHiddenTask(database, sessionId, taskId, currentCallId);
}

/**
 * `isHiddenReply` for the many events of one session that nobody goes on with. Its labels, limits
 * and call IDs are read here once, so it is good for one synchronous read. With `forGood`, it names
 * only those that no verdict on a turn can show again.
 */
export function hiddenReplies(database: Database, sessionId: string, forGood = false) {
  const parsed = new Map<string, boolean>();
  const isKeptOut = (labels: string) => {
    let known = parsed.get(labels);
    if (known === undefined) parsed.set(labels, (known = parseSources(labels) === "kept-out"));
    return known;
  };
  const keptOut = new Set(
    hasSourceLabels(database)
      ? database
          .query<{ source: string; labels: string }, [string]>(
            "SELECT source, labels FROM source_labels WHERE session_id = ? AND labels <> '[]'",
          )
          .all(sessionId)
          .flatMap(({ source, labels }) =>
            isKeptOut(labels) && !isBegunByEvent(database, sessionId, source) ? source : [],
          )
      : [],
  );
  const limits = keptOutLimits(database, sessionId, forGood);
  const calls = new Map(
    limits.size === 0
      ? []
      : database
          .query<{ leg: string; callId: string | null }, [string]>(`
            SELECT provider_session_id AS leg, logical_call_id AS callId FROM voice_call_usage
            WHERE voice_session_id = ?
          `)
          .all(sessionId)
          .map(({ leg, callId }) => [leg, callId ?? leg]),
  );

  return (event: { eventId: string; sequence: number; type: string; taskId: string | null }) => {
    const leg = voiceTurnLeg(event.eventId);
    if (leg !== undefined)
      return (
        keptOut.has(event.eventId) ||
        (event.type === "AssistantTurnFinal" &&
          event.sequence > (limits.get(calls.get(leg) ?? leg) ?? Infinity))
      );
    return (
      event.type !== "UserTurnFinal" &&
      event.type !== "TaskAccepted" &&
      !!event.taskId &&
      keptOut.has(event.taskId)
    );
  };
}

type SaidEvent = { eventId: string; taskId?: string | null };

/** For words that are told whatever they drew on, when nothing names that. */
export const orOutside = (sources: Sources): Sources =>
  areNamed(sources) ? sources : [{ kind: "outside" }];

/**
 * What an event drew on, for a reader that was given its words. The owner and she both know a post of
 * her own and what she told them after an event, so those are told whatever they drew on. One that
 * names nothing, as it holds what memory may not keep or nobody recorded its sources, says that it may
 * repeat something from outside. With its own label the thread that reads it would keep nothing more in
 * memory, and later wakes would not see what she answers there.
 */
const saidSources = (
  database: Database,
  sessionId: string,
  { eventId, taskId }: SaidEvent,
): Sources => {
  const own = recordedSources(database, sessionId, eventId);
  if (isOwnPost(eventId)) return orOutside(own);
  const sources = own === "unknown" && taskId ? recordedSources(database, sessionId, taskId) : own;
  return taskId && isBegunByEvent(database, sessionId, taskId) ? orOutside(sources) : sources;
};

/** What was said or shown in these events drew on. */
export const eventSources = (
  database: Database,
  sessionId: string,
  events: readonly SaidEvent[],
): Sources => joinSources(events.map((event) => saidSources(database, sessionId, event)));

/**
 * Which call reads what was said before, with the owner's time zone. The replies of other calls can
 * be hidden from it.
 */
export type LaterCall = { callId?: string | undefined; timeZone?: string | undefined };

/** What each part of the dialogue and tasks that a new call starts with drew on. */
export function snapshotSources(
  database: Database,
  sessionId: string,
  { dialogue, tasks }: Pick<ContextSnapshot, "dialogue" | "tasks">,
  later?: LaterCall,
): Sources[] {
  const turn = database.query<{ eventId: string; taskId: string | null }, [string, number]>(`
    SELECT event_id AS eventId, json_extract(envelope_json, '$.taskId') AS taskId
    FROM session_events WHERE session_id = ? AND sequence = ?
  `);
  const events = [...dialogue, ...tasks].flatMap(
    ({ sequence }) => turn.get(sessionId, sequence) ?? [],
  );
  // What the call does not get brings nothing into it, a title that stays included.
  const given = later
    ? events.filter(
        ({ eventId, taskId }) =>
          !isHiddenReply(database, sessionId, eventId, later.callId) &&
          !(taskId && isHiddenTask(database, sessionId, taskId, later.callId)),
      )
    : events;
  return given.map((event) => saidSources(database, sessionId, event));
}

/**
 * Adds to what is recorded for a task, spoken turn, helper or message. What nobody can tell now
 * stays out for good: the rules for unknown sources are only for texts from before labels. A worker
 * that was told such a text is `unrecorded`: told as before and out of memory, whatever is added.
 */
export function recordSources(
  database: Database,
  sessionId: string,
  source: string,
  added: Sources | "unrecorded",
): void {
  if (!hasSourceLabels(database)) return;
  const known = readLabels(database, sessionId, source);
  const sources = joinSources([
    known === null ? [] : parseSources(known),
    added === "unknown" ? "kept-out" : added === "unrecorded" ? "unknown" : added,
  ]);
  if (JSON.stringify(sources) !== known) replaceSources(database, sessionId, source, sources);
}

/** Records what a source drew on in place of what was recorded, also for what was made from it. */
export function replaceSources(
  database: Database,
  sessionId: string,
  source: string,
  sources: Sources,
): void {
  database
    .query(`
      INSERT INTO source_labels VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET labels = excluded.labels
    `)
    .run(sessionId, source, JSON.stringify(sources));

  const helper = /^subagent:(.+)$/su.exec(source)?.[1];
  if (helper !== undefined) labelPointer(database, sessionId, "subagent", helper);
  for (const { kind, refId } of database
    .query<{ kind: string; refId: string }, [string, string]>(
      "SELECT kind, ref_id AS refId FROM work_sources WHERE session_id = ? AND source = ?",
    )
    .all(sessionId, source))
    labelPointer(database, sessionId, kind, refId);
}

/** The tasks and turns that contributed to a piece of work. */
export const contributors = (
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
): string[] =>
  database
    .query<{ source: string }, [string, string, string]>(
      `SELECT source FROM work_sources
       WHERE session_id = ? AND kind = ? AND ref_id = ? AND source NOT GLOB '${TITLE_ONLY}*'`,
    )
    .all(sessionId, kind, refId)
    .map(({ source }) => source);

/** What each task and turn drew on that contributed to a piece of work. */
export function contributedSources(
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
): Sources[] {
  if (!hasSourceLabels(database)) return ["unknown"];
  return contributors(database, sessionId, kind, refId).map((source) =>
    recordedSources(database, sessionId, source),
  );
}

/**
 * What anything said of a helper's work draws on, its name included: the tasks that instructed it,
 * and what it read itself. Unknown if nobody recorded one of them.
 */
export function helperWorkSources(database: Database, sessionId: string, agentId: string): Sources {
  const instructed = contributedSources(database, sessionId, "subagent", agentId);
  return joinSources([
    ...(instructed.length ? instructed : ["unknown" as const]),
    recordedSources(database, sessionId, helperSource(agentId)),
  ]);
}

/** The same for a coding job, by its T3 Code thread. */
export const codingWorkSources = (database: Database, sessionId: string, threadId: string) => {
  const instructed = contributedSources(database, sessionId, "t3_thread", threadId);
  return joinSources([
    ...(instructed.length ? instructed : ["unknown" as const]),
    [{ kind: "coding", ref: threadId }],
  ]);
};

/**
 * Writes to the pointer of a piece of work what that work drew on. That stays unknown while a task
 * or turn behind it is from before labels.
 */
export function labelPointer(
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
): void {
  // A routine reads for itself, which nothing recorded. An objective writes its own labels.
  if (kind === "routine_run" || kind === "objective" || !hasSourceLabels(database)) return;
  const known =
    kind === "subagent"
      ? [helperWorkSources(database, sessionId, refId)]
      : kind === "t3_thread"
        ? [codingWorkSources(database, sessionId, refId)]
        : contributedSources(database, sessionId, kind, refId);
  if (!known.length) known.push("unknown");
  const sources = joinSources(known);
  const labelled = database
    .query<{ id: string }, [string, string, string, string]>(`
      UPDATE context_pointers SET sources = ?4 WHERE parent_session_id = ?1 AND ref_id = ?3
        AND CASE kind WHEN 'live_fork' THEN 'episode' ELSE kind END = ?2
      RETURNING pointer_id AS id
    `)
    .all(sessionId, kind, refId, JSON.stringify(sources));
  // It can repeat what its call was told, however the call began.
  if (kind === "episode" && holdsOutsideCallText(sources))
    database
      .query(`${MARK_OUTSIDE} AND parent_session_id = ? AND ref_id = ?`)
      .run(sessionId, refId);
  // A recap that is kept out is closed to its own session too, so what any thread has of it goes.
  if (kind === "episode" && sources === "kept-out")
    for (const { id } of labelled) withdrawPointer(database, id);
}

/**
 * A turn that might have been about the screen was resolved, so it limits its call no longer. The
 * pointers of what was made from the replies since then have to say so too.
 */
export function clearTurn(
  database: Database,
  sessionId: string,
  providerSessionId: string,
  turnId: string,
): void {
  database.transaction(() => {
    const after = liftLimit(database, sessionId, providerSessionId, turnId);
    if (after !== undefined) relabelSince(database, sessionId, after);
  })();
}

/** Labels again what was made from anything said after an event, once a limit there has changed. */
export function relabelSince(database: Database, sessionId: string, after: number): void {
  if (!hasSourceLabels(database)) return;
  for (const { kind, refId } of database
    .query<{ kind: string; refId: string }, [string, number]>(`
      SELECT DISTINCT w.kind, w.ref_id AS refId
      FROM session_events e CROSS JOIN work_sources w
        ON w.session_id = e.session_id AND w.source = e.event_id
      WHERE e.session_id = ? AND e.sequence > ?
    `)
    .all(sessionId, after))
    labelPointer(database, sessionId, kind, refId);
}
