import {
  GEMINI_CONTROL_LIMITS,
  parseGeminiControlClientMessage,
  parseGeminiControlServerMessage,
  type GeminiControlClientMessage,
  type GeminiControlServerMessage,
} from "@overseer/protocol";
import {
  GeminiLiveTransport,
  type GeminiLiveEvent,
  type GeminiLiveSetup,
  type GeminiLiveSocketFactory,
  type JsonValue,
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
  readonly #cancelledCalls = new Map<string, GeminiControlServerMessage["name"]>();
  #generation = 1;
  #announcedGeneration?: number;
  #endedGeneration?: number;

  constructor(options: GeminiLiveRuntimeOptions) {
    if (!options.logicalCallId.trim()) throw new Error("Gemini logical call ID is required");
    this.#logicalCallId = options.logicalCallId;
    this.#sendControl = options.sendControl;
    this.#onEvent = options.onEvent;
    this.transport = new GeminiLiveTransport({
      url: options.url,
      setup: {
        ...options.setup,
        tools: [...(options.setup.tools ?? []), ...GEMINI_OPERATOR_TOOLS],
      },
      socketFactory: options.socketFactory,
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
    this.#generation += 1;
    try {
      await this.transport.reconnect(trigger);
    } catch (error) {
      this.#generation -= 1;
      throw error;
    }
  }

  acceptControlMessage(input: unknown): void {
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
    this.transport.sendToolResponse([
      {
        id: message.providerCallId,
        name: message.name,
        response: message.result,
      },
    ]);
    this.#pendingCalls.delete(message.providerCallId);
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
    if (event.kind === "setup-complete") {
      this.#announcedGeneration = this.#generation;
      this.#endedGeneration = undefined;
      this.#sendNormalized({
        schemaVersion: 1,
        type: "gemini.transport.started",
        logicalCallId: this.#logicalCallId,
        generation: this.#generation,
      });
      for (const pending of this.#pendingCalls.values())
        this.#sendNormalized({ ...pending, generation: this.#generation });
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
}
