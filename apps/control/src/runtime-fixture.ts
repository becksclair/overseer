import { afterEach, expect, onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arrival, until } from "@overseer/test-support";
import type {
  OperatorAction,
  OperatorCatalog,
  OperatorContract,
  OperatorDispatchContext,
  OperatorEvent,
  OperatorManagerContract,
  OperatorModelSelection,
  OperatorResult,
  OperatorThreadMode,
  OperatorTarget,
} from "@overseer/operator-contract";
import {
  ASKED_IN_APP,
  OperatorUnavailableError,
  type OperatorAvailability,
} from "@overseer/operator-contract";
import { T3McpError } from "@overseer/t3-operator";
import {
  DEFAULT_VOICE_SETTINGS,
  type ContextSnapshot,
  type OpenAiSpeechEagerness,
  type OperatorModelChoice,
  type Sources,
  type VoiceLocale,
  type VoiceSettings,
} from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime, type OperatorRuntimeOptions } from "./runtime.ts";
import type {
  Arrival,
  BackgroundTrust,
  FactReach,
  HeardState,
  StandingRule,
  StillUnheard,
} from "@overseer/provider-openai";
import { PhoneLineControlBridge } from "./phone-line-control.ts";
import { BRAIN_PROJECT_ID } from "./operator-drivers.ts";

/** Other folders that a test file makes. It calls `cleanUpRuntimeDatabases` once to remove them. */
export const runtimeTemporaryDirectories: string[] = [];
export const cleanUpRuntimeDatabases = () =>
  afterEach(() => {
    for (const path of runtimeTemporaryDirectories.splice(0))
      rmSync(path, { recursive: true, force: true });
  });

/** In a folder of its own, which goes with the test that asked for it, whether it passed or not. */
export function runtimeDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "overseer-runtime-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "overseer.sqlite");
}

export const OPERATOR_MODEL: OperatorModelSelection = {
  instanceId: DEFAULT_VOICE_SETTINGS.operator.provider_instance_id,
  model: DEFAULT_VOICE_SETTINGS.operator.model,
  options: DEFAULT_VOICE_SETTINGS.operator.options,
};
/** The ledger's binding columns as the runtime records them for a T3 thread. */
export const OPERATOR_BINDING_COLUMNS = {
  providerId: OPERATOR_MODEL.instanceId,
  modelId: OPERATOR_MODEL.model,
  variant: JSON.stringify(OPERATOR_MODEL.options),
} as const;

export class FakeOperator implements OperatorContract {
  readonly target: OperatorTarget;
  readonly actions: OperatorAction[] = [];
  readonly reconciliations = new Map<string, OperatorResult>();
  readonly #events: OperatorEvent[] = [];
  #wake: (() => void) | undefined;
  /** How many times the runtime has subscribed to this operator's events. */
  subscriptions = 0;

  constructor(threadId = "operator-session") {
    this.target = { projectId: "/project", threadId, model: OPERATOR_MODEL };
  }

  /** Runs in place of the sign-in check. The Brain reads late background only after it. */
  signIn: (() => Promise<unknown>) | undefined;

  async dispatch(
    action: OperatorAction,
    context?: OperatorDispatchContext,
  ): Promise<OperatorResult> {
    await this.signIn?.();
    const late = context?.background?.([]);
    this.actions.push(
      late && action.kind === "prompt"
        ? { ...action, background: [action.background, late.text].filter(Boolean).join("\n\n") }
        : action,
    );
    return { kind: "accepted", commandId: action.commandId };
  }

  async reconcile(commandId: string): Promise<OperatorResult | undefined> {
    return this.reconciliations.get(commandId);
  }

  emit(event: OperatorEvent): void {
    this.#events.push(event);
    this.#wake?.();
    this.#wake = undefined;
  }

  async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    this.subscriptions += 1;
    const take = () => this.#events.shift();
    const wait = () =>
      new Promise<void>((resolve) => {
        this.#wake = resolve;
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    return (async function* () {
      for (;;) {
        if (signal?.aborted) return;
        const event = take();
        if (event) {
          yield event;
          continue;
        }
        await wait();
      }
    })();
  }
}

export class FakeOperatorManager implements OperatorManagerContract {
  readonly projectId = "/project";
  readonly operators = new Map<string, FakeOperator>();
  readonly discarded: string[] = [];
  readonly deleted: string[] = [];
  readonly settled: string[] = [];
  readonly deletionKinds = new Map<string, Array<"verified-absent" | "failed" | "indeterminate">>();
  readonly created: Array<{
    voiceSessionId: string;
    threadGeneration: number;
    model: OperatorModelSelection;
    runtimeMode: OperatorThreadMode;
  }> = [];
  readonly #primary: FakeOperator;
  #primaryTaken = false;

