import {
  GeminiLiveRuntime,
  GEMINI_LIVE_LIMITS,
  type GeminiAudioChunk,
  type GeminiLiveEvent,
  type GeminiLiveSetup,
  type GeminiLiveSocket,
  type GeminiLiveSocketFactory,
  type GeminiClientTurn,
} from "@overseer/provider-gemini";
import type { GeminiControlClientMessage } from "@overseer/protocol";

export const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-3.1-flash-live-preview";
export const MAX_GEMINI_SOCKET_BUFFER_BYTES = 512 * 1024;
export const GEMINI_TURN_SETTLE_MS = 500;
const MAX_BUFFERED_CONTROL_MESSAGES = 256;
const textEncoder = new TextEncoder();

export type DesktopGeminiEvent =
  | { type: "ready"; generation: number; resumed: boolean }
  | { type: "reconnecting"; generation: number }
  | { type: "audio"; mimeType: string; data: string }
  | { type: "input-transcript"; text: string }
  | { type: "output-transcript"; text: string; serverComplete: boolean }
  | { type: "output-complete" | "output-resumed" }
  | { type: "turn-complete"; turnNumber: number; hangupInput?: string }
  | { type: "interrupted" }
  | { type: "closed"; reconnectable: boolean; reason: string };

export interface DesktopGeminiHostOptions {
  sessionId: string;
  controlEpoch: number;
  logicalCallId: string;
  apiKey: string;
  model?: string;
  socketFactory: GeminiLiveSocketFactory;
  sendControl(message: GeminiControlClientMessage): boolean;
  emit(event: DesktopGeminiEvent): void;
  turnSettleMs?: number;
  initialHistory?: GeminiClientTurn[];
  systemInstruction: string;
  voice: string;
}

export function createBoundedGeminiSocket(
  socket: GeminiLiveSocket & { readonly bufferedAmount: number },
): GeminiLiveSocket {
  return {
    send(data) {
      if (
        socket.bufferedAmount + textEncoder.encode(data).byteLength >
        MAX_GEMINI_SOCKET_BUFFER_BYTES
      )
        throw new Error("Gemini provider socket buffer exceeded its bound");
      socket.send(data);
    },
    close: (code, reason) => socket.close(code, reason),
    addEventListener: (type: any, listener: any) => socket.addEventListener(type, listener),
  } as GeminiLiveSocket;
}

export function buildGeminiLiveUrl(apiKey: string): string {
  if (!apiKey.trim()) throw new Error("Gemini API key is required");
  const url = new URL(GEMINI_LIVE_ENDPOINT);
  url.searchParams.set("key", apiKey);
  return url.toString();
}

export function parseDesktopGeminiAudio(input: unknown): GeminiAudioChunk {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => key !== "mimeType" && key !== "data")
  )
    throw new Error("Gemini audio IPC payload is invalid");
  const audio = input as { mimeType?: unknown; data?: unknown };
  if (
    audio.mimeType !== "audio/pcm;rate=16000" ||
    typeof audio.data !== "string" ||
    audio.data.length === 0 ||
    audio.data.length > GEMINI_LIVE_LIMITS.audioDataCharacters ||
    audio.data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(audio.data)
  )
    throw new Error("Gemini audio IPC payload is invalid");
  return { mimeType: audio.mimeType, data: audio.data };
}

function setupFor(model: string, systemInstruction: string, voice: string): GeminiLiveSetup {
  if (!model.startsWith("models/gemini-")) throw new Error("Gemini Live model is invalid");
  if (!systemInstruction.trim() || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(voice))
    throw new Error("Gemini persona configuration is invalid");
  return {
    model,
    systemInstruction: { parts: [{ text: systemInstruction }] },
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
    },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
}

export class DesktopGeminiHost {
  readonly sessionId: string;
  readonly #runtime: GeminiLiveRuntime;
  readonly #sendControl: (message: GeminiControlClientMessage) => boolean;
  readonly #emit: (event: DesktopGeminiEvent) => void;
  readonly #logicalCallId: string;
  readonly #turnSettleMs: number;
  readonly #queuedControl: GeminiControlClientMessage[] = [];
  #controlConnected = true;
  #controlEpoch: number;
  #closed = false;
  #reconnecting = false;
  #turnNumber = 1;
  #generationComplete = false;
  #turnComplete = false;
  #interrupted = false;
  #releaseTimer?: ReturnType<typeof setTimeout>;

