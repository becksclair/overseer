import {
  GeminiLiveRuntime,
  GEMINI_LIVE_LIMITS,
  type GeminiAudioChunk,
  type GeminiLiveEvent,
  type GeminiLiveSetup,
  type GeminiLiveSocket,
  type GeminiLiveSocketFactory,
} from "@overseer/provider-gemini";
import type { GeminiControlClientMessage } from "@overseer/protocol";

export const GEMINI_LIVE_ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const DEFAULT_GEMINI_LIVE_MODEL = "models/gemini-3.1-flash-live-preview";
export const MAX_GEMINI_SOCKET_BUFFER_BYTES = 512 * 1024;
const MAX_BUFFERED_CONTROL_MESSAGES = 256;
const textEncoder = new TextEncoder();

export type DesktopGeminiEvent =
  | { type: "ready"; generation: number; resumed: boolean }
  | { type: "reconnecting"; generation: number }
  | { type: "audio"; mimeType: string; data: string }
  | { type: "input-transcript" | "output-transcript"; text: string }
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

function setupFor(model: string): GeminiLiveSetup {
  if (!model.startsWith("models/gemini-")) throw new Error("Gemini Live model is invalid");
  return {
    model,
    generationConfig: { responseModalities: ["AUDIO"] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
  };
}

export class DesktopGeminiHost {
  readonly sessionId: string;
  readonly #runtime: GeminiLiveRuntime;
  readonly #sendControl: (message: GeminiControlClientMessage) => boolean;
  readonly #emit: (event: DesktopGeminiEvent) => void;
  readonly #turnId: string;
  readonly #queuedControl: GeminiControlClientMessage[] = [];
  #controlConnected = true;
  #controlEpoch: number;
  #closed = false;
  #reconnecting = false;

  constructor(options: DesktopGeminiHostOptions) {
    if (!options.sessionId.trim()) throw new Error("Gemini voice session ID is required");
    if (!Number.isInteger(options.controlEpoch) || options.controlEpoch < 1)
      throw new Error("Gemini control epoch is invalid");
    this.sessionId = options.sessionId;
    this.#controlEpoch = options.controlEpoch;
    this.#sendControl = options.sendControl;
    this.#emit = options.emit;
    this.#turnId = `voice-${options.logicalCallId}`;
    this.#runtime = new GeminiLiveRuntime({
      logicalCallId: options.logicalCallId,
      url: buildGeminiLiveUrl(options.apiKey),
      setup: setupFor(options.model ?? DEFAULT_GEMINI_LIVE_MODEL),
      socketFactory: options.socketFactory,
      sendControl: (message) => this.#forwardControl(message),
      onEvent: (event) => this.#acceptProviderEvent(event),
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
    this.#runtime.transport.sendAudio(this.#turnId, audio);
  }

  acceptControlMessage(message: unknown): void {
    if (this.#closed) throw new Error("Gemini host is closed");
    this.#runtime.acceptControlMessage(message);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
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
      return;
    }
    if (event.kind === "input-transcript" || event.kind === "output-transcript") {
      this.#emit({ type: event.kind, text: event.text });
      return;
    }
    if (event.kind === "server-content") {
      for (const audio of event.audio)
        this.#emit({ type: "audio", mimeType: audio.mimeType, data: audio.data });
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
    this.#emit({ type: "reconnecting", generation: this.#runtime.generation });
    try {
      await this.#runtime.reconnect(trigger);
    } catch (error) {
      if (this.#closed) return;
      this.#closed = true;
      this.#emit({
        type: "closed",
        reconnectable: false,
        reason: error instanceof Error ? error.message : "Gemini reconnect failed",
      });
    } finally {
      this.#reconnecting = false;
    }
  }
}