  constructor(primary: FakeOperator) {
    this.#primary = primary;
  }

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    this.created.push({ voiceSessionId, threadGeneration, model, runtimeMode });
    // The primary is the first voice session thread; a quiet lane's thread is never it.
    const operator =
      !this.#primaryTaken && !voiceSessionId.endsWith(":background")
        ? this.#primary
        : new FakeOperator(
            threadGeneration === 1
              ? `operator-session-${voiceSessionId}`
              : `operator-session-${voiceSessionId}-g${threadGeneration}`,
          );
    if (operator === this.#primary) this.#primaryTaken = true;
    this.operators.set(operator.target.threadId, operator);
    return operator;
  }

  async bind(target: OperatorTarget): Promise<OperatorContract> {
    if (target.projectId !== this.projectId) throw new Error("binding mismatch");
    const operator =
      this.operators.get(target.threadId) ??
      (this.operators.size === 0 && this.#primary.target.threadId === target.threadId
        ? this.#primary
        : new FakeOperator(target.threadId));
    // A recorded thread with the primary's id takes it even when another object stands in for it.
    if (target.threadId === this.#primary.target.threadId) this.#primaryTaken = true;
    this.operators.set(target.threadId, operator);
    return operator;
  }

  async deleteTarget(target: OperatorTarget) {
    this.deleted.push(target.threadId);
    const kind = this.deletionKinds.get(target.threadId)?.shift() ?? "verified-absent";
    if (kind === "verified-absent") {
      this.operators.delete(target.threadId);
      return { kind, target };
    }
    if (kind === "failed")
      return { kind, target, phase: "pre-delete" as const, reason: "backend rejected deletion" };
    return { kind, target, phase: "verify" as const, reason: "absence verification timed out" };
  }

  async discard(operator: OperatorContract): Promise<void> {
    this.discarded.push(operator.target.threadId);
    this.operators.delete(operator.target.threadId);
  }

  settleWhenIdle(target: OperatorTarget): void {
    this.settled.push(target.threadId);
  }

  async catalog(): Promise<OperatorCatalog> {
    return {
      providers: [
        {
          instanceId: "codex",
          displayName: "Codex",
          models: [{ id: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: [] }],
        },
      ],
    };
  }
}

export function fakeBackgroundReads(manager: OperatorManagerContract, startup = false) {
  const workers = new Map<number, OperatorContract>();
  return {
    unread: startup,
    weather: startup,
    async open({ sessionId, connectionEpoch }) {
      const worker =
        workers.get(connectionEpoch) ??
        (await manager.create(
          `${sessionId}:background`,
          connectionEpoch,
          { instanceId: "fixture-read", model: "fixture", options: [] },
          "approval-required",
          ASKED_IN_APP,
        ));
      workers.set(connectionEpoch, worker);
      return { operator: worker, async close() {} };
    },
  } satisfies NonNullable<Parameters<typeof createOperatorRuntime>[0]["backgroundReads"]>;
}

export const managerFor = (operator: FakeOperator) => new FakeOperatorManager(operator);
/** Starts a runtime whose ledger defaults to T3 for T3-specific fake-operator tests. */
export const createT3OperatorRuntime = async (
  options: Parameters<typeof createOperatorRuntime>[0],
) => {
  const runtime = await createOperatorRuntime(options);
  if (!options.ledger) runtime.ledger.operatorDriver = "t3";
  return runtime;
};

export class DeferredAbortOperator extends FakeOperator {
  #resolveAbort: ((result: OperatorResult) => void) | undefined;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "abort") return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolveAbort = resolve;
    });
  }

  resolveAbort(result: OperatorResult): void {
    if (!this.#resolveAbort) throw new Error("No pending abort dispatch");
    this.#resolveAbort(result);
    this.#resolveAbort = undefined;
  }
}

export class DeferredPromptOperator extends FakeOperator {
  #resolvePrompt: ((result: OperatorResult) => void) | undefined;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "prompt") return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolvePrompt = resolve;
    });
  }

  resolvePrompt(result: OperatorResult): void {
    if (!this.#resolvePrompt) throw new Error("No pending prompt dispatch");
    this.#resolvePrompt(result);
    this.#resolvePrompt = undefined;
  }
}

