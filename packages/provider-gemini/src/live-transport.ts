import {
  GeminiSessionResumption,
  type GeminiReconnectPlan,
  type GeminiReconnectTrigger,
} from "./session-resumption.ts";
import { GeminiTurnAssembler, type GeminiTurn } from "./turn-assembler.ts";

export const GEMINI_LIVE_LIMITS = {
  incomingFrameBytes: 1_048_576,
  outgoingFrameBytes: 262_144,
  audioDataCharacters: 262_144,
  retainedTurnTextBytes: 262_144,
  clientTurns: 32,
  toolCalls: 32,
} as const;

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface GeminiLiveSetup {
  model: string;
  generationConfig?: { [key: string]: JsonValue };
  systemInstruction?: { [key: string]: JsonValue };
  tools?: JsonValue[];
  realtimeInputConfig?: { [key: string]: JsonValue };
  contextWindowCompression?: { [key: string]: JsonValue };
  inputAudioTranscription?: { [key: string]: JsonValue };
  outputAudioTranscription?: { [key: string]: JsonValue };
}

export interface GeminiClientTurn {
  role: "user" | "model";
  parts: Array<{ text: string }>;
}

export interface GeminiToolCall {
  id: string;
  name: string;
  args: JsonValue;
}

export interface GeminiFunctionResponse {
  id: string;
  name: string;
  response: JsonValue;
}

export interface GeminiAudioChunk {
  mimeType: string;
  data: string;
}

export interface GeminiSocketMessageEvent {
  data: unknown;
}

