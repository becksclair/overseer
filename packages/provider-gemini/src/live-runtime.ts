import {
  GEMINI_CONTROL_LIMITS,
  parseGeminiControlClientMessage,
  parseGeminiControlServerMessage,
  geminiStandingInstructionsSchema,
  contextSnapshotSchema,
  type ContextSnapshot,
  type GeminiControlClientMessage,
  type GeminiControlServerMessage,
} from "@overseer/protocol";
import {
  GeminiLiveTransport,
  GEMINI_LIVE_LIMITS,
  type GeminiLiveEvent,
  type GeminiLiveSetup,
  type GeminiLiveSocketFactory,
  type JsonValue,
  type GeminiClientTurn,
} from "./live-transport.ts";
import type { GeminiReconnectTrigger } from "./session-resumption.ts";

export const GEMINI_OPERATOR_TOOLS: JsonValue[] = [
  {
    functionDeclarations: [
      {
        name: "delegate_to_operator",
        description: "Delegate bounded work to the session's operator thread.",
        parameters: {
          type: "OBJECT",
          properties: { instruction: { type: "STRING" } },
          required: ["instruction"],
        },
      },
      {
        name: "steer_operator",
        description: "Steer the active delegated work with a new instruction.",
        parameters: {
          type: "OBJECT",
          properties: { instruction: { type: "STRING" } },
          required: ["instruction"],
        },
      },
      {
        name: "cancel_operator_task",
        description: "Cancel the active delegated work.",
        parameters: { type: "OBJECT", properties: {} },
      },
      {
        name: "end_voice_call",
        description:
          "End the active voice call once the caller asks you to hang up or clearly takes their leave of you, judged from the whole conversation. If a goodbye is ambiguous, ask whether they are leaving first. Never use it for a quoted goodbye, a farewell to someone else or a question about hanging up.",
        parameters: {
          type: "OBJECT",
          properties: {
            reason: {
              type: "STRING",
              description: "Short reason for ending the voice call.",
            },
          },
        },
      },
      {
        name: "submit_task_draft",
        description:
          "Submit a non-authoritative draft for the exact pending task question or approval; never mutates work.",
        parameters: {
          type: "OBJECT",
          properties: {
            request_id: { type: "STRING" },
            kind: { type: "STRING", enum: ["question", "approval"] },
            answers: { type: "ARRAY", items: { type: "ARRAY", items: { type: "STRING" } } },
            decision: { type: "STRING", enum: ["approve", "deny"] },
            response: { type: "STRING" },
          },
          required: ["request_id", "kind"],
        },
      },
    ],
  },
];

export interface GeminiLiveRuntimeOptions {
  logicalCallId: string;
  url: string;
  setup: GeminiLiveSetup;
  socketFactory: GeminiLiveSocketFactory;
  sendControl(message: GeminiControlClientMessage): void;
  onEvent?: (event: GeminiLiveEvent) => void;
  contextSnapshot?: unknown;
  initialHistory?: GeminiClientTurn[];
}

/** Convert a validated context snapshot's newest-first dialogue into Gemini's chronological text turns. */
export function contextSnapshotToGeminiTurns(input: unknown): GeminiClientTurn[] {
  const snapshot = contextSnapshotSchema.parse(input) as ContextSnapshot;
  const turns = snapshot.dialogue.toReversed().map((item) => ({
    role: item.role === "assistant" ? ("model" as const) : ("user" as const),
    parts: [{ text: item.text }],
  }));
  if (turns.length > GEMINI_LIVE_LIMITS.clientTurns)
    throw new Error("Gemini client content turn count is invalid");
  const bytes = new TextEncoder().encode(
    JSON.stringify({ clientContent: { turns, turnComplete: true } }),
  ).byteLength;
  if (bytes > GEMINI_LIVE_LIMITS.outgoingFrameBytes)
    throw new Error("Gemini initial history exceeds the configured limit");
  return turns;
}

export class GeminiLiveRuntime {
  readonly transport: GeminiLiveTransport;
  readonly #logicalCallId: string;
  readonly #sendControl: (message: GeminiControlClientMessage) => void;
  readonly #onEvent?: (event: GeminiLiveEvent) => void;
  readonly #pendingCalls = new Map<
    string,
    Extract<GeminiControlClientMessage, { type: "gemini.tool.call" }>
  >();
  readonly #queuedResults = new Map<string, GeminiControlServerMessage>();
  readonly #cancelledCalls = new Map<string, GeminiControlServerMessage["name"]>();
  /** The model asked to end the call. Sent once its turn settles without an interruption. */
  #requestedEnd?: { turn: string; id: string; reason?: string };
  /** Sent to the daemon and not yet acknowledged. The provider already has its tool response. */
  #sentEnd?: Extract<GeminiControlClientMessage, { type: "gemini.tool.call" }>;
  #generation = 1;
  #pendingGeneration?: number;
  #announcedGeneration?: number;
  #endedGeneration?: number;