/**
 * Holds the prompts named in `held` until the test answers them, answers every interrupt with
 * `abortAnswer`, and records each reconciliation it is asked for.
 */
export class HeldSendOperator extends FakeOperator {
  readonly held = new Set(["c1"]);
  abortAnswer: OperatorResult["kind"] = "accepted";
  readonly reconciled: string[] = [];
  readonly reconcileActions: OperatorAction[] = [];
  readonly #prompts = new Map<string, (result: OperatorResult) => void>();

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind === "abort")
      return this.abortAnswer === "accepted"
        ? { kind: "accepted", commandId: action.commandId }
        : { kind: this.abortAnswer, commandId: action.commandId, reason: "T3 did not answer" };
    if (!this.held.has(action.commandId)) return { kind: "accepted", commandId: action.commandId };
    return await new Promise<OperatorResult>((resolve) => {
      this.#prompts.set(action.commandId, resolve);
    });
  }

  answerPrompt(commandId: string, kind: OperatorResult["kind"]): void {
    const resolve = this.#prompts.get(commandId);
    if (!resolve) throw new Error(`No pending prompt ${commandId}`);
    this.#prompts.delete(commandId);
    resolve(
      kind === "accepted"
        ? { kind, commandId }
        : { kind, commandId, reason: kind === "rejected" ? "T3 refused it" : "lost the reply" },
    );
  }

  override async reconcile(
    commandId: string,
    action?: OperatorAction,
  ): Promise<OperatorResult | undefined> {
    if (action) this.reconcileActions.push(action);
    this.reconciled.push(commandId);
    return this.reconciliations.get(commandId);
  }

  sent(): string[] {
    return this.actions.map(({ kind, commandId }) => `${kind}:${commandId}`);
  }
}

export class Inbox {
  readonly socket: WebSocket;
  readonly #messages: Array<Record<string, any>> = [];
  readonly #wakes: Array<() => void> = [];

  private constructor(url: string, headers?: Record<string, string>) {
    this.socket = headers
      ? new (WebSocket as unknown as {
          new (url: string, options: { headers: Record<string, string> }): WebSocket;
        })(url, { headers })
      : new WebSocket(url);
    this.socket.addEventListener("message", (event) => {
      this.#messages.push(JSON.parse(String(event.data)) as Record<string, any>);
      for (const wake of this.#wakes.splice(0)) wake();
    });
  }

  static async open(url: string, headers?: Record<string, string>): Promise<Inbox> {
    const inbox = new Inbox(url, headers);
    await new Promise<void>((resolve) =>
      inbox.socket.addEventListener("open", () => resolve(), { once: true }),
    );
    return inbox;
  }

  async type(type: string): Promise<Record<string, any>> {
    const found = await this.#wait(
      () => this.#messages.find((message) => message.type === type),
      type,
    );
    this.#messages.splice(this.#messages.indexOf(found), 1);
    return found;
  }

  drain(): Array<Record<string, any>> {
    return this.#messages.splice(0);
  }

  async next(): Promise<Record<string, any>> {
    return this.#wait(() => this.#messages.shift(), "a websocket message");
  }

  async #wait<T>(read: () => T | undefined, what: string): Promise<T> {
    for (;;) {
      const found = read();
      if (found) return found;
      await arrival(new Promise<void>((resolve) => this.#wakes.push(resolve)), what);
    }
  }
}

type Server = { port?: number };

/** Opens a control socket and starts a desktop OpenAI session, `voice-1` unless told otherwise. */
export async function startSession(
  server: Server,
  start: Record<string, unknown> = {},
  headers?: Record<string, string>,
) {
  const inbox = await Inbox.open(`ws://127.0.0.1:${server.port}/v1/control`, headers);
  inbox.socket.send(
    JSON.stringify({
      type: "start",
      sessionId: "voice-1",
      provider: "openai",
      owner: "desktop",
      ...start,
    }),
  );
  return { inbox, session: await inbox.type("session") };
}

/** Starts or ends the OpenAI call of a session, `voice-1` unless told otherwise. */
export const openAiCall = (
  server: Server,
  method: "POST" | "DELETE",
  call: { connectionEpoch: unknown } & Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  fetch(`http://127.0.0.1:${server.port}/v1/openai/calls`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      sessionId: "voice-1",
      ...(method === "POST" ? { sdp: "v=0\r\n" } : {}),
      ...call,
    }),
  });