export interface GeminiSocketCloseEvent {
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

export interface GeminiLiveSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: GeminiSocketMessageEvent) => void): void;
  addEventListener(type: "close", listener: (event: GeminiSocketCloseEvent) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export type GeminiLiveSocketFactory = (url: string) => GeminiLiveSocket;

export type GeminiTransportFailureReason =
  | "no-resumption-update"
  | "provider-non-resumable"
  | "invalid-resumption-update"
  | "ambiguous-send"
  | "protocol-error"
  | "explicit-close";

export type GeminiTransportReconnectPlan =
  | Extract<GeminiReconnectPlan, { kind: "resume" }>
  | {
      kind: "fail-closed";
      trigger: GeminiReconnectTrigger;
      reason: GeminiTransportFailureReason;
    };

export type GeminiLiveTransportState =
  | "idle"
  | "setting-up"
  | "ready"
  | "reconnectable"
  | "failed"
  | "closed";

export type GeminiLiveEvent =
  | { kind: "setup-complete"; resumed: boolean }
  | { kind: "tool-call"; calls: GeminiToolCall[] }
  | { kind: "tool-call-cancellation"; ids: string[] }
  | { kind: "input-transcript"; turn: GeminiTurn; text: string }
  | { kind: "output-transcript"; turn: GeminiTurn; text: string }
  | { kind: "turn-released"; turn: GeminiTurn; hangupRequested?: boolean }
  | { kind: "output-resumed" }
  | {
      kind: "server-content";
      turn: GeminiTurn;
      text: string;
      audio: GeminiAudioChunk[];
      generationComplete: boolean;
      turnComplete: boolean;
      interrupted: boolean;
    }
  | {
      kind: "session-resumption";
      resumable: boolean;
      newHandle?: string;
    }
  | { kind: "go-away"; timeLeft?: string; reconnect: GeminiTransportReconnectPlan }
  | {
      kind: "closed";
      code?: number;
      reason?: string;
      wasClean?: boolean;
      explicit: boolean;
      reconnect: GeminiTransportReconnectPlan;
    }
  | {
      kind: "error";
      code: "socket-error" | "protocol-error" | "ambiguous-send";
      message: string;
      reconnect: GeminiTransportReconnectPlan;
    };

export class GeminiLiveTransportError extends Error {
  constructor(
    readonly code:
      | "invalid-state"
      | "invalid-input"
      | "frame-too-large"
      | "ambiguous-send"
      | "protocol-error"
      | "not-reconnectable",
    message: string,
  ) {
    super(message);
    this.name = "GeminiLiveTransportError";
  }
}

export interface GeminiLiveTransportOptions {
  url: string;
  setup: GeminiLiveSetup;
  socketFactory: GeminiLiveSocketFactory;
  onEvent: (event: GeminiLiveEvent) => void;
  /** Bounded text-only context sent once on a fresh connection. */
  initialHistory?: GeminiClientTurn[];
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function decodeIncomingFrame(data: unknown): string {
  if (typeof data === "string") {
    if (textEncoder.encode(data).byteLength > GEMINI_LIVE_LIMITS.incomingFrameBytes) {
      throw new GeminiLiveTransportError("frame-too-large", "Gemini frame exceeds the input limit");
    }
    return data;
  }
  const bytes =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : undefined;
  if (!bytes) {
    throw new GeminiLiveTransportError(
      "protocol-error",
      "Gemini frame must be text JSON or UTF-8 bytes",
    );
  }
  if (bytes.byteLength > GEMINI_LIVE_LIMITS.incomingFrameBytes) {
    throw new GeminiLiveTransportError("frame-too-large", "Gemini frame exceeds the input limit");
  }
  try {
    return textDecoder.decode(bytes);
  } catch {
    throw new GeminiLiveTransportError("protocol-error", "Gemini binary frame is not valid UTF-8");
  }
}

function isSetupComplete(value: unknown): boolean {
  return value === null || (isRecord(value) && Object.keys(value).length === 0);
}

export class GeminiLiveTransport {
  readonly #url: string;
  readonly #setup: GeminiLiveSetup;
  readonly #socketFactory: GeminiLiveSocketFactory;
  readonly #onEvent: (event: GeminiLiveEvent) => void;
  readonly #initialHistory: GeminiClientTurn[];
  readonly #resumption = new GeminiSessionResumption();
  readonly #turns = new GeminiTurnAssembler();
  readonly #pendingTools = new Map<string, string>();
  readonly #turnSnapshots = new Map<string, GeminiTurn>();

  #state: GeminiLiveTransportState = "idle";
  #socket?: GeminiLiveSocket;
  #socketEpoch = 0;
  #activeTurn?: string;
  #awaitingNextOutput = false;
  #lastResumptionHandle?: string;
  #checkpointAtLastSend?: string;
  #applicationSendAmbiguous = false;
  #reconnectPlan?: GeminiTransportReconnectPlan;
  #setupResolve?: () => void;
  #setupReject?: (error: Error) => void;

  constructor(options: GeminiLiveTransportOptions) {
    if (options.url.length === 0 || options.setup.model.length === 0) {
      throw new GeminiLiveTransportError("invalid-input", "Gemini URL and model are required");
    }
    if (!options.setup.model.startsWith("models/")) {
      throw new GeminiLiveTransportError(
        "invalid-input",
        "Gemini setup model must use the models/{model} resource form",
      );
    }
    this.#url = options.url;
    this.#socketFactory = options.socketFactory;
    this.#onEvent = options.onEvent;
    this.#initialHistory = cloneInitialHistory(options.initialHistory ?? []);
    this.#setup = cloneJson(options.setup, "Gemini setup") as GeminiLiveSetup;
    encodeBounded(
      {
        setup: {
          ...this.#setup,
          ...(this.#initialHistory.length
            ? { historyConfig: { initialHistoryInClientContent: true } }
            : {}),
          sessionResumption: {},
        },
      },
      GEMINI_LIVE_LIMITS.outgoingFrameBytes,
      "Gemini setup",
    );
  }

  get state(): GeminiLiveTransportState {
    return this.#state;
  }

  get activeTurn(): string | undefined {
    return this.#activeTurn;
  }

  get retainedTurns(): number {
    return this.#turns.retainedTurns;
  }

  async connect(): Promise<void> {
    if (this.#state !== "idle") {
      throw new GeminiLiveTransportError("invalid-state", "Gemini transport can only connect once");
    }
    await this.#open(false);
  }

  async reconnect(trigger: GeminiReconnectTrigger): Promise<void> {
    const plan = this.#reconnectPlan;
    if (this.#state !== "reconnectable" || plan?.kind !== "resume" || plan.trigger !== trigger) {
      throw new GeminiLiveTransportError(
        "not-reconnectable",
        "Gemini transport has no matching safe resumption plan",
      );
    }
    this.#socketEpoch += 1;
    this.#socket?.close(1000, "resuming");
    this.#reconnectPlan = undefined;
    await this.#open(true, plan.handle);
  }

  sendClientContent(turn: string, turns: GeminiClientTurn[], turnComplete = true): void {
    this.#requireReady();
    validateClientTurns(turns, "Gemini client content", false);
    this.#sendApplication({ clientContent: { turns, turnComplete } }, turn);
  }

  sendStandingInstructions(text: string): void {
    this.#requireReady();
    this.#sendApplication({
      clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: false },
    });
  }

  sendAudio(turn: string, audio: GeminiAudioChunk): void {
    this.#requireReady();
    if (
      !audio.mimeType.startsWith("audio/") ||
      audio.data.length === 0 ||
      audio.data.length > GEMINI_LIVE_LIMITS.audioDataCharacters
    ) {
      throw new GeminiLiveTransportError(
        "invalid-input",
        "Gemini realtime audio is invalid or too large",
      );
    }
    this.#sendApplication({ realtimeInput: { audio } }, turn);
  }

  sendAudioStreamEnd(turn: string): void {
    this.#requireReady();
    this.#sendApplication({ realtimeInput: { audioStreamEnd: true } }, turn);
  }

  sendToolResponse(responses: GeminiFunctionResponse[]): void {
    this.#requireReady();
    if (responses.length === 0 || responses.length > GEMINI_LIVE_LIMITS.toolCalls) {
      throw new GeminiLiveTransportError("invalid-input", "Gemini tool response count is invalid");
    }
    const seen = new Set<string>();
    for (const response of responses) {
      const expectedName = this.#pendingTools.get(response.id);
      if (
        response.id.length === 0 ||
        response.name.length === 0 ||
        seen.has(response.id) ||
        expectedName !== response.name
      ) {
        throw new GeminiLiveTransportError(
          "invalid-input",
          "Gemini tool response does not match one pending function call",
        );
      }
      seen.add(response.id);
    }
    this.#sendApplication({ toolResponse: { functionResponses: responses } });
    for (const response of responses) this.#pendingTools.delete(response.id);
  }

  releaseTurn(turn: string): GeminiTurn {
    if (turn !== this.#activeTurn) {
      throw new GeminiLiveTransportError(
        "invalid-input",
        "Only the active Gemini turn can be released",
      );
    }
    const snapshot = this.#turnSnapshots.get(turn);
    if (!snapshot?.serverComplete) {
      throw new GeminiLiveTransportError(
        "invalid-state",
        "Gemini turn cannot be released before server-content completion",
      );
    }
    if (!this.#turns.release(turn)) {
      throw new GeminiLiveTransportError("invalid-state", "Gemini turn is not retained");
    }
    this.#turnSnapshots.delete(turn);
    this.#activeTurn = undefined;
    this.#awaitingNextOutput = false;
    const released = { ...snapshot };
    this.#onEvent({ kind: "turn-released", turn: released });
    return released;
  }

  close(code = 1000, reason = "client closed"): void {
    if (this.#state === "closed") return;
    this.#rejectSetup(new GeminiLiveTransportError("invalid-state", "Gemini transport was closed"));
    this.#state = "closed";
    this.#socketEpoch += 1;
    this.#socket?.close(code, reason);
    const reconnect: GeminiTransportReconnectPlan = {
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "explicit-close",
    };
    this.#onEvent({ kind: "closed", code, reason, explicit: true, reconnect });
  }

  forceTransportDropForTest(): boolean {
    if (this.#state !== "ready" && this.#state !== "reconnectable") return false;
    const resumable = this.#planReconnect("transport-closed").kind === "resume";
    this.#acceptClose({ code: 1006, reason: "forced test transport drop" }, this.#socketEpoch);
    return resumable;
  }

  hasSafeResumptionCheckpointForTest(): boolean {
    return (
      (this.#state === "ready" || this.#state === "reconnectable") &&
      this.#planReconnect("transport-closed").kind === "resume"
    );
  }

  async #open(resumed: boolean, handle?: string): Promise<void> {
    this.#state = "setting-up";
    const epoch = ++this.#socketEpoch;
    let socket: GeminiLiveSocket;
    try {
      socket = this.#socketFactory(this.#url);
    } catch (error) {
      this.#state = "failed";
      throw asTransportError(error, "Gemini socket creation failed");
    }
    this.#socket = socket;
    const barrier = new Promise<void>((resolve, reject) => {
      this.#setupResolve = resolve;
      this.#setupReject = reject;
    });
    socket.addEventListener("open", () => {
      if (epoch !== this.#socketEpoch || this.#state !== "setting-up") return;
      const sessionResumption = handle ? { handle } : {};
      try {
        const setupValue = {
          setup: {
            ...this.#setup,
            ...(this.#initialHistory.length
              ? { historyConfig: { initialHistoryInClientContent: true } }
              : {}),
            sessionResumption,
          },
        };
        socket.send(
          encodeBounded(setupValue, GEMINI_LIVE_LIMITS.outgoingFrameBytes, "Gemini setup"),
        );
      } catch (error) {
        this.#failAmbiguousSend(error, epoch);
      }
    });
    socket.addEventListener("message", (event) => this.#acceptMessage(event.data, epoch, resumed));
    socket.addEventListener("close", (event) => this.#acceptClose(event, epoch));
    socket.addEventListener("error", () => this.#acceptSocketError(epoch));
    await barrier;
  }

  #acceptMessage(data: unknown, epoch: number, resumed: boolean): void {
    if (epoch !== this.#socketEpoch || this.#state === "closed" || this.#state === "failed") return;
    try {
      const value = JSON.parse(decodeIncomingFrame(data)) as unknown;
      if (!isRecord(value)) {
        throw new GeminiLiveTransportError("protocol-error", "Gemini frame must be an object");
      }
      const kinds = [
        "setupComplete",
        "toolCall",
        "toolCallCancellation",
        "serverContent",
        "sessionResumptionUpdate",
        "goAway",
      ].filter((key) => key in value);
      if (kinds.length !== 1) {
        throw new GeminiLiveTransportError(
          "protocol-error",
          "Gemini frame must contain exactly one supported message type",
        );
      }
      const kind = kinds[0];
      if (kind === "setupComplete") {
        if (!isSetupComplete(value.setupComplete)) {
          throw new GeminiLiveTransportError(
            "protocol-error",
            "Gemini setup completion is malformed",
          );
        }
        if (this.#state !== "setting-up") {
          throw new GeminiLiveTransportError("protocol-error", "Duplicate Gemini setup completion");
        }
        this.#state = "ready";
        this.#applicationSendAmbiguous = false;
        this.#checkpointAtLastSend = undefined;
        if (!resumed && this.#initialHistory.length) {
          try {
            this.#sendHistory();
          } catch {
            return;
          }
        }
        const resolve = this.#setupResolve;
        this.#setupResolve = undefined;
        this.#setupReject = undefined;
        this.#onEvent({ kind: "setup-complete", resumed });
        resolve?.();
        return;
      }
      if (this.#state !== "ready" && this.#state !== "reconnectable") {
        throw new GeminiLiveTransportError(
          "protocol-error",
          "Gemini application message arrived before setup completion",
        );
      }
      if (kind === "toolCall") this.#acceptToolCall(value.toolCall);
      if (kind === "toolCallCancellation") this.#acceptToolCancellation(value.toolCallCancellation);
      if (kind === "serverContent") this.#acceptServerContent(value.serverContent);
      if (kind === "sessionResumptionUpdate") {
        this.#acceptResumption(value.sessionResumptionUpdate);
      }
      if (kind === "goAway") this.#acceptGoAway(value.goAway);
    } catch (error) {
      this.#failProtocol(error, epoch);
    }
  }

  #acceptToolCall(raw: unknown): void {
    if (!isRecord(raw) || !Array.isArray(raw.functionCalls)) {
      throw new GeminiLiveTransportError("protocol-error", "Gemini tool call is malformed");
    }
    if (raw.functionCalls.length === 0 || raw.functionCalls.length > GEMINI_LIVE_LIMITS.toolCalls) {
      throw new GeminiLiveTransportError("protocol-error", "Gemini tool call count is invalid");
    }
    const batchIds = new Set<string>();
    const calls = raw.functionCalls.map((entry): GeminiToolCall => {
      if (!isRecord(entry) || !isNonEmptyString(entry.id) || !isNonEmptyString(entry.name)) {
        throw new GeminiLiveTransportError("protocol-error", "Gemini function call is malformed");
      }
      if (this.#pendingTools.has(entry.id) || batchIds.has(entry.id)) {
        throw new GeminiLiveTransportError(
          "protocol-error",
          "Gemini function call ID is duplicated",
        );
      }
      const args = isJsonValue(entry.args) ? entry.args : {};
      batchIds.add(entry.id);
      return { id: entry.id, name: entry.name, args };
    });
    if (this.#pendingTools.size + calls.length > GEMINI_LIVE_LIMITS.toolCalls) {
      throw new GeminiLiveTransportError(
        "protocol-error",
        "Gemini pending tool call count exceeds the configured limit",
      );
    }
    for (const call of calls) this.#pendingTools.set(call.id, call.name);
    this.#onEvent({ kind: "tool-call", calls });
  }

  #acceptToolCancellation(raw: unknown): void {
    if (!isRecord(raw) || !Array.isArray(raw.ids) || raw.ids.some((id) => !isNonEmptyString(id))) {
      throw new GeminiLiveTransportError("protocol-error", "Gemini tool cancellation is malformed");
    }
    const ids = raw.ids as string[];
    for (const id of ids) this.#pendingTools.delete(id);
    this.#onEvent({ kind: "tool-call-cancellation", ids: [...ids] });
  }

  #acceptServerContent(raw: unknown): void {
    if (!isRecord(raw) || !this.#activeTurn) {
      throw new GeminiLiveTransportError(
        "protocol-error",
        "Gemini server content has no active local turn",
      );
    }
    const turn = this.#activeTurn;
    const text = extractModelText(raw.modelTurn);
    const audio = extractModelAudio(raw.modelTurn);
    const inputText = extractTranscript(raw.inputTranscription);
    const outputText = extractTranscript(raw.outputTranscription);
    const retained = this.#turnSnapshots.get(turn);
    const retainedTextBytes = textEncoder.encode(
      `${retained?.input ?? ""}${inputText}${retained?.output ?? ""}${outputText}${retained?.serverText ?? ""}${text}`,
    ).byteLength;
    if (retainedTextBytes > GEMINI_LIVE_LIMITS.retainedTurnTextBytes) {
      throw new GeminiLiveTransportError(
        "frame-too-large",
        "Gemini retained turn text exceeds the configured limit",
      );
    }
    if (inputText) {
      const snapshot = this.#turns.accept({ kind: "input-transcript", turn, text: inputText });
      this.#turnSnapshots.set(turn, snapshot);
      this.#onEvent({ kind: "input-transcript", turn: snapshot, text: inputText });
    }
    // A retained turn can still receive old transcripts. Actual model audio after
    // turnComplete identifies new output, including a transcript in the same frame.
    if (audio.length && this.#awaitingNextOutput) {
      this.#awaitingNextOutput = false;
      this.#onEvent({ kind: "output-resumed" });
    }
    if (outputText) {
      const snapshot = this.#turns.accept({ kind: "output-transcript", turn, text: outputText });
      this.#turnSnapshots.set(turn, snapshot);
      this.#onEvent({ kind: "output-transcript", turn: snapshot, text: outputText });
    }
    const turnComplete = raw.turnComplete === true;
    if (turnComplete) this.#awaitingNextOutput = true;
    const snapshot = this.#turns.accept({
      kind: "server-content",
      turn,
      text,
      complete: turnComplete,
    });
    this.#turnSnapshots.set(turn, snapshot);
    this.#onEvent({
      kind: "server-content",
      turn: snapshot,
      text,
      audio,
      generationComplete: raw.generationComplete === true,
      turnComplete,
      interrupted: raw.interrupted === true,
    });
  }

  #acceptResumption(raw: unknown): void {
    if (!isRecord(raw)) {
      throw new GeminiLiveTransportError("protocol-error", "Gemini resumption update is malformed");
    }
    const resumable = raw.resumable;
    const newHandle = raw.newHandle;
    this.#resumption.accept({
      resumable: typeof resumable === "boolean" ? resumable : undefined,
      newHandle: typeof newHandle === "string" ? newHandle : undefined,
    });
    if (resumable === true && isNonEmptyString(newHandle)) {
      const checkpointAdvancesSend =
        this.#applicationSendAmbiguous && newHandle !== this.#checkpointAtLastSend;
      this.#lastResumptionHandle = newHandle;
      if (checkpointAdvancesSend) {
        this.#applicationSendAmbiguous = false;
        this.#checkpointAtLastSend = undefined;
      }
      this.#onEvent({ kind: "session-resumption", resumable: true, newHandle });
      this.#refreshGoAwayPlan();
      return;
    }
    this.#lastResumptionHandle = undefined;
    this.#onEvent({ kind: "session-resumption", resumable: resumable === true });
    this.#refreshGoAwayPlan();
  }

  #acceptGoAway(raw: unknown): void {
    if (!isRecord(raw)) {
      throw new GeminiLiveTransportError("protocol-error", "Gemini GoAway is malformed");
    }
    const reconnect = this.#planReconnect("go-away");
    this.#reconnectPlan = reconnect;
    this.#state = reconnect.kind === "resume" ? "reconnectable" : "failed";
    this.#onEvent({
      kind: "go-away",
      timeLeft: typeof raw.timeLeft === "string" ? raw.timeLeft : undefined,
      reconnect,
    });
    if (reconnect.kind === "fail-closed") this.#socket?.close(1011, reconnect.reason);
  }

  #acceptClose(event: GeminiSocketCloseEvent, epoch: number): void {
    if (
      epoch !== this.#socketEpoch ||
      this.#state === "closed" ||
      this.#state === "failed" ||
      this.#state === "idle"
    ) {
      return;
    }
    this.#rejectSetup(new GeminiLiveTransportError("invalid-state", "Gemini socket closed"));
    const reconnect =
      this.#state === "reconnectable" && this.#reconnectPlan
        ? this.#reconnectPlan
        : this.#planReconnect("transport-closed");
    this.#reconnectPlan = reconnect;
    this.#state = reconnect.kind === "resume" ? "reconnectable" : "failed";
    this.#onEvent({ kind: "closed", ...event, explicit: false, reconnect });
  }

  #acceptSocketError(epoch: number): void {
    if (epoch !== this.#socketEpoch || this.#state === "closed" || this.#state === "failed") return;
    this.#rejectSetup(new GeminiLiveTransportError("invalid-state", "Gemini socket errored"));
    const reconnect = this.#planReconnect("transport-closed");
    this.#reconnectPlan = reconnect;
    this.#state = reconnect.kind === "resume" ? "reconnectable" : "failed";
    this.#onEvent({
      kind: "error",
      code: "socket-error",
      message: "Gemini WebSocket error",
      reconnect,
    });
  }

  #claimTurn(turn: string): void {
    if (turn.length === 0 || turn.length > 128) {
      throw new GeminiLiveTransportError("invalid-input", "Gemini local turn ID is invalid");
    }
    if (this.#activeTurn && this.#activeTurn !== turn) {
      throw new GeminiLiveTransportError(
        "invalid-state",
        "Gemini transport permits only one unreleased local turn",
      );
    }
    this.#activeTurn = turn;
  }

  #requireReady(): void {
    if (this.#state !== "ready") {
      throw new GeminiLiveTransportError("invalid-state", "Gemini setup is not ready");
    }
  }

  #sendApplication(value: unknown, turn?: string): void {
    const frame = encodeBounded(
      value,
      GEMINI_LIVE_LIMITS.outgoingFrameBytes,
      "Gemini application frame",
    );
    const socket = this.#socket;
    if (!socket) {
      throw new GeminiLiveTransportError("invalid-state", "Gemini socket is unavailable");
    }
    if (turn) this.#claimTurn(turn);
    try {
      socket.send(frame);
      this.#applicationSendAmbiguous = true;
      this.#checkpointAtLastSend = this.#lastResumptionHandle;
    } catch (error) {
      this.#failAmbiguousSend(error, this.#socketEpoch);
      throw new GeminiLiveTransportError(
        "ambiguous-send",
        "Gemini socket did not confirm application frame ownership",
      );
    }
  }

  #sendHistory(): void {
    try {
      const frame = encodeBounded(
        { clientContent: { turns: this.#initialHistory, turnComplete: true } },
        GEMINI_LIVE_LIMITS.outgoingFrameBytes,
        "Gemini initial history",
      );
      const socket = this.#socket;
      if (!socket)
        throw new GeminiLiveTransportError("invalid-state", "Gemini socket is unavailable");
      socket.send(frame);
      this.#applicationSendAmbiguous = true;
      this.#checkpointAtLastSend = this.#lastResumptionHandle;
    } catch (error) {
      this.#failAmbiguousSend(error, this.#socketEpoch);
      throw new GeminiLiveTransportError(
        "ambiguous-send",
        "Gemini history send outcome is ambiguous",
      );
    } finally {
      this.#initialHistory.length = 0;
    }
  }

  #planReconnect(trigger: GeminiReconnectTrigger): GeminiTransportReconnectPlan {
    if (this.#applicationSendAmbiguous) {
      return { kind: "fail-closed", trigger, reason: "ambiguous-send" };
    }
    return this.#resumption.plan(trigger);
  }

  #refreshGoAwayPlan(): void {
    if (this.#state !== "reconnectable" || this.#reconnectPlan?.trigger !== "go-away") return;
    const reconnect = this.#planReconnect("go-away");
    this.#reconnectPlan = reconnect;
    if (reconnect.kind === "fail-closed") {
      this.#state = "failed";
      this.#socket?.close(1011, reconnect.reason);
    }
  }

  #failAmbiguousSend(error: unknown, epoch: number): void {
    if (epoch !== this.#socketEpoch || this.#state === "closed") return;
    this.#state = "failed";
    this.#rejectSetup(
      new GeminiLiveTransportError(
        "ambiguous-send",
        error instanceof Error ? error.message : "Gemini socket send failed",
      ),
    );
    const reconnect: GeminiTransportReconnectPlan = {
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "ambiguous-send",
    };
    this.#reconnectPlan = reconnect;
    this.#onEvent({
      kind: "error",
      code: "ambiguous-send",
      message: "Gemini socket send outcome is ambiguous",
      reconnect,
    });
    this.#socket?.close(1011, "ambiguous send");
  }

  #failProtocol(error: unknown, epoch: number): void {
    if (epoch !== this.#socketEpoch || this.#state === "closed") return;
    this.#state = "failed";
    const transportError = asTransportError(error, "Gemini protocol error");
    this.#rejectSetup(transportError);
    const reconnect: GeminiTransportReconnectPlan = {
      kind: "fail-closed",
      trigger: "transport-closed",
      reason: "protocol-error",
    };
    this.#reconnectPlan = reconnect;
    this.#onEvent({
      kind: "error",
      code: "protocol-error",
      message: transportError.message,
      reconnect,
    });
    this.#socket?.close(1002, "protocol error");
  }

  #rejectSetup(error: Error): void {
    // Never retain fresh-call context after setup has terminated, including failed setup.
    this.#initialHistory.length = 0;
    const reject = this.#setupReject;
    this.#setupResolve = undefined;
    this.#setupReject = undefined;
    reject?.(error);
  }
}