  constructor(options: GeminiLiveRuntimeOptions) {
    if (!options.logicalCallId.trim()) throw new Error("Gemini logical call ID is required");
    this.#logicalCallId = options.logicalCallId;
    this.#sendControl = options.sendControl;
    this.#onEvent = options.onEvent;
    const history =
      options.contextSnapshot === undefined
        ? (options.initialHistory ?? [])
        : contextSnapshotToGeminiTurns(options.contextSnapshot);
    this.transport = new GeminiLiveTransport({
      url: options.url,
      setup: {
        ...options.setup,
        tools: [...(options.setup.tools ?? []), ...GEMINI_OPERATOR_TOOLS],
      },
      socketFactory: options.socketFactory,
      initialHistory: history,
      onEvent: (event) => this.#handleEvent(event),
    });
  }

  get generation(): number {
    return this.#generation;
  }

  get hasPendingToolCalls(): boolean {
    return this.#pendingCalls.size > 0;
  }

  async connect(): Promise<void> {
    await this.transport.connect();
  }

  async reconnect(trigger: GeminiReconnectTrigger): Promise<void> {
    if (this.#pendingGeneration !== undefined)
      throw new Error("Gemini reconnect is already pending");
    this.#pendingGeneration = this.#generation + 1;
    try {
      await this.transport.reconnect(trigger);
    } catch (error) {
      this.#pendingGeneration = undefined;
      throw error;
    }
  }

  acceptControlMessage(input: unknown): void {
    const update = geminiStandingInstructionsSchema.safeParse(input);
    if (update.success) {
      const { logicalCallId, generation, instructions } = update.data;
      if (logicalCallId !== this.#logicalCallId || generation !== this.#generation)
        throw new Error("Gemini instruction update is stale or mismatched");
      if (this.transport.state === "ready") this.transport.sendStandingInstructions(instructions);
      return;
    }
    const message = parseGeminiControlServerMessage(input);
    if (message.logicalCallId !== this.#logicalCallId || message.generation !== this.#generation)
      throw new Error("Gemini control result is stale or mismatched");
    const cancelledName = this.#cancelledCalls.get(message.providerCallId);
    if (cancelledName) {
      if (cancelledName !== message.name)
        throw new Error("Gemini cancelled control result is mismatched");
      this.#cancelledCalls.delete(message.providerCallId);
      return;
    }
    if (this.#sentEnd?.providerCallId === message.providerCallId) {
      if (this.#sentEnd.name !== message.name)
        throw new Error("Gemini control result is not pending or is mismatched");
      this.#sentEnd = undefined;
      return;
    }
    const pending = this.#pendingCalls.get(message.providerCallId);
    if (!pending || pending.name !== message.name)
      throw new Error("Gemini control result is not pending or is mismatched");
    if (this.transport.state !== "ready") {
      if (this.transport.state !== "reconnectable" && this.transport.state !== "setting-up")
        throw new Error("Gemini control result arrived while the provider is unavailable");
      if (this.#queuedResults.has(message.providerCallId))
        throw new Error("Gemini control result is duplicated");
      this.#queuedResults.set(message.providerCallId, message);
      return;
    }
    this.#deliverControlResult(message);
  }

  /** The caller interrupted, so a call end the model asked for no longer reflects their turn. */
  withdrawEnd(): void {
    this.#requestedEnd = undefined;
  }

  close(): void {
    this.transport.close();
  }

  #sendEnded(kind: "closed" | "error", reconnectable: boolean): void {
    if (this.#announcedGeneration !== this.#generation) return;
    if (this.#endedGeneration === this.#generation) return;
    this.#endedGeneration = this.#generation;
    this.#sendNormalized({
      schemaVersion: 1,
      type: "gemini.transport.ended",
      logicalCallId: this.#logicalCallId,
      generation: this.#generation,
      kind,
      reconnectable,
    });
  }

  #handleEvent(event: GeminiLiveEvent): void {
    if (event.kind === "turn-released") {
      const end = this.#requestedEnd;
      this.#requestedEnd = undefined;
      if (end?.turn === event.turn.turn) {
        const message = parseGeminiControlClientMessage({
          schemaVersion: 1,
          type: "gemini.tool.call",
          logicalCallId: this.#logicalCallId,
          generation: this.#generation,
          providerCallId: end.id,
          name: "end_voice_call",
          arguments: end.reason ? { reason: end.reason } : {},
        });
        if (message.type !== "gemini.tool.call") throw new Error("Invalid Gemini tool call");
        this.#sentEnd = message;
        this.#sendControl(message);
      }
    } else if (
      event.kind === "setup-complete" ||
      (event.kind === "server-content" && event.interrupted) ||
      (event.kind === "tool-call-cancellation" &&
        this.#requestedEnd &&
        event.ids.includes(this.#requestedEnd.id))
    ) {
      this.#requestedEnd = undefined;
    }
    if (event.kind === "setup-complete") {
      if (event.resumed) {
        if (this.#pendingGeneration !== this.#generation + 1)
          throw new Error("Gemini resumed setup has no pending generation");
        this.#generation = this.#pendingGeneration;
        this.#pendingGeneration = undefined;
      } else if (this.#pendingGeneration !== undefined) {
        throw new Error("Gemini fresh setup cannot commit a pending generation");
      }
      this.#announcedGeneration = this.#generation;
      this.#endedGeneration = undefined;
      this.#sendNormalized({
        schemaVersion: 1,
        type: "gemini.transport.started",
        logicalCallId: this.#logicalCallId,
        generation: this.#generation,
      });
      for (const result of this.#queuedResults.values()) this.#deliverControlResult(result);
      this.#queuedResults.clear();
      for (const pending of this.#pendingCalls.values())
        this.#sendNormalized({ ...pending, generation: this.#generation });
      if (this.#sentEnd) {
        this.#sentEnd = { ...this.#sentEnd, generation: this.#generation };
        this.#sendNormalized(this.#sentEnd);
      }
    } else if (event.kind === "tool-call") {
      for (const call of event.calls) {
        const base = {
          schemaVersion: 1 as const,
          type: "gemini.tool.call" as const,
          logicalCallId: this.#logicalCallId,
          generation: this.#generation,
          providerCallId: call.id,
        };
        if (
          (call.name === "delegate_to_operator" || call.name === "steer_operator") &&
          typeof call.args === "object" &&
          call.args !== null &&
          !Array.isArray(call.args) &&
          typeof call.args.instruction === "string"
        ) {
          const message = parseGeminiControlClientMessage({
            ...base,
            name: call.name,
            arguments: { instruction: call.args.instruction },
          });
          if (message.type !== "gemini.tool.call") throw new Error("Invalid Gemini tool call");
          this.#pendingCalls.set(call.id, message);
          this.#sendControl(message);
        } else if (call.name === "cancel_operator_task") {
          const message = parseGeminiControlClientMessage({
            ...base,
            name: call.name,
            arguments: {},
          });
          if (message.type !== "gemini.tool.call") throw new Error("Invalid Gemini tool call");
          this.#pendingCalls.set(call.id, message);
          this.#sendControl(message);
        } else if (
          call.name === "end_voice_call" &&
          (call.args === undefined ||
            (typeof call.args === "object" && call.args !== null && !Array.isArray(call.args)))
        ) {
          // Gemini can block on a tool result, so answer now. The end itself waits for
          // this turn to settle, which leaves the caller room to interrupt or carry on.
          const turn = this.transport.activeTurn;
          const reason =
            typeof call.args === "object" && typeof call.args.reason === "string"
              ? call.args.reason.trim().slice(0, 240).trim()
              : undefined;
          if (turn) this.#requestedEnd = { turn, id: call.id, ...(reason && { reason }) };
          this.transport.sendToolResponse([
            {
              id: call.id,
              name: call.name,
              response: {
                status: "deferred",
                reason:
                  "The call ends after this turn unless the caller interrupts. Finish your goodbye and listen.",
              },
            },
          ]);
        } else if (
          call.name === "submit_task_draft" &&
          typeof call.args === "object" &&
          call.args !== null &&
          !Array.isArray(call.args)
        ) {
          const message = parseGeminiControlClientMessage({
            ...base,
            name: call.name,
            arguments: call.args,
          });
          if (message.type !== "gemini.tool.call")
            throw new Error("Invalid Gemini draft tool call");
          this.#pendingCalls.set(call.id, message);
          this.#sendControl(message);
        } else {
          this.close();
          throw new Error("Gemini emitted an unsupported or malformed operator tool call");
        }
      }
    } else if (event.kind === "tool-call-cancellation") {
      for (const providerCallId of event.ids) {
        const pending = this.#pendingCalls.get(providerCallId);
        if (!pending) continue;
        if (
          !this.#cancelledCalls.has(providerCallId) &&
          this.#cancelledCalls.size >= GEMINI_CONTROL_LIMITS.retainedCallReceipts
        )
          throw new Error("Gemini cancelled-call receipt capacity is exhausted");
        this.#pendingCalls.delete(providerCallId);
        this.#cancelledCalls.set(providerCallId, pending.name);
      }
    } else if (event.kind === "closed") {
      this.#sendEnded("closed", event.reconnect.kind === "resume");
    } else if (event.kind === "error") {
      this.#sendEnded("error", event.reconnect.kind === "resume");
    }
    this.#onEvent?.(event);
  }

  #sendNormalized(message: GeminiControlClientMessage): void {
    this.#sendControl(parseGeminiControlClientMessage(message));
  }

  #deliverControlResult(message: GeminiControlServerMessage): void {
    this.transport.sendToolResponse([
      {
        id: message.providerCallId,
        name: message.name,
        response: message.result,
      },
    ]);
    this.#pendingCalls.delete(message.providerCallId);
  }
}
