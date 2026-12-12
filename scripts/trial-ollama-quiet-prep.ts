import type { OperatorModelSelection } from "../packages/operator-contract/src/index.ts";
import { type QuietPrepBrain, runQuietPrepChild } from "../apps/control/src/quiet-prep.ts";

export const QUIET_PREP_TRIAL_MODELS = ["glm-5.3", "deepseek-v4.1-flash"] as const;
export type QuietPrepTrialModel = (typeof QUIET_PREP_TRIAL_MODELS)[number];

/** A fixed, synthetic conversation: one line holds the detail a later turn needs. */
export const QUIET_PREP_TRIAL_CONVERSATION = [
  "User: Can you help me plan the week?",
  "Assistant: Sure. What do you have so far?",
  "User: The team review moved to Thursday at 3:30 in room B12.",
  "Assistant: Got it. Anything else?",
  "User: No, that's the only change.",
].join("\n");
/** The exact quote a useful answer keeps from it. */
export const QUIET_PREP_TRIAL_QUOTE = "The team review moved to Thursday at 3:30 in room B12.";

type Leg = { model: QuietPrepTrialModel } & (
  | { outcome: "matched"; completeMs: number }
  | { outcome: "mismatch" | "empty" | "timeout" | "failed" | "cancelled" }
);

const selection = (model: QuietPrepTrialModel): OperatorModelSelection => ({
  instanceId: "ollama-cloud",
  model,
  options: [{ id: "reasoningEffort", value: "low" }],
});
/** The longest delay a timer can hold. */
const MAX_TIMER_MS = 2_147_483_647;
const expectedLine = `From the conversation: "${QUIET_PREP_TRIAL_QUOTE}" (conversation)`;

/**
 * Times one toolless quietPrep child per model, in the order given, each on `brain` (an
 * `OllamaCloudChildManager` the caller built with its own credential) at static low effort on the
 * same synthetic excerpt. One request per model, never retried.
 *   await compareQuietPrep(manager, { order: ["glm-5.3", "deepseek-v4.1-flash"], timeoutMs: 20_000 })
 * `completeMs` runs from the child's start to its complete, grounded answer, and is kept only when
 * that answer includes the expected quote. A leg past `timeoutMs` is abandoned and its answer
 * ignored. After `signal` aborts, the current leg is cancelled and no further leg starts. Results
 * never carry the excerpt, the answer or a provider error. No time-to-first-token, tool or quality
 * claim follows from them.
 */
export async function compareQuietPrep(
  brain: QuietPrepBrain,
  trial: {
    order: readonly [QuietPrepTrialModel, QuietPrepTrialModel];
    timeoutMs: number;
    signal?: AbortSignal;
  },
  now = () => performance.now(),
): Promise<Leg[]> {
  const { timeoutMs, signal } = trial;
  // A copy, so the order cannot change while a leg runs.
  const order = Array.isArray(trial.order) ? [...trial.order] : [];
  if (
    order.length !== QUIET_PREP_TRIAL_MODELS.length ||
    new Set(order).size !== order.length ||
    !order.every((model) => QUIET_PREP_TRIAL_MODELS.includes(model)) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TIMER_MS
  )
    throw new Error("A trial times each model once, within a positive whole timeout");

  const legs: Leg[] = [];
  for (const model of order) {
    if (signal?.aborted) break;
    legs.push(await timeLeg(brain, model, timeoutMs, signal, now));
  }
  return legs;
}

async function timeLeg(
  brain: QuietPrepBrain,
  model: QuietPrepTrialModel,
  timeoutMs: number,
  caller: AbortSignal | undefined,
  now: () => number,
): Promise<Leg> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, deadline]) : deadline;
  // The child can wait on a credential read that `signal` does not reach; the leg ends at the
  // signal regardless, and the child, refused at admission, settles on its own.
  const ended = Promise.withResolvers<"ended">();
  const end = () => ended.resolve("ended");
  signal.addEventListener("abort", end, { once: true });
  const start = now();
  let result: Awaited<ReturnType<typeof runQuietPrepChild>> | "ended";
  try {
    const child = runQuietPrepChild({
      brain,
      model: selection(model),
      conversation: QUIET_PREP_TRIAL_CONVERSATION,
      earlierBriefs: [],
      signal,
      // A trial has no call or owner to change; `signal` alone ends the leg.
      current: () => true,
    });
    child.catch(() => {});
    result = signal.aborted ? "ended" : await Promise.race([child, ended.promise]);
  } catch {
    return { model, outcome: signal.aborted ? stopped(caller) : "failed" };
  } finally {
    signal.removeEventListener("abort", end);
  }
  const completeMs = now() - start;
  // An answer that arrives as the leg ends is late: it is not timed.
  if (result === "ended" || signal.aborted || completeMs >= timeoutMs)
    return { model, outcome: stopped(caller) };
  if (!result.completed) return { model, outcome: "failed" };
  if (!result.brief) return { model, outcome: "empty" };
  if (!result.brief.split("\n").includes(expectedLine)) return { model, outcome: "mismatch" };
  return { model, outcome: "matched", completeMs };
}

const stopped = (caller: AbortSignal | undefined) => (caller?.aborted ? "cancelled" : "timeout");
