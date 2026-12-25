import type { Database } from "bun:sqlite";
import {
  joinSources,
  sourceLabelsSchema,
  type ContextSnapshot,
  type SourceKind,
  type SourceLabel,
  type Sources,
} from "@overseer/protocol";
import type { AmbientItem, AmbientSource } from "./ambient-context.ts";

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
    ? undefined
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
export const lentSources = (sources: readonly SourceLabel[]): Sources =>
  joinSources([sources.map(({ kind, isCarried }) => ({ kind, ...(isCarried && { isCarried }) }))]);

/** What a briefing about these items draws on. Memories, recaps and results bring what they were made from. */
export function ambientSources(
  database: Database,
  sessionId: string,
  source: AmbientSource,
  items: readonly Pick<AmbientItem, "key" | "sources">[],
): Sources {
  if (source === "results")
    return joinSources(
      items.map(({ key }) => recordedSources(database, sessionId, helperSource(key))?.sources),
    );
  if (source === "episodes" && hasSourceLabels(database)) {
    const recap = database.query<{ sources: string | null; isOwn: number }, [string, string]>(`
      SELECT sources, parent_session_id = ? AS isOwn FROM context_pointers
      WHERE kind IN ('episode', 'live_fork') AND ref_id = ?
    `);
    return joinSources(
      items.map(({ key }) => {
        const found = recap.get(sessionId, key);
        // The owner's own recaps never ended the capture of replies, so one without labels does not.
        const sources = parseSources(found?.sources ?? null) ?? [];
        return found?.isOwn ? sources : lentSources(sources);
      }),
    );
  }
  return joinSources([
    AMBIENT_KINDS[source].map((kind) => ({ kind })),
    ...items.map(({ sources }) => sources ?? []),
  ]);
}

/** The label of a tool result. Its text stays out of memory if a source is unknown or kept out. */
export const resultLabel = (
  sources: Sources,
): { sourceLabels: readonly SourceLabel[] } | { privateContext: true } =>
  sources ? { sourceLabels: sources } : { privateContext: true };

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
      -- Null if memory must not keep the text. Without a row, nobody knows what was behind it.
      labels TEXT CHECK (labels IS NULL OR json_valid(labels)),
      PRIMARY KEY (session_id, source)
    ) STRICT, WITHOUT ROWID;
  `);
  const isLabelled = database
    .query("SELECT 1 FROM pragma_table_info('context_pointers') WHERE name = 'sources'")
    .get();
  // Null until everything behind the pointer has labels, and 'null' if one of them is kept out.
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

export function parseSources(labels: string | null): Sources {
  if (labels === null) return undefined;
  try {
    return sourceLabelsSchema.safeParse(JSON.parse(labels)).data;
  } catch {
    return undefined;
  }
}

const written = (sources: Sources) => (sources ? JSON.stringify(sources) : null);

/** What a task, spoken turn, helper or message drew on, if that was recorded. */
export function recordedSources(
  database: Database,
  sessionId: string,
  source: string,
): { sources: Sources } | undefined {
  if (!hasSourceLabels(database)) return undefined;
  const row = database
    .query<{ labels: string | null }, [string, string]>(
      "SELECT labels FROM source_labels WHERE session_id = ? AND source = ?",
    )
    .get(sessionId, source);
  return row ? { sources: parseSources(row.labels) } : undefined;
}

/** What was said or shown in these events drew on. Undefined if one of them has no label. */
export const eventSources = (
  database: Database,
  sessionId: string,
  events: readonly { eventId: string; taskId?: string | null }[],
): Sources =>
  joinSources(
    events.map(
      ({ eventId, taskId }) =>
        (
          recordedSources(database, sessionId, eventId) ??
          (taskId ? recordedSources(database, sessionId, taskId) : undefined)
        )?.sources,
    ),
  );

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

/** Adds to what is recorded for a task, spoken turn, helper or message. */
export function recordSources(
  database: Database,
  sessionId: string,
  source: string,
  sources: Sources,
): void {
  if (!hasSourceLabels(database)) return;
  const known = recordedSources(database, sessionId, source);
  const labels = written(known ? joinSources([known.sources, sources]) : sources);
  if (known && labels === written(known.sources)) return;
  database
    .query(`
      INSERT INTO source_labels VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET labels = excluded.labels
    `)
    .run(sessionId, source, labels);

  const helper = /^subagent:(.+)$/su.exec(source)?.[1];
  if (helper !== undefined) labelPointer(database, sessionId, "subagent", helper);
  for (const { kind, refId } of database
    .query<{ kind: string; refId: string }, [string, string]>(
      "SELECT kind, ref_id AS refId FROM work_sources WHERE session_id = ? AND source = ?",
    )
    .all(sessionId, source))
    labelPointer(database, sessionId, kind, refId);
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
  // A routine reads for itself, which nothing recorded.
  if (kind === "routine_run" || !hasSourceLabels(database)) return;
  const known: ({ sources: Sources } | undefined)[] = database
    .query<{ isRecorded: number; labels: string | null }, [string, string, string]>(`
      SELECT source_labels.source IS NOT NULL AS isRecorded, labels
      FROM work_sources LEFT JOIN source_labels USING (session_id, source)
      WHERE session_id = ? AND kind = ? AND ref_id = ?
    `)
    .all(sessionId, kind, refId)
    .map(({ isRecorded, labels }) => (isRecorded ? { sources: parseSources(labels) } : undefined));
  // The report of a helper draws on what the helper read, besides the task that asked for it.
  if (kind === "subagent") known.push(recordedSources(database, sessionId, helperSource(refId)));
  const sources = joinSources([
    ...known.map((record) => record?.sources),
    kind === "t3_thread" ? [{ kind: "coding", ref: refId }] : [],
  ]);
  const isKeptOut = known.some((record) => record && !record.sources);
  const isKnown = known.length > 0 && !known.includes(undefined);
  database
    .query(`
      UPDATE context_pointers SET sources = ?4 WHERE parent_session_id = ?1 AND ref_id = ?3
        AND CASE kind WHEN 'live_fork' THEN 'episode' ELSE kind END = ?2
    `)
    .run(sessionId, kind, refId, isKeptOut || isKnown ? JSON.stringify(sources ?? null) : null);
}
