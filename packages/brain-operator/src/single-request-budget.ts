import type { AssistantMessage } from "@earendil-works/pi-ai";

const TOKENS = 16_000;

/** For a run that answers once, without tools: one request, capped and never retried. */
export class SingleRequestBudget {
  #isSpent = false;
  failure?: string;

  /** Called immediately before streamSimple. The provider may omit the output limit. */
  request(modelMax: number, requested = modelMax) {
    if (this.failure) throw new Error(this.failure);
    if (this.#isSpent) this.#stop("Routine request budget exhausted");
    this.#isSpent = true;
    return { maxTokens: Math.min(TOKENS, modelMax, requested), maxRetries: 0 };
  }

  /** Checked before Pi validates or dispatches any call. */
  response({ usage, content, stopReason }: AssistantMessage) {
    if (stopReason === "length") this.#stop("Routine response was truncated");
    // A tool-use stop may carry no parsed call.
    if (stopReason === "toolUse" || content.some((block) => block.type === "toolCall"))
      this.#stop("Routine tool budget exhausted");
    if (!usage) this.#stop("Routine token usage unavailable");
    // Pi separates cached input and includes reasoning in output. Some replies omit the total.
    const { input, output, reasoning = 0, cacheRead, cacheWrite, totalTokens } = usage;
    const counts = [input, output, reasoning, cacheRead, cacheWrite, totalTokens];
    if (reasoning > output || !counts.every((n) => Number.isSafeInteger(n) && n >= 0))
      this.#stop("Routine token usage unavailable");
    const charge = Math.max(totalTokens, input + output + cacheRead + cacheWrite);
    if (!charge || !Number.isSafeInteger(charge)) this.#stop("Routine token usage unavailable");
    if (charge > TOKENS) this.#stop("Routine token budget exhausted");
  }

  #stop(reason: string): never {
    this.failure = reason;
    throw new Error(reason);
  }
}
