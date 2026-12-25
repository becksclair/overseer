import type { Database } from "bun:sqlite";
import { spokenRichReply } from "@overseer/operator-contract/display";
import { voiceTurnLeg, type SessionCall } from "@overseer/protocol";
import { isEligibleEpisodeText, migrateCallEpisodeStore } from "./call-episodes.ts";

type RecordRow = {
  call_id: string;
  started_at: string;
  ended_at: string | null;
  private: number;
  brief: string | null;
};
type LegRow = { leg: string; call_id: string; first_seen_at: string; seconds: number };
type EpisodeRow = {
  leg: string;
  started_at: string;
  ended_at: string;
  summary: string;
  source: string;
};
type TurnRow = {
  event_id: string;
  event_type: string;
  created_at: string;
  text: string;
  policy: string;
};
type AnswerRow = {
  leg: string;
  request: string | null;
  /** What was handed over. */
  summary: string | null;
  end: number;
  event_id: string;
  text: string | null;
};
type Answer = NonNullable<SessionCall["answers"]>[number];
type Call = {
  callId: string;
  legs: string[];
  times: string[];
  episode?: EpisodeRow;
  userTurns: number;
  turns: number;
  answers: Answer[];
};

/** Forgets the calls of a deleted session. Safe before the table exists. */
export function purgeCallRecords(database: Database, sessionId: string): void {
  const exists = database
    .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'call_records'")
    .get();
  if (exists) database.query("DELETE FROM call_records WHERE voice_session_id = ?").run(sessionId);
}

/** A call that recovered has a leg for each connection. One from before logical calls has only itself. */
const CALL_ID = (leg: string) => `COALESCE(${leg}.logical_call_id, ${leg}.provider_session_id)`;

/** Every leg of the call that one of them belongs to. Each kept its own turns and tasks. */
export const callLegs = (database: Database, sessionId: string, leg: string): string[] => [
  ...new Set([
    leg,
    ...database
      .query<{ leg: string }, [string, string]>(`
        SELECT other.provider_session_id AS leg FROM voice_call_usage this
        JOIN voice_call_usage other ON other.voice_session_id = this.voice_session_id
          AND ${CALL_ID("other")} = ${CALL_ID("this")}
        WHERE this.voice_session_id = ? AND this.provider_session_id = ?
      `)
      .all(sessionId, leg)
      .map((row) => row.leg),
  ]),
];

/**
 * What the chat shows about each voice call. It lives beside the session events, not among them, so
 * nothing here can reach a prompt, a transcript tail, a context snapshot or memory.
 */
export class CallRecords {
  readonly #database: Database;
  /** Whether each answer is words alone. The calls are listed often, and an event never changes. */
  readonly #plain = new Map<string, boolean>();

  constructor(database: Database) {
    this.#database = database;
    migrateCallEpisodeStore(database);
    database.exec(`
      CREATE TABLE IF NOT EXISTS call_records (
        voice_session_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        private INTEGER NOT NULL DEFAULT 0 CHECK (private IN (0, 1)),
        brief TEXT,
        PRIMARY KEY (voice_session_id, call_id)
      ) STRICT;
    `);
  }

  /** A leg connected. A call that recovers goes on, so what was written about it no longer holds. */
  open(sessionId: string, callId: string, startedAt: string, isPrivate: boolean) {
    this.#database
      .query(`
        INSERT INTO call_records (voice_session_id, call_id, started_at, private)
        VALUES (?, ?, ?, ?)
        ON CONFLICT DO UPDATE SET
          ended_at = NULL, brief = NULL, private = max(private, excluded.private)
      `)
      .run(sessionId, callId, startedAt, Number(isPrivate));
  }

  end(sessionId: string, callId: string, endedAt: string, isPrivate: boolean) {
    this.#database
      .query(`
        UPDATE call_records SET ended_at = ?, private = max(private, ?)
        WHERE voice_session_id = ? AND call_id = ?
      `)
      .run(endedAt, Number(isPrivate), sessionId, callId);
  }