type Heard = (states: readonly HeardState[]) => void;

export class FakeOpenAiRealtime {
  waitForTurnEligibility?: () => Promise<void>;
  readonly nudges: string[] = [];
  readonly watched: {
    key: string;
    brief: string;
    standing?: StandingRule;
    toSay?: () => string | undefined;
    thisConnectionOnly?: boolean;
    isPassing?: boolean;
    outcomeKnownAt?: number | undefined;
  }[] = [];
  /** The connection that each of these was last given to, by its key. */
  readonly watchedOn = new Map<string, string>();
  /** How far each of these has got, by its key. */
  readonly reached = new Map<string, FactReach>();
  reachOf(_voiceSessionId: string, key: string) {
    return this.reached.get(key);
  }
  noteWatch({
    key,
    brief,
    standing,
    toSay,
    thisConnectionOnly,
    isPassing,
    outcomeKnownAt,
    onGiven,
    providerSessionId,
  }: (typeof this.watched)[number] & { onGiven?: () => void; providerSessionId: string }) {
    this.watchedOn.set(key, providerSessionId);
    this.watched.push({
      key,
      brief,
      ...(standing && { standing }),
      ...(toSay && { toSay }),
      ...(thisConnectionOnly && { thisConnectionOnly }),
      ...(isPassing && { isPassing }),
      ...(outcomeKnownAt !== undefined && { outcomeKnownAt }),
    });
    onGiven?.();
    return true;
  }
  enqueueIdleNudge({
    content,
    onSent,
  }: {
    content: string | (() => string | undefined);
    onSent?: () => void;
  }) {
    const text = typeof content === "string" ? content : content();
    if (!text) return false;
    this.nudges.push(text);
    onSent?.();
    return true;
  }

  readonly created: Array<{
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    speechEagerness?: OpenAiSpeechEagerness;
    persona: {
      effectiveLiveInstructions: string;
      voice: string;
      assistantName?: string;
      language?: VoiceLocale;
    };
    contextSnapshot: ContextSnapshot;
    greetingHint?: string;
    startup?: { sources: Sources };
  }> = [];
  readonly outputs: Array<{
    voiceSessionId: string;
    providerSessionId: string;
    providerCallId: string;
    output: unknown;
    createResponse?: boolean;
    responseInstructions?: string;
    sources?: Sources;
    request?: string;
    isPending?: () => boolean;
    changedSince?: (() => string | undefined) | undefined;
    onGiven?: (arrival: Arrival) => void;
    outcomeKnownAt?: number | undefined;
    readyAt?: number;
  }> = [];
  /** What the device of the call gives her itself. */
  readonly late: StillUnheard["answers"][number][] = [];
  followLateResult(_call: object, result: (typeof this.late)[number]) {
    this.late.push(result);
  }
  /** By output, what learns whether the owner has heard it. */
  readonly heard: (Heard | undefined)[] = [];
  /** Nothing from before a Reset is open any more, and whoever keeps it learns that. */
  forgetConversation(_voiceSessionId: string) {
    for (const learns of this.heard) learns?.(["settled"]);
  }
  connected = true;
  closed = false;
  providerSessionId = "rtc_voice_1";
  readonly closedCalls: string[] = [];
  readonly activeSessions = new Set<string>();
  #wake: (() => void) | undefined;

  async createCall(input: {
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    speechEagerness?: OpenAiSpeechEagerness;
    persona: {
      effectiveLiveInstructions: string;
      voice: string;
      assistantName?: string;
      language?: VoiceLocale;
    };
    contextSnapshot: ContextSnapshot;
    greetingHint?: string;
  }) {
    if (this.activeSessions.has(input.voiceSessionId)) throw new Error("call already active");
    this.activeSessions.add(input.voiceSessionId);
    this.created.push(input);
    return { answerSdp: "v=0\r\nanswer", providerSessionId: this.providerSessionId };
  }

  async waitUntilConnected(
    input: { voiceSessionId: string; providerSessionId: string },
    _timeoutMs?: number,
  ): Promise<void> {
    if (input.voiceSessionId !== "voice-1" || input.providerSessionId !== "rtc_voice_1")
      throw new Error("fencing failure");
    if (!this.activeSessions.has(input.voiceSessionId)) throw new Error("provider call is closed");
    if (this.connected) return;
    await new Promise<void>((resolve) => {
      this.#wake = resolve;
    });
  }

