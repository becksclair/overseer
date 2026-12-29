import type { CommandEnvelope, ConversationCard } from "@overseer/protocol";
import type { CodingAnswers, CodingQuestion } from "@overseer/t3-operator";
import type { Database } from "bun:sqlite";
import { tableExists } from "./main-conversation.ts";

type QuestionRespond = Extract<CommandEnvelope, { type: "QuestionRespond" }>;
type Asked = Extract<ConversationCard, { kind: "question" }>["card"];

/** Whether a command answers what a coding job asked, which no leg has a card for. */
export const answersCodingJob = (command: CommandEnvelope): command is QuestionRespond =>
  command.type === "QuestionRespond" && command.payload.questionId.startsWith("coding:");

/** A phone closes its connection on a frame of 256 KiB. The item says where to read a longer one. */
const CARD_BYTES = 200_000;

/** The question as the apps show it, or nothing if T3 did not say enough to answer it. */
export function askedOf(key: string, content: string): Asked | undefined {
  if (!content || Buffer.byteLength(content) > CARD_BYTES) return;
  const { prompt, questions = [] } = JSON.parse(content) as CodingQuestion;
  const asked = questions.flatMap(({ id, header = "", question, options = [], ...rest }) => {
    const words = question || header;
    if (!id || !words) return [];
    return {
      header,
      question: words,
      options: options.map(({ label, description, preview }) => ({
        label,
        description: [description, preview].filter(Boolean).join("\n"),
      })),
      multiple: rest.multiSelect === true,
      ...(rest.multiSelect && rest.minSelections && { atLeast: rest.minSelections }),
      custom: rest.allowCustomAnswer !== false,
    };
  });
  // Answers go out all at once, so one that cannot be answered here leaves none.
  if (!asked.length || asked.length !== questions.length) return;
  return { questionId: key, prompt: prompt || asked[0]!.question, questions: asked };
}

/** The answers as T3 takes them, or nothing unless each question has one that it allows. */
export function answersFor(
  { questions = [] }: CodingQuestion,
  given: QuestionRespond["payload"]["answers"],
): CodingAnswers | undefined {
  if (given.length !== questions.length) return;
  const answers: CodingAnswers = {};
  for (const [index, question] of questions.entries()) {
    const { id, options = [], multiSelect, minSelections = 1, allowCustomAnswer } = question;
    const chosen = given[index]!;
    const values = chosen.map((answer) => {
      const option = options.find(({ label }) => label === answer);
      return option ? (option.value ?? option.label) : answer;
    });
    const isListed = chosen.every((answer) => options.some(({ label }) => label === answer));
    if (!id || (allowCustomAnswer === false && options.length > 0 && !isListed)) return;
    if (values.length < (multiSelect ? minSelections : 1)) return;
    if (!multiSelect && values.length > 1) return;
    answers[id] = multiSelect ? values : values[0]!;
  }
  return answers;
}

/** What was answered as one reads it, each with a name for its question if there were several. */
export function answerText(
  { questions = [] }: CodingQuestion,
  given: readonly (readonly string[])[],
): string {
  const lines = given.map((answers) => answers.join(", "));
  if (lines.length < 2) return lines[0] ?? "";
  return lines
    .map((line, index) => `• ${questions[index]?.header || questions[index]?.question}\n  ${line}`)
    .join("\n");
}

/** The same for an answer of hers, which goes by the ID of each question. */
export const herAnswerText = (question: CodingQuestion, answers: CodingAnswers): string =>
  answerText(
    question,
    (question.questions ?? []).map(({ id }) => [answers[id ?? ""] ?? []].flat()),
  );

/** An answer that the owner gave in the inbox. */
export type OwnerAnswer = {
  commandId: string;
  /** The item of the question. */
  key: string;
  sessionId: string;
  jobId: string;
  /** What was asked, and what they answered. */
  asked: string;
  answer: string;
  isConfirmed: boolean;
};

/** Those that went out to one question, or to any since then. The last one is last. */
export function ownerAnswers(
  database: Database,
  by: { key: string } | { since: string },
): OwnerAnswer[] {
  if (!tableExists(database, "coding_questions")) return [];
  const [column, value] =
    "key" in by ? ["dedupe_key =", by.key] : ["receipt.completed_at >=", by.since];
  return database
    .query<Omit<OwnerAnswer, "isConfirmed"> & { state: string }, [string]>(
      // The time is that of this machine, not of the app. Few jobs ask something, and only the receipts of their sessions are read.
      `SELECT command_id AS commandId, dedupe_key AS key, job.session_id AS sessionId, job_id AS jobId,
         envelope_json ->> '$.asked' AS asked, envelope_json ->> '$.answer' AS answer,
         receipt.state AS state
       FROM coding_questions CROSS JOIN coding_worker_jobs job USING (job_id)
       CROSS JOIN command_receipts receipt ON receipt.session_id = job.session_id
         AND command_type = 'QuestionRespond'
         AND envelope_json ->> '$.payload.questionId' = dedupe_key
       WHERE receipt.state IN ('succeeded', 'indeterminate')
         AND envelope_json ->> '$.asked' IS NOT NULL AND ${column} ?
       ORDER BY receipt.rowid`,
    )
    .all(value)
    .map(({ state, ...answer }) => Object.assign(answer, { isConfirmed: state === "succeeded" }));
}

/** The same as she reads it, as data. */
export const describeAnswer = ({ asked, answer, isConfirmed }: OwnerAnswer): string =>
  JSON.stringify({
    question: asked,
    answer,
    ...(!isConfirmed && { note: "T3 Code did not confirm that the answer arrived." }),
  });
