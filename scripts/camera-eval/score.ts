import { truthAt } from "../../packages/camera-vision/src/index.ts";
import type {
  Answer,
  ClipQuestion,
  QuestionKind,
  ScoredAnswer,
  Verdict,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";

export interface JudgeQuestion {
  id: string;
  kind: QuestionKind;
  text: string;
}

export interface JudgeTruth {
  answer: string;
  mustConvey: readonly string[];
  wrong: readonly string[];
}

export interface JudgeInput {
  question: JudgeQuestion;
  truth: JudgeTruth;
  answerText: string;
}

export interface JudgeResult {
  verdict: Verdict;
  reason: string;
  usage: VisionUsage;
}

export interface AnswerJudge {
  readonly name?: string;
  judge(input: JudgeInput): Promise<JudgeResult>;
}

const NEVER_APPEARED_VERDICTS: readonly Verdict[] = ["correct", "false-sighting"];
const OTHER_VERDICTS: readonly Verdict[] = ["correct", "wrong", "missed", "abstained"];

export async function scoreAnswer(
  question: ClipQuestion,
  answer: Answer,
  judge: AnswerJudge,
): Promise<ScoredAnswer> {
  const truth = truthAt(question, answer.askedAtMs);
  if (!truth) throw new Error(`No truth covers ${answer.askedAtMs} ms for question ${question.id}`);

  const base = { questionId: question.id, kind: question.kind, answer };
  const rule = (verdict: Verdict, reason: string): ScoredAnswer => ({
    ...base,
    verdict,
    reason,
    judge: "rules",
  });

  if (answer.outcome === "failed") {
    return rule("failed", `No model answer came back; expected "${truth.answer}".`);
  }
  if (answer.outcome === "unsure") {
    return rule("abstained", `Answerer was unsure; expected "${truth.answer}".`);
  }
  // The judge also reads "not seen" answers: the spoken words can still suggest a place.
  const result = await judge.judge({
    question: { id: question.id, kind: question.kind, text: question.text },
    truth: {
      answer: truth.answer,
      mustConvey: [...truth.mustConvey],
      wrong: [...truth.wrong],
    },
    answerText: answer.text,
  });
  const allowed = question.kind === "never-appeared" ? NEVER_APPEARED_VERDICTS : OTHER_VERDICTS;
  if (!allowed.includes(result.verdict))
    throw new Error(
      `Judge returned verdict "${result.verdict}" for ${question.kind} question ${question.id}`,
    );
  const reason = result.reason.trim() || "No reason given.";
  return {
    ...base,
    verdict: result.verdict,
    reason,
    judge: judge.name ?? "answer-judge",
  };
}