  reconnect(): void {
    this.connected = true;
    this.#wake?.();
    this.#wake = undefined;
  }

  isCallActive(input: { voiceSessionId: string; providerSessionId: string }): boolean {
    return (
      input.providerSessionId === "rtc_voice_1" && this.activeSessions.has(input.voiceSessionId)
    );
  }

  async sendFunctionOutput(input: {
    voiceSessionId: string;
    providerSessionId: string;
    providerCallId: string;
    output: unknown;
    createResponse?: boolean;
    responseInstructions?: string;
    beforeTold?: () => void;
    onHeard?: Heard;
    onTold?: () => void;
  }): Promise<void> {
    if (!this.connected) throw new Error("unavailable before send");
    const { beforeTold, onHeard, onTold: _, ...output } = input;
    beforeTold?.();
    this.outputs.push(output);
    // The gateway follows whatever has words, from the moment she was given it.
    const { summary, message, reason } = output.output as Record<string, unknown>;
    const isFollowed = Boolean(summary || message || reason);
    this.heard.push(isFollowed ? onHeard : undefined);
    if (isFollowed) onHeard?.([]);
  }

  looksObserver?: Parameters<
    NonNullable<NonNullable<OperatorRuntimeOptions["openAiRealtime"]>["setLooksObserver"]>
  >[0];
  setLooksObserver(observer: FakeOpenAiRealtime["looksObserver"]) {
    this.looksObserver = observer;
  }

  closeAll(): void {
    this.closed = true;
    this.activeSessions.clear();
  }

  closeCall(voiceSessionId: string): void {
    this.closedCalls.push(voiceSessionId);
    this.activeSessions.delete(voiceSessionId);
  }

  readonly backgrounds: Array<{
    voiceSessionId: string;
    providerSessionId: string;
    brief: string;
    trust?: BackgroundTrust;
    sources?: Sources;
    isCurrent?: () => boolean;
    onSent?: () => void;
  }> = [];

  addBackground(input: { voiceSessionId: string; providerSessionId: string; brief: string }) {
    this.backgrounds.push(input);
  }
}

export function taskCommand(sessionId: string, connectionEpoch: number, commandId: string) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    taskId: "task-1",
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-27T12:00:00.000Z",
    type: "TaskSteer",
    payload: { instruction: "Report readiness" },
  } as const;
}

export function resetCommand(
  sessionId: string,
  connectionEpoch: number,
  commandId = "reset-command",
  threadGeneration = 1,
  contextEpoch = 1,
) {
  return {
    protocolVersion: 1,
    sessionId,
    provider: "openai",
    connectionEpoch,
    eventId: `event-${commandId}`,
    commandId,
    source: "desktop",
    ingestionPolicy: "eligible",
    createdAt: "2026-07-28T08:00:00.000Z",
    type: "SessionReset",
    payload: {
      expectedThreadGeneration: threadGeneration,
      expectedContextEpoch: contextEpoch,
    },
  } as const;
}

export function binding(sessionId: string, opencodeSessionId = "operator-session") {
  return {
    voiceSessionId: sessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId,
    directory: "/project",
    agent: "overseer",
    ...OPERATOR_BINDING_COLUMNS,
  } as const;
}

export function androidCallTransport(
  runtime: Awaited<ReturnType<typeof createOperatorRuntime>>,
  sessionId = "voice-1",
) {
  let socket: Inbox | undefined;
  const control = async (
    type: "start" | "resume",
    voiceCallId?: string,
    callDevice?: { kind: "phone" | "watch" | "ipad"; name?: string },
  ) => {
    socket?.socket.close();
    socket = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    socket.socket.send(
      JSON.stringify({
        type,
        sessionId,
        owner: "android",
        provider: "openai",
        voiceCallId,
        callDevice,
      }),
    );
    return Number((await socket.type("session")).connectionEpoch);
  };
  const call = (
    method: "POST" | "DELETE",
    connectionEpoch: number,
    voiceCallId?: string,
    options: {
      reason?: "media-recovery";
      device?: string;
      sessionChannel?: "phone_call" | "standard";
    } = {},
  ) =>
    fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
      method,
      headers: { "Content-Type": "application/json", authorization: options.device ?? "phone" },
      body: JSON.stringify({
        sessionId,
        connectionEpoch,
        voiceCallId,
        reason: options.reason,
        ...(options.sessionChannel ? { sessionChannel: options.sessionChannel } : {}),
        sdp: "v=0\r\n",
      }),
    });
  return {
    control,
    call,
    nextDelivery: () => socket!.type("client.delivery"),
    send: (command: unknown) => socket!.socket.send(JSON.stringify(command)),
    async dropControl() {
      const live = socket!.socket;
      const closed = new Promise<void>((resolve) =>
        live.addEventListener("close", () => resolve(), { once: true }),
      );
      live.close();
      await closed;
    },
    async close() {
      socket?.socket.close();
      await runtime.close();
    },
  };
}

