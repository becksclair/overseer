import type { Database } from "bun:sqlite";
import type { VoiceLocale } from "@overseer/protocol";
import { scrubOwnerPointerText, type ContextPointer } from "./context-pointers.ts";
import { EVENT_TASK, tableExists } from "./main-conversation.ts";
import { CONTROL_PROMPTS_BY_LOCALE } from "./prompts/index.ts";
import { END_REASON, STOPPED } from "./said-elsewhere.ts";
import { TITLE_ONLY, untitledTasks } from "./source-labels.ts";
import { type SaveOutdated, savesOutdated } from "./standing-instructions.ts";

/** Why work ended as cancelled although its owner did not cancel it. */
export const STOPPED_BY_ITSELF =
  "This stopped before it was finished, for example because Overseer restarted. Part of it may already be done, so check before you ask again.";
/**
 * The reasons that are texts of Overseer's own and repeat nothing that the work drew on. Any other can
 * quote whatever a driver was sent, and those who read a recap get no sources for it.
 */
const OWN_REASONS = new Set<string | null>([STOPPED_BY_ITSELF]);
/** The sentences that these and the reasons with how long to wait are made of. */
const OWN_SENTENCES = new Set<string>();
for (const prompts of Object.values(CONTROL_PROMPTS_BY_LOCALE)) {
  const failures = Object.values(prompts.brainFailures);
  for (const reason of [prompts.sourceWithdrawn, prompts.sourceWithdrawnUntouched, ...failures])
    OWN_REASONS.add(reason);
  for (const reason of [...failures, ...Object.values(prompts.passingFailures)])
    for (const sentence of reason.split(". ")) OWN_SENTENCES.add(sentence);
}

/** As much of a recorded reason as is a text of Overseer's own. How long to wait is left out. */
function ownReason(reason: string | null) {
  if (OWN_REASONS.has(reason)) return reason;
  const own = reason?.split(". ").filter((sentence) => OWN_SENTENCES.has(sentence));
  return own?.length ? own.join(". ") : undefined;
}

type EndType = "TaskCompleted" | "TaskFailed" | "TaskCancelled" | "stopped";

const ENDS: Record<VoiceLocale, Record<EndType | "untitled" | "goesOn", string>> = {
  en: {
    TaskCompleted: "completed",
    TaskFailed: "failed",
    TaskCancelled: "cancelled",
    stopped: "stopped by Overseer",
    untitled: "a task",
    goesOn: "background work still running",
  },
  "es-ES": {
    TaskCompleted: "completada",
    TaskFailed: "fallida",
    TaskCancelled: "cancelada",
    stopped: "detenida por Overseer",
    untitled: "una tarea",
    goesOn: "sigue trabajo en segundo plano",
  },
  "it-IT": {
    TaskCompleted: "completata",
    TaskFailed: "non riuscita",
    TaskCancelled: "annullata",
    stopped: "interrotta da Overseer",
    untitled: "un’attività",
    goesOn: "il lavoro continua in background",
  },
};
/** For a run `r` of the worker `s`: whether it is the worker's latest and still going on. */
export const RUNS_NOW = `s.status = 'running' AND r.seq =
  (SELECT MAX(seq) FROM brain_worker_runs WHERE agent_id = r.agent_id)`;

/** What ended, and how, in the words of a locale. The end has the reason too, if it can be told. */
export type EndedWork = { title: string; end: string; isRule?: true };
export type RecappedCall = { sessionId: string; episodeId: string; endedAt: string };

/** The call that a pointer has the recap of. */
export const recappedCall = ({
  kind,
  parentSessionId,
  refId,
  completedAt,
}: ContextPointer): RecappedCall | undefined =>
  (kind === "episode" || kind === "live_fork") && completedAt
    ? { sessionId: parentSessionId, episodeId: refId, endedAt: completedAt }
    : undefined;

/** What became of rules after the call that they were saved on, which is named before it. */
const RULES_SINCE: Record<
  VoiceLocale,
  Record<"saved" | SaveOutdated["became"], (count: number) => string>
> = {
  en: {
    saved: (count) =>
      count === 1
        ? "1 standing rule that was saved on it"
        : `${count} standing rules that were saved on it`,
    removed: (count) => `removed, no longer ${count === 1 ? "holds" : "hold"}`,
    changed: (count) =>
      `changed, the current list has ${count === 1 ? "it as it stands" : "them as they stand"} now`,
  },
  "es-ES": {
    saved: (count) =>
      count === 1
        ? "1 instrucción permanente que se guardó en ella"
        : `${count} instrucciones permanentes que se guardaron en ella`,
    removed: (count) =>
      count === 1 ? "quitada, ya no está vigente" : "quitadas, ya no están vigentes",
    changed: (count) =>
      count === 1
        ? "cambiada, la lista actual la recoge tal como está ahora"
        : "cambiadas, la lista actual las recoge tal como están ahora",
  },
  "it-IT": {
    saved: (count) =>
      count === 1
        ? "1 istruzione permanente salvata in quell’occasione"
        : `${count} istruzioni permanenti salvate in quell’occasione`,
    removed: (count) => (count === 1 ? "rimossa, non vale più" : "rimosse, non valgono più"),
    changed: (count) =>
      count === 1
        ? "modificata, l’elenco attuale riporta la versione aggiornata"
        : "modificate, l’elenco attuale riporta le versioni aggiornate",
  },
};

