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

const noRedirectFetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  fetch(input, { ...init, redirect: "error" })) as typeof fetch;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The endpoint override exists for loopback test fixtures only; anything else could leak the credential. */
function assertLoopback(baseUrl: string) {
  let host: string | undefined;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    // Reported below as a non-loopback override.
  }
  if (host === undefined || !LOOPBACK_HOSTS.has(host)) {
    throw new Error("brain baseUrl override must point at a loopback host");
  }
}

export class BrainOperatorManager implements OperatorManagerContract {
  readonly projectId: string;
  readonly #models: MutableModels;
  readonly #options: BrainOperatorOptions;
  readonly #operators = new Map<string, BrainOperator>();
  readonly #created = new WeakSet<BrainOperator>();
  #availability: OperatorAvailability = { status: "connecting" };
  #closed = false;

  constructor(options: BrainOperatorOptions) {
    // ADR 0001: a compiled binary cannot resolve Pi's lazy OAuth import without this.
    if (!oauthFlowsRegistered) {
      registerBunOAuthFlows();
      oauthFlowsRegistered = true;
    }
    if (options.baseUrl !== undefined) assertLoopback(options.baseUrl);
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
    let existing = this.#operators.get(threadId);
    // Wait for a closing thread, so one thread ID never has two live operators.
    while (existing?.closing) {
      await existing.closing;
      this.#assertOpen();
      existing = this.#operators.get(threadId);
    }
    if (existing) return existing;
    // From here to the insert nothing awaits, so concurrent creates share one operator.
    const operator = new BrainOperator(
      { projectId: this.projectId, threadId, model },
      {
        models: this.#models,
        model: this.#model(model),
        thinkingLevel: thinkingLevel(model),
        systemPrompt: this.#options.systemPrompt,
        checkAuth: () => this.#checkAuth(),
        // A loopback override must not be redirected elsewhere with the prompt and token.
        fetch: this.#options.baseUrl ? noRedirectFetch : undefined,
        onClose: (closed) => {
          if (this.#operators.get(closed.target.threadId) === closed) {
            this.#operators.delete(closed.target.threadId);
          }
        },
      },
    );
    this.#operators.set(threadId, operator);
    this.#created.add(operator);
    return operator;
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    this.#assertOpen();
    const operator = this.#own(target);
    // Transcripts are not durable yet, so a thread from an earlier daemon cannot be resumed.
    if (!operator) throw new OperatorBackendError(`brain thread ${target.threadId} is not active`);
    return operator;
  }

  async deleteTarget(target: OperatorTarget): Promise<OperatorDeletionResult> {
    // Another backend's thread is not this manager's to delete or to vouch for.
    if (target.projectId !== this.projectId) {
      return { kind: "failed", target, phase: "pre-delete", reason: "not a brain thread" };
    }
    await this.#own(target)?.close();
    return { kind: "verified-absent", target };
  }

