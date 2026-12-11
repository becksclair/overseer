/**
 * Overseer's own brain, behind the neutral operator contract (ADR 0001).
 *
 * Pi (`@earendil-works/pi-agent-core` + `pi-ai`, pinned exactly) stays inside this package: no Pi
 * type appears in its exports. The first driver is the ChatGPT subscription route over SSE.
 * WebSocket stays off until the live transport gate passes.
 */
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import { createModels, type Model, type MutableModels } from "@earendil-works/pi-ai";
import { closeOpenAICodexWebSocketSessions } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { cleanupSessionResources } from "@earendil-works/pi-ai/session-resources";
import {
  idleAbortEventId,
  OperatorBackendError,
  OperatorUnavailableError,
  type OperatorAction,
  type OperatorAvailability,
  type OperatorCatalog,
  type OperatorContract,
  type OperatorDeletionResult,
  type OperatorEvent,
  type OperatorManagerContract,
  type OperatorModelSelection,
  type OperatorResult,
  type OperatorTarget,
  type OperatorThreadMode,
  type OperatorUnavailableReason,
} from "@overseer/operator-contract";
import { FileCredentialStore } from "./credential-store.ts";

/** The provider instance id a model selection must name. */
export const BRAIN_PROVIDER = "openai-codex";

export type BrainOperatorOptions = {
  /** Owner-only credential file. Never `~/.codex/auth.json`. */
  credentialsFile: string;
  systemPrompt: string;
  /** Project id that marks brain targets. */
  projectId?: string;
  /** Replaces the provider endpoint, for loopback tests only. */
  baseUrl?: string;
};

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

let oauthFlowsRegistered = false;

export class BrainOperatorManager implements OperatorManagerContract {
  readonly projectId: string;
  readonly #models: MutableModels;
  readonly #options: BrainOperatorOptions;
  readonly #operators = new Map<string, BrainOperator>();
  #availability: OperatorAvailability = { status: "connecting" };
  #closed = false;

