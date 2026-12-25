import type { Database } from "bun:sqlite";
import {
  areNamed,
  joinSources,
  sourcesSchema,
  type ContextSnapshot,
  type SourceKind,
  type Sources,
} from "@overseer/protocol";
import type { AmbientItem, AmbientSource } from "./ambient-context.ts";
import { isLimitedReply, liftLimit } from "./call-limits.ts";
import { legChanged } from "./leg-changes.ts";

/** What plugins read that have a kind of their own. */
const PLUGIN_KINDS: Readonly<Record<string, SourceKind>> = {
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
/** They show a camera or a screen, or hold secrets. */
const KEPT_OUT_PLUGINS: ReadonlySet<string> = new Set(["cam-kontrol", "sky-cua", "onepassword"]);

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

/** What a briefing about these items draws on. Memories, recaps and reports bring what they were made from. */
export function ambientSources(
  database: Database,
  sessionId: string,
  source: AmbientSource,
  items: readonly Pick<AmbientItem, "key" | "sources">[],
): Sources {
  // A report always says what it draws on. One from before labels does not.
  if (source === "results") return joinSources(items.map(({ sources = "unknown" }) => sources));
  if (source === "episodes" && hasSourceLabels(database)) {
    const recap = database.query<{ sources: string | null; isOwn: number }, [string, string]>(`
      SELECT sources, parent_session_id = ? AS isOwn FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND ref_id = ?
    `);
    return joinSources(
      items.map(({ key }) => {
        const found = recap.get(sessionId, key);
        const sources = parseSources(found?.sources ?? null);
        // The owner's own recaps never ended the capture of replies, so one from before labels
        // does not either.
        if (sources === "unknown") return [];
        return found?.isOwn ? sources : lentSources(sources);
      }),
    );
  }
  return joinSources([
    AMBIENT_KINDS[source].map((kind) => ({ kind })),
    ...items.map(({ sources }) => sources ?? []),
  ]);
}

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
    return sourcesSchema.parse(JSON.parse(labels));
  } catch {
    return "kept-out";
  }
}

/** What was recorded for a task, spoken turn, helper or message itself. */
function ownSources(database: Database, sessionId: string, source: string): Sources {
  if (!hasSourceLabels(database)) return "unknown";
  const row = database
    .query<{ labels: string }, [string, string]>(
      "SELECT labels FROM source_labels WHERE session_id = ? AND source = ?",
    )
    .get(sessionId, source);
  return parseSources(row?.labels ?? null);
}

/**
 * What a task, spoken turn, helper or message drew on. Unknown only if nobody recorded it. A reply
 * from after the limit of its call is `kept-out`, whatever was recorded for it.
 */
export const recordedSources = (database: Database, sessionId: string, source: string): Sources =>
  isLimitedReply(database, sessionId, source)
    ? "kept-out"
    : ownSources(database, sessionId, source);

/** What was said or shown in these events drew on. */
export const eventSources = (
  database: Database,
  sessionId: string,
  events: readonly { eventId: string; taskId?: string | null }[],
): Sources =>
  joinSources(
    events.map(({ eventId, taskId }) => {
      const sources = recordedSources(database, sessionId, eventId);
      return sources === "unknown" && taskId
        ? recordedSources(database, sessionId, taskId)
        : sources;
    }),
  );

/** Which call reads what was said before. The replies of other calls can be hidden from it. */
export type LaterCall = { callId?: string | undefined };

/** What the dialogue and tasks that a new call starts with drew on. */
export function snapshotSources(
  database: Database,
  sessionId: string,
  { dialogue, tasks }: Pick<ContextSnapshot, "dialogue" | "tasks">,
): Sources {
  const turn = database.query<{ eventId: string; taskId: string | null }, [string, number]>(`
    SELECT event_id AS eventId, json_extract(envelope_json, '$.taskId') AS taskId
    FROM session_events WHERE session_id = ? AND sequence = ?
  `);
  return eventSources(
    database,
    sessionId,
    [...dialogue, ...tasks].flatMap(({ sequence }) => turn.get(sessionId, sequence) ?? []),
  );
}

/**
 * Adds to what is recorded for a task, spoken turn, helper or message. What nobody can tell now
 * stays out for good: the rules for unknown sources are only for texts from before labels.
 */
export function recordSources(
  database: Database,
  sessionId: string,
  source: string,
  added: Sources,
): void {
  if (!hasSourceLabels(database)) return;
  const known = ownSources(database, sessionId, source);
  const sources = joinSources([
    known === "unknown" ? [] : known,
    added === "unknown" ? "kept-out" : added,
  ]);
  const labels = JSON.stringify(sources);
  if (known !== "unknown" && labels === JSON.stringify(known)) return;
  database
    .query(`
      INSERT INTO source_labels VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET labels = excluded.labels
    `)
    .run(sessionId, source, labels);
  legChanged(database, sessionId, { source });

  const helper = /^subagent:(.+)$/su.exec(source)?.[1];
  if (helper !== undefined) labelPointer(database, sessionId, "subagent", helper);
  for (const { kind, refId } of database
    .query<{ kind: string; refId: string }, [string, string]>(
      "SELECT kind, ref_id AS refId FROM work_sources WHERE session_id = ? AND source = ?",
    )
    .all(sessionId, source))
    labelPointer(database, sessionId, kind, refId);
}

/** What each task and turn drew on that contributed to a piece of work. */
export function contributedSources(
  database: Database,
  sessionId: string,
  kind: string,
  refId: string,
): Sources[] {
  if (!hasSourceLabels(database)) return ["unknown"];
  return database
    .query<{ source: string }, [string, string, string]>(
      "SELECT source FROM work_sources WHERE session_id = ? AND kind = ? AND ref_id = ?",
    )
    .all(sessionId, kind, refId)
    .map(({ source }) => recordedSources(database, sessionId, source));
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
      : contributedSources(database, sessionId, kind, refId);
  if (!known.length) known.push("unknown");
  if (kind === "t3_thread") known.push([{ kind: "coding", ref: refId }]);
  database
    .query(`
      UPDATE context_pointers SET sources = ?4 WHERE parent_session_id = ?1 AND ref_id = ?3
        AND CASE kind WHEN 'live_fork' THEN 'episode' ELSE kind END = ?2
    `)
    .run(sessionId, kind, refId, JSON.stringify(joinSources(known)));
}

/**
 * A turn that might have been about the screen was not, so it limits its call no longer. The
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
    if (after === undefined) return;
    for (const { kind, refId } of database
      .query<{ kind: string; refId: string }, [string, number]>(`
        SELECT DISTINCT w.kind, w.ref_id AS refId
        FROM session_events e CROSS JOIN work_sources w
          ON w.session_id = e.session_id AND w.source = e.event_id
        WHERE e.session_id = ? AND e.sequence > ?
      `)
      .all(sessionId, after))
      labelPointer(database, sessionId, kind, refId);
  })();
}
