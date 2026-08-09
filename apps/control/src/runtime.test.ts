import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPERATOR_PROFILES,
  type OpenCodeOperatorManagerContract,
  type OpenCodeOperatorInterface,
  type OperatorAction,
  type OperatorEvent,
  type OperatorPersona,
  type OperatorResult,
  type OperatorTarget,
  type OperatorThinkingEffort,
} from "@overseer/opencode-operator";
import { loadBundledPersonas } from "@overseer/personas";
import type { ContextSnapshot, VoiceSettings } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { createOperatorRuntime } from "./runtime.ts";
import { encodeCoordinatorWorkerReport } from "./coordinator-worker-report.ts";

const runtimeTemporaryDirectories: string[] = [];
afterEach(() => {
  for (const path of runtimeTemporaryDirectories.splice(0))
    rmSync(path, { recursive: true, force: true });
});

describe("production coding lease runtime binding", () => {
  test("claims the actual bootstrap session and binds the internally created OpenCode identity", async () => {
    const manager = managerFor(new FakeOperator("opencode-owned"));
    const calls: string[] = [];
    const runtime = await createOperatorRuntime({
      operators: manager,
      productionCodingLeases: {
        async claim(credential, voiceSessionId) {
          calls.push(`claim:${credential}:${voiceSessionId}`);
        },
        async bind(credential, voiceSessionId, opencodeSessionId) {
          calls.push(`bind:${credential}:${voiceSessionId}:${opencodeSessionId}`);
        },
        async rollback(credential, voiceSessionId, opencodeSessionId) {
          calls.push(`rollback:${credential}:${voiceSessionId}:${opencodeSessionId ?? "none"}`);
        },
      },
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      const credential = "lease-credential-with-at-least-thirty-two-characters";
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-owned",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
          productionCodingLease: credential,
        }),
      );
      expect(await inbox.type("session")).toMatchObject({ sessionId: "voice-owned" });
      expect(calls).toEqual([
        `claim:${credential}:voice-owned`,
        `bind:${credential}:voice-owned:opencode-owned`,
      ]);
      expect(runtime.ledger.operatorBinding("voice-owned")?.opencodeSessionId).toBe(
        "opencode-owned",
      );
    } finally {
      inbox.socket.close();
      await runtime.close();
    }
  });

  test("rolls back the exact claim and discards the provider session when binding fails", async () => {
    const manager = managerFor(new FakeOperator("opencode-failed"));
    const rollbacks: unknown[] = [];
    const runtime = await createOperatorRuntime({
      operators: manager,
      productionCodingLeases: {
        async claim() {},
        async bind() {
          throw new Error("identity fence rejected");
        },
        async rollback(credential, voiceSessionId, opencodeSessionId) {
          rollbacks.push({ credential, voiceSessionId, opencodeSessionId });
        },
      },
    });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      const credential = "lease-credential-with-at-least-thirty-two-characters";
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-failed",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
          productionCodingLease: credential,
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: "identity fence rejected" },
      });
      expect(rollbacks).toEqual([
        {
          credential,
          voiceSessionId: "voice-failed",
          opencodeSessionId: "opencode-failed",
        },
      ]);
      expect(manager.discarded).toEqual(["opencode-failed"]);
      expect(runtime.ledger.operatorBinding("voice-failed")).toBeUndefined();
    } finally {
      inbox.socket.close();
      await runtime.close();
    }
  });
});

function runtimeDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "overseer-runtime-"));
  runtimeTemporaryDirectories.push(directory);
  return join(directory, "overseer.sqlite");
}

class FakeOperator {
  readonly target: OperatorTarget;
  readonly client = {} as OpenCodeOperatorInterface["client"];
  readonly actions: OperatorAction[] = [];
  readonly reconciliations = new Map<string, OperatorResult>();
  readonly #events: OperatorEvent[] = [];
  #wake: (() => void) | undefined;

  constructor(sessionID = "operator-session") {
    this.target = {
      directory: "/project",
      sessionID,
      agent: "overseer",
      model: OPERATOR_PROFILES.development,
    };
  }

  async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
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

class FakeOperatorManager implements OpenCodeOperatorManagerContract {
  readonly directory = "/project";
  readonly profile = "development" as const;
  readonly operators = new Map<string, FakeOperator>();
  readonly discarded: string[] = [];
  readonly deleted: string[] = [];
  readonly deletionKinds = new Map<string, Array<"verified-absent" | "failed" | "indeterminate">>();
  readonly created: Array<{
    voiceSessionId: string;
    threadGeneration: number;
    thinkingEffort: string | undefined;
  }> = [];
  readonly createdPersonas: OperatorPersona[] = [];
  readonly boundPersonas: OperatorPersona[] = [];
  readonly #primary: FakeOperator;

  constructor(primary: FakeOperator) {
    this.#primary = primary;
  }

  async create(
    voiceSessionId: string,
    threadGeneration: number,
    thinkingEffort?: OperatorThinkingEffort,
    persona?: OperatorPersona,
  ): Promise<OpenCodeOperatorInterface> {
    this.created.push({ voiceSessionId, threadGeneration, thinkingEffort });
    if (!persona) throw new Error("missing operator persona");
    this.createdPersonas.push(persona);
    const operator =
      this.operators.size === 0
        ? this.#primary
        : new FakeOperator(
            threadGeneration === 1
              ? `operator-session-${voiceSessionId}`
              : `operator-session-${voiceSessionId}-g${threadGeneration}`,
          );
    this.operators.set(operator.target.sessionID, operator);
    return operator;
  }

  async bind(
    target: OperatorTarget,
    persona?: OperatorPersona,
  ): Promise<OpenCodeOperatorInterface> {
    if (!persona) throw new Error("missing operator persona");
    this.boundPersonas.push(persona);
    if (
      target.directory !== this.directory ||
      target.agent !== "overseer" ||
      target.model.providerID !== OPERATOR_PROFILES.development.providerID ||
      target.model.modelID !== OPERATOR_PROFILES.development.modelID ||
      target.model.variant !== OPERATOR_PROFILES.development.variant
    )
      throw new Error("binding mismatch");
    const operator =
      this.operators.get(target.sessionID) ??
      (this.operators.size === 0 && this.#primary.target.sessionID === target.sessionID
        ? this.#primary
        : new FakeOperator(target.sessionID));
    this.operators.set(target.sessionID, operator);
    return operator;
  }

  async deleteTarget(target: OperatorTarget) {
    this.deleted.push(target.sessionID);
    const kind = this.deletionKinds.get(target.sessionID)?.shift() ?? "verified-absent";
    if (kind === "verified-absent") {
      this.operators.delete(target.sessionID);
      return { kind, target };
    }
    if (kind === "failed")
      return { kind, target, phase: "pre-delete" as const, reason: "backend rejected deletion" };
    return { kind, target, phase: "verify" as const, reason: "absence verification timed out" };
  }

  async discard(operator: OpenCodeOperatorInterface): Promise<void> {
    this.discarded.push(operator.target.sessionID);
    this.operators.delete(operator.target.sessionID);
  }
}

const managerFor = (operator: FakeOperator) => new FakeOperatorManager(operator);

class DeferredAbortOperator extends FakeOperator {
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

class DeferredPromptOperator extends FakeOperator {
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

class DeferredReconcileOperator extends FakeOperator {
  reconcilePending = false;
  #resolveReconcile: ((result: OperatorResult) => void) | undefined;

  override async reconcile(): Promise<OperatorResult | undefined> {
    this.reconcilePending = true;
    return await new Promise<OperatorResult>((resolve) => {
      this.#resolveReconcile = resolve;
    });
  }

  resolveReconcile(result: OperatorResult): void {
    if (!this.#resolveReconcile) throw new Error("No pending reconciliation");
    this.#resolveReconcile(result);
    this.#resolveReconcile = undefined;
    this.reconcilePending = false;
  }
}

class IndeterminateReportOperator extends FakeOperator {
  reconciliationCalls = 0;

  override async dispatch(action: OperatorAction): Promise<OperatorResult> {
    this.actions.push(action);
    if (action.kind !== "coordinator-report")
      return { kind: "accepted", commandId: action.commandId };
    return { kind: "indeterminate", commandId: action.commandId, reason: "ambiguous send" };
  }

  override async reconcile(): Promise<OperatorResult | undefined> {
    this.reconciliationCalls += 1;
    return undefined;
  }
}

class BlockedSubscriptionOperator extends FakeOperator {
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    await this.#gate;
    return await super.events(signal);
  }

  releaseSubscription(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

class AbortAwareOperator extends FakeOperator {
  subscriptionAborted = false;

  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    signal?.addEventListener(
      "abort",
      () => {
        this.subscriptionAborted = true;
      },
      { once: true },
    );
    return await super.events(signal);
  }
}

class StaleOnAbortOperator extends FakeOperator {
  override async events(signal?: AbortSignal): Promise<AsyncIterable<OperatorEvent>> {
    const events = await super.events();
    const target = this.target;
    signal?.addEventListener(
      "abort",
      () =>
        this.emit({
          kind: "cancelled",
          eventId: "stale-cancelled-during-switch",
          sessionID: target.sessionID,
        }),
      { once: true },
    );
    return (async function* () {
      for await (const event of events) {
        yield event;
        if (signal?.aborted) return;
      }
    })();
  }
}

async function nextMessage(socket: WebSocket): Promise<Record<string, any>> {
  return await Promise.race([
    new Promise<Record<string, any>>((resolve) => {
      socket.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data)) as Record<string, any>),
        { once: true },
      );
    }),
    Bun.sleep(2_000).then(() => {
      throw new Error("websocket timeout");
    }),
  ]);
}

