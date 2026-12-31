import {
  codingQuestionKey,
  PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS,
  type VoiceLocale,
} from "@overseer/protocol";
import type { CodingQuestion } from "@overseer/t3-operator";
import type { Database } from "bun:sqlite";
import {
  awaitCodingEnd,
  awaited,
  awaitsCodingEnd,
  codingJobOf,
  questionText,
} from "./coding-ends.ts";
import { cardLanguage } from "./card-language.ts";
import { ownerAnswers } from "./coding-answers.ts";
import { itemAlert } from "./job-alerts.ts";
import { JOB_TEXT_MAX, LOCK_SCREEN, beginningOf, saveJobItem, shownRequest } from "./job-items.ts";
import { inOneTransaction } from "./leg-reads.ts";
import type { Ledger } from "./ledger.ts";
import { recordChanged } from "./request-changes.ts";
import type { WorkEnd } from "./request-work.ts";
import { noteEnd } from "./requests.ts";
import { settleDelivery, tableExists } from "./main-conversation.ts";
import { codingWorkSources } from "./source-labels.ts";
import type { WatchEventRecord } from "./watch-rules.ts";

/**
 * A job stays with the session generation and the T3 worker binding that started it. `launching`
 * has no submitted task yet, `cancelling` waits for T3 to confirm the stop, and `manual` can no longer
 * be reached from here. An unconfirmed send keeps its client request id and text so it can be
 * resent under the same id, which T3 deduplicates within the same binding, before anything else.
 * A Cancel of the request that wrote it drops it, since a resend can be its first delivery.
 */
