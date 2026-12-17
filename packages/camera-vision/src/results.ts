import type { Answer, Approach, VisionUsage } from "./contract.ts";
import type { QuestionKind } from "./questions.ts";

/**
 * - `correct`: conveys what was true when the question was asked.
 * - `wrong`: contradicts it, including an answer that was true earlier.
 * - `false-sighting`: places or describes something that never appeared. The serious failure.
 * - `missed`: says it was not seen although it was.
 * - `abstained`: says it cannot tell.
 * - `failed`: no answer came back.
 */
export const VERDICTS = [
  "correct",
  "wrong",
  "false-sighting",
  "missed",
  "abstained",
  "failed",
] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface ScoredAnswer {
  questionId: string;
  kind: QuestionKind;
  answer: Answer;
  verdict: Verdict;
  /** One line a person can check against the answer key. */
  reason: string;
  judge: string;
}

export interface RunResult {
  version: 1;
  runId: string;
  clipId: string;
  approach: Approach;
  /** Everything needed to repeat the run: models, rates, buffer sizes, prompt versions. */
  settings: Readonly<Record<string, string | number | boolean>>;
  clipDurationMs: number;
  framesOffered: number;
  answers: readonly ScoredAnswer[];
  /** Background cost over the whole clip, separate from each answer's own cost. */
  backgroundUsage: VisionUsage;
  /** Spent scoring. Never part of the cost per minute of video. */
  judgeUsage: VisionUsage;
}