function encodeBounded(value: unknown, limit: number, label: string): string {
  let frame: string;
  try {
    frame = JSON.stringify(value);
  } catch {
    throw new GeminiLiveTransportError("invalid-input", `${label} must be JSON serializable`);
  }
  if (frame === undefined) {
    throw new GeminiLiveTransportError("invalid-input", `${label} must be JSON serializable`);
  }
  if (textEncoder.encode(frame).byteLength > limit) {
    throw new GeminiLiveTransportError("frame-too-large", `${label} exceeds the configured limit`);
  }
  return frame;
}

function cloneJson<T>(value: T, label: string): T {
  const encoded = encodeBounded(value, GEMINI_LIVE_LIMITS.outgoingFrameBytes, label);
  return JSON.parse(encoded) as T;
}

function cloneInitialHistory(history: GeminiClientTurn[]): GeminiClientTurn[] {
  validateClientTurns(history, "Gemini initial history", true);
  const cloned = cloneJson(history, "Gemini initial history");
  if (cloned.length > 0) {
    encodeBounded(
      { clientContent: { turns: cloned, turnComplete: true } },
      GEMINI_LIVE_LIMITS.outgoingFrameBytes,
      "Gemini initial history",
    );
  }
  return cloned;
}

function validateClientTurns(
  input: unknown,
  label: string,
  allowEmpty: boolean,
): asserts input is GeminiClientTurn[] {
  if (
    !Array.isArray(input) ||
    (!allowEmpty && input.length === 0) ||
    input.length > GEMINI_LIVE_LIMITS.clientTurns
  )
    throw new GeminiLiveTransportError("invalid-input", `${label} turn count is invalid`);
  for (const turn of input) {
    if (
      !isRecord(turn) ||
      Object.keys(turn).some((key) => key !== "role" && key !== "parts") ||
      (turn.role !== "user" && turn.role !== "model") ||
      !Array.isArray(turn.parts) ||
      turn.parts.length === 0 ||
      hasInvalidTextPart(turn.parts)
    )
      throw new GeminiLiveTransportError(
        "invalid-input",
        `${label} requires text-only user/model turns`,
      );
  }
}