export function migrateCodingWorkerJobs(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS coding_worker_jobs (
      job_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
      thread_generation INTEGER NOT NULL,
      namespace TEXT NOT NULL,
      project_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      model TEXT NOT NULL,
      thread_id TEXT,
      state TEXT NOT NULL
        CHECK (state IN ('launching', 'open', 'cancelling', 'stopped', 'manual')),
      send_id TEXT,
      send_text TEXT,
      delivery_unknown INTEGER NOT NULL DEFAULT 0 CHECK (delivery_unknown IN (0, 1)),
      created_at INTEGER NOT NULL,
      CHECK ((send_id IS NULL) = (send_text IS NULL)),
      CHECK (state IN ('launching', 'stopped') OR thread_id IS NOT NULL),
      CHECK (state IN ('launching', 'open') OR send_id IS NULL)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS coding_worker_jobs_outstanding
      ON coding_worker_jobs (session_id) WHERE state IN ('launching', 'open', 'cancelling');
  `);
}

const hasJobColumn = (database: Database, column: string): boolean =>
  database
    .query<{ name: string }, []>("PRAGMA table_info(coding_worker_jobs)")
    .all()
    .some(({ name }) => name === column);

/** Names the request that wrote a waiting instruction, so that its Cancel can call it off. */
export function addCodingSendTask(database: Database): void {
  if (!hasJobColumn(database, "send_task"))
    database.exec("ALTER TABLE coding_worker_jobs ADD COLUMN send_task TEXT");
}

/** Keeps the id of the interrupt that is under way, or was last. T3 answers a repeated one only once. */
export function addCodingStopId(database: Database): void {
  if (!hasJobColumn(database, "stop_id"))
    database.exec("ALTER TABLE coding_worker_jobs ADD COLUMN stop_id TEXT");
}

const IS_OPEN = "state IN ('launching', 'open', 'cancelling')";

/**
 * The coding jobs of a session that have not been stopped, each with the last request that
 * instructed it.
 */
export function openCodingJobs(database: Database, sessionId: string, generation: number) {
  const request = tableExists(database, "work_sources")
    ? `(SELECT task.task_id FROM work_sources link
        JOIN task_dispatches task ON task.session_id = link.session_id AND task.task_id = link.source
        WHERE link.session_id = job.session_id AND link.kind = 't3_thread'
          AND link.ref_id = job.thread_id
        ORDER BY task.created_at DESC LIMIT 1)`
    : "NULL";
  return database
    .query<
      {
        taskId: string | null;
        state: "launching" | "open" | "cancelling";
        createdAt: number;
      },
      [string, number]
    >(
      `SELECT ${request} AS taskId, state, created_at AS createdAt FROM coding_worker_jobs job
       WHERE session_id = ? AND thread_generation = ? AND ${IS_OPEN}`,
    )
    .all(sessionId, generation);
}

/**
 * Whether the owner stopped every request that this job has worked for. One that another request
 * has written to is that one's work too, so it goes on.
 */
export const isStoppedWithRequest = (
  database: Database,
  job: { session_id: string; thread_id: string },
): boolean =>
  tableExists(database, "work_sources") &&
  database
    .query<{ isStopped: 0 | 1 | null }, [string, string]>(
      `SELECT min(EXISTS (
         SELECT 1 FROM task_dispatches task JOIN operator_actions stop
           ON stop.session_id = task.session_id AND stop.task_id = task.task_id
         WHERE task.session_id = link.session_id AND task.task_id = link.source
           AND task.state = 'cancelled' AND stop.kind = 'abort' AND stop.state != 'failed')
       ) AS isStopped FROM work_sources link
       WHERE link.session_id = ? AND link.kind = 't3_thread' AND link.ref_id = ?`,
    )
    .get(job.session_id, job.thread_id)?.isStopped === 1;

/** The sessions with such a job. */
export const sessionsWithCodingJobs = (database: Database): string[] =>
  database
    .query<{ sessionId: string }, []>(
      `SELECT DISTINCT session_id AS sessionId FROM coding_worker_jobs
       WHERE ${IS_OPEN} ORDER BY sessionId`,
    )
    .all()
    .map(({ sessionId }) => sessionId);

type StartedJob = {
  job_id: string;
  session_id: string;
  thread_id: string;
  thread_generation: number;
};

/** The ID of a run holds that of its thread, which can be longer than a key may be. */
const endedKey = (jobId: string, runId: string) => `${awaited(jobId)}:${hashOf(runId)}`;
const hashOf = (id: string) => new Bun.CryptoHasher("sha256").update(id).digest("hex");

/** Whether an inbox item is a question of a job, and still waits for the owner. */
export function codingQuestionOf(
  database: Database,
  dedupeKey: string,
): "open" | "over" | undefined {
  const question = database
    .query<{ isOpen: 0 | 1 }, [string]>(
      "SELECT content <> '' AS isOpen FROM coding_questions WHERE dedupe_key = ?",
    )
    .get(dedupeKey);
  return question ? (question.isOpen ? "open" : "over") : undefined;
}

/** The job that an inbox item is about. */
function jobOfItem(database: Database, dedupeKey: string) {
  const jobId = codingJobOf(dedupeKey);
  if (!jobId) return;
  return database
    .query<
      { thread_id: string | null; session_id: string; thread_generation: number; state: string },
      [string]
    >(
      "SELECT thread_id, session_id, thread_generation, state FROM coding_worker_jobs WHERE job_id = ?",
    )
    .get(jobId);
}
/** The thread of the job whose end an inbox item is about. */
export const codingThreadOf = (database: Database, dedupeKey: string): string | undefined =>
  jobOfItem(database, dedupeKey)?.thread_id ?? undefined;
/** The session that started the job, its thread then, and whether T3 is no longer asked about it. */
export function codingStarterOf(database: Database, dedupeKey: string) {
  const job = jobOfItem(database, dedupeKey);
  return (
    job && {
      sessionId: job.session_id,
      threadGeneration: job.thread_generation,
      isHandedOff: job.state === MANUAL,
    }
  );
}

/** What this coding result may repeat, including instructions that have since been withheld. */
export function codingResultSources(database: Database, sessionId: string, dedupeKey: string) {
  const thread = codingThreadOf(database, dedupeKey);
  return thread ? codingWorkSources(database, sessionId, thread) : undefined;
}

/** What a watch tells of a run that is over. */
const RUN_ENDS = ["completed", "failed", "stopped"];

/**
 * Whether what a watch saw is the end of a job of the owner's, which they hear of with what came of
 * it. "told": they have, or it is in their inbox.
 */
export function codingEnd(
  database: Database,
  { kind, thread }: Pick<WatchEventRecord, "kind" | "thread">,
): "awaited" | "told" | undefined {
  if (!thread || (!RUN_ENDS.includes(kind) && kind !== "waiting_question")) return;
  const job = database
    .query<{ id: string }, [string]>(
      "SELECT job_id AS id FROM coding_worker_jobs WHERE thread_id = ?",
    )
    .get(thread.threadId);
  if (!job) return;
  if (kind === "waiting_question") return awaitsCodingEnd(database, job.id) ? "awaited" : undefined;
  const key = endedKey(job.id, thread.runId);
  if (
    database
      .query("SELECT 1 FROM job_alerts WHERE task_id IN (?, ?)")
      .get(awaited(job.id), itemAlert(key))
  )
    return "awaited";
  return isCodingEndSaved(database, job.id, thread.runId) ? "told" : undefined;
}

/** Whether the end of this run is in the owner's inbox. */
export const isCodingEndSaved = (database: Database, jobId: string, runId: string): boolean =>
  database
    .query("SELECT 1 FROM phone_inbox_items WHERE dedupe_key = ?")
    .get(endedKey(jobId, runId)) !== null;

/** Whether a watch of its thread has told the owner of the end that this item is about. */
export function isEndToldByWatch(database: Database, dedupeKey: string): boolean {
  const threadId = codingThreadOf(database, dedupeKey);
  if (!threadId) return false;
  const [, jobId] = dedupeKey.split(":");
  return database
    .query<{ runId: string }, [string, string]>(
      `SELECT event_json ->> '$.thread.runId' AS runId FROM watch_events
       WHERE source = 't3' AND unread = 0
         AND event_json ->> '$.kind' IN (SELECT value FROM json_each(?))
         AND event_json ->> '$.thread.threadId' = ?`,
    )
    .all(JSON.stringify(RUN_ENDS), threadId)
    .some(({ runId }) => endedKey(jobId!, runId) === dedupeKey);
}

/** They stopped it themselves, or it started nothing. */
export function forgetCodingEnd(database: Database, jobId: string): void {
  database.run("DELETE FROM job_alerts WHERE task_id = ?", [awaited(jobId)]);
}

/**
 * A question from before its key said that it is one looks like the end of a job. While it is open it
 * gets the key that it would have now, so that its item is read as a question from then on.
 */
export function renameCodingQuestions(database: Database): void {
  const open = database
    .query<{ key: string; jobId: string; requestId: string }, []>(
      `SELECT dedupe_key AS key, job_id AS jobId, request_id AS requestId FROM coding_questions
       WHERE content <> '' AND request_id <> ''`,
    )
    .all();
  inOneTransaction(database, () => {
    for (const { key, jobId, requestId } of open) {
      const now = codingQuestionKey(jobId, hashOf(requestId));
      if (now === key) continue;
      database.run("UPDATE coding_questions SET dedupe_key=? WHERE dedupe_key=?", [now, key]);
      database.run("UPDATE phone_inbox_items SET dedupe_key=? WHERE dedupe_key=?", [now, key]);
      database.run("UPDATE job_alerts SET task_id=? WHERE task_id=?", [
        itemAlert(now),
        itemAlert(key),
      ]);
    }
  });
}

/** Questions have their own receipts. The run is still owed a completion notice. */
export function saveCodingQuestion(ledger: Ledger, job: StartedJob, question: CodingQuestion) {
  const { database } = ledger;
  if (!ledger.isCurrentGeneration(job.session_id, job.thread_generation)) return false;
  const key = codingQuestionKey(job.job_id, hashOf(question.requestId));
  const content = JSON.stringify(question);
  const locale = cardLanguage(ledger, job.session_id);
  return database.transaction(() => {
    const { changes } = database.run("INSERT OR IGNORE INTO coding_questions VALUES(?,?,?,?)", [
      key,
      job.job_id,
      question.requestId,
      content,
    ]);
    if (!changes) return false;
    saveJobItem(ledger, {
      sessionId: job.session_id,
      dedupeKey: key,
      title: CODING[locale].question,
      text: beginningOf(questionText(question) || content, JOB_TEXT_MAX, locale, "T3 Code"),
      status: "needs_decision",
      priority: "normal",
    });
    database.run(
      "INSERT OR IGNORE INTO job_alerts (task_id,session_id,created_at) VALUES (?,?,?)",
      [itemAlert(key), job.session_id, new Date().toISOString()],
    );
    recordChanged(database, { kind: "coding", id: job.job_id });
    return true;
  })();
}

/**
 * This run has ended and can still have questions, or T3 did not say. The row names the run and shows
 * the owner nothing. It has a blank request ID, which no question has, and goes once T3 lists none.
 */
export function followQuestions(database: Database, jobId: string, runId = "unknown"): void {
  database.run(
    `INSERT INTO coding_questions VALUES (?, ?, '', ?)
     ON CONFLICT DO UPDATE SET content = excluded.content`,
    [endedKey(jobId, "questions"), jobId, runId],
  );
}

/** A run that T3 does not name can be another one of the thread, so it is never taken for this one. */
export const followsQuestions = (database: Database, jobId: string, runId?: string): boolean =>
  runId !== undefined &&
  database
    .query("SELECT 1 FROM coding_questions WHERE job_id = ? AND request_id = '' AND content = ?")
    .get(jobId, runId) !== null;

/** Whether a question of the job is pending, or can be for all that T3 has said. */
export const hasOpenQuestions = (database: Database, jobId: string): boolean =>
  database.query("SELECT 1 FROM coding_questions WHERE job_id=? AND content<>''").get(jobId) !==
  null;

/** Why a question no longer waits. Whoever answered it here says what. */
type QuestionOver =
  | { by: "owner" | "her"; answer: string }
  /** T3 no longer lists it. */
  | "gone"
  | "stopped"
  | "handed off";

/**
 * An answer or stop can overtake a pending alert. Keep its receipt so it cannot be offered twice.
 * Its item says from then on what became of it.
 */
export function closeCodingQuestions(
  ledger: Ledger,
  jobId: string,
  over: QuestionOver,
  close: (requestId: string) => boolean = () => true,
) {
  const { database } = ledger;
  const open = database
    .query<{ key: string; requestId: string; content: string }, [string]>(
      "SELECT dedupe_key AS key, request_id AS requestId, content FROM coding_questions WHERE job_id=? AND content<>''",
    )
    .all(jobId)
    .filter(({ requestId }) => close(requestId));
  if (!open.length) return;
  inOneTransaction(database, () => {
    for (const { key, requestId, content } of open) {
      database.run("UPDATE coding_questions SET content='' WHERE dedupe_key=?", [key]);
      database.run("DELETE FROM job_alerts WHERE task_id=?", [itemAlert(key)]);
      if (requestId) settleQuestionItem(ledger, key, content, over);
    }
    recordChanged(database, { kind: "coding", id: jobId });
  });
}

function settleQuestionItem(ledger: Ledger, key: string, content: string, over: QuestionOver) {
  const { database, phoneErrands } = ledger;
  // T3 may have taken an answer without saying so, also before a restart.
  const [sent] = ownerAnswers(database, { key });
  const starter = codingStarterOf(database, key);
  // An answer that T3 confirmed and a stop outweigh those that it did not.
  if (starter && (typeof over !== "string" || over === "stopped"))
    ledger.failOpenCodingAnswers(starter.sessionId, key);
  // The job can be handed off later, which must not make it look as if this could still wait.
  if (starter && over === "gone") ledger.noteCodingQuestionOver(starter.sessionId, key);

  const item = phoneErrands.currentInboxItem(key);
  if (!item) return;
  const locale = item.sessionId ? cardLanguage(ledger, item.sessionId) : "en";
  const { answered, unconfirmed, ...texts } = QUESTION_OVER[locale];
  const became =
    typeof over !== "string"
      ? answered[over.by](over.answer)
      : [
          ...(sent?.answers.map((answer) => answered.owner(answer)) ?? []),
          sent ? unconfirmed[over] : texts[over],
        ].join("\n");
  const asked = questionText(JSON.parse(content)) || content;
  const { job, reviewedAt: _, ...saved } = item;
  const now = new Date();
  phoneErrands.upsertInboxItem({
    ...saved,
    state: "unread",
    summary: beginningOf(`${became}\n\n${asked}`, JOB_TEXT_MAX, locale, "T3 Code"),
    // What they stopped themselves goes with its request. The others stay to be read.
    ...(over === "stopped" && job && { job }),
    lockScreenSummary: LOCK_SCREEN[locale].update,
    updatedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + PHONE_INBOX_DEFAULT_UNREVIEWED_TTL_MS).toISOString(),
  });
  phoneErrands.markInboxItemReviewed(item.itemId, "read");
}

const lines = (words: string, answer: string) =>
  `${words}${answer.includes("\n") ? "\n" : " "}${answer}`;
/** What the item of a question says once that is over. */
const QUESTION_OVER: Record<
  VoiceLocale,
  Record<Extract<QuestionOver, string>, string> & {
    answered: Record<"owner" | "her", (answer: string) => string>;
    /** An answer of the owner had gone out by then, and T3 did not say what it did with that. */
    unconfirmed: Record<Extract<QuestionOver, string>, string>;
  }
> = {
  en: {
    answered: {
      owner: (answer) => lines("Your answer:", answer),
      her: (answer) => lines("I answered this for you:", answer),
    },
    unconfirmed: {
      gone: "T3 Code did not confirm that it arrived, but the question no longer waits for an answer.",
      stopped: "The job was stopped before T3 Code confirmed that it arrived.",
      "handed off":
        "T3 Code did not confirm that it arrived, and I can no longer reach this job from here. If the question still waits, answer it in T3 Code.",
    },
    gone: "This no longer waits for an answer. It was answered in T3 Code, or the job went on without one.",
    stopped: "The job was stopped before this was answered.",
    "handed off":
      "I can no longer reach this job from here. If it still waits, answer it in T3 Code.",
  },
  "es-ES": {
    answered: {
      owner: (answer) => lines("Tu respuesta:", answer),
      her: (answer) => lines("He respondido por ti:", answer),
    },
    unconfirmed: {
      gone: "T3 Code no ha confirmado que llegara, pero la pregunta ya no espera respuesta.",
      stopped: "El trabajo se detuvo antes de que T3 Code confirmara que había llegado.",
      "handed off":
        "T3 Code no ha confirmado que llegara y ya no puedo acceder a este trabajo desde aquí. Si la pregunta sigue esperando, respóndela en T3 Code.",
    },
    gone: "Esto ya no espera respuesta. Se respondió en T3 Code, o el trabajo siguió sin ella.",
    stopped: "El trabajo se detuvo antes de que se respondiera a esto.",
    "handed off":
      "Ya no puedo acceder a este trabajo desde aquí. Si la pregunta sigue esperando, respóndela en T3 Code.",
  },
  "it-IT": {
    answered: {
      owner: (answer) => lines("La tua risposta:", answer),
      her: (answer) => lines("Ho risposto per te:", answer),
    },
    unconfirmed: {
      gone: "T3 Code non ha confermato la ricezione, ma la domanda non è più in attesa di risposta.",
      stopped: "Il lavoro si è fermato prima che T3 Code confermasse la ricezione.",
      "handed off":
        "T3 Code non ha confermato la ricezione e da qui non posso più accedere al lavoro. Se la domanda è ancora aperta, rispondi in T3 Code.",
    },
    gone: "La domanda non è più aperta. È arrivata una risposta in T3 Code o il lavoro è proseguito senza.",
    stopped: "Il lavoro si è fermato prima che arrivasse una risposta.",
    "handed off":
      "Non posso più accedere al lavoro da qui. Se la domanda è ancora aperta, rispondi in T3 Code.",
  },
};

/** Puts how the job ended into the inbox, for `JobAlerts` to see that the owner hears of it. */
export function saveCodingEnd(
  ledger: Ledger,
  job: StartedJob,
  { status, latest, runId }: { status: string; latest?: string; runId?: string },
): void {
  const { database } = ledger;
  const { session_id: sessionId, thread_id: threadId } = job;
  // Reset can win while T3 is answering, or before a manual handoff is saved.
  if (!ledger.isCurrentGeneration(sessionId, job.thread_generation))
    return forgetCodingEnd(database, job.job_id);
  const request = database
    .query<{ command: string }, [string, string]>(
      `SELECT task.command_id AS command FROM work_sources link
       JOIN task_dispatches task ON task.session_id = link.session_id AND task.task_id = link.source
       WHERE link.session_id = ? AND link.kind = 't3_thread' AND link.ref_id = ?
       ORDER BY task.created_at DESC LIMIT 1`,
    )
    .get(sessionId, threadId);
  const dispatch = request && ledger.taskDispatchForCommand(request.command);
  const dedupeKey = endedKey(job.job_id, runId ?? status);
  const locale = cardLanguage(ledger, sessionId);
  const said = ({ end, other }: (typeof CODING)[VoiceLocale]) =>
    [end[status] ?? other(status), latest].filter(Boolean).join("\n\n");
  inOneTransaction(database, () => {
    forgetCodingEnd(database, job.job_id);
    // The inbox keeps its beginning, and only for some days. This one is for the model.
    noteEnd(
      database,
      { kind: "coding", id: job.job_id },
      { state: ENDED_AS[status] ?? "failed", text: said(CODING.en) },
    );
    saveJobItem(ledger, {
      sessionId,
      dedupeKey,
      title: (dispatch && shownRequest(dispatch, locale)) || CODING[locale].job,
      text: said(CODING[locale]),
      ...(status !== STOPPED_WITH_REQUEST &&
        status !== STOPPED_WITH_GOAL && {
          status:
            status === "completed" ? "finished" : status === MANUAL ? "needs_decision" : "failed",
        }),
      priority: "normal",
    });
    database.run(
      "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)",
      [itemAlert(dedupeKey), sessionId, new Date().toISOString()],
    );
  });
}

const MANUAL = "manual";
export const STOPPED_WITH_GOAL = "stopped_with_goal";
export const STOPPED_WITH_REQUEST = "stopped_with_request";
/** How a job ended, and what stands for a job without words of its own. */
const CODING: Record<
  VoiceLocale,
  { job: string; question: string; other: (status: string) => string; end: Record<string, string> }
> = {
  en: {
    job: "A coding job",
    question: "A coding job has a question",
    other: (status) => `It ended as ${status}.`,
    end: {
      completed: "The coding job is done.",
      failed: "The coding job failed.",
      interrupted: "The coding job was interrupted.",
      cancelled: "The coding job was cancelled in T3 Code.",
      rolled_back: "The coding job was rolled back.",
      [STOPPED_WITH_GOAL]:
        "The coding job stopped with its goal. The thread and its work are still available.",
      [STOPPED_WITH_REQUEST]:
        "The coding job was stopped along with the request that had started it. Its thread in T3 Code and what it had done so far are still there, so it can be taken up again.",
      [MANUAL]:
        "The coding job can no longer be followed from here, so how it ended is not known. It is in T3 Code.",
    },
  },
  "es-ES": {
    job: "Un trabajo de programación",
    question: "Un trabajo de programación tiene una pregunta",
    other: (status) => `Ha terminado con el estado «${status}».`,
    end: {
      completed: "El trabajo de programación ha terminado.",
      failed: "El trabajo de programación ha fallado.",
      interrupted: "El trabajo de programación se ha interrumpido.",
      cancelled: "El trabajo de programación se ha cancelado en T3 Code.",
      rolled_back: "Se han deshecho los cambios del trabajo de programación.",
      [STOPPED_WITH_GOAL]:
        "El trabajo de programación se ha detenido junto con su objetivo. El hilo y lo que se había hecho siguen disponibles.",
      [STOPPED_WITH_REQUEST]:
        "El trabajo de programación se ha detenido junto con la solicitud que lo había iniciado. Su hilo en T3 Code y lo que llevaba hecho siguen ahí, así que se puede retomar.",
      [MANUAL]:
        "Ya no se puede seguir el trabajo de programación desde aquí, así que no se sabe cómo ha terminado. Está en T3 Code.",
    },
  },
  "it-IT": {
    job: "Un lavoro di programmazione",
    question: "C’è una domanda su un lavoro di programmazione",
    other: (status) => `Si è concluso con lo stato «${status}».`,
    end: {
      completed: "Il lavoro di programmazione è finito.",
      failed: "Il lavoro di programmazione non è riuscito.",
      interrupted: "Il lavoro di programmazione si è interrotto.",
      cancelled: "Il lavoro di programmazione è stato annullato in T3 Code.",
      rolled_back: "Le modifiche del lavoro di programmazione sono state annullate.",
      [STOPPED_WITH_GOAL]:
        "Il lavoro di programmazione si è fermato insieme al suo obiettivo. La conversazione e quanto già fatto sono ancora disponibili.",
      [STOPPED_WITH_REQUEST]:
        "Il lavoro di programmazione si è fermato insieme alla richiesta che l’aveva avviato. La conversazione su T3 Code e quanto già fatto sono ancora disponibili, quindi si può riprendere.",
      [MANUAL]:
        "Da qui non è più possibile seguire il lavoro di programmazione, quindi non so come sia finito. Lo trovi su T3 Code.",
    },
  },
};

/** Any other end is a failure for the request that the job was for. */
const ENDED_AS: Record<string, WorkEnd["state"]> = {
  completed: "done",
  cancelled: "stopped",
  [STOPPED_WITH_GOAL]: "stopped",
  [STOPPED_WITH_REQUEST]: "stopped",
};

/** The jobs that were handed to the owner before they ended. */
export function saveHandedOffJobs(ledger: Ledger): string[] {
  const jobs = ledger.database
    .query<StartedJob, []>(
      `SELECT job.* FROM coding_worker_jobs job
       JOIN job_alerts alert ON alert.task_id = 'coding:' || job.job_id
       WHERE job.state = '${MANUAL}'`,
    )
    .all();
  for (const job of jobs) saveCodingEnd(ledger, job, { status: MANUAL });
  const asking = ledger.database
    .query<{ jobId: string }, []>(
      `SELECT DISTINCT job_id AS jobId FROM coding_questions JOIN coding_worker_jobs USING (job_id)
       WHERE content <> '' AND state = '${MANUAL}'`,
    )
    .all();
  for (const { jobId } of asking) closeCodingQuestions(ledger, jobId, "handed off");
  return jobs.map((job) => job.session_id);
}

type PendingSend = { job_id: string; session_id: string; thread_id: string | null };

/**
 * Takes back a saved instruction, so that nothing sends it again. It was saved just before its
 * send, so whether it arrived stays unknown. If it did, the owner has to hear how that ends.
 */
export function dropPendingSend(database: Database, job: PendingSend): void {
  inOneTransaction(database, () => {
    database
      .query(
        "UPDATE coding_worker_jobs SET send_id = NULL, send_text = NULL, delivery_unknown = 1 WHERE job_id = ?",
      )
      .run(job.job_id);
    settleDelivery(
      database,
      { sessionId: job.session_id, kind: "t3_thread", refId: job.thread_id! },
      true,
    );
    awaitCodingEnd(database, job);
  });
}

/**
 * Drops what still waits to be sent for the running request `taskId`, and returns how many
 * instructions that was. Only the dispatch belongs to the cancelling session. The job it
 * steered can belong to another device. Belongs in the transaction that records Cancel.
 */
export function dropCancelledSends(database: Database, sessionId: string, taskId: string): number {
  const waiting = database
    .query<PendingSend, [string, string]>(`
      SELECT job_id, session_id, thread_id FROM coding_worker_jobs
      WHERE send_id IS NOT NULL AND send_task IN (
        SELECT command_id FROM task_dispatches
        WHERE session_id = ?1 AND task_id = ?2
          AND state NOT IN ('completed', 'failed', 'cancelled'))
    `)
    .all(sessionId, taskId);
  for (const job of waiting) dropPendingSend(database, job);
  return waiting.length;
}

/** Full access is granted only to new jobs. Retire restricted work even with T3 offline. */
export function migrateStockCodingJobs(database: Database): void {
  if (hasJobColumn(database, "stock_full_access")) return;
  database.exec(`
    ALTER TABLE coding_worker_jobs ADD COLUMN stock_full_access INTEGER NOT NULL
      DEFAULT 0 CHECK (stock_full_access IN (0, 1));
  `);
  handOffCodingJobs(database);
}

/** Leave started threads with their owner, without keeping any instructions to replay. */
export function handOffCodingJobs(database: Database): void {
  inOneTransaction(database, () => {
    database.run(`
      UPDATE coding_worker_jobs
      SET state = CASE WHEN thread_id IS NULL THEN 'stopped' ELSE 'manual' END,
        delivery_unknown = CASE WHEN send_id IS NULL THEN delivery_unknown ELSE 1 END,
        send_id = NULL,
        send_text = NULL
      WHERE state IN ('launching', 'open', 'cancelling')
    `);
    // Nothing will ever tell whether these instructions arrived.
    if (!tableExists(database, "work_sources")) return;
    for (const work of database
      .query<{ sessionId: string; refId: string }, []>(`
        SELECT DISTINCT session_id AS sessionId, ref_id AS refId FROM work_sources
        WHERE uncertain = 1
      `)
      .all())
      settleDelivery(database, { ...work, kind: "t3_thread" }, true);
  });
}