export async function localCallFixture(
  options: Pick<
    Parameters<typeof createOperatorRuntime>[0],
    | "liveForksEnabled"
    | "fetchLocalWeather"
    | "backgroundReads"
    | "quietPrep"
    | "backgroundChecksEnabled"
    | "whatsappRead"
    | "whatsappEnabled"
    | "judgeWhatsAppReply"
    | "liveContextEnabled"
    | "liveContextPreconnectBudgetMs"
    | "hindsight"
  > & { startupReads?: boolean },
  driver: "t3" | "brain" = "t3",
  surface: "phone" | "ipad" | "watch" = "phone",
  behavior: { sessionChannel?: "phone_call" | "standard"; personaId?: string } = {},
) {
  const ledger = behavior.personaId
    ? new Ledger(":memory:", {
        ...DEFAULT_VOICE_SETTINGS,
        persona_id: behavior.personaId,
        realtime: {
          ...DEFAULT_VOICE_SETTINGS.realtime,
          voice: "voice_6b249545b0e881918315b31f2c7ba90b",
        },
      })
    : new Ledger(":memory:");
  ledger.operatorDriver = driver;
  const deviceId = crypto.randomUUID();
  const issued = ledger.createAndroidEnrollmentTicket({
    origin: "https://overseer.example.test/",
    displayName: "Phone",
  });
  ledger.enrollAndroidDevice({
    ticket: JSON.parse(issued.payload).ticket,
    deviceId,
    credential: "a".repeat(43),
    displayName: "Phone",
  });
  const operator = new FakeOperator();
  if (driver === "brain") operator.target.projectId = BRAIN_PROJECT_ID;
  const manager = managerFor(operator);
  const gateway = Object.assign(new FakeOpenAiRealtime(), {
    recordCallsEnabled: options.liveForksEnabled === true,
  });
  const runtime = await createOperatorRuntime({
    ledger,
    operators: manager,
    openAiRealtime: gateway,
    backgroundReads: fakeBackgroundReads(manager, options.startupReads),
    authenticate: () => ({ kind: "device", deviceId }),
    ...(behavior.sessionChannel === "phone_call"
      ? { phoneLineControl: new PhoneLineControlBridge({ authorizedDeviceId: deviceId }) }
      : {}),
    ...options,
  });
  const { call } = androidCallTransport(runtime);
  let socket: Inbox | undefined;
  const begin = async (type: "start" | "resume" = "start") => {
    socket?.socket.close();
    const inbox = (socket = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`));
    const voiceCallId = crypto.randomUUID();
    inbox.socket.send(
      JSON.stringify({
        type,
        sessionId: "voice-1",
        provider: "openai",
        owner: "android",
        voiceCallId,
        ...(surface === "ipad"
          ? { callDevice: { kind: "ipad", name: "Tablet", timeZone: "Europe/Madrid" } }
          : surface === "watch"
            ? { callDevice: { kind: "watch", name: "Watch" } }
            : { phoneActions: 1 }),
        callLocality: 1,
      }),
    );
    const { connectionEpoch } = await inbox.type("session");
    const action = await inbox.type("phone.action");
    expect(action.action.kind).toBe("local_context");
    const reply = async (result: Record<string, unknown>) => {
      inbox.socket.send(
        JSON.stringify({
          type: "phone.result",
          requestId: action.requestId,
          sessionId: "voice-1",
          connectionEpoch,
          result,
        }),
      );
      // A reply on the same socket fences handling of the preceding result.
      inbox.socket.send("not-json");
      await inbox.type("error");
    };
    return {
      signal: (method: "POST" | "DELETE") =>
        call(
          method,
          connectionEpoch,
          voiceCallId,
          method === "POST" && behavior.sessionChannel
            ? { sessionChannel: behavior.sessionChannel }
            : {},
        ),
      reply,
      async located() {
        const observedAt = new Date().toISOString();
        await reply({
          status: "local_context",
          locality: "Test Borough",
          observedAt,
          weatherCenter: { latitude: 34.2, longitude: 123.4 },
        });
        return observedAt;
      },
      async replyToRefresh(result: Record<string, unknown>) {
        const refresh = await inbox.type("phone.action");
        expect(refresh.action.kind).toBe("local_context");
        inbox.socket.send(
          JSON.stringify({
            type: "phone.result",
            requestId: refresh.requestId,
            sessionId: "voice-1",
            connectionEpoch,
            result,
          }),
        );
      },
      async sharing(enabled: boolean) {
        inbox.socket.send(
          JSON.stringify({ type: "call.location", sessionId: "voice-1", connectionEpoch, enabled }),
        );
        inbox.socket.send("not-json");
        await inbox.type("error");
      },
      async motion(
        value: unknown,
        envelope: { sessionId?: string; connectionEpoch?: number } = {},
      ) {
        inbox.socket.send(
          JSON.stringify({
            type: "call.motion",
            sessionId: envelope.sessionId ?? "voice-1",
            connectionEpoch: envelope.connectionEpoch ?? connectionEpoch,
            motion: value,
          }),
        );
        inbox.socket.send("not-json");
        await inbox.type("error");
      },
    };
  };
  return {
    runtime,
    gateway,
    operator,
    manager,
    begin,
    ledger,
    async close() {
      socket?.socket.close();
      await runtime.close();
    },
  };
}

export const operatorReply = (
  operator: FakeOperator,
  eventId: string,
  text: string,
  lastPromptId?: string,
  sources?: Sources,
) =>
  operator.emit({
    kind: "assistant-text",
    eventId,
    threadId: operator.target.threadId,
    messageID: eventId,
    text,
    finalized: true,
    ...(lastPromptId !== undefined && { lastPromptId }),
    ...(sources && { sources }),
  });
export const operatorFail = (operator: FakeOperator, eventId: string, message = "T3 run failed") =>
  operator.emit({ kind: "failed", eventId, threadId: operator.target.threadId, message });
export const operatorFinish = (operator: FakeOperator, eventId: string) =>
  operator.emit({ kind: "completed", eventId, threadId: operator.target.threadId });

export type SpokenBefore = {
  role: "user" | "assistant";
  text: string;
  startMs: number;
  spokenOver?: true;
  isRequest?: true;
};

/** A voice session with one delegated task running on the fake operator. */
export async function voiceTask(
  operator: FakeOperator,
  options: Partial<Parameters<typeof createOperatorRuntime>[0]> = {},
  onRuntime?: (runtime: Awaited<ReturnType<typeof createT3OperatorRuntime>>) => void,
  start: Record<string, unknown> = {},
  /** Names the app that connects, for requests that have to come from the same one. */
  clientId?: string,
  /** What was said on the call before the job was handed over. They made the request in `isRequest`. */
  before: readonly SpokenBefore[] = [],
) {
  const openAiRealtime = new FakeOpenAiRealtime();
  const operators = options.operators ?? managerFor(operator);
  const runtime = await createT3OperatorRuntime({
    operators,
    backgroundReads: fakeBackgroundReads(operators),
    openAiRealtime,
    ...options,
  });
  onRuntime?.(runtime);
  const inbox = await Inbox.open(
    `ws://127.0.0.1:${runtime.port}/v1/control`,
    clientId ? { "x-client-id": clientId } : undefined,
  );
  inbox.socket.send(
    JSON.stringify({
      type: "start",
      sessionId: "voice-1",
      provider: "openai",
      owner: "desktop",
      ...start,
    }),
  );
  const session = await inbox.type("session");
  await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      sessionId: "voice-1",
      connectionEpoch: session.connectionEpoch,
      sdp: "v=0\r\n",
    }),
  });
  const voiceCall = {
    voiceSessionId: "voice-1",
    providerSessionId: "rtc_voice_1",
    providerCallId: "delegate-call",
  };
  const { voiceSessionId, providerSessionId } = voiceCall;
  for (const { isRequest: _, ...turn } of before)
    runtime.recordVoiceTurn({ voiceSessionId, providerSessionId, sources: [], ...turn });
  await runtime.handleOpenAiFunctionCall({
    ...voiceCall,
    name: "delegate_to_operator",
    instruction: "Count the files and name the branch",
    ...(before.length && {
      said: before.flatMap(({ isRequest, role, startMs }) =>
        isRequest ? [{ providerSessionId, role, startMs }] : [],
      ),
    }),
  });
  await until(() => operator.actions.length === 1);
  const types = () => runtime.ledger.replay("voice-1", 0).events.map(({ type }) => type);
  const close = async () => {
    inbox.socket.close();
    await runtime.close();
  };
  return { runtime, openAiRealtime, voiceCall, types, close, inbox, session };
}