  /**
   * The session left memory, so nothing more may be written about its calls. What was written before
   * stays: opening one secret leaves memory too, and must not cost a long conversation its briefs.
   */
  exclude(sessionId: string) {
    this.#database
      .query("UPDATE call_records SET private = 1 WHERE voice_session_id = ?")
      .run(sessionId);
  }

  /** Whether a call was kept out of memory. A daemon that restarted knows it only from here. */
  isPrivate(sessionId: string, callId: string): boolean {
    return (
      this.#database
        .query(
          "SELECT 1 FROM call_records WHERE voice_session_id = ? AND call_id = ? AND private = 1",
        )
        .get(sessionId, callId) !== null
    );
  }

  /** Gives a call from before this table a record, so that its brief can be saved. */
  adopt(sessionId: string, call: SessionCall) {
    this.#database
      .query(`
        INSERT OR IGNORE INTO call_records (voice_session_id, call_id, started_at, ended_at)
        VALUES (?, ?, ?, ?)
      `)
      .run(sessionId, call.callId, call.startedAt, call.endedAt);
  }

  /** Does nothing for a private call, or once the session was deleted. */
  saveBrief(sessionId: string, callId: string, brief: string) {
    this.#database
      .query(`
        UPDATE call_records SET brief = ?
        WHERE voice_session_id = ? AND call_id = ? AND private = 0
      `)
      .run(brief, sessionId, callId);
  }