function hasInvalidTextPart(parts: unknown[]): boolean {
  for (const part of parts) {
    if (
      !isRecord(part) ||
      Object.keys(part).some((key) => key !== "text") ||
      !isNonEmptyString(part.text)
    )
      return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function extractTranscript(value: unknown): string {
  return isRecord(value) && typeof value.text === "string" ? value.text : "";
}

function extractModelText(value: unknown): string {
  if (!isRecord(value) || !Array.isArray(value.parts)) return "";
  return value.parts
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function extractModelAudio(value: unknown): GeminiAudioChunk[] {
  if (!isRecord(value) || !Array.isArray(value.parts)) return [];
  const audio: GeminiAudioChunk[] = [];
  for (const part of value.parts) {
    if (!isRecord(part) || !isRecord(part.inlineData)) continue;
    const { mimeType, data } = part.inlineData;
    if (typeof mimeType === "string" && mimeType.startsWith("audio/") && typeof data === "string") {
      audio.push({ mimeType, data });
    }
  }
  return audio;
}

function asTransportError(error: unknown, fallback: string): GeminiLiveTransportError {
  if (error instanceof GeminiLiveTransportError) return error;
  return new GeminiLiveTransportError(
    "protocol-error",
    error instanceof Error ? error.message : fallback,
  );
}