  constructor(options: BrainOperatorOptions) {
    // ADR 0001: a compiled binary cannot resolve Pi's lazy OAuth import without this.
    if (!oauthFlowsRegistered) {
      registerBunOAuthFlows();
      oauthFlowsRegistered = true;
    }
    this.#options = options;
    this.projectId = options.projectId ?? "brain";
    // OAuth only: the codex provider has no environment API-key path to fall back to.
    this.#models = createModels({ credentials: new FileCredentialStore(options.credentialsFile) });
    this.#models.setProvider(openaiCodexProvider());
  }

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    // The brain has no tools yet, so every runtime mode behaves the same.
    _runtimeMode?: OperatorThreadMode,
  ): Promise<OperatorContract> {
    this.#assertOpen();
    const threadId = `${voiceSessionId}/${threadGeneration}`;
    const existing = this.#operators.get(threadId);
    if (existing) return existing;
    const operator = new BrainOperator(
      { projectId: this.projectId, threadId, model },
      {
        models: this.#models,
        model: this.#model(model),
        thinkingLevel: thinkingLevel(model),
        systemPrompt: this.#options.systemPrompt,
        checkAuth: () => this.#checkAuth(),
        onClose: (closed) => {
          if (this.#operators.get(closed.target.threadId) === closed) {
            this.#operators.delete(closed.target.threadId);
          }
        },
      },
    );
    this.#operators.set(threadId, operator);
    return operator;
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    this.#assertOpen();
    const operator = target.projectId === this.projectId && this.#operators.get(target.threadId);
    // Transcripts are not durable yet, so a thread from an earlier daemon cannot be resumed.
    if (!operator) throw new OperatorBackendError(`brain thread ${target.threadId} is not active`);
    return operator;
  }

  async deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    this.#operators.get(target.threadId)?.close();
    return { kind: "verified-absent", target };
  }

  async discard(operator: OperatorContract): Promise<void> {
    this.#operators.get(operator.target.threadId)?.close();
  }

  settleWhenIdle(target: OperatorTarget): void {
    this.#operators.get(target.threadId)?.settleWhenIdle();
  }

  async catalog(search?: string): Promise<OperatorCatalog> {
    const needle = search?.toLowerCase();
    const models = this.#models
      .getModels(BRAIN_PROVIDER)
      .filter(
        (m) =>
          !needle || m.id.toLowerCase().includes(needle) || m.name.toLowerCase().includes(needle),
      );
    return {
      providers: [
        {
          instanceId: BRAIN_PROVIDER,
          displayName: "ChatGPT (Overseer brain)",
          driverKind: "brain",
          models: models.map((m) => ({
            id: m.id,
            label: m.name,
            options: m.reasoning
              ? [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }]
              : [],
          })),
        },
      ],
    };
  }

  availability(): OperatorAvailability {
    return this.#availability;
  }

  async probe(): Promise<void> {
    const unavailable = await this.#checkAuth();
    if (unavailable) throw new OperatorUnavailableError(unavailable);
  }

  /** Daemon shutdown: stop every run and release Pi's per-session resources. */
  close(): void {
    this.#closed = true;
    for (const operator of this.#operators.values()) operator.close();
    closeOpenAICodexWebSocketSessions();
  }

  #assertOpen() {
    if (this.#closed) throw new OperatorBackendError("brain operator manager is closed");
  }

  #model(selection: OperatorModelSelection): Model<any> {
    if (selection.instanceId !== BRAIN_PROVIDER) {
      throw new OperatorBackendError(`brain cannot run ${selection.instanceId} models`);
    }
    const model = this.#models.getModel(BRAIN_PROVIDER, selection.model);
    if (!model) throw new OperatorBackendError(`unknown brain model ${selection.model}`);
    return this.#options.baseUrl ? { ...model, baseUrl: this.#options.baseUrl } : model;
  }

  /** Pre-turn auth (ADR 0001): a missing credential or failed refresh means nothing is sent. */
  async #checkAuth(): Promise<OperatorUnavailableReason | undefined> {
    let reason: OperatorUnavailableReason | undefined;
    try {
      if (!(await this.#models.getAuth(BRAIN_PROVIDER))) reason = "credential-missing";
    } catch (error) {
      reason = /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|timed? ?out/i.test(String(error))
        ? "unreachable"
        : "credential-invalid";
    }
    this.#availability = reason ? { status: "unavailable", reason } : { status: "available" };
    return reason;
  }
}

function thinkingLevel(selection: OperatorModelSelection): ThinkingLevel | undefined {
  const value = selection.options.find((o) => o.id === "reasoningEffort")?.value;
  return THINKING_LEVELS.find((level) => level === value);
}

type OperatorDeps = {
  models: MutableModels;
  model: Model<any>;
  thinkingLevel: ThinkingLevel | undefined;
  systemPrompt: string;
  checkAuth: () => Promise<OperatorUnavailableReason | undefined>;
  onClose: (operator: BrainOperator) => void;
};

class BrainOperator implements OperatorContract {
  readonly target: OperatorTarget;
  readonly #agent: Agent;
  readonly #deps: OperatorDeps;
  readonly #results = new Map<string, Promise<OperatorResult>>();
  readonly #listeners = new Set<(event?: OperatorEvent) => void>();
  #dispatching: Promise<unknown> = Promise.resolve();
  /** Events of the latest run, replayed on `events({ resume: true })`. */
  #run: OperatorEvent[] = [];
  #runs = 0;
  #seq = 0;
  #closed = false;
  /**
   * True from the moment a run starts until Pi is idle again. Pi still reports streaming while
   * it delivers `agent_end`, so its own flag would route a prompt sent after `completed` into
   * the run that is ending.
   */
  #running = false;
  /** Prompts sent with `queue` delivery during a run. Each batch runs after the current one. */
  #queued: AgentMessage[] = [];
  /** Steers handed to Pi during the current run. Any that missed its last turn run next. */
  #steered: AgentMessage[] = [];
  #terminal: OperatorEvent | undefined;
  #idle: Array<() => void> = [];