  /** Whether nothing in the text has to be seen, like a table, code or media. */
  #isPlain(eventId: string, text: string): boolean {
    let plain = this.#plain.get(eventId);
    if (plain === undefined) {
      try {
        plain = spokenRichReply(text) === undefined;
      } catch {
        // The chat can show what the Markdown parser cannot handle.
        plain = false;
      }
      this.#plain.set(eventId, plain);
    }
    return plain;
  }

  /**
   * The answers that reached a voice while its leg was up. The ledger marks a result "sent" only
   * once the provider connection took it. One that came after the hangup, that failed on the way or
   * whose delivery is uncertain has another state. Neither is a message that is no part of the
   * result, like a remark along the way.
   */
  #answers(sessionId: string): (Answer & { leg: string })[] {
    const answers = new Map<number, Answer & { leg: string }>();
    const rows = this.#database
      .query<AnswerRow, [string]>(`
        SELECT d.provider_session_id AS leg, task.instruction AS request,
               ended.sequence AS end, ended.envelope_json ->> '$.payload.summary' AS summary,
               message.event_id, COALESCE(message.envelope_json ->> '$.payload.text',
                                          message.envelope_json ->> '$.payload.summary') AS text
        FROM delegations d
        JOIN session_events ended ON ended.session_id = d.session_id
          AND ended.sequence = d.terminal_event_sequence AND ended.event_type = 'TaskCompleted'
        JOIN session_events message ON message.session_id = d.session_id
          AND message.event_type IN ('AssistantTurnFinal', 'TaskCompleted')
          AND json_extract(message.envelope_json, '$.taskId') = d.task_id
          AND message.sequence <= ended.sequence
          AND message.envelope_json ->> '$.payload.displayed' IS NULL
        LEFT JOIN task_dispatches task ON task.command_id = d.command_id
        WHERE d.session_id = ? AND d.callback_state = 'sent'
        ORDER BY ended.sequence, message.sequence
      `)
      .all(sessionId);
    for (const { leg, request, summary, end, event_id: eventId, text } of rows) {
      if (!text || !summary?.includes(text) || !this.#isPlain(eventId, text)) continue;
      const answer = answers.get(end) ?? { leg, eventIds: [], ...(request && { request }) };
      answer.eventIds.push(eventId);
      answers.set(end, answer);
    }
    return [...answers.values()];
  }

  /** Every call of the session, oldest first, including those from before this table. */
  list(
    sessionId: string,
    now: { liveCallId?: string; writing: (callId: string) => boolean; canWrite: boolean },
  ): SessionCall[] {
    const calls = new Map<string, Call>();
    const byLeg = new Map<string, Call>();
    const addLeg = (leg: string, callId: string) => {
      let call = calls.get(callId);
      if (!call) {
        call = { callId, legs: [], times: [], userTurns: 0, turns: 0, answers: [] };
        calls.set(callId, call);
      }
      call.legs.push(leg);
      byLeg.set(leg, call);
      return call;
    };

    const legs = this.#database
      .query<LegRow, [string]>(`
        SELECT provider_session_id AS leg, first_seen_at, seconds,
               ${CALL_ID("voice_call_usage")} AS call_id
        FROM voice_call_usage WHERE voice_session_id = ? ORDER BY first_seen_at
      `)
      .all(sessionId);
    for (const { leg, call_id, first_seen_at, seconds } of legs)
      addLeg(leg, call_id).times.push(
        first_seen_at,
        new Date(Date.parse(first_seen_at) + seconds * 1_000).toISOString(),
      );

    const turns = this.#database
      .query<TurnRow, [string]>(`
        SELECT event_id, event_type, created_at, envelope_json ->> '$.payload.text' AS text,
               envelope_json ->> '$.ingestionPolicy' AS policy
        FROM session_events
        WHERE session_id = ? AND event_type IN ('UserTurnFinal', 'AssistantTurnFinal')
          AND event_id >= 'voice:' AND event_id < 'voice;'
        ORDER BY sequence
      `)
      .all(sessionId);
    for (const turn of turns) {
      const leg = voiceTurnLeg(turn.event_id);
      if (!leg) continue;
      // Turns older than the usage table name no logical call, so each leg is one.
      const call = byLeg.get(leg) ?? addLeg(leg, leg);
      call.times.push(turn.created_at);
      if (turn.policy === "exclude" || !isEligibleEpisodeText(turn.text)) continue;
      call.turns++;
      if (turn.event_type === "UserTurnFinal") call.userTurns++;
    }

    const episodes = this.#database
      .query<EpisodeRow, [string]>(`
        SELECT provider_session_id AS leg, started_at, ended_at, summary, source
        FROM call_episode_summaries WHERE voice_session_id = ? ORDER BY ended_at
      `)
      .all(sessionId);
    for (const episode of episodes) {
      const call = byLeg.get(episode.leg);
      if (!call) continue;
      call.episode = episode;
      call.times.push(episode.started_at, episode.ended_at);
    }

    for (const { leg, ...answer } of this.#answers(sessionId)) byLeg.get(leg)?.answers.push(answer);

    const records = new Map(
      this.#database
        .query<RecordRow, [string]>(
          "SELECT call_id, started_at, ended_at, private, brief FROM call_records WHERE voice_session_id = ?",
        )
        .all(sessionId)
        .map((record) => [record.call_id, record]),
    );
    return Array.from(calls.values(), (call): SessionCall => {
      const record = records.get(call.callId);
      const live = now.liveCallId === call.callId;
      const times = call.times.toSorted();
      return {
        callId: call.callId,
        legs: call.legs,
        startedAt: record?.started_at ?? times[0]!,
        // A daemon that stopped mid-call recorded no end, so the last sign of the call stands in.
        endedAt: live ? null : (record?.ended_at ?? times.at(-1)!),
        brief: briefOf(call, record, now),
        ...(call.answers.length > 0 && { answers: call.answers }),
      };
    }).toSorted((a, b) => a.startedAt.localeCompare(b.startedAt));
  }
}

function briefOf(
  { callId, episode, userTurns, turns }: Call,
  record: RecordRow | undefined,
  now: { writing: (callId: string) => boolean; canWrite: boolean },
): SessionCall["brief"] {
  // The baseline recap quotes lines, so only one the Brain wrote can stand in for a brief.
  const saved = record ? record.brief : episode?.source === "synthesized" ? episode.summary : null;
  if (saved) return { state: "ready", text: saved };
  if (!now.canWrite || record?.private) return { state: "none" };
  // Before the count: the last words of the call may still be on their way.
  if (now.writing(callId)) return { state: "writing" };
  // An older call without a recap may have been kept out of memory. Nothing recorded why.
  const possible = (record ?? episode) !== undefined && userTurns > 0 && turns > 1;
  return { state: possible ? "missing" : "none" };
}
