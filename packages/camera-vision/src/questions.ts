import { z } from "zod";

/**
 * The answer key for one clip. Files hold our own questions and timings, never footage.
 * All times are scene milliseconds from the start of the trimmed clip.
 */
export const QUESTION_KINDS = [
  "where-now",
  "where-earlier",
  "moved-twice",
  "happening",
  "order",
  "count",
  "never-appeared",
] as const;

const sceneMs = z.number().nonnegative();
const span = z
  .object({ fromMs: sceneMs, toMs: sceneMs })
  .refine((value) => value.toMs > value.fromMs, "toMs must be after fromMs");

const truth = span.safeExtend({
  /** A complete correct answer in plain words. For `never-appeared`, say that it was not seen. */
  answer: z.string().min(1),
  /** What a correct answer has to contain. The scorer treats anything else as optional. */
  mustConvey: z.array(z.string().min(1)).min(1),
  /** Plausible mistakes that must be marked wrong, such as the object's previous place. */
  wrong: z.array(z.string().min(1)).default([]),
  evidence: z.array(z.object({ atMs: sceneMs, shows: z.string().min(1) })).min(1),
});

const question = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/u),
    kind: z.enum(QUESTION_KINDS),
    text: z.string().min(1),
    /** When the text-only run asks. */
    askAtMs: sceneMs,
    /** When Joe may ask during a call. */
    askWindow: span,
    /** What is true, by the time the question is asked. Periods do not overlap. */
    truths: z.array(truth).min(1),
  })
  .superRefine((value, context) => {
    const ordered = value.truths.toSorted((a, b) => a.fromMs - b.fromMs);
    for (const [index, current] of ordered.entries()) {
      const next = ordered[index + 1];
      if (next && next.fromMs < current.toMs)
        context.addIssue({ code: "custom", message: "Truth periods overlap" });
    }
    const { askAtMs, askWindow } = value;
    if (askAtMs < askWindow.fromMs || askAtMs > askWindow.toMs)
      context.addIssue({ code: "custom", message: "askAtMs is outside askWindow" });
    const truthAtAsk = ordered.find((entry) => entry.fromMs <= askAtMs && askAtMs < entry.toMs);
    if (!truthAtAsk) context.addIssue({ code: "custom", message: "No truth covers askAtMs" });
    else if (!truthAtAsk.evidence.some((entry) => entry.atMs <= askAtMs))
      context.addIssue({ code: "custom", message: "No evidence exists before askAtMs" });
  });

export const clipQuestionsSchema = z
  .object({
    version: z.literal(1),
    clipId: z.string().regex(/^[a-z0-9-]+$/u),
    durationMs: z.number().positive(),
    questions: z.array(question).min(1),
  })
  .superRefine((value, context) => {
    const seen = new Set<string>();
    for (const entry of value.questions) {
      if (seen.has(entry.id))
        context.addIssue({ code: "custom", message: `Duplicate question id ${entry.id}` });
      seen.add(entry.id);
      if (entry.askWindow.toMs > value.durationMs)
        context.addIssue({ code: "custom", message: `${entry.id} is asked after the clip ends` });
    }
  });

export type QuestionKind = (typeof QUESTION_KINDS)[number];
export type ClipQuestions = z.infer<typeof clipQuestionsSchema>;
export type ClipQuestion = ClipQuestions["questions"][number];
export type Truth = ClipQuestion["truths"][number];

/** What was true when the question was really asked, which in a call is not `askAtMs`. */
export function truthAt(asked: ClipQuestion, askedAtMs: number): Truth | undefined {
  return asked.truths.find((entry) => entry.fromMs <= askedAtMs && askedAtMs < entry.toMs);
}
