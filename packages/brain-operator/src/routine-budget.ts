import type { AssistantMessage } from "@earendil-works/pi-ai";

const MAX_CALLS = 64;
const TOKENS_PER_REQUEST = 16_000;
// The pinned Codex adapter rounds smaller output limits up to 16.
const MIN_OUTPUT = 16;

/** One occurrence, never replenished. Recovery reads its terminal receipt without resuming Pi. */
export class RoutineBudget {
  #calls: number;
  #requests: number;
  #tokens: number;
  /** Set for a run offered no tools, so any tool-use stop fails it. */
  #toolless = false;
  failure?: string;

  constructor(maxCalls = MAX_CALLS) {
    if (!Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > MAX_CALLS)
      throw new Error("Invalid routine tool budget");
    this.#calls = maxCalls;
    this.#requests = maxCalls + 1; // Allow a final report after the last tool.
    this.#tokens = TOKENS_PER_REQUEST * this.#requests;
  }

  /** One request and no tool calls: a toolless run's single answer, capped and never retried. */
  static singleRequest(): RoutineBudget {
    const budget = new RoutineBudget(1);
    budget.#calls = 0;
    budget.#requests = 1;
    budget.#tokens = TOKENS_PER_REQUEST;
    budget.#toolless = true;
    return budget;
  }

  /** Called immediately before streamSimple. The provider may omit the output limit. */
  request(modelMax: number, requested = modelMax) {
    if (this.failure) throw new Error(this.failure);
    if (!this.#requests) this.#stop("Routine request budget exhausted");
    const maxTokens = Math.min(this.#tokens, modelMax, requested);
    if (maxTokens < MIN_OUTPUT) this.#stop("Routine token budget exhausted");
    this.#requests--;
    return { maxTokens, maxRetries: 0 };
  }

  /** Reserve the entire batch before Pi validates, dispatches or retries any call. */
  response({ usage, content, stopReason }: AssistantMessage) {
    if (stopReason === "length") this.#stop("Routine response was truncated");
    // A tool-use stop may carry no parsed call; a toolless run must not complete on it.
    if (this.#toolless && stopReason === "toolUse") this.#stop("Routine tool budget exhausted");
    if (!usage) this.#stop("Routine token usage unavailable");
    // Pi separates cached input and includes reasoning in output. Some replies omit the total.
    const { input, output, reasoning = 0, cacheRead, cacheWrite, totalTokens } = usage;
    const counts = [input, output, reasoning, cacheRead, cacheWrite, totalTokens];
    if (reasoning > output || !counts.every((n) => Number.isSafeInteger(n) && n >= 0))
      this.#stop("Routine token usage unavailable");
    const charge = Math.max(totalTokens, input + output + cacheRead + cacheWrite);
    if (!charge || !Number.isSafeInteger(charge)) this.#stop("Routine token usage unavailable");
    const calls = content.filter((block) => block.type === "toolCall").length;
    this.#tokens -= charge;
    if (this.#tokens < 0 || (calls && this.#tokens < MIN_OUTPUT))
      this.#stop("Routine token budget exhausted");
    if (calls > this.#calls) this.#stop("Routine tool budget exhausted");
    this.#calls -= calls;
  }

  #stop(reason: string): never {
    this.failure = reason;
    throw new Error(reason);
  }
}
