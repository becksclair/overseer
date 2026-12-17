import { NO_USAGE } from "../../packages/camera-vision/src/index.ts";
import type {
  Answer,
  AskedQuestion,
  FrameCandidate,
  SceneClock,
  SceneMs,
  SceneWatcher,
  VisionUsage,
} from "../../packages/camera-vision/src/index.ts";

export interface SettableSceneClock extends SceneClock {
  set(atMs: SceneMs): void;
}

export function createSceneClock(initialMs: SceneMs = 0): SettableSceneClock {
  let current = initialMs;
  return {
    now: () => current,
    set: (atMs) => {
      current = atMs;
    },
  };
}

export interface ReplayOptions {
  candidates: readonly FrameCandidate[];
  questions: readonly AskedQuestion[];
  makeWatcher: (clock: SceneClock) => SceneWatcher | Promise<SceneWatcher>;
  clock: SettableSceneClock;
}

export interface ReplayResult {
  /** One answer per input question, in the input order. */
  answers: Answer[];
  framesOffered: number;
  backgroundUsage: VisionUsage;
}

function failedAnswer(
  question: AskedQuestion,
  approach: Answer["approach"],
  error: unknown,
): Answer {
  const message = error instanceof Error ? error.message : String(error);
  return {
    questionId: question.id,
    approach,
    askedAtMs: question.askedAtMs,
    outcome: "failed",
    text: message,
    frameIds: [],
    latencyMs: 0,
    usage: NO_USAGE,
  };
}

/**
 * Replays frames on a simulated scene clock, asking questions at their scheduled times.
 * Each answer is awaited before the replay moves on, so questions do not slow each other down and
 * the measured latency is that of one question. The scene clock stands still meanwhile, and a
 * watcher may use only what it knew when asked. The watcher is always closed.
 */
export async function replay(options: ReplayOptions): Promise<ReplayResult> {
  const { candidates, questions, makeWatcher, clock } = options;
  for (let index = 1; index < candidates.length; index += 1) {
    if (candidates[index]!.frame.atMs < candidates[index - 1]!.frame.atMs)
      throw new Error("Replay candidates must be in time order");
  }

  const watcher = await makeWatcher(clock);
  const ordered = questions
    .map((question, inputIndex) => ({ question, inputIndex }))
    .toSorted((a, b) => a.question.askedAtMs - b.question.askedAtMs || a.inputIndex - b.inputIndex);
  const answers: Array<Answer | undefined> = questions.map(() => undefined);
  const offeredAt = new Map<string, SceneMs>();
  let nextQuestion = 0;
  let framesOffered = 0;

  const askQuestion = (question: AskedQuestion, inputIndex: number): Promise<void> => {
    clock.set(question.askedAtMs);
    let answerPromise: Promise<Answer>;
    try {
      answerPromise = Promise.resolve(watcher.ask(question));
    } catch (error) {
      answerPromise = Promise.resolve(failedAnswer(question, watcher.approach, error));
    }
    return answerPromise.then(
      (answer) => {
        answers[inputIndex] = answer;
      },
      (error: unknown) => {
        answers[inputIndex] = failedAnswer(question, watcher.approach, error);
      },
    );
  };

  const askBefore = async (limitMs: SceneMs, inclusive: boolean): Promise<void> => {
    while (nextQuestion < ordered.length) {
      const entry = ordered[nextQuestion]!;
      const due = inclusive
        ? entry.question.askedAtMs <= limitMs
        : entry.question.askedAtMs < limitMs;
      if (!due) break;
      nextQuestion += 1;
      await askQuestion(entry.question, entry.inputIndex);
    }
  };

  try {
    for (const candidate of candidates) {
      const atMs = candidate.frame.atMs;
      await askBefore(atMs, false);
      clock.set(atMs);
      await watcher.offer(candidate);
      framesOffered += 1;
      offeredAt.set(candidate.frame.id, atMs);
      await askBefore(atMs, true);
    }
    while (nextQuestion < ordered.length) {
      const entry = ordered[nextQuestion]!;
      nextQuestion += 1;
      await askQuestion(entry.question, entry.inputIndex);
    }

    const backgroundUsage = watcher.usage();
    const resolved: Answer[] = [];
    for (const [inputIndex, question] of questions.entries()) {
      const answer = answers[inputIndex];
      if (!answer) throw new Error(`No answer was collected for question ${question.id}`);
      const unknown: string[] = [];
      const future: string[] = [];
      for (const frameId of answer.frameIds) {
        const frameAt = offeredAt.get(frameId);
        if (frameAt === undefined) unknown.push(frameId);
        else if (frameAt > question.askedAtMs) future.push(frameId);
      }
      if (unknown.length > 0 || future.length > 0) {
        const parts = [
          future.length > 0
            ? `frames after ${question.askedAtMs} ms [${future.join(", ")}]`
            : undefined,
          unknown.length > 0 ? `unoffered frames [${unknown.join(", ")}]` : undefined,
        ].filter((part): part is string => part !== undefined);
        throw new Error(`Answer for question ${question.id} cites ${parts.join(" and ")}`);
      }
      resolved.push(answer);
    }
    return { answers: resolved, framesOffered, backgroundUsage };
  } finally {
    watcher.close();
  }
}
