/**
 * What came of a request, in the words in which it was given. Each answer is read from the record
 * that keeps it for good, and none takes the place of one before it.
 */
import type { Database } from "bun:sqlite";
import { callOutcomeTurnId, ownerMessageEventId } from "@overseer/protocol";
import type { Standing } from "./heard-on-call.ts";
import { tableExists } from "./main-conversation.ts";
import { type ReadFor, UNDONE_OF_RUN, type Work } from "./request-work.ts";

export type RequestResult = {
  /** The work that it came from. */
  by: Work;
  at: string;
  text: string;
  /** What a helper based it on, what it left open, and what it was to do and did not. */
  reference?: string;
  uncertain?: string;
  undone?: string;
  /** The event of the conversation that has these words. */
  eventId?: string;
  /**
   * What happened where something is watched, by the ID of that event. `heard`: what was read of a call
   * that was given it. Without that, nothing says that the owner was told.
   */
  news?: { id: string; kind: string; heard?: Standing };
};
type Row = {
  at: string;
  text: string;
  eventId?: string | null;
  reference?: string | null;
  uncertain?: string | null;
  undone?: string | null;
  newsId?: string;
  kind?: string;
  heard?: Standing | null;
};

export function readResults(
  database: Database,
  { entry, tasks, work }: Required<ReadFor> & { work: readonly Work[] },
): RequestResult[] {
  const rows = (one: Work): Row[] => {
    switch (one.kind) {
      case "task":
        // Another request can have used its ID again, and each had its own answer.
        return database
          .query<Row, [string, string]>(`
            SELECT created_at AS at, envelope_json ->> '$.payload.summary' AS text,
              event_id AS eventId
            FROM session_events INDEXED BY session_events_task_projection
            WHERE session_id = ? AND event_type = 'TaskCompleted'
              AND json_extract(envelope_json, '$.taskId') = ? ORDER BY sequence
          `)
          .all(one.sessionId, one.id);
      case "helper":
        return tableExists(database, "brain_worker_runs") ? filedBy(database, one.id, tasks) : [];
      case "coding":
        return database
          .query<Row, [string, string]>(`
            SELECT created_at AS at, content ->> '$.text' AS text FROM request_events
            WHERE request_id = ? AND type = 'end' AND ref_kind = 'coding' AND ref_id = ?
            ORDER BY seq
          `)
          .all(entry, one.id);
      case "errand":
        return callsOf(database, one.id);
      case "objective":
        return database
          .query<Row, [string]>(`
            SELECT body ->> '$.result.at' AS at, body ->> '$.result.text' AS text
            FROM objectives WHERE objective_id = ? AND body ->> '$.result' IS NOT NULL
          `)
          .all(one.id);
      case "watch":
        return database
          .query<Row, [string, string]>(`
            SELECT content ->> '$.at' AS at, content ->> '$.text' AS text, ref_id AS newsId,
              content ->> '$.kind' AS kind, (
                SELECT content ->> '$.standing' FROM request_events heard
                WHERE heard.request_id = news.request_id AND heard.type = 'heard'
                  AND heard.ref_kind = news.ref_kind AND heard.ref_id = news.ref_id
                ORDER BY seq DESC LIMIT 1) AS heard
            FROM request_events news WHERE request_id = ? AND type = 'news' AND place = ? ORDER BY seq
          `)
          .all(entry, one.id);
      case "watch_rule":
        // These are the words of other people, and are kept for as long as their own log keeps them.
        return database
          .query<Row, [string]>(`
            SELECT event_json ->> '$.observedAt' AS at, event_id AS newsId,
              event_json ->> '$.kind' AS kind,
              concat_ws(char(10, 10), event_json ->> '$.title', event_json ->> '$.summary',
                event_json ->> '$.outcome') AS text
            FROM watch_events WHERE event_json ->> '$.matchedRuleId' = ? ORDER BY seq
          `)
          .all(one.id);
      // What was made is shown as it is now, and what came of a card is told with the work that asked.
      case "reminder":
      case "card":
        return [];
    }
  };
  const results: RequestResult[] = [];
  for (const by of work)
    for (const row of rows(by)) {
      const { at, text, eventId, reference, uncertain, undone, newsId, kind, heard } = row;
      if (text)
        results.push({
          by,
          at,
          text,
          ...(reference && { reference }),
          ...(uncertain && { uncertain }),
          ...(undone && { undone }),
          ...(eventId && { eventId }),
          ...(newsId && kind && { news: { id: newsId, kind, ...(heard && { heard }) } }),
        });
    }
  return results.toSorted((one, other) => one.at.localeCompare(other.at));
}

/** All that a helper has filed for these tasks. */
const filedBy = (database: Database, agentId: string, tasks: readonly string[]) =>
  database
    .query<Row, [string, string]>(`
      WITH run AS (SELECT * FROM brain_worker_runs
        WHERE agent_id = ? AND task_id IN (SELECT value FROM json_each(?)))
      SELECT at, text, reference, uncertain, undone FROM (
        SELECT seq, key AS number, value ->> '$.at' AS at, value ->> '$.decision' AS text,
          value ->> '$.reference' AS reference, value ->> '$.uncertain' AS uncertain,
          value ->> '$.undone' AS undone
        FROM run JOIN json_each(coalesce(run.earlier, '[]'))
        UNION ALL
        SELECT seq, json_array_length(coalesce(earlier, '[]')), finished_at, decision, reference,
          uncertain, ${UNDONE_OF_RUN(database)}
        FROM run WHERE state IN ('answered', 'empty', 'unknown')
      ) ORDER BY seq, number
    `)
    .all(agentId, JSON.stringify(tasks));

/** What came of each call of an errand, as the chat has it, or as it was noted if that has nothing. */
const callsOf = (database: Database, errandId: string) =>
  database
    .query<
      { at: string; text: string | null; call: string | null; kind: "summary" | "callback" },
      [string]
    >(`
      SELECT coalesce(ended_at, created_at) AS at, scrubbed_summary AS text, phone_session_id AS call,
        CASE direction WHEN 'inbound' THEN 'callback' ELSE 'summary' END AS kind
      FROM phone_errand_attempts WHERE errand_id = ? ORDER BY started_at, rowid
    `)
    .all(errandId)
    .map(({ at, text, call, kind }, index, calls): Row => {
      // The callback that settled it was told under a name of its own.
      const isLast = calls.findLastIndex((other) => other.kind === "callback") === index;
      const names = [call, ...(isLast ? ["resolved"] : [])].filter((name) => name !== null);
      const posted = database
        .query<{ eventId: string; text: string }, [string]>(`
          SELECT event_id AS eventId, envelope_json ->> '$.payload.text' AS text
          FROM json_each(?) name CROSS JOIN session_events ON event_id = name.value
          ORDER BY name.key LIMIT 1
        `)
        .get(
          JSON.stringify(
            names.map((name) => ownerMessageEventId(callOutcomeTurnId(kind, errandId, name))),
          ),
        );
      return { at, text: posted?.text ?? text ?? "", eventId: posted?.eventId };
    });