  constructor(target: OperatorTarget, deps: OperatorDeps) {
    this.target = target;
    this.#deps = deps;
    this.#agent = new Agent({
      initialState: {
        model: deps.model,
        systemPrompt: deps.systemPrompt,
        tools: [],
        ...(deps.thinkingLevel && { thinkingLevel: deps.thinkingLevel }),
      },
      sessionId: target.threadId,
      identity: { attribution: null },
      // SSE until the live WebSocket gate passes.
      streamFn: (m, ctx, options) =>
        deps.models.streamSimple(m, ctx, { ...options, transport: "sse" } as typeof options),
    });
    this.#agent.subscribe((event) => this.#onAgentEvent(event));
  }

  dispatch(action: OperatorAction): Promise<OperatorResult> {
    const cached = this.#results.get(action.commandId);
    if (cached) return cached;
    // One action at a time, so two prompts cannot both find the agent idle.
    const result = this.#dispatching.then(() => this.#attempt(action));
    this.#dispatching = result.catch(() => undefined);
    this.#results.set(action.commandId, result);
    // An unavailable backend received nothing, so the same command may be retried.
    void result.then(
      (r) => r.kind === "rejected" && r.unavailable && this.#results.delete(action.commandId),
      () => this.#results.delete(action.commandId),
    );
    return result;
  }

  async reconcile(commandId: string): Promise<OperatorResult | undefined> {
    return this.#results.get(commandId);
  }

  async events(
    signal?: AbortSignal,
    options?: { resume?: boolean },
  ): Promise<AsyncIterable<OperatorEvent>> {
    // Attach now, not on the first pull, so nothing emitted in between is lost.
    const queue: OperatorEvent[] = options?.resume ? [...this.#run] : [];
    let wake: (() => void) | undefined;
    const listener = (event?: OperatorEvent) => {
      if (event) queue.push(event);
      wake?.();
    };
    const detach = () => this.#listeners.delete(listener);
    this.#listeners.add(listener);
    signal?.addEventListener(
      "abort",
      () => {
        detach();
        wake?.();
      },
      { once: true },
    );
    const closed = () => this.#closed;
    return (async function* () {
      try {
        while (true) {
          if (queue.length) {
            yield queue.shift()!;
            continue;
          }
          if (signal?.aborted || closed()) return;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
        }
      } finally {
        detach();
      }
    })();
  }

  /** Closes once no run is active and nothing is queued behind it. */
  settleWhenIdle(): void {
    if (this.#running) this.#idle.push(() => this.close());
    else this.close();
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#agent.clearAllQueues();
    this.#agent.abort();
    try {
      cleanupSessionResources(this.target.threadId);
    } finally {
      for (const wake of this.#listeners) wake();
      this.#deps.onClose(this);
    }
  }

  async #attempt(action: OperatorAction): Promise<OperatorResult> {
    const { commandId } = action;
    if (this.#closed) return { kind: "rejected", commandId, reason: "brain thread is closed" };
    switch (action.kind) {
      case "prompt": {
        if (action.attachments?.length) {
          return { kind: "rejected", commandId, reason: "the brain does not take attachments yet" };
        }
        const message = userMessage(action.text, action.deviceContext);
        if (this.#running) {
          if (action.delivery === "steer") {
            this.#agent.steer(message);
            this.#steered.push(message);
          } else this.#queued.push(message);
          return { kind: "accepted", commandId };
        }
        const unavailable = await this.#deps.checkAuth();
        if (unavailable) {
          return { kind: "rejected", commandId, reason: "no usable brain credential", unavailable };
        }
        this.#start([message]);
        return { kind: "accepted", commandId };
      }
      case "abort": {
        this.#queued = [];
        this.#steered = [];
        this.#agent.clearAllQueues();
        if (this.#running) this.#agent.abort();
        else {
          this.#emit({
            kind: "cancelled",
            eventId: idleAbortEventId(commandId),
            threadId: this.target.threadId,
          });
        }
        return { kind: "accepted", commandId };
      }
      case "permission":
      case "question":
        return { kind: "rejected", commandId, reason: "the brain has no pending request" };
      case "coordinator-report":
        return { kind: "rejected", commandId, reason: "the brain does not coordinate workers yet" };
    }
  }

  #start(messages: AgentMessage[]) {
    this.#running = true;
    this.#steered = [];
    this.#terminal = undefined;
    void this.#agent.prompt(messages).then(
      () => this.#finish(),
      (error: unknown) => {
        this.#terminal = { kind: "failed", ...this.#ids(), message: String(error) };
        return this.#finish();
      },
    );
  }

  /** Pi is idle: report the run, then start whatever arrived too late for it. */
  async #finish() {
    const transcript = new Set(this.#agent.state.messages);
    const next = [...this.#steered.filter((m) => !transcript.has(m)), ...this.#queued];
    this.#steered = [];
    this.#queued = [];
    this.#agent.clearAllQueues();
    if (this.#terminal) this.#emit(this.#terminal);
    this.#running = false;
    // Abort clears both lists, so anything here arrived after it and still runs.
    if (next.length && !this.#closed) {
      this.#running = true;
      const unavailable = await this.#deps.checkAuth();
      if (!unavailable) return this.#start(next);
      this.#running = false;
      this.#emit({ kind: "failed", ...this.#ids(), message: `brain unavailable (${unavailable})` });
    }
    this.#idle.splice(0).forEach((settle) => settle());
  }

  #onAgentEvent(event: AgentEvent) {
    switch (event.type) {
      case "agent_start":
        this.#runs++;
        this.#run = [];
        return;
      case "tool_execution_start":
        this.#emit({
          kind: "progress",
          ...this.#ids(),
          text: event.toolName,
          itemId: event.toolCallId,
        });
        return;
      case "message_end": {
        const message = event.message;
        if (message.role !== "assistant") return;
        const text = textOf(message);
        if (!text) return;
        const messageID =
          message.responseId ?? `${this.target.threadId}:r${this.#runs}:${this.#seq}`;
        this.#emit({ kind: "assistant-text", ...this.#ids(), messageID, text, finalized: true });
        return;
      }
      case "agent_end": {
        // Emitted once Pi is idle, in #finish.
        const last = event.messages.findLast((m) => m.role === "assistant");
        const messageID = last?.role === "assistant" ? last.responseId : undefined;
        if (last?.role === "assistant" && last.stopReason === "aborted") {
          this.#terminal = { kind: "cancelled", ...this.#ids(), ...(messageID && { messageID }) };
        } else if (last?.role === "assistant" && last.stopReason === "error") {
          this.#terminal = {
            kind: "failed",
            ...this.#ids(),
            message: last.errorMessage ?? "brain run failed",
          };
        } else {
          this.#terminal = { kind: "completed", ...this.#ids(), ...(messageID && { messageID }) };
        }
        return;
      }
    }
  }

  #ids() {
    return {
      eventId: `${this.target.threadId}:r${this.#runs}:e${++this.#seq}`,
      threadId: this.target.threadId,
    };
  }

  #emit(event: OperatorEvent) {
    this.#run.push(event);
    for (const listener of this.#listeners) listener(event);
  }
}

function userMessage(text: string, deviceContext?: string): AgentMessage {
  const content = [{ type: "text" as const, text }];
  if (deviceContext) content.push({ type: "text", text: `Device context: ${deviceContext}` });
  return { role: "user", content, timestamp: Date.now() };
}

function textOf(message: AgentMessage): string {
  if (message.role !== "assistant") return "";
  return message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
}