/**
 * How many of the rules saved from words that the recap of a call was written from were removed or
 * changed after it. The recap can still quote them, and it reads as if they held. It is never said
 * which.
 */
function rulesSince(
  database: Database,
  { sessionId, episodeId, endedAt }: RecappedCall,
  locale: VoiceLocale,
): EndedWork[] {
  for (const table of ["standing_instruction_words", "work_sources"])
    if (!tableExists(database, table)) return [];
  // The recap is linked to each turn and task that it has the words of.
  const recapped = database.query<unknown, [string, string, number]>(`
    SELECT 1 FROM session_events e JOIN work_sources w
      ON w.session_id = e.session_id AND w.kind = 'episode' AND w.ref_id = ?2
        AND w.source = iif(e.event_type = 'TaskAccepted', ${EVENT_TASK("e")}, e.event_id)
    WHERE e.session_id = ?1 AND e.sequence = ?3
  `);
  const saves = savesOutdated(
    database,
    (word) => word.sessionId === sessionId && !!recapped.get(sessionId, episodeId, word.sequence),
  ).filter(({ at }) => at > endedAt);
  const words = RULES_SINCE[locale];
  return (["changed", "removed"] as const).flatMap((became) => {
    const { size } = new Set(
      saves.filter((save) => save.became === became).map(({ ruleId }) => ruleId),
    );
    return size > 0 ? { title: words.saved(size), end: words[became](size), isRule: true } : [];
  });
}

/**
 * Which work of a call ended after it, oldest first, and how, and then what became of its rules.
 * Nobody writes a recap again for that, so it can still call the work open. A task that has no title
 * in the recap has none here. The workers of a task can go on after it, and then not everything that
 * it was for is done.
 */
export const endedSince = (
  database: Database,
  call: RecappedCall,
  locale: VoiceLocale = "en",
): EndedWork[] => [
  ...workEndedSince(database, call, locale),
  ...rulesSince(database, call, locale),
];

function workEndedSince(
  database: Database,
  { sessionId, episodeId, endedAt }: RecappedCall,
  locale: VoiceLocale,
): EndedWork[] {
  if (!tableExists(database, "work_sources")) return [];
  const hasRunning = tableExists(database, "brain_worker_runs")
    ? `EXISTS (SELECT 1 FROM brain_worker_runs r JOIN brain_subagents s USING (agent_id)
        WHERE r.voice_session_id = ?1 AND r.task_id = task.id AND ${RUNS_NOW})`
    : "0";
  const ended = database
    .query<
      {
        taskId: string;
        type: EndType;
        title: string | null;
        reason: string | null;
        isRunning: number;
      },
      [string, string, string]
    >(`
      WITH task AS (
        SELECT DISTINCT CASE WHEN source GLOB '${TITLE_ONLY}*'
          THEN substr(source, ${TITLE_ONLY.length + 1}) ELSE source END AS id
        FROM work_sources WHERE session_id = ?1 AND kind = 'episode' AND ref_id = ?2
      )
      SELECT task.id AS taskId, max(e.sequence),
        CASE WHEN ${STOPPED("e")} THEN 'stopped' ELSE e.event_type END AS type,
        ${END_REASON("e")} AS reason,
        (SELECT json_extract(accepted.envelope_json, '$.payload.title')
          FROM session_events accepted INDEXED BY session_events_task_projection
          WHERE accepted.session_id = ?1 AND accepted.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("accepted")} = task.id ORDER BY accepted.sequence LIMIT 1) AS title,
        ${hasRunning} AS isRunning
      FROM task JOIN session_events e INDEXED BY session_events_task_projection
        ON e.session_id = ?1 AND ${EVENT_TASK("e")} = task.id
          AND e.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
      GROUP BY task.id HAVING e.created_at > ?3 ORDER BY max(e.sequence)
    `)
    .all(sessionId, episodeId, endedAt);
  if (ended.length === 0) return [];
  const isUntitled = untitledTasks(database, sessionId);
  const words = ENDS[locale];
  return ended.map(({ taskId, type, title, reason, isRunning }) => {
    const isNamed = !isUntitled(taskId);
    const end = isRunning ? `${words[type]}, ${words.goesOn}` : words[type];
    const own = isNamed ? ownReason(reason) : undefined;
    return {
      title: (title && isNamed && scrubOwnerPointerText(title)) || words.untitled,
      end: own ? `${end}: ${own}` : end,
    };
  });
}