/** A T3 thread that fails to subscribe while T3 Code is down, and records each subscription. */
export class SwitchableOperator extends FakeOperator {
  available = true;
  readonly resumes: boolean[] = [];

  override async events(
    signal?: AbortSignal,
    options?: { resume?: boolean },
  ): Promise<AsyncIterable<OperatorEvent>> {
    if (!this.available)
      throw new T3McpError("T3 Code is not reachable", "definite", "unreachable");
    this.resumes.push(options?.resume === true);
    return super.events(signal);
  }
}

/** The lazy manager's behavior: it throws OperatorUnavailableError until T3 Code returns. */
export class SwitchableManager extends FakeOperatorManager {
  readonly #operator: SwitchableOperator;
  /** T3 is up but refuses the recorded thread. */
  refuseThreads = false;

  constructor(operator: SwitchableOperator) {
    super(operator);
    this.#operator = operator;
  }

  availability(): OperatorAvailability {
    return this.#operator.available
      ? { status: "available" }
      : { status: "unavailable", reason: "unreachable" };
  }

  /** How many times the runtime asked T3 Code whether it answers. */
  probes = 0;

  async probe(): Promise<void> {
    this.probes += 1;
    if (!this.#operator.available) throw new OperatorUnavailableError("unreachable");
  }

  override async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    if (!this.#operator.available) throw new OperatorUnavailableError("unreachable");
    return super.create(voiceSessionId, threadGeneration, model, runtimeMode);
  }

  override async bind(target: OperatorTarget): Promise<OperatorContract> {
    if (!this.#operator.available) throw new OperatorUnavailableError("unreachable");
    if (this.refuseThreads) throw new T3McpError("thread not found", "definite", "not_found");
    return super.bind(target);
  }
}

/** Resumes the recovered session `voice-1` over the control socket. */
export async function resumeRecovered(port: number | undefined) {
  const inbox = await Inbox.open(`ws://127.0.0.1:${port}/v1/control`);
  inbox.socket.send(
    JSON.stringify({ type: "resume", sessionId: "voice-1", provider: "openai", owner: "desktop" }),
  );
  const session = await inbox.type("session");
  return { inbox, session };
}

export function cancelTask(connectionEpoch: number) {
  return {
    ...taskCommand("voice-1", connectionEpoch, "cancel"),
    type: "TaskCancel",
    payload: { reason: "Stop" },
  };
}

/** Holds the next thread creation until the test releases it. */
export class GatedCreateManager extends FakeOperatorManager {
  gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  creating = 0;

  override async create(
    voiceSessionId: string,
    threadGeneration: number,
    model: OperatorModelSelection,
    runtimeMode: OperatorThreadMode,
  ): Promise<OperatorContract> {
    this.creating += 1;
    await this.gate?.promise;
    return super.create(voiceSessionId, threadGeneration, model, runtimeMode);
  }

  /** The model each thread was configured with. */
  readonly models = new Map<string, OperatorModelChoice>();

  async threadModel(threadId: string, choice?: OperatorModelChoice) {
    if (!this.operators.has(threadId)) throw new Error(`unknown thread ${threadId}`);
    if (choice) this.models.set(threadId, choice);
    return (
      this.models.get(threadId) ?? {
        instanceId: OPERATOR_MODEL.instanceId,
        model: OPERATOR_MODEL.model,
      }
    );
  }
}

/** Delegates a further task on `voice-1`, with its own task id. */
export function delegateAnother(inbox: Inbox, connectionEpoch: number, commandId: string) {
  inbox.socket.send(
    JSON.stringify({
      ...taskCommand("voice-1", connectionEpoch, commandId),
      taskId: `task-${commandId}`,
    }),
  );
}

/** The control socket's answer to `commandId`: its receipt, or the error that refused it. */
export async function answerTo(inbox: Inbox, commandId: string) {
  for (;;) {
    const message = await inbox.next();
    if (message.commandId === commandId && (message.type === "command" || message.type === "error"))
      return message;
  }
}

export const settle = async () => {
  for (let i = 0; i < 5; i++) await Bun.sleep(0);
};