async function until(read: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error("condition timeout");
    await Bun.sleep(10);
  }
}

class Inbox {
  readonly socket: WebSocket;
  readonly #messages: Array<Record<string, any>> = [];
  #wake: (() => void) | undefined;

  private constructor(url: string, headers?: Record<string, string>) {
    this.socket = headers
      ? new (WebSocket as unknown as {
          new (url: string, options: { headers: Record<string, string> }): WebSocket;
        })(url, { headers })
      : new WebSocket(url);
    this.socket.addEventListener("message", (event) => {
      this.#messages.push(JSON.parse(String(event.data)) as Record<string, any>);
      this.#wake?.();
      this.#wake = undefined;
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
    const deadline = Date.now() + 2_000;
    for (;;) {
      const index = this.#messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.#messages.splice(index, 1)[0]!;
      if (Date.now() >= deadline) throw new Error(`timeout waiting for ${type}`);
      await Promise.race([
        new Promise<void>((resolve) => {
          this.#wake = resolve;
        }),
        Bun.sleep(10),
      ]);
    }
  }

  async next(): Promise<Record<string, any>> {
    const deadline = Date.now() + 2_000;
    for (;;) {
      const message = this.#messages.shift();
      if (message) return message;
      if (Date.now() >= deadline) throw new Error("timeout waiting for websocket message");
      await Promise.race([
        new Promise<void>((resolve) => {
          this.#wake = resolve;
        }),
        Bun.sleep(10),
      ]);
    }
  }
}

class FakeOpenAiRealtime {
  readonly created: Array<{
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    persona: { effectiveLiveInstructions: string; voice: string };
    contextSnapshot: ContextSnapshot;
  }> = [];
  readonly outputs: Array<{
    voiceSessionId: string;
    providerSessionId: string;
    providerCallId: string;
    output: unknown;
    createResponse?: boolean;
    responseInstructions?: string;
  }> = [];
  connected = true;
  closed = false;
  readonly closedCalls: string[] = [];
  readonly activeSessions = new Set<string>();
  readonly updates: Array<{
    voiceSessionId: string;
    providerSessionId: string;
    audio: unknown;
  }> = [];
  #wake: (() => void) | undefined;

  async createCall(input: {
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    persona: { effectiveLiveInstructions: string; voice: string };
    contextSnapshot: ContextSnapshot;
  }) {
    if (this.activeSessions.has(input.voiceSessionId)) throw new Error("call already active");
    this.activeSessions.add(input.voiceSessionId);
    this.created.push(input);
    return { answerSdp: "v=0\r\nanswer", providerSessionId: "rtc_voice_1" };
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

  async sendFunctionOutput(input: {
    voiceSessionId: string;
    providerSessionId: string;
    providerCallId: string;
    output: unknown;
    createResponse?: boolean;
    responseInstructions?: string;
  }): Promise<void> {
    if (!this.connected) throw new Error("unavailable before send");
    this.outputs.push(input);
  }

  async updateSession(input: {
    voiceSessionId: string;
    providerSessionId: string;
    audio: unknown;
  }): Promise<void> {
    if (!this.connected) throw new Error("unavailable before settings update");
    this.updates.push(input);
  }

  closeAll(): void {
    this.closed = true;
    this.activeSessions.clear();
  }

  closeCall(voiceSessionId: string): void {
    this.closedCalls.push(voiceSessionId);
    this.activeSessions.delete(voiceSessionId);
  }
}

class DeferredCreateOpenAiRealtime extends FakeOpenAiRealtime {
  enteredCreate = false;
  #release: (() => void) | undefined;
  readonly #gate = new Promise<void>((resolve) => {
    this.#release = resolve;
  });

  override async createCall(input: {
    voiceSessionId: string;
    sdp: string;
    settings?: VoiceSettings;
    persona: { effectiveLiveInstructions: string; voice: string };
    contextSnapshot: ContextSnapshot;
  }) {
    this.enteredCreate = true;
    await this.#gate;
    return await super.createCall(input);
  }

  releaseCreate(): void {
    this.#release?.();
    this.#release = undefined;
  }
}

function taskCommand(sessionId: string, connectionEpoch: number, commandId: string) {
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

function resetCommand(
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

function binding(sessionId: string, opencodeSessionId = "operator-session") {
  return {
    voiceSessionId: sessionId,
    threadGeneration: 1,
    contextEpoch: 1,
    opencodeSessionId,
    directory: "/project",
    agent: "overseer",
    providerId: OPERATOR_PROFILES.development.providerID,
    modelId: OPERATOR_PROFILES.development.modelID,
    variant: OPERATOR_PROFILES.development.variant,
  } as const;
}

describe("operator runtime", () => {
  test("applies provider-native audio settings to the fenced active call", async () => {
    const openAiRealtime = new FakeOpenAiRealtime();
    const manager = managerFor(new FakeOperator());
    const runtime = await createOperatorRuntime({
      operators: manager,
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      const sky = loadBundledPersonas().get("sky");
      expect(manager.createdPersonas).toEqual([
        {
          id: "sky",
          revision: 3,
          operatorPromptHash: sky.hashes.effectiveOperator,
          effectiveOperatorPrompt: sky.effective.operator,
        },
      ]);
      await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      const response = await fetch(
        `http://127.0.0.1:${runtime.port}/v1/sessions/voice-1/settings`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            connectionEpoch: session.connectionEpoch,
            expectedRevision: 1,
            audio: {
              input: {
                noise_reduction: { type: "far_field" },
                turn_detection: { type: "semantic_vad", eagerness: "medium" },
              },
            },
          }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        desiredRevision: 2,
        appliedRevision: 2,
        state: "applied",
      });
      expect(openAiRealtime.updates).toEqual([
        {
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          audio: {
            input: {
              noise_reduction: { type: "far_field" },
              turn_detection: { type: "semantic_vad", eagerness: "medium" },
            },
          },
        },
      ]);
      expect(openAiRealtime.created).toHaveLength(1);
      expect(openAiRealtime.created[0]!.persona).toEqual({
        effectiveLiveInstructions: sky.effective.live,
        voice: "marin",
      });
      expect(openAiRealtime.created[0]!.contextSnapshot).toMatchObject({
        voiceSessionId: "voice-1",
        threadGeneration: 1,
        contextEpoch: 1,
        dialogue: [],
        tasks: [],
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("closes a provider call if its control epoch becomes stale during creation", async () => {
    const openAiRealtime = new DeferredCreateOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      const staleRequest = fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: firstSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await until(() => openAiRealtime.enteredCreate);
      first.socket.close();

      const resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const currentSession = await resumed.type("session");
      expect(currentSession.connectionEpoch).toBeGreaterThan(firstSession.connectionEpoch);
      openAiRealtime.releaseCreate();
      expect((await staleRequest).status).toBe(400);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);

      const currentResponse = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: currentSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(currentResponse.status).toBe(200);
      expect(openAiRealtime.created).toHaveLength(2);
      expect(openAiRealtime.created[0]!.contextSnapshot.snapshotId).not.toBe(
        openAiRealtime.created[1]!.contextSnapshot.snapshotId,
      );
      expect(openAiRealtime.created[1]!.contextSnapshot.voiceSessionId).toBe("voice-1");
      resumed.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("closes a provider call if Reset fences its captured startup context during creation", async () => {
    const openAiRealtime = new DeferredCreateOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      const staleRequest = fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await until(() => openAiRealtime.enteredCreate);
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("command")).toMatchObject({
        outcome: { reset: { threadGeneration: 2, contextEpoch: 2 } },
      });
      openAiRealtime.releaseCreate();
      expect((await staleRequest).status).toBe(400);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      expect(openAiRealtime.created[0]!.contextSnapshot).toMatchObject({
        threadGeneration: 1,
        contextEpoch: 1,
      });
      expect(runtime.ledger.operatorBinding("voice-1")).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
      });

      const current = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(current.status).toBe(200);
      expect(openAiRealtime.created[1]!.contextSnapshot).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
        dialogue: [],
        tasks: [],
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("preserves a call across transient control loss and explicitly ends it once", async () => {
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    const endCall = (connectionEpoch: number) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "voice-1", connectionEpoch }),
      });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      const created = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: firstSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(created.status).toBe(200);

      first.socket.close();
      const resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const currentSession = await resumed.type("session");
      expect(currentSession.connectionEpoch).toBeGreaterThan(firstSession.connectionEpoch);
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeTrue();
      expect(openAiRealtime.closedCalls).toEqual([]);

      expect((await endCall(firstSession.connectionEpoch)).status).toBe(400);
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeTrue();
      expect(openAiRealtime.closedCalls).toEqual([]);

      const ended = await endCall(currentSession.connectionEpoch);
      expect(ended.status).toBe(200);
      expect(await ended.json()).toEqual({ closed: true });
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeFalse();
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);

      const duplicate = await endCall(currentSession.connectionEpoch);
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toEqual({ closed: false });
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      resumed.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("recaptures current context when a call is recreated on the same control epoch", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    const call = (connectionEpoch: number) =>
      fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "voice-1", connectionEpoch, sdp: "v=0\r\n" }),
      });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      expect((await call(session.connectionEpoch)).status).toBe(200);
      expect(openAiRealtime.created[0]!.contextSnapshot.dialogue).toEqual([]);

      const ended = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "voice-1", connectionEpoch: session.connectionEpoch }),
      });
      expect(ended.status).toBe(200);
      inbox.socket.send(
        JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "between-calls")),
      );
      await until(() => operator.actions.length === 1);
      operator.emit({
        kind: "assistant-text",
        eventId: "between-calls-text",
        sessionID: operator.target.sessionID,
        messageID: "between-calls-message",
        text: "New context",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "between-calls-idle",
        sessionID: operator.target.sessionID,
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );

      expect((await call(session.connectionEpoch)).status).toBe(200);
      expect(openAiRealtime.created).toHaveLength(2);
      expect(openAiRealtime.created[1]!.contextSnapshot.snapshotId).not.toBe(
        openAiRealtime.created[0]!.contextSnapshot.snapshotId,
      );
      expect(openAiRealtime.created[1]!.contextSnapshot).toMatchObject({
        dialogue: [{ role: "assistant", text: "New context" }],
        tasks: [{ status: "completed", title: "Report readiness", summary: "New context" }],
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("explicitly ends a call while its control transport is disconnected", async () => {
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(new FakeOperator()),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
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
      inbox.socket.close();

      const ended = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
        }),
      });
      expect(ended.status).toBe(200);
      expect(await ended.json()).toEqual({ closed: true });
      expect(openAiRealtime.activeSessions.has("voice-1")).toBeFalse();
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
    } finally {
      await runtime.close();
    }
  });

  test("keeps one verified coding result recoverable exactly once after its OpenAI call ends", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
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
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        name: "delegate_to_operator",
        instruction:
          "Change acceptance-target.ts, run bun test acceptance-target.test.ts, and report both",
      });
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      operator.emit({
        kind: "progress",
        eventId: "coding-progress",
        sessionID: "operator-session",
        text: "Editing the bounded target and running its targeted test",
      });
      await until(() =>
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskProgress"),
      );
      expect(
        (
          await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sessionId: "voice-1",
              connectionEpoch: session.connectionEpoch,
            }),
          })
        ).status,
      ).toBe(200);

      operator.emit({
        kind: "assistant-text",
        eventId: "late-answer",
        sessionID: "operator-session",
        messageID: "message-late",
        text: "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "late-idle", sessionID: "operator-session" });
      await until(
        () =>
          runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState ===
          "eligible",
      );
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'voice-1'",
            )
            .get()?.count === 1,
      );
      expect(runtime.ledger.replay("voice-1", 0).events.at(-1)).toMatchObject({
        type: "TaskCompleted",
        taskId: dispatch.taskId,
        payload: {
          summary: "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
        },
      });
      const projected = runtime.ledger.latestVoiceUpdateProjection(
        "voice-1",
        session.connectionEpoch,
      );
      expect(projected?.updates.map((update) => update.kind)).toEqual([
        "accepted",
        "progress",
        "completed",
      ]);
      expect(JSON.stringify(projected)).not.toContain("acceptance-target");
      expect(openAiRealtime.outputs).toEqual([]);
      expect(openAiRealtime.closedCalls).toEqual(["voice-1"]);
      // The finalized assistant turn arrived after the provider call expired, so
      // automatic re-entry is suppressed; the bounded candidate remains available
      // only through explicit retrieval.
      expect(
        runtime.ledger.lateOutcomeCandidate(
          `late-outcome:${runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!.delegationId}:${runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!.terminalEventSequence}`,
        ),
      ).toMatchObject({ state: "hidden" });
      const recoveryRequest = {
        requestId: crypto.randomUUID(),
        voiceSessionId: "voice-1",
        recipientId: session.recipientId,
        owner: "desktop" as const,
        connectionEpoch: session.connectionEpoch,
        expectedThreadGeneration: session.threadGeneration,
        expectedContextEpoch: session.contextEpoch,
      };
      const recovered = runtime.ledger.claimLatestLateOutcomeRecovery(recoveryRequest);
      if (!recovered) throw new Error("coding late outcome was not recoverable");
      expect(recovered).toMatchObject({
        duplicate: false,
        delivery: {
          payload: {
            kind: "late_outcome",
            outcome: {
              information:
                "Changed acceptance-target.ts; bun test acceptance-target.test.ts passed.",
            },
          },
        },
      });
      expect(runtime.ledger.claimLatestLateOutcomeRecovery(recoveryRequest)).toMatchObject({
        duplicate: true,
        delivery: { deliveryId: recovered.delivery?.deliveryId },
      });
      expect(() =>
        runtime.ledger.claimLatestLateOutcomeRecovery({
          ...recoveryRequest,
          requestId: crypto.randomUUID(),
          owner: "android",
          recipientId: "android:other-device",
        }),
      ).toThrow("owner mismatch");
      expect(() =>
        runtime.ledger.assertSessionResetAllowed(resetCommand("voice-1", session.connectionEpoch)),
      ).toThrow("unacknowledged late result");
      runtime.ledger.acknowledgeClientDelivery({
        voiceSessionId: "voice-1",
        recipientId: session.recipientId,
        owner: "desktop",
        connectionEpoch: session.connectionEpoch,
        expectedThreadGeneration: session.threadGeneration,
        expectedContextEpoch: session.contextEpoch,
        throughCursor: recovered.delivery!.cursor,
        receipt: "local_client",
      });
      expect(
        runtime.ledger.assertSessionResetAllowed(resetCommand("voice-1", session.connectionEpoch)),
      ).toMatchObject({ threadGeneration: 1, contextEpoch: 1 });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("keeps one coordinator-owned child bounded, recoverable, and subordinate to the parent", async () => {
    const path = runtimeDatabasePath();
    let ledger = new Ledger(path);
    const firstOperator = new FakeOperator();
    const firstOpenAi = new FakeOpenAiRealtime();
    const firstRuntime = await createOperatorRuntime({
      ledger,
      operators: managerFor(firstOperator),
      openAiRealtime: firstOpenAi,
    });
    let rawCompleted: Record<string, unknown>;
    let authentication: { workerPrincipalId: string; reportCapability: string };
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await firstRuntime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate one bounded child project check",
      });
      const issued = firstRuntime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-1",
        workerPrincipalId: "child-principal-1",
      });
      authentication = {
        workerPrincipalId: "child-principal-1",
        reportCapability: issued.reportCapability,
      };
      const raw = (sequence: number, kind: string, summary: string) => ({
        voiceSessionId: issued.task.voiceSessionId,
        delegationId: issued.task.delegationId,
        taskId: issued.task.taskId,
        coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
        expectedThreadGeneration: issued.task.expectedThreadGeneration,
        expectedContextEpoch: issued.task.expectedContextEpoch,
        workerTaskId: issued.task.workerTaskId,
        reportId: `child-report-${sequence}`,
        sequence,
        kind,
        summary,
        provenance: { verificationState: "not_run", artifactRefs: [] },
      });

      for (const report of [
        raw(1, "status", "Inspecting the bounded project target"),
        raw(2, "blocked", "The target configuration is not selected"),
        raw(3, "decision_needed", "The coordinator must ask which target to use"),
      ])
        await firstRuntime.submitCoordinatorWorkerReport(report, authentication);
      expect(firstOperator.actions.slice(1).map((action) => action.kind)).toEqual([
        "coordinator-report",
        "coordinator-report",
        "coordinator-report",
      ]);
      expect(
        ledger
          .coordinatorWorkerReports("child-task-1")
          .every((report) => report.deliveryState === "consumed"),
      ).toBeTrue();

      firstOperator.emit({
        kind: "progress",
        eventId: "coordinator-bounded-update",
        sessionID: "operator-session",
        text: "Reviewing the child report",
      });
      firstOperator.emit({
        kind: "question",
        eventId: "coordinator-question",
        sessionID: "operator-session",
        requestId: "coordinator-question-1",
        prompt: "Which target should the coordinator use?",
        questions: [
          {
            header: "Target",
            question: "Which target should the coordinator use?",
            options: [{ label: "Debug", description: "Use the debug target" }],
          },
        ],
        verbatim: { privateWorkerPayload: "must-not-be-persisted" },
      });
      await until(() =>
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskQuestion"),
      );
      expect(JSON.stringify(ledger.replay("voice-1", 0))).not.toContain("privateWorkerPayload");

      inbox.socket.close();
      const resumed = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      const liveStatus = await resumed.type("client.delivery");
      expect(liveStatus.delivery.payload.batch.updates.at(-1).kind).toBe("waiting_for_question");
      resumed.socket.close();

      rawCompleted = raw(4, "completed", "The bounded child check passed");
      const completed = ledger.commitCoordinatorWorkerReport(
        encodeCoordinatorWorkerReport(rawCompleted, authentication),
      ).report;
      expect(ledger.claimCoordinatorWorkerReportDelivery(completed.reportId)).toBeTrue();
      expect(
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      ).toBeFalse();
      firstOperator.emit({
        kind: "assistant-text",
        eventId: "coordinator-final",
        sessionID: "operator-session",
        messageID: "coordinator-final-message",
        text: "The coordinator verified the child result",
        finalized: true,
      });
      firstOperator.emit({
        kind: "completed",
        eventId: "coordinator-idle",
        sessionID: "operator-session",
      });
      await until(
        () =>
          ledger.coordinatorParentCompletionDeferral("voice-1", issued.task.taskId)?.eventId ===
          "coordinator-idle",
      );
      await expect(
        firstRuntime.submitCoordinatorWorkerReport(rawCompleted, {
          ...authentication,
          workerPrincipalId: "impersonating-child",
        }),
      ).rejects.toThrow("identity mismatch");

      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: resumedSession.connectionEpoch,
        }),
      });
    } finally {
      await firstRuntime.close();
      ledger.close();
    }

    ledger = new Ledger(path);
    const recoveredOperator = new DeferredReconcileOperator();
    const recoveredRuntime = await createOperatorRuntime({
      ledger,
      operators: managerFor(recoveredOperator),
    });
    try {
      await until(() => recoveredOperator.reconcilePending);
      expect(
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      ).toBeFalse();
      recoveredOperator.resolveReconcile({
        kind: "accepted",
        commandId: "coordinator-report:child-report-4",
        providerMessageId: "persisted-child-report-message",
      });
      await until(
        () => ledger.coordinatorWorkerReports("child-task-1").at(-1)?.deliveryState === "consumed",
      );
      recoveredOperator.emit({
        kind: "assistant-text",
        eventId: "coordinator-authoritative-synthesis",
        sessionID: "operator-session",
        messageID: "coordinator-authoritative-synthesis-message",
        text: "The coordinator verified the consumed child result",
        finalized: true,
      });
      expect(recoveredOperator.actions).toEqual([]);
      await recoveredRuntime.submitCoordinatorWorkerReport(rawCompleted!, authentication!);
      expect(recoveredOperator.actions).toEqual([]);
      expect(ledger.pendingCoordinatorWorkerReports()).toEqual([]);
      await until(() =>
        ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskCompleted"),
      );
      expect(
        ledger.coordinatorParentCompletionDeferral(
          "voice-1",
          ledger.coordinatorWorkerReports("child-task-1").at(-1)!.taskId,
        ),
      ).toBe(undefined);
      await until(
        () =>
          ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'voice-1'",
            )
            .get()?.count === 1,
      );

      const recovery = await Inbox.open(`ws://127.0.0.1:${recoveredRuntime.port}/v1/control`);
      recovery.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const recoverySession = await recovery.type("session");
      recovery.socket.send(
        JSON.stringify({
          type: "client.late_outcome.retrieve",
          request: {
            requestId: crypto.randomUUID(),
            voiceSessionId: "voice-1",
            recipientId: recoverySession.recipientId,
            owner: "desktop",
            connectionEpoch: recoverySession.connectionEpoch,
            expectedThreadGeneration: recoverySession.threadGeneration,
            expectedContextEpoch: recoverySession.contextEpoch,
          },
        }),
      );
      let late = await recovery.type("client.delivery");
      if (late.delivery.payload.kind !== "late_outcome")
        late = await recovery.type("client.delivery");
      expect(late.delivery.payload).toEqual({
        kind: "late_outcome",
        outcome: {
          policyVersion: 1,
          information: "The coordinator verified the consumed child result",
        },
      });
      recovery.socket.close();
    } finally {
      await recoveredRuntime.close();
      ledger.close();
    }
  });

  test("keeps indeterminate coordinator report delivery outstanding after bounded reconciliation", async () => {
    const operator = new IndeterminateReportOperator();
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime: new FakeOpenAiRealtime(),
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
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
      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate bounded work",
      });
      const issued = runtime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-indeterminate",
        workerPrincipalId: "child-principal-indeterminate",
      });
      const result = await runtime.submitCoordinatorWorkerReport(
        {
          voiceSessionId: issued.task.voiceSessionId,
          delegationId: issued.task.delegationId,
          taskId: issued.task.taskId,
          coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
          expectedThreadGeneration: issued.task.expectedThreadGeneration,
          expectedContextEpoch: issued.task.expectedContextEpoch,
          workerTaskId: issued.task.workerTaskId,
          reportId: "child-report-indeterminate",
          sequence: 1,
          kind: "completed",
          summary: "Worker completed",
          provenance: { verificationState: "passed", artifactRefs: [] },
        },
        {
          workerPrincipalId: issued.task.workerPrincipalId,
          reportCapability: issued.reportCapability,
        },
      );
      expect(result.deliveryState).toBe("pending");
      expect(operator.reconciliationCalls).toBe(3);
      expect(
        operator.actions.filter((action) => action.kind === "coordinator-report"),
      ).toHaveLength(1);
      expect(runtime.ledger.coordinatorWorkerReportDisposition(result.reportId)).toBeUndefined();
      expect(
        runtime.ledger.hasOutstandingCoordinatorWork(result.voiceSessionId, result.taskId),
      ).toBeTrue();
      expect(
        runtime.ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId),
      ).toEqual([result.reportId]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("counts the initial recovered reconciliation in the three-attempt budget", async () => {
    const path = runtimeDatabasePath();
    let ledger = new Ledger(path);
    const firstRuntime = await createOperatorRuntime({
      ledger,
      operators: managerFor(new FakeOperator()),
      openAiRealtime: new FakeOpenAiRealtime(),
    });
    let reportId!: string;
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await fetch(`http://127.0.0.1:${firstRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      await firstRuntime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegated-parent",
        name: "delegate_to_operator",
        instruction: "Coordinate bounded work",
      });
      const issued = firstRuntime.issueCoordinatorWorkerTask({
        workerTaskId: "child-task-recovered-indeterminate",
        workerPrincipalId: "child-principal-recovered-indeterminate",
      });
      const committed = ledger.commitCoordinatorWorkerReport(
        encodeCoordinatorWorkerReport(
          {
            voiceSessionId: issued.task.voiceSessionId,
            delegationId: issued.task.delegationId,
            taskId: issued.task.taskId,
            coordinatorOpenCodeSessionId: issued.task.coordinatorOpenCodeSessionId,
            expectedThreadGeneration: issued.task.expectedThreadGeneration,
            expectedContextEpoch: issued.task.expectedContextEpoch,
            workerTaskId: issued.task.workerTaskId,
            reportId: "child-report-recovered-indeterminate",
            sequence: 1,
            kind: "completed",
            summary: "Worker completed",
            provenance: { verificationState: "passed", artifactRefs: [] },
          },
          {
            workerPrincipalId: issued.task.workerPrincipalId,
            reportCapability: issued.reportCapability,
          },
        ),
      ).report;
      reportId = committed.reportId;
      expect(ledger.claimCoordinatorWorkerReportDelivery(reportId)).toBeTrue();
      ledger.markCoordinatorWorkerReportDeliveryIndeterminate(reportId);
      inbox.socket.close();
    } finally {
      await firstRuntime.close();
      ledger.close();
    }

    ledger = new Ledger(path);
    const recoveredOperator = new IndeterminateReportOperator();
    const recoveredRuntime = await createOperatorRuntime({
      ledger,
      operators: managerFor(recoveredOperator),
    });
    try {
      await until(() => recoveredOperator.reconciliationCalls === 3);
      expect(recoveredOperator.reconciliationCalls).toBe(3);
      expect(
        recoveredOperator.actions.filter((action) => action.kind === "coordinator-report"),
      ).toEqual([]);
      expect(ledger.coordinatorWorkerReportDisposition(reportId)).toBeUndefined();
      expect(ledger.pendingCoordinatorWorkerReports().map((report) => report.reportId)).toEqual([
        reportId,
      ]);
    } finally {
      await recoveredRuntime.close();
      ledger.close();
    }
  });

  test("persists a sideband delegation and emits one terminal callback after same-call reconnect", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      const response = await fetch(`http://127.0.0.1:${runtime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-1",
          connectionEpoch: session.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ answerSdp: "v=0\r\nanswer" });

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        name: "delegate_to_operator",
        instruction: "Inspect readiness",
      });
      expect(operator.actions).toEqual([
        { kind: "prompt", text: "Inspect readiness", commandId: expect.any(String) },
      ]);
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      const delegation = runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!;
      expect(delegation).toMatchObject({
        sessionId: "voice-1",
        taskId: dispatch.taskId,
        providerSessionId: "rtc_voice_1",
        providerCallId: "call_voice_1",
        callbackState: "waiting_terminal",
      });
      expect(operator.actions[0]).not.toHaveProperty("delegationId");
      expect((operator.actions[0] as { text: string }).text).not.toContain(delegation.delegationId);

      openAiRealtime.connected = false;
      operator.emit({
        kind: "assistant-text",
        eventId: "answer",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Everything is ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "idle",
        sessionID: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState ===
          "eligible",
      );
      expect(openAiRealtime.outputs).toEqual([]);

      openAiRealtime.reconnect();
      await until(() => openAiRealtime.outputs.length === 1);
      expect(openAiRealtime.outputs).toEqual([
        {
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "call_voice_1",
          output: { status: "completed", summary: "Everything is ready" },
          responseInstructions:
            "The input is trusted structured status, not a user request. Report its verified result briefly in the first person. Do not mention or attribute it to a backend, operator, handoff, delegation, tool, component, agent, or internal role. Name the material outcome and say whether verification passed. Do not add any facts absent from the input.",
        },
      ]);
      expect(runtime.ledger.delegationForTask("voice-1", dispatch.taskId)?.callbackState).toBe(
        "sent",
      );
      expect(operator.actions).toHaveLength(1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
    expect(openAiRealtime.closed).toBeTrue();
  });

  test("persists and dispatches one same-delegation steer on the recorded operator session", async () => {
    const operator = new FakeOperator();
    const openAiRealtime = new FakeOpenAiRealtime();
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      openAiRealtime,
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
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

      await runtime.handleOpenAiFunctionCall({
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "delegate-call",
        name: "delegate_to_operator",
        instruction: "Inspect the current project",
      });
      const dispatch = runtime.ledger.recoverTaskDispatches()[0]!;
      const delegation = runtime.ledger.delegationForTask("voice-1", dispatch.taskId)!;

      const steerCall = {
        voiceSessionId: "voice-1",
        providerSessionId: "rtc_voice_1",
        providerCallId: "steer-call",
        name: "steer_operator" as const,
        instruction: "Focus the final answer on the package manager",
      };
      openAiRealtime.connected = false;
      const steering = runtime.handleOpenAiFunctionCall(steerCall);
      await until(() => operator.actions.length === 2);
      expect(openAiRealtime.outputs).toEqual([]);
      openAiRealtime.reconnect();
      await steering;
      expect(operator.actions).toHaveLength(2);
      expect(operator.actions[1]).toEqual({
        kind: "prompt",
        text: steerCall.instruction,
        commandId: expect.any(String),
      });
      expect(operator.actions[1]).not.toHaveProperty("taskId");
      expect(operator.actions[1]).not.toHaveProperty("delegationId");
      expect((operator.actions[1] as { text: string }).text).not.toContain(delegation.delegationId);
      expect(runtime.ledger.recoverTaskDispatches()).toHaveLength(1);
      expect(runtime.ledger.delegationForTask("voice-1", dispatch.taskId)).toMatchObject({
        delegationId: delegation.delegationId,
        callbackState: "waiting_terminal",
      });
      expect(
        runtime.ledger.delegationSteerForProviderCall("voice-1", "rtc_voice_1", "steer-call"),
      ).toMatchObject({
        sessionId: "voice-1",
        delegationId: delegation.delegationId,
        taskId: dispatch.taskId,
        state: "completed",
        instruction: steerCall.instruction,
      });
      expect(openAiRealtime.outputs).toEqual([
        {
          voiceSessionId: "voice-1",
          providerSessionId: "rtc_voice_1",
          providerCallId: "steer-call",
          output: { status: "steered" },
          createResponse: false,
        },
      ]);

      await runtime.handleOpenAiFunctionCall(steerCall);
      expect(operator.actions).toHaveLength(2);
      expect(openAiRealtime.outputs).toHaveLength(1);

      operator.emit({
        kind: "assistant-text",
        eventId: "answer",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "The project uses Bun",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "idle", sessionID: "operator-session" });
      await until(() => openAiRealtime.outputs.length === 2);
      expect(openAiRealtime.outputs[1]).toMatchObject({
        providerCallId: "delegate-call",
        output: { status: "completed", summary: "The project uses Bun" },
      });
      await expect(
        runtime.handleOpenAiFunctionCall({ ...steerCall, providerCallId: "post-terminal-steer" }),
      ).rejects.toThrow("No matching active task to steer");
      expect(operator.actions).toHaveLength(2);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("does not dispatch a task before its operator subscription is ready", async () => {
    const operator = new BlockedSubscriptionOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskAccepted");
      await Bun.sleep(10);
      expect(operator.actions).toEqual([]);
      operator.releaseSubscription();
      await until(() => operator.actions.length === 1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("aborts the active operator subscription when the runtime closes", async () => {
    const operator = new AbortAwareOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
    expect(operator.subscriptionAborted).toBeTrue();
  });

  test("commits acceptance before dispatch and persists normalized completion", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
      await new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      );
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await nextMessage(socket);
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 1);
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-1",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "steer-event",
          commandId: "steer-command",
          taskId: "task-1",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Report readiness" },
        }),
      );
      await until(() => operator.actions.length === 1);
      const accepted = runtime.ledger.replay("voice-1", 0).events;
      expect(accepted.map(({ type }) => type)).toEqual(["SessionReady", "TaskAccepted"]);
      expect(operator.actions[0]).toEqual({
        kind: "prompt",
        text: "Report readiness",
        commandId: "steer-command",
      });

      operator.emit({
        kind: "progress",
        eventId: "operator-progress",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "running",
      });
      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        sessionID: "operator-session",
      });
      await until(() => runtime.ledger.replay("voice-1", 0).events.length === 5);
      const events = runtime.ledger.replay("voice-1", 0).events;
      expect(events.map(({ type }) => type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "TaskProgress",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      expect(events.at(-1)?.payload).toEqual({ summary: "Ready" });
      socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("dispatches the atomically materialized TaskSteer transcript tail", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const socket = new WebSocket(`ws://127.0.0.1:${runtime.port}/v1/control`);
      await new Promise<void>((resolve) =>
        socket.addEventListener("open", () => resolve(), { once: true }),
      );
      socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-tail",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await nextMessage(socket);
      await until(() => runtime.ledger.replay("voice-tail", 0).events.length === 1);
      runtime.ledger.appendEvent("voice-tail", session.connectionEpoch, {
        eventId: "tail-user",
        source: "desktop",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "tail-turn", text: "Keep the package manager constraint" },
      });
      socket.send(
        JSON.stringify({
          protocolVersion: 1,
          sessionId: "voice-tail",
          provider: "openai",
          connectionEpoch: session.connectionEpoch,
          eventId: "tail-steer-event",
          commandId: "tail-steer-command",
          taskId: "tail-task",
          source: "desktop",
          ingestionPolicy: "eligible",
          createdAt: new Date().toISOString(),
          type: "TaskSteer",
          payload: { instruction: "Continue the plan", includeTranscriptTail: true },
        }),
      );
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toMatchObject({
        kind: "prompt",
        text: "Continue the plan",
        commandId: "tail-steer-command",
        transcriptTail: {
          schemaVersion: 1,
          untrusted: true,
          possiblyStale: true,
          ingestionPolicy: "exclude",
          order: "chronological",
          items: [{ role: "user", text: "Keep the package manager constraint" }],
        },
      });
      socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("routes two sessions to exclusive threads and resumes the recorded thread after restart", async () => {
    const ledger = new Ledger(":memory:");
    const firstManager = managerFor(new FakeOperator("opencode-a"));
    const firstRuntime = await createOperatorRuntime({ operators: firstManager, ledger });
    const complete = async (
      operator: FakeOperator,
      voiceSessionId: string,
      messageId: string,
      text: string,
    ) => {
      operator.emit({
        kind: "assistant-text",
        eventId: `${messageId}-text`,
        sessionID: operator.target.sessionID,
        messageID: messageId,
        text,
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: `${messageId}-idle`,
        sessionID: operator.target.sessionID,
      });
      await until(() => ledger.replay(voiceSessionId, 0).events.at(-1)?.type === "TaskCompleted");
    };
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(
        JSON.stringify(taskCommand("voice-a", firstSession.connectionEpoch, "task-a")),
      );
      const operatorA = firstManager.operators.get("opencode-a")!;
      await until(() => operatorA.actions.length === 1);
      await complete(operatorA, "voice-a", "message-a", "A ready");

      const second = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-b",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify(taskCommand("voice-b", secondSession.connectionEpoch, "task-b")),
      );
      const bindingA = ledger.operatorBinding("voice-a")!;
      const bindingB = ledger.operatorBinding("voice-b")!;
      expect(bindingA.opencodeSessionId).not.toBe(bindingB.opencodeSessionId);
      const operatorB = firstManager.operators.get(bindingB.opencodeSessionId)!;
      await until(() => operatorB.actions.length === 1);
      await complete(operatorB, "voice-b", "message-b", "B ready");
      expect(
        ledger
          .replay("voice-a", 0)
          .events.slice(-3)
          .map(({ type }) => type),
      ).toEqual(["TaskAccepted", "AssistantTurnFinal", "TaskCompleted"]);
      expect(
        ledger
          .replay("voice-b", 0)
          .events.slice(-3)
          .map(({ type }) => type),
      ).toEqual(["TaskAccepted", "AssistantTurnFinal", "TaskCompleted"]);
      first.socket.close();
      second.socket.close();
    } finally {
      await firstRuntime.close();
    }

    const resumedOperator = new FakeOperator("opencode-a");
    const resumedOpenAi = new FakeOpenAiRealtime();
    const secondRuntime = await createOperatorRuntime({
      operators: managerFor(resumedOperator),
      ledger,
      openAiRealtime: resumedOpenAi,
    });
    try {
      const resumed = await Inbox.open(`ws://127.0.0.1:${secondRuntime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      resumed.socket.send(
        JSON.stringify({
          ...taskCommand("voice-a", resumedSession.connectionEpoch, "task-a-resumed"),
          taskId: "task-2",
        }),
      );
      await until(() => resumedOperator.actions.length === 1);
      expect(ledger.operatorBinding("voice-a")?.opencodeSessionId).toBe("opencode-a");
      await complete(resumedOperator, "voice-a", "message-a2", "A resumed");
      const call = await fetch(`http://127.0.0.1:${secondRuntime.port}/v1/openai/calls`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId: "voice-a",
          connectionEpoch: resumedSession.connectionEpoch,
          sdp: "v=0\r\n",
        }),
      });
      expect(call.status).toBe(200);
      expect(resumedOpenAi.created).toHaveLength(1);
      expect(resumedOpenAi.created[0]!.contextSnapshot).toMatchObject({
        voiceSessionId: "voice-a",
        threadGeneration: 1,
        contextEpoch: 1,
        dialogue: [
          { role: "assistant", text: "A resumed" },
          { role: "assistant", text: "A ready" },
        ],
        tasks: [
          { status: "completed", title: "Report readiness", summary: "A resumed" },
          { status: "completed", title: "Report readiness", summary: "A ready" },
        ],
      });
      resumed.socket.close();
    } finally {
      await secondRuntime.close();
      ledger.close();
    }
  });

  test("rotates one session to an empty generation and resumes only that thread after restart", async () => {
    const ledger = new Ledger(":memory:");
    const manager = managerFor(new FakeOperator("opencode-original"));
    const runtime = await createOperatorRuntime({ operators: manager, ledger });
    let resetBindingId: string;
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      const reset = await inbox.type("command");
      expect(reset).toMatchObject({
        duplicate: false,
        outcome: {
          reset: {
            previousThreadGeneration: 1,
            threadGeneration: 2,
            previousContextEpoch: 1,
            contextEpoch: 2,
            previousOpenCodeSessionId: "opencode-original",
          },
        },
      });
      resetBindingId = reset.outcome.reset.openCodeSessionId;
      expect(resetBindingId).toBe("operator-session-voice-1-g2");
      expect(manager.created).toEqual([
        { voiceSessionId: "voice-1", threadGeneration: 1, thinkingEffort: "low" },
        { voiceSessionId: "voice-1", threadGeneration: 2, thinkingEffort: "low" },
      ]);
      expect(ledger.operatorBindingHistory("voice-1").map(({ status }) => status)).toEqual([
        "superseded",
        "active",
      ]);

      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("command")).toMatchObject({ duplicate: true });
      expect(manager.created).toHaveLength(2);
      inbox.socket.send(
        JSON.stringify(resetCommand("voice-1", session.connectionEpoch, "stale-reset")),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("Stale Reset generation") },
      });
      expect(manager.created).toHaveLength(2);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }

    const resumedOperator = new FakeOperator(resetBindingId!);
    const resumedManager = managerFor(resumedOperator);
    const resumedRuntime = await createOperatorRuntime({ operators: resumedManager, ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${resumedRuntime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumed = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", resumed.connectionEpoch, "after-reset"),
          taskId: "task-after-reset",
        }),
      );
      await until(() => resumedOperator.actions.length === 1);
      expect(ledger.operatorBinding("voice-1")).toMatchObject({
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: resetBindingId!,
      });
      expect(resumedManager.created).toHaveLength(0);
      inbox.socket.close();
    } finally {
      await resumedRuntime.close();
      ledger.close();
    }
  });

  test("refuses Reset before creating a thread when operator work is outstanding", async () => {
    const operator = new FakeOperator();
    const manager = managerFor(operator);
    const runtime = await createOperatorRuntime({ operators: manager });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "work")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(JSON.stringify(resetCommand("voice-1", session.connectionEpoch)));
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("outstanding operator work") },
      });
      expect(manager.created).toHaveLength(1);
      expect(runtime.ledger.operatorBinding("voice-1")).toMatchObject({
        threadGeneration: 1,
        contextEpoch: 1,
      });
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("drops an old operator event emitted while switching session subscriptions", async () => {
    const operatorA = new StaleOnAbortOperator("opencode-a");
    const manager = managerFor(operatorA);
    const runtime = await createOperatorRuntime({ operators: manager });
    const complete = async (operator: FakeOperator, voiceSessionId: string, marker: string) => {
      operator.emit({
        kind: "assistant-text",
        eventId: `${marker}-text`,
        sessionID: operator.target.sessionID,
        messageID: `${marker}-message`,
        text: marker,
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: `${marker}-idle`,
        sessionID: operator.target.sessionID,
      });
      await until(
        () => runtime.ledger.replay(voiceSessionId, 0).events.at(-1)?.type === "TaskCompleted",
      );
    };
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-a",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(JSON.stringify(taskCommand("voice-a", firstSession.connectionEpoch, "a")));
      await until(() => operatorA.actions.length === 1);
      await complete(operatorA, "voice-a", "A ready");

      const second = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-b",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify(taskCommand("voice-b", secondSession.connectionEpoch, "b")),
      );
      const operatorB = manager.operators.get("operator-session-voice-b")!;
      await until(() => operatorB.actions.length === 1);
      expect(runtime.ledger.replay("voice-b", 0).events.map(({ type }) => type)).toEqual([
        "SessionReady",
        "TaskAccepted",
      ]);
      await complete(operatorB, "voice-b", "B ready");
      first.socket.close();
      second.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("fails closed on unknown resume and preserves an existing binding on duplicate start", async () => {
    const operator = new FakeOperator("opencode-original");
    const manager = managerFor(operator);
    const runtime = await createOperatorRuntime({ operators: manager });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      await first.type("session");
      expect(runtime.ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe(
        "opencode-original",
      );

      const duplicate = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      duplicate.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      expect(await duplicate.type("error")).toMatchObject({
        error: { message: expect.stringContaining("already exists; resume it") },
      });
      expect(runtime.ledger.operatorBinding("voice-1")?.opencodeSessionId).toBe(
        "opencode-original",
      );
      expect(manager.discarded).toEqual(["operator-session-voice-1"]);

      const unknown = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      unknown.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "unknown",
          provider: "openai",
          owner: "desktop",
        }),
      );
      expect(await unknown.type("error")).toMatchObject({
        error: { message: "Unknown session unknown" },
      });
      first.socket.close();
      duplicate.socket.close();
      unknown.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("rejects cross-session cancellation of the active operator task", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const firstSession = await first.type("session");
      first.socket.send(JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-without-task"),
          taskId: undefined,
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("requires taskId") },
      });
      first.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", firstSession.connectionEpoch, "cancel-stale-task"),
          taskId: "stale-task",
          type: "TaskCancel",
          payload: {},
        }),
      );
      expect(await first.type("error")).toMatchObject({
        error: { message: expect.stringContaining("not stale-task") },
      });

      const second = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      second.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await second.type("session");
      second.socket.send(
        JSON.stringify({
          ...taskCommand("voice-2", secondSession.connectionEpoch, "cancel-c2"),
          type: "TaskCancel",
          payload: { reason: "wrong session" },
        }),
      );
      expect(await second.type("error")).toMatchObject({
        error: { message: expect.stringContaining("belongs to another session") },
      });
      expect(operator.actions).toHaveLength(1);
      first.socket.close();
      second.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the durable active-task guard across runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", binding("voice-1"));
    const command = taskCommand("voice-1", epoch, "persisted-command");
    ledger.commitCommand(command, () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");

    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator), ledger });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-2",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(
        JSON.stringify(taskCommand("voice-2", session.connectionEpoch, "new-command")),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("already handling task") },
      });
      expect(operator.actions).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("dispatches a durably pending cancellation after runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.startSessionConnection("voice-1", "openai", "desktop", binding("voice-1"));
    ledger.commitCommand(taskCommand("voice-1", epoch, "persisted-command"), () => [
      {
        eventId: "persisted-accepted",
        source: "operator",
        ingestionPolicy: "eligible",
        taskId: "task-1",
        type: "TaskAccepted",
        payload: {},
      },
    ]);
    ledger.claimTaskDispatch("persisted-command");
    ledger.transitionTaskDispatch("persisted-command", "dispatching", "active");
    ledger.commitCommand({
      ...taskCommand("voice-1", epoch, "persisted-cancel"),
      type: "TaskCancel",
      payload: { reason: "Stop" },
    });

    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator), ledger });
    try {
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toEqual({ kind: "abort", commandId: "persisted-cancel" });
      await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
      expect(ledger.recoverTaskDispatches()).toEqual([]);
      expect(ledger.recoverOperatorActions()).toEqual([]);
    } finally {
      await runtime.close();
      ledger.close();
    }
  });

  test("fences a new task until the cancelled OpenCode turn becomes idle", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "task-a")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-a"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b-too-early"),
          taskId: "task-2",
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      operator.emit({
        kind: "assistant-text",
        eventId: "late-a-text",
        sessionID: "operator-session",
        messageID: "message-a",
        text: "Late result from task A",
        finalized: true,
      });
      operator.emit({ kind: "completed", eventId: "idle-a", sessionID: "operator-session" });
      await Bun.sleep(10);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => operator.actions.length === 3);
      expect(operator.actions.at(-1)).toMatchObject({ kind: "prompt", commandId: "task-b" });
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result from task A",
          ),
      ).toBeFalse();
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("restores the cancellation settling fence across runtime restart", async () => {
    const ledger = new Ledger(":memory:");
    const firstOperator = new FakeOperator();
    const firstRuntime = await createOperatorRuntime({
      operators: managerFor(firstOperator),
      ledger,
    });
    const firstInbox = await Inbox.open(`ws://127.0.0.1:${firstRuntime.port}/v1/control`);
    firstInbox.socket.send(
      JSON.stringify({
        type: "start",
        sessionId: "voice-1",
        provider: "openai",
        owner: "desktop",
      }),
    );
    const firstSession = await firstInbox.type("session");
    firstInbox.socket.send(
      JSON.stringify(taskCommand("voice-1", firstSession.connectionEpoch, "restart-task-a")),
    );
    await until(() => firstOperator.actions.length === 1);
    firstInbox.socket.send(
      JSON.stringify({
        ...taskCommand("voice-1", firstSession.connectionEpoch, "restart-cancel-a"),
        type: "TaskCancel",
        payload: {},
      }),
    );
    await until(() => ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled");
    expect(ledger.operatorSettling()).toBeTrue();
    firstInbox.socket.close();
    await firstRuntime.close();

    const secondOperator = new FakeOperator();
    const secondRuntime = await createOperatorRuntime({
      operators: managerFor(secondOperator),
      ledger,
    });
    try {
      const secondInbox = await Inbox.open(`ws://127.0.0.1:${secondRuntime.port}/v1/control`);
      secondInbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const secondSession = await secondInbox.type("session");
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b-early"),
          taskId: "task-2",
        }),
      );
      expect(await secondInbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("settling the previous task") },
      });

      secondOperator.emit({
        kind: "assistant-text",
        eventId: "restart-late-a-text",
        sessionID: "operator-session",
        messageID: "message-a",
        text: "Late result after restart",
        finalized: true,
      });
      secondOperator.emit({
        kind: "completed",
        eventId: "restart-idle-a",
        sessionID: "operator-session",
      });
      await until(() => !ledger.operatorSettling());
      secondInbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", secondSession.connectionEpoch, "restart-task-b"),
          taskId: "task-2",
        }),
      );
      await until(() => secondOperator.actions.length === 1);
      expect(secondOperator.actions[0]).toMatchObject({
        kind: "prompt",
        commandId: "restart-task-b",
      });
      expect(
        ledger
          .replay("voice-1", 0)
          .events.some(
            (event) =>
              event.type === "AssistantTurnFinal" &&
              event.payload.text === "Late result after restart",
          ),
      ).toBeFalse();
      secondInbox.socket.close();
    } finally {
      await secondRuntime.close();
      ledger.close();
    }
  });

  test("ignores a stale control result after the task terminates", async () => {
    const operator = new DeferredAbortOperator();
    const errors: unknown[] = [];
    const runtime = await createOperatorRuntime({
      operators: managerFor(operator),
      onError: (error) => errors.push(error),
    });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);

      operator.emit({
        kind: "assistant-text",
        eventId: "operator-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Finished before cancellation returned",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "operator-idle",
        sessionID: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await Bun.sleep(10);

      expect(errors).toEqual([]);
      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskCompleted", "TaskCancelled"].includes(event.type)),
      ).toHaveLength(1);
      expect(runtime.ledger.recoverTaskDispatches()).toEqual([]);
      expect(runtime.ledger.recoverOperatorActions()).toEqual([]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("attributes an OpenCode failure emitted during an accepted abort to cancellation", async () => {
    const operator = new DeferredAbortOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          ...taskCommand("voice-1", session.connectionEpoch, "cancel-c1"),
          type: "TaskCancel",
          payload: {},
        }),
      );
      await until(() => operator.actions.length === 2);
      operator.emit({
        kind: "failed",
        eventId: "abort-failure",
        sessionID: "operator-session",
        message: "Request aborted",
      });
      await Bun.sleep(10);
      expect(
        runtime.ledger.replay("voice-1", 0).events.some((event) => event.type === "TaskFailed"),
      ).toBeFalse();

      operator.resolveAbort({ kind: "accepted", commandId: "cancel-c1" });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCancelled",
      );

      expect(
        runtime.ledger
          .replay("voice-1", 0)
          .events.filter((event) => ["TaskFailed", "TaskCancelled"].includes(event.type))
          .map((event) => event.type),
      ).toEqual(["TaskCancelled"]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("does not complete a task from an idle event before its finalized assistant turn", async () => {
    const operator = new DeferredPromptOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    try {
      const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "voice-1",
          provider: "openai",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      inbox.socket.send(JSON.stringify(taskCommand("voice-1", session.connectionEpoch, "c1")));
      await until(() => operator.actions.length === 1);

      operator.emit({
        kind: "completed",
        eventId: "stale-idle",
        sessionID: "operator-session",
      });
      await Bun.sleep(10);
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
      ]);

      operator.resolvePrompt({ kind: "accepted", commandId: "c1" });
      operator.emit({
        kind: "assistant-text",
        eventId: "current-text",
        sessionID: "operator-session",
        messageID: "message-1",
        text: "Ready",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "current-idle",
        sessionID: "operator-session",
      });
      await until(
        () => runtime.ledger.replay("voice-1", 0).events.at(-1)?.type === "TaskCompleted",
      );
      expect(runtime.ledger.replay("voice-1", 0).events.map((event) => event.type)).toEqual([
        "SessionReady",
        "TaskAccepted",
        "AssistantTurnFinal",
        "TaskCompleted",
      ]);
      inbox.socket.close();
    } finally {
      await runtime.close();
    }
  });

  test("serially retries frozen current and superseded bindings before local deletion", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.startSessionConnection("session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-g1",
      directory: "/project",
      agent: "overseer",
      providerId: OPERATOR_PROFILES.development.providerID,
      modelId: OPERATOR_PROFILES.development.modelID,
      variant: OPERATOR_PROFILES.development.variant,
    });
    ledger.commitSessionReset(
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "reset-event",
        commandId: "reset-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      },
      {
        voiceSessionId: "session-1",
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: "operator-g2",
        directory: "/project",
        agent: "overseer",
        providerId: OPERATOR_PROFILES.development.providerID,
        modelId: OPERATOR_PROFILES.development.modelID,
        variant: OPERATOR_PROFILES.development.variant,
      },
    );
    const manager = new FakeOperatorManager(new FakeOperator("operator-g2"));
    manager.deletionKinds.set("operator-g2", ["indeterminate", "verified-absent"]);
    const runtime = await createOperatorRuntime({ ledger, operators: manager });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-client",
    });
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      const previewResponse = await fetch(
        `http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-client-id": "desktop-client" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        },
      );
      const preview = (await previewResponse.json()) as { confirmationToken: string };
      const deletion = {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: session.connectionEpoch,
        eventId: "delete-event",
        commandId: "delete-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "session-1",
          confirmationToken: preview.confirmationToken,
        },
      };
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: false,
        outcome: {
          status: "indeterminate",
          deletion: {
            state: "indeterminate",
            counts: { pending: 0, "verified-absent": 1, failed: 0, indeterminate: 1 },
          },
        },
      });
      expect(ledger.operatorBinding("session-1")).toBeDefined();
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: true,
        outcome: { status: "succeeded", deletion: { state: "finalized", targetCount: 2 } },
      });
      expect(manager.deleted).toEqual(["operator-g1", "operator-g2", "operator-g2"]);
      expect(() => ledger.replay("session-1", 0)).toThrow("Deleted session");
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });

  test("durably fails an incompatible frozen generation without retry-loop exceptions", async () => {
    const ledger = new Ledger(":memory:");
    const epoch = ledger.startSessionConnection("session-1", "openai", "desktop", {
      voiceSessionId: "session-1",
      threadGeneration: 1,
      contextEpoch: 1,
      opencodeSessionId: "operator-g1",
      directory: "/project",
      agent: "overseer",
      providerId: OPERATOR_PROFILES.development.providerID,
      modelId: OPERATOR_PROFILES.development.modelID,
      variant: OPERATOR_PROFILES.development.variant,
    });
    ledger.commitSessionReset(
      {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: epoch,
        eventId: "reset-event",
        commandId: "reset-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "SessionReset",
        payload: { expectedThreadGeneration: 1, expectedContextEpoch: 1 },
      },
      {
        voiceSessionId: "session-1",
        threadGeneration: 2,
        contextEpoch: 2,
        opencodeSessionId: "operator-g2",
        directory: "/project",
        agent: "overseer",
        providerId: OPERATOR_PROFILES.development.providerID,
        modelId: OPERATOR_PROFILES.development.modelID,
        variant: OPERATOR_PROFILES.development.variant,
      },
    );
    ledger.database
      .query(`
        UPDATE operator_thread_bindings SET agent = 'incompatible-agent'
        WHERE voice_session_id = 'session-1' AND thread_generation = 1
      `)
      .run();
    const manager = new FakeOperatorManager(new FakeOperator("operator-g2"));
    const runtime = await createOperatorRuntime({ ledger, operators: manager });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-client",
    });
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "session-1",
          provider: "openai",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      const preview = (await (
        await fetch(`http://127.0.0.1:${runtime.port}/v1/history/deletion-previews`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-client-id": "desktop-client" },
          body: JSON.stringify({ scope: { kind: "session", sessionId: "session-1" } }),
        })
      ).json()) as { confirmationToken: string };
      const deletion = {
        protocolVersion: 1,
        sessionId: "session-1",
        provider: "openai",
        connectionEpoch: session.connectionEpoch,
        eventId: "delete-event",
        commandId: "delete-command",
        source: "desktop",
        ingestionPolicy: "eligible",
        createdAt: new Date().toISOString(),
        type: "HistoryDeleteSession",
        payload: {
          targetSessionId: "session-1",
          confirmationToken: preview.confirmationToken,
        },
      };
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        outcome: {
          status: "failed",
          deletion: {
            state: "failed",
            counts: { pending: 0, "verified-absent": 1, failed: 1, indeterminate: 0 },
          },
        },
      });
      expect(manager.deleted).toEqual(["operator-g2"]);
      expect(ledger.operatorBinding("session-1")).toBeDefined();
      inbox.socket.send(JSON.stringify(deletion));
      expect(await inbox.type("command")).toMatchObject({
        duplicate: true,
        outcome: { status: "failed", deletion: { state: "failed" } },
      });
    } finally {
      inbox.socket.close();
      await runtime.close();
      ledger.close();
    }
  });
  test("delivers one frozen Gemini reconstruction snapshot to the owning client on each fresh control epoch", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    const first = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
      "x-client-id": "desktop-reconstruction",
    });
    let resumed: Inbox | undefined;
    try {
      first.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-history",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const initialSession = await first.next();
      const initialDelivery = await first.next();
      expect(initialSession.type).toBe("session");
      expect(initialDelivery.type).toBe("client.delivery");
      expect((await first.next()).type).toBe("event");
      expect(initialDelivery.delivery).toMatchObject({
        voiceSessionId: "gemini-history",
        recipientId: "desktop-reconstruction",
        owner: "desktop",
        connectionEpoch: initialSession.connectionEpoch,
        threadGeneration: 1,
        contextEpoch: 1,
        cursor: 1,
        payload: {
          kind: "context_snapshot",
          snapshot: { dialogue: [], tasks: [] },
        },
      });
      first.socket.send(
        JSON.stringify({
          type: "client.delivery.ack",
          ack: {
            voiceSessionId: "gemini-history",
            recipientId: "desktop-reconstruction",
            owner: "desktop",
            connectionEpoch: initialSession.connectionEpoch,
            expectedThreadGeneration: 1,
            expectedContextEpoch: 1,
            throughCursor: 1,
            receipt: "local_client",
          },
        }),
      );
      expect(await first.type("client.delivery.receipt")).toMatchObject({
        receipt: { throughCursor: 1, receipt: "local_client" },
      });

      runtime.appendEvent("gemini-history", initialSession.connectionEpoch, {
        eventId: "history-user",
        source: "system",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "history-user-turn", text: "Earlier question" },
      });
      runtime.appendEvent("gemini-history", initialSession.connectionEpoch, {
        eventId: "history-assistant",
        source: "system",
        ingestionPolicy: "eligible",
        type: "AssistantTurnFinal",
        payload: { turnId: "history-assistant-turn", text: "Earlier answer" },
      });
      first.socket.close();
      await Bun.sleep(20);

      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`, {
        "x-client-id": "desktop-reconstruction",
      });
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-history",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.next();
      const resumedDelivery = await resumed.next();
      expect(resumedSession.type).toBe("session");
      expect(resumedDelivery.type).toBe("client.delivery");
      expect(resumedSession.connectionEpoch).toBe(initialSession.connectionEpoch + 1);
      expect(resumedDelivery.delivery).toMatchObject({
        connectionEpoch: resumedSession.connectionEpoch,
        cursor: 1,
        payload: {
          kind: "context_snapshot",
          snapshot: {
            voiceSessionId: "gemini-history",
            threadGeneration: 1,
            contextEpoch: 1,
            dialogue: [
              { sequence: expect.any(Number), role: "assistant", text: "Earlier answer" },
              { sequence: expect.any(Number), role: "user", text: "Earlier question" },
            ],
          },
        },
      });
      expect(resumedDelivery.delivery.payload.snapshot.snapshotId).not.toBe(
        initialDelivery.delivery.payload.snapshot.snapshotId,
      );
    } finally {
      first.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });

  test("routes normalized Gemini tools through the selected session and fences reconnect generations", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    let resumed: Inbox | undefined;
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-voice",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "gemini-live-1",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 1,
          providerCallId: "provider-call-1",
          name: "delegate_to_operator",
          arguments: { instruction: "Inspect the active project" },
        }),
      );
      await until(() => operator.actions.length === 1);
      expect(operator.actions[0]).toMatchObject({
        kind: "prompt",
        text: "Inspect the active project",
      });

      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "gemini-live-1",
          generation: 1,
          kind: "closed",
          reconnectable: true,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 1,
          providerCallId: "stale-call",
          name: "cancel_operator_task",
          arguments: {},
        }),
      );
      expect(await inbox.type("error")).toMatchObject({
        error: { message: expect.stringContaining("not ready") },
      });
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "gemini-live-1",
          generation: 2,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "gemini-live-1",
          generation: 2,
          providerCallId: "provider-call-1",
          name: "delegate_to_operator",
          arguments: { instruction: "Inspect the active project" },
        }),
      );
      await Bun.sleep(10);
      expect(operator.actions).toHaveLength(1);
      inbox.socket.close();
      await Bun.sleep(20);
      operator.emit({
        kind: "assistant-text",
        eventId: "gemini-text",
        sessionID: "operator-session",
        messageID: "gemini-message",
        text: "The project is ready.",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "gemini-complete",
        sessionID: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.delegationForProviderCall(
            "gemini-voice",
            "gemini-live-1",
            "provider-call-1",
          )?.callbackState === "eligible",
      );
      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-voice",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      expect(await resumed.type("gemini.tool.result")).toMatchObject({
        logicalCallId: "gemini-live-1",
        generation: 2,
        providerCallId: "provider-call-1",
        name: "delegate_to_operator",
        result: { status: "completed", summary: "The project is ready." },
      });
      expect(
        runtime.ledger.delegationForProviderCall("gemini-voice", "gemini-live-1", "provider-call-1")
          ?.callbackState,
      ).toBe("sent");
    } finally {
      inbox.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });

  test("anchors a closed Gemini late outcome at close before finalized dialogue", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-closed",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "closed-call",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "closed-call",
          generation: 1,
          providerCallId: "closed-provider-call",
          name: "delegate_to_operator",
          arguments: { instruction: "Finish after close" },
        }),
      );
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "closed-call",
          generation: 1,
          kind: "closed",
          reconnectable: false,
        }),
      );
      await Bun.sleep(10);
      const closeSequence = runtime.ledger.sessionEventSequence("gemini-closed");
      runtime.appendEvent("gemini-closed", session.connectionEpoch, {
        eventId: "late-user",
        source: "system",
        ingestionPolicy: "eligible",
        type: "UserTurnFinal",
        payload: { turnId: "late-user-turn", text: "Question after close" },
      });
      runtime.appendEvent("gemini-closed", session.connectionEpoch, {
        eventId: "late-assistant",
        source: "system",
        ingestionPolicy: "eligible",
        type: "AssistantTurnFinal",
        payload: { turnId: "late-assistant-turn", text: "Answer after close" },
      });
      operator.emit({
        kind: "assistant-text",
        eventId: "closed-answer",
        sessionID: "operator-session",
        messageID: "closed-message",
        text: "Closed result",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "closed-complete",
        sessionID: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'gemini-closed'",
            )
            .get()?.count === 1,
      );
      const delegation = runtime.ledger.delegationForProviderCall(
        "gemini-closed",
        "closed-call",
        "closed-provider-call",
      )!;
      expect(
        runtime.ledger.lateOutcomeCandidate(
          `late-outcome:${delegation.delegationId}:${delegation.terminalEventSequence}`,
        ),
      ).toMatchObject({ state: "hidden", originEventSequence: closeSequence });
    } finally {
      inbox.socket.close();
      await runtime.close();
    }
  });

  test("does not replay a closed Gemini callback on control reconnect", async () => {
    const operator = new FakeOperator();
    const runtime = await createOperatorRuntime({ operators: managerFor(operator) });
    const inbox = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
    let resumed: Inbox | undefined;
    try {
      inbox.socket.send(
        JSON.stringify({
          type: "start",
          sessionId: "gemini-reconnect-closed",
          provider: "gemini",
          owner: "desktop",
        }),
      );
      const session = await inbox.type("session");
      await inbox.type("event");
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.started",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
        }),
      );
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
          providerCallId: "reconnect-closed-provider-call",
          name: "delegate_to_operator",
          arguments: { instruction: "Finish after reconnect" },
        }),
      );
      await until(() => operator.actions.length === 1);
      inbox.socket.send(
        JSON.stringify({
          schemaVersion: 1,
          type: "gemini.transport.ended",
          logicalCallId: "reconnect-closed-call",
          generation: 1,
          kind: "closed",
          reconnectable: false,
        }),
      );
      inbox.socket.close();
      await Bun.sleep(10);
      resumed = await Inbox.open(`ws://127.0.0.1:${runtime.port}/v1/control`);
      resumed.socket.send(
        JSON.stringify({
          type: "resume",
          sessionId: "gemini-reconnect-closed",
          provider: "gemini",
          owner: "desktop",
          afterSequence: 0,
        }),
      );
      const resumedSession = await resumed.type("session");
      expect(resumedSession.connectionEpoch).toBe(session.connectionEpoch + 1);
      await resumed.type("event");
      operator.emit({
        kind: "assistant-text",
        eventId: "reconnect-answer",
        sessionID: "operator-session",
        messageID: "reconnect-message",
        text: "Reconnect result",
        finalized: true,
      });
      operator.emit({
        kind: "completed",
        eventId: "reconnect-complete",
        sessionID: "operator-session",
      });
      await until(
        () =>
          runtime.ledger.database
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM late_outcome_candidates WHERE session_id = 'gemini-reconnect-closed'",
            )
            .get()?.count === 1,
      );
      expect(
        runtime.ledger.lateOutcomeCandidate(
          runtime.ledger.database
            .query<{ candidate_id: string }, []>(
              "SELECT candidate_id FROM late_outcome_candidates WHERE session_id = 'gemini-reconnect-closed'",
            )
            .get()!.candidate_id,
        ),
      ).toMatchObject({ state: "hidden" });
    } finally {
      inbox.socket.close();
      resumed?.socket.close();
      await runtime.close();
    }
  });
});
