import type { Database } from "bun:sqlite";
import type { CodingQuestion } from "@overseer/t3-operator";
import { tableExists } from "./main-conversation.ts";

/** The owner has to hear once of the end, so a row waits for it from when the worker is instructed. */
export const awaited = (jobId: string) => `coding:${jobId}`;
/** The job that an inbox item is about. */
export function codingJobOf(dedupeKey: string): string | undefined {
  const [kind, jobId, run] = dedupeKey.split(":");
  return kind === "coding" && run ? jobId : undefined;
}

export function awaitCodingEnd(
  database: Database,
  job: { job_id: string; session_id: string },
): void {
  database.run(
    "INSERT OR IGNORE INTO job_alerts (task_id, session_id, created_at) VALUES (?, ?, ?)",
    [awaited(job.job_id), job.session_id, new Date().toISOString()],
  );
}

export const awaitsCodingEnd = (database: Database, jobId: string): boolean =>
  database.query("SELECT 1 FROM job_alerts WHERE task_id = ?").get(awaited(jobId)) !== null;

/** What a job asks the owner. A row without an ID stands for what T3 has not said yet. */
const OPEN_QUESTIONS =
  "SELECT content FROM coding_questions WHERE job_id = ? AND content <> '' AND request_id <> ''";
export const isCodingAsking = (database: Database, jobId: string): boolean =>
  tableExists(database, "coding_questions") && database.query(OPEN_QUESTIONS).get(jobId) !== null;
export const codingQuestions = (database: Database, jobId: string): CodingQuestion[] =>
  isCodingAsking(database, jobId)
    ? database
        .query<{ content: string }, [string]>(OPEN_QUESTIONS)
        .all(jobId)
        .map(({ content }) => JSON.parse(content))
    : [];

/** One question as the owner reads it, with what there is to choose from. */
export const questionText = ({ prompt, questions = [] }: CodingQuestion): string =>
  [
    // A single question often is the prompt.
    questions.some(({ question }) => question === prompt) ? undefined : prompt,
    ...questions.map(({ header, question, options = [] }) =>
      [question || header, ...options.map(optionLine)].filter(Boolean).join("\n"),
    ),
  ]
    .filter(Boolean)
    .join("\n\n");
type Option = { label: string; description?: string; preview?: string };
const optionLine = ({ label, description, preview }: Option) =>
  [`• ${label}${description ? `: ${description}` : ""}`, preview].filter(Boolean).join("\n");
