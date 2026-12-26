import type { Database } from "bun:sqlite";
import type { VoiceLocale } from "@overseer/protocol";
import { scrubOwnerPointerText, type ContextPointer } from "./context-pointers.ts";
import { EVENT_TASK, tableExists } from "./main-conversation.ts";
import { TITLE_ONLY, untitledTasks } from "./source-labels.ts";

type EndType = "TaskCompleted" | "TaskFailed" | "TaskCancelled";

const ENDS: Record<VoiceLocale, Record<EndType | "untitled", string>> = {
  en: {
    TaskCompleted: "completed",
    TaskFailed: "failed",
    TaskCancelled: "cancelled",
    untitled: "a task",
  },
  "es-ES": {
    TaskCompleted: "completada",
    TaskFailed: "fallida",
    TaskCancelled: "cancelada",
    untitled: "una tarea",
  },
};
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

/**
 * Which work of a call ended after it, oldest first, and how. Nobody writes a recap again for that,
 * so it can still call the work open. A task that has no title in the recap has none here.
 */
export function endedSince(
  database: Database,
  { sessionId, episodeId, endedAt }: RecappedCall,
  locale: VoiceLocale = "en",
): string[] {
  if (!tableExists(database, "work_sources")) return [];
  const ended = database
    .query<{ taskId: string; type: EndType; title: string | null }, [string, string, string]>(`
      WITH task AS (
        SELECT DISTINCT CASE WHEN source GLOB '${TITLE_ONLY}*'
          THEN substr(source, ${TITLE_ONLY.length + 1}) ELSE source END AS id
        FROM work_sources WHERE session_id = ?1 AND kind = 'episode' AND ref_id = ?2
      )
      SELECT task.id AS taskId, e.event_type AS type, max(e.sequence),
        (SELECT json_extract(accepted.envelope_json, '$.payload.title')
          FROM session_events accepted INDEXED BY session_events_task_projection
          WHERE accepted.session_id = ?1 AND accepted.event_type = 'TaskAccepted'
            AND ${EVENT_TASK("accepted")} = task.id ORDER BY accepted.sequence LIMIT 1) AS title
      FROM task JOIN session_events e INDEXED BY session_events_task_projection
        ON e.session_id = ?1 AND ${EVENT_TASK("e")} = task.id
          AND e.event_type IN ('TaskCompleted', 'TaskFailed', 'TaskCancelled')
      GROUP BY task.id HAVING e.created_at > ?3 ORDER BY max(e.sequence)
    `)
    .all(sessionId, episodeId, endedAt);
  if (ended.length === 0) return [];
  const isUntitled = untitledTasks(database, sessionId);
  const words = ENDS[locale];
  return ended.map(({ taskId, type, title }) => {
    const name = (title && !isUntitled(taskId) && scrubOwnerPointerText(title)) || words.untitled;
    return `${name} (${words[type]})`;
  });
}
