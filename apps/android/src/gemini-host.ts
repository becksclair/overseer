import {
  GeminiLiveRuntime,
  type GeminiLiveEvent,
  type GeminiLiveSocket,
  type GeminiClientTurn,
} from "@overseer/provider-gemini";
import type { GeminiControlClientMessage } from "@overseer/protocol";

const ENDPOINT =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const SETTLE_MS = 500;

export type AndroidGeminiEvent =
  | { type: "ready" | "reconnecting" | "interrupted" }
  | { type: "audio"; mimeType: string; data: string }
  | { type: "transcript"; role: "assistant" | "user"; text: string }
  | { type: "closed"; reason: string };

export class AndroidGeminiHost {
  readonly #runtime: GeminiLiveRuntime;
  readonly #logicalCallId: string;
  readonly #onEvent: (event: AndroidGeminiEvent) => void;
  readonly #onProviderEvent?: (event: GeminiLiveEvent) => void;
  #turn = 1;
  #turnComplete = false;
  #awaitingOutputCompletion = false;
  #generationComplete = false;
  #interrupted = false;
  #suppressAudio = false;
  #audioInputPaused = false;
  #timer?: ReturnType<typeof setTimeout>;
  #closed = false;
  #reconnecting = false;
  readonly #settleMs: number;

  constructor(options: {
    token: string;
    model: string;
    logicalCallId: string;
    sendControl(message: GeminiControlClientMessage): void;
    onEvent(event: AndroidGeminiEvent): void;
    onProviderEvent?: (event: GeminiLiveEvent) => void;
    socketFactory?: (url: string) => GeminiLiveSocket;
    settleMs?: number;
    initialHistory?: GeminiClientTurn[];
    systemInstruction: string;
    voice: string;
  }) {
    if (!options.token || !options.model.startsWith("models/gemini-"))
      throw new Error("Gemini authorization is invalid");
    this.#logicalCallId = options.logicalCallId;
    this.#onEvent = options.onEvent;
    this.#onProviderEvent = options.onProviderEvent;
    this.#settleMs = options.settleMs ?? SETTLE_MS;
    const url = new URL(ENDPOINT);
    url.searchParams.set("access_token", options.token);
    this.#runtime = new GeminiLiveRuntime({
      logicalCallId: options.logicalCallId,
      url: url.toString(),
      setup: {
        model: options.model,
        systemInstruction: { parts: [{ text: options.systemInstruction }] },
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice } } },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
      initialHistory: options.initialHistory,
      socketFactory:
        options.socketFactory ??
        ((target) => {
          const socket = new WebSocket(target);
          socket.binaryType = "arraybuffer";
          return socket as unknown as GeminiLiveSocket;
        }),
      sendControl: options.sendControl,
      onEvent: (event) => this.#accept(event),
    });
  }

  start() {
    return this.#runtime.connect();
  }
  get awaitingOutputCompletion() {
    return this.#awaitingOutputCompletion;
  }
  sendAudio(data: string) {
    if (this.#audioInputPaused) return false;
    this.#runtime.transport.sendAudio(this.#turnId(), { mimeType: "audio/pcm;rate=16000", data });
    return true;
  }
  sendText(text: string): string {
    if (this.#closed) throw new Error("Gemini host is closed");
    const turn = this.#turnId();
    this.#runtime.transport.sendClientContent(turn, [{ role: "user", parts: [{ text }] }]);
    return turn;
  }
  acceptControl(message: unknown) {
    this.#runtime.acceptControlMessage(message);
    this.#audioInputPaused = this.#runtime.hasPendingToolCalls;
  }
  interrupt() {
    if (this.#closed) return;
    this.#suppressAudio = true;
    this.#interrupted = true;
    this.#runtime.withdrawEnd();
    this.#onEvent({ type: "interrupted" });
    this.#schedule();
  }
  close() {
    this.#closed = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#runtime.close();
  }
  simulateTransportDropForAcceptance() {
    if (this.#closed || !this.#runtime.transport.forceTransportDropForTest())
      throw new Error("Gemini transport has no safe checkpoint");
  }
  hasSafeCheckpointForAcceptance() {
    return this.#runtime.transport.hasSafeResumptionCheckpointForTest();
  }
  #turnId() {
    return `voice-${this.#logicalCallId}-${this.#turn}`;
  }
  #schedule(turn = this.#turnId()) {
    if (
      this.#closed ||
      this.#reconnecting ||
      !this.#turnComplete ||
      (!this.#generationComplete && !this.#interrupted) ||
      turn !== this.#turnId()
    )
      return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      if (this.#closed || this.#reconnecting || turn !== this.#turnId()) return;
      this.#runtime.transport.releaseTurn(turn);
    }, this.#settleMs);
  }
  #accept(event: GeminiLiveEvent) {
    this.#onProviderEvent?.(event);
    if (this.#closed && event.kind !== "closed") return;
    if (
      event.kind === "tool-call" &&
      this.#runtime.hasPendingToolCalls &&
      !this.#audioInputPaused
    ) {
      this.#runtime.transport.sendAudioStreamEnd(this.#turnId());
      this.#audioInputPaused = true;
    } else if (event.kind === "tool-call-cancellation" && !this.#runtime.hasPendingToolCalls) {
      this.#audioInputPaused = false;
    }
    if (event.kind === "setup-complete") {
      this.#onEvent({ type: "ready" });
      return;
    }
    if (event.kind === "server-content") {
      if (!this.#suppressAudio)
        for (const audio of event.audio)
          this.#onEvent({ type: "audio", mimeType: audio.mimeType, data: audio.data });
      this.#turnComplete ||= event.turnComplete;
      if (event.turnComplete) this.#awaitingOutputCompletion = false;
      this.#generationComplete ||= event.generationComplete;
      this.#interrupted ||= event.interrupted;
      if (event.interrupted) this.#onEvent({ type: "interrupted" });
      this.#schedule(event.turn.turn);
      return;
    }
    if (event.kind === "input-transcript" || event.kind === "output-transcript") {
      if (event.kind === "output-transcript")
        this.#awaitingOutputCompletion = !event.turn.serverComplete;
      if (!this.#interrupted)
        this.#onEvent({
          type: "transcript",
          role: event.kind === "input-transcript" ? "user" : "assistant",
          text: event.text,
        });
      this.#schedule(event.turn.turn);
      return;
    }
    if (event.kind === "turn-released") {
      this.#turn += 1;
      this.#turnComplete = this.#generationComplete = this.#interrupted = false;
      this.#suppressAudio = false;
      return;
    }
    if (event.kind === "go-away" || event.kind === "closed" || event.kind === "error") {
      if (this.#closed) return;
      if (event.reconnect.kind === "resume") {
        void this.#resume(event.reconnect.trigger);
      } else {
        this.#closed = true;
        this.#onEvent({ type: "closed", reason: "Gemini connection ended" });
      }
    }
  }
  async #resume(trigger: "go-away" | "transport-closed") {
    if (this.#closed || this.#reconnecting) return;
    this.#reconnecting = true;
    this.#awaitingOutputCompletion = false;
    this.#onEvent({ type: "reconnecting" });
    try {
      await this.#runtime.reconnect(trigger);
    } catch {
      this.#closed = true;
      this.#onEvent({ type: "closed", reason: "Gemini reconnect failed" });
    } finally {
      this.#reconnecting = false;
      this.#schedule();
    }
  }
}