  constructor(options: DesktopGeminiHostOptions) {
    if (!options.sessionId.trim()) throw new Error("Gemini voice session ID is required");
    if (!Number.isInteger(options.controlEpoch) || options.controlEpoch < 1)
      throw new Error("Gemini control epoch is invalid");
    this.sessionId = options.sessionId;
    this.#controlEpoch = options.controlEpoch;
    this.#sendControl = options.sendControl;
    this.#emit = options.emit;
    this.#logicalCallId = options.logicalCallId;
    this.#turnSettleMs = options.turnSettleMs ?? GEMINI_TURN_SETTLE_MS;
    if (
      !Number.isInteger(this.#turnSettleMs) ||
      this.#turnSettleMs < 0 ||
      this.#turnSettleMs > 5_000
    )
      throw new Error("Gemini turn settle interval is invalid");
    this.#runtime = new GeminiLiveRuntime({
      logicalCallId: options.logicalCallId,
      url: buildGeminiLiveUrl(options.apiKey),
      setup: setupFor(
        options.model ?? DEFAULT_GEMINI_LIVE_MODEL,
        options.systemInstruction,
        options.voice,
      ),
      socketFactory: options.socketFactory,
      sendControl: (message) => this.#forwardControl(message),
      onEvent: (event) => this.#acceptProviderEvent(event),
      initialHistory: options.initialHistory,
    });
  }

  get generation(): number {
    return this.#runtime.generation;
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("Gemini host is closed");
    await this.#runtime.connect();
  }

  setControlConnected(connected: boolean, controlEpoch: number): void {
    if (this.#closed) return;
    if (!Number.isInteger(controlEpoch) || controlEpoch < this.#controlEpoch) return;
    this.#controlEpoch = controlEpoch;
    this.#controlConnected = connected;
    if (!connected) return;
    while (this.#queuedControl.length > 0) {
      const message = this.#queuedControl[0];
      if (!message || !this.#sendControl(message)) {
        this.#controlConnected = false;
        return;
      }
      this.#queuedControl.shift();
    }
  }

  sendAudio(audio: GeminiAudioChunk): void {
    if (this.#closed) throw new Error("Gemini host is closed");
    this.#runtime.transport.sendAudio(this.#currentTurnId(), audio);
  }

  acceptControlMessage(message: unknown): void {
    if (this.#closed) throw new Error("Gemini host is closed");
    this.#runtime.acceptControlMessage(message);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearReleaseTimer();
    this.#runtime.close();
    this.#queuedControl.length = 0;
  }

  #forwardControl(message: GeminiControlClientMessage): void {
    if (this.#controlConnected && this.#sendControl(message)) return;
    this.#controlConnected = false;
    if (this.#queuedControl.length >= MAX_BUFFERED_CONTROL_MESSAGES) {
      this.close();
      throw new Error("Gemini control queue exceeded its bound");
    }
    this.#queuedControl.push(message);
  }

  #acceptProviderEvent(event: GeminiLiveEvent): void {
    if (this.#closed && event.kind !== "closed") return;
    if (event.kind === "setup-complete") {
      this.#emit({ type: "ready", generation: this.#runtime.generation, resumed: event.resumed });
      this.#scheduleTurnRelease();
      return;
    }
    if (event.kind === "input-transcript" || event.kind === "output-transcript") {
      if (event.kind === "input-transcript") this.#emit({ type: event.kind, text: event.text });
      else
        this.#emit({
          type: event.kind,
          text: event.text,
          serverComplete: event.turn.serverComplete,
        });
      this.#scheduleTurnRelease(event.turn.turn);
      return;
    }
    if (event.kind === "output-resumed") {
      this.#emit({ type: "output-resumed" });
      return;
    }
    if (event.kind === "turn-released") {
      this.#clearReleaseTimer();
      this.#emit({
        type: "turn-complete",
        turnNumber: this.#turnNumber,
        ...(event.hangupRequested && !this.#interrupted && { hangupInput: event.turn.input }),
      });
      this.#turnNumber += 1;
      this.#generationComplete = false;
      this.#turnComplete = false;
      this.#interrupted = false;
      return;
    }
    if (event.kind === "server-content") {
      for (const audio of event.audio)
        this.#emit({ type: "audio", mimeType: audio.mimeType, data: audio.data });
      if (event.turnComplete && !this.#turnComplete) this.#emit({ type: "output-complete" });
      this.#generationComplete ||= event.generationComplete;
      this.#turnComplete ||= event.turnComplete;
      this.#interrupted ||= event.interrupted;
      this.#scheduleTurnRelease(event.turn.turn);
      if (event.interrupted) this.#emit({ type: "interrupted" });
      return;
    }
    if (event.kind === "go-away" || event.kind === "closed" || event.kind === "error") {
      if (this.#closed) return;
      if (event.reconnect.kind === "resume") {
        void this.#resume(event.reconnect.trigger);
        return;
      }
      this.#closed = true;
      this.#emit({
        type: "closed",
        reconnectable: false,
        reason: event.kind === "error" ? event.message : event.reconnect.reason,
      });
    }
  }

  async #resume(trigger: "go-away" | "transport-closed"): Promise<void> {
    if (this.#closed || this.#reconnecting) return;
    this.#reconnecting = true;
    this.#clearReleaseTimer();
    this.#emit({ type: "reconnecting", generation: this.#runtime.generation });
    try {
      await this.#runtime.reconnect(trigger);
    } catch (error) {
      if (this.#closed) return;
      this.#closed = true;
      this.#clearReleaseTimer();
      this.#emit({
        type: "closed",
        reconnectable: false,
        reason: error instanceof Error ? error.message : "Gemini reconnect failed",
      });
    } finally {
      this.#reconnecting = false;
      this.#scheduleTurnRelease();
    }
  }

  #currentTurnId(): string {
    return `voice-${this.#logicalCallId}-${this.#turnNumber}`;
  }

  #scheduleTurnRelease(turn = this.#currentTurnId()): void {
    if (
      this.#closed ||
      this.#reconnecting ||
      !this.#turnComplete ||
      (!this.#generationComplete && !this.#interrupted) ||
      turn !== this.#currentTurnId()
    )
      return;
    this.#clearReleaseTimer();
    this.#releaseTimer = setTimeout(() => {
      this.#releaseTimer = undefined;
      if (this.#closed || this.#reconnecting || turn !== this.#currentTurnId()) return;
      try {
        this.#runtime.transport.releaseTurn(turn);
      } catch (error) {
        this.#closed = true;
        this.#runtime.close();
        this.#emit({
          type: "closed",
          reconnectable: false,
          reason: error instanceof Error ? error.message : "Gemini turn release failed",
        });
      }
    }, this.#turnSettleMs);
  }

  #clearReleaseTimer(): void {
    if (this.#releaseTimer !== undefined) clearTimeout(this.#releaseTimer);
    this.#releaseTimer = undefined;
  }
}