  async discard(operator: OperatorContract): Promise<void> {
    // Only the exact instance: a late discard of an old one leaves its replacement alone.
    if (operator instanceof BrainOperator && this.#created.has(operator)) await operator.close();
  }

  settleWhenIdle(target: OperatorTarget): void {
    this.#own(target)?.settleWhenIdle();
  }

  #own(target: OperatorTarget): BrainOperator | undefined {
    return target.projectId === this.projectId ? this.#operators.get(target.threadId) : undefined;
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

  /**
   * Stops every run this manager owns and releases their Pi session resources. Process-wide
   * transport teardown belongs to final daemon shutdown, not to this reusable manager.
   */
  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#operators.values()].map((operator) => operator.close()));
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
      const resolved = await this.#models.getAuth(BRAIN_PROVIDER);
      if (!resolved) reason = "credential-missing";
      // Pi resolves a stored OAuth record even when its access token is empty.
      else if (!resolved.auth.apiKey) reason = "credential-invalid";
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
  fetch: typeof globalThis.fetch | undefined;
  onClose: (operator: BrainOperator) => void;
};

class BrainOperator implements OperatorContract {
  /**
   * Pi's session key for this instance. Unique, so per-session cleanup never reaches another
   * manager or a replacement instance that reuses the same logical thread ID.
   */
  readonly #sessionId = crypto.randomUUID();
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
  /** True while a Pi prompt is in flight, so an abort can reach it. */
  #piRun = false;
  /** Aborts dispatched so far; prompts dispatched before the latest one are not admitted. */
  #aborts = 0;
  /** Set once close has settled the run and published its terminal event. */
  #ended = false;
  /** Whether the current run produced any assistant text. */
  #sawText = false;
  /** Work waiting for the current run, FIFO. Each batch becomes its own run. */
  #queued: AgentMessage[][] = [];
  /** Steers handed to Pi during the current run. Any that missed its last turn run next. */
  #steered: AgentMessage[] = [];
  #terminal: OperatorEvent | undefined;
  #idle: Array<() => void> = [];
  #closing: Promise<void> | undefined;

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
      sessionId: this.#sessionId,
      identity: { attribution: null },
      // SSE until the live WebSocket gate passes.
      streamFn: (m, ctx, options) =>
        deps.models.streamSimple(m, ctx, {
          ...options,
          transport: "sse",
          ...(deps.fetch && { fetch: deps.fetch }),
        } as typeof options),
    });
    this.#agent.subscribe((event) => this.#onAgentEvent(event));
  }

  dispatch(action: OperatorAction): Promise<OperatorResult> {
    const cached = this.#results.get(action.commandId);
    if (cached) return cached;
    let result: Promise<OperatorResult>;
    if (action.kind === "abort") {
      // Abort skips the line: a prompt waiting on its credential check must not delay it.
      result = this.#attempt(action, this.#aborts);
    } else {
      // One action at a time, so two prompts cannot both find the agent idle.
      const epoch = this.#aborts;
      result = this.#dispatching.then(() => this.#attempt(action, epoch));
      this.#dispatching = result.catch(() => undefined);
    }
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
    const onAbort = () => {
      this.#listeners.delete(listener);
      wake?.();
    };
    const detach = () => {
      this.#listeners.delete(listener);
      signal?.removeEventListener("abort", onAbort);
    };
    if (!signal?.aborted) {
      this.#listeners.add(listener);
      signal?.addEventListener("abort", onAbort, { once: true });
    }
    const ended = () => this.#ended;
    const stream = (async function* () {
      try {
        while (true) {
          if (queue.length) {
            yield queue.shift()!;
            continue;
          }
          if (signal?.aborted || ended()) return;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
        }
      } finally {
        detach();
      }
    })();
    // A generator's finally never runs if it is returned before its first pull.
    const finish = stream.return.bind(stream);
    stream.return = (value) => {
      detach();
      return finish(value);
    };
    return stream;
  }

  /**
   * Once no run is active and nothing is queued, releases Pi's per-session resources. The thread
   * stays usable: a later prompt opens a fresh connection.
   */
  settleWhenIdle(): void {
    const release = () => {
      if (!this.#closed && !this.#running) cleanupSessionResources(this.#sessionId);
    };
    if (this.#running) this.#idle.push(release);
    else release();
  }

  /**
   * Aborts and settles this thread's run before releasing its Pi session resources.
   * Only this session is cleaned up; process-wide transport teardown is final daemon shutdown.
   */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  get closing(): Promise<void> | undefined {
    return this.#closing;
  }

  async #close(): Promise<void> {
    this.#closed = true;
    this.#queued = [];
    this.#steered = [];
    this.#agent.clearAllQueues();
    try {
      if (this.#running) {
        const settled = new Promise<void>((resolve) => this.#idle.push(resolve));
        this.#agent.abort();
        await settled;
      }
      cleanupSessionResources(this.#sessionId);
    } finally {
      this.#ended = true;
      for (const wake of this.#listeners) wake();
      this.#deps.onClose(this);
    }
  }

  /** `epoch` is the abort count when the action was dispatched. */
  async #attempt(action: OperatorAction, epoch: number): Promise<OperatorResult> {
    const { commandId } = action;
    if (this.#closed) return { kind: "rejected", commandId, reason: "brain thread is closed" };
    switch (action.kind) {
      case "prompt": {
        if (action.attachments?.length) {
          return { kind: "rejected", commandId, reason: "the brain does not take attachments yet" };
        }
        const message = userMessage(action.text, action.deviceContext);
        // Every prompt is admitted against a usable credential, including steers and queued ones.
        const unavailable = await this.#deps.checkAuth();
        if (unavailable) {
          return { kind: "rejected", commandId, reason: "no usable brain credential", unavailable };
        }
        // The thread may have closed while the credential was checked.
        if (this.#closed) return { kind: "rejected", commandId, reason: "brain thread is closed" };
        // An abort dispatched after this prompt cancels it, even before it was admitted.
        if (epoch !== this.#aborts) {
          return { kind: "rejected", commandId, reason: "cancelled by a later abort" };
        }
        if (!this.#running) this.#start([message]);
        else if (action.delivery === "steer" && this.#piRun) {
          this.#agent.steer(message);
          this.#steered.push(message);
        } else this.#queued.push([message]);
        return { kind: "accepted", commandId };
      }
      case "abort": {
        this.#aborts++;
        this.#queued = [];
        this.#steered = [];
        this.#agent.clearAllQueues();
        if (this.#piRun) this.#agent.abort();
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
    this.#piRun = true;
    this.#sawText = false;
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
    this.#piRun = false;
    const transcript = new Set(this.#agent.state.messages);
    const missed = this.#steered.filter((m) => !transcript.has(m));
    this.#steered = [];
    this.#agent.clearAllQueues();
    // Steers that missed the last turn go first; queued prompts follow one run at a time.
    if (missed.length) this.#queued.unshift(missed);
    if (this.#terminal) this.#emit(this.#terminal);
    // Still "running" while the credential is checked, so new prompts queue behind this work.
    while (this.#queued.length && !this.#closed) {
      const unavailable = await this.#deps.checkAuth();
      // Taken only now: an abort or close during the check has already emptied the queue.
      const next = this.#queued.shift();
      if (!next || this.#closed) break;
      if (!unavailable) return this.#start(next);
      // Each accepted batch gets its own outcome; later ones check the credential again.
      this.#emit({ kind: "failed", ...this.#ids(), message: `brain unavailable (${unavailable})` });
    }
    this.#running = false;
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
        // Text cut short by an abort or error is not a finalized answer.
        if (message.stopReason === "aborted" || message.stopReason === "error") return;
        const text = textOf(message);
        if (!text) return;
        this.#sawText = true;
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
        } else if (!this.#sawText) {
          this.#terminal = {
            kind: "failed",
            ...this.#ids(),
            message: "The brain finished without a reply",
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
