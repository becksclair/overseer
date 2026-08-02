import {
  clientDeliverySchema,
  contextSnapshotSchema,
  type ClientDelivery,
  type ClientDeliveryReceipt,
  type ContextSnapshot,
  type GeminiControlClientMessage,
} from "@overseer/protocol";
import {
  contextSnapshotToGeminiTurns,
  type GeminiLiveSocketFactory,
} from "@overseer/provider-gemini";
import {
  resolveGeminiProviderConfiguration,
  resolveVoiceProviderConfiguration,
} from "./desktop-host-policy.ts";
import {
  DesktopGeminiHost,
  parseDesktopGeminiAudio,
  type DesktopGeminiEvent,
} from "./gemini-main-host.ts";

export interface DesktopControlIdentity {
  sessionId: string;
  connectionEpoch: number;
  livePersona?: {
    provider: "gemini";
    voice: string;
    systemInstruction: string;
    promptHash: string;
  };
}

export interface GeminiRendererTarget {
  id: number;
  isDestroyed(): boolean;
  send(channel: "gemini-event", message: string): void;
}

export interface DesktopGeminiCoordinatorOptions {
  environment: NodeJS.ProcessEnv;
  socketFactory: GeminiLiveSocketFactory;
  currentControlIdentity(webContentsId: number): DesktopControlIdentity | undefined;
  sendControl(webContentsId: number, message: GeminiControlClientMessage): boolean;
  createLogicalCallId(): string;
  consumeStagedContextSnapshot?: (
    webContentsId: number,
    identity: DesktopControlIdentity,
  ) => ContextSnapshot | undefined;
  clearStagedContextSnapshot?: (webContentsId: number) => void;
}

export class GeminiContextSnapshotStage {
  readonly #staged = new Map<number, ClientDelivery>();
  readonly #last = new Map<number, ClientDelivery>();

  stage(
    webContentsId: number,
    delivery: unknown,
    identity: DesktopControlIdentity,
    recipientId: string,
  ): "staged" | "duplicate" {
    const value = clientDeliverySchema.parse(delivery);
    if (value.payload?.kind !== "context_snapshot")
      throw new Error("Gemini context delivery is invalid");
    if (
      value.owner !== "desktop" ||
      value.recipientId !== recipientId ||
      value.voiceSessionId !== identity.sessionId ||
      value.connectionEpoch !== identity.connectionEpoch
    )
      throw new Error("Gemini context delivery is stale or mismatched");
    const snapshot = contextSnapshotSchema.parse(value.payload.snapshot);
    if (
      snapshot.voiceSessionId !== value.voiceSessionId ||
      snapshot.threadGeneration !== value.threadGeneration ||
      snapshot.contextEpoch !== value.contextEpoch
    )
      throw new Error("Gemini context delivery snapshot fence is mismatched");
    const previous = this.#last.get(webContentsId);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(value))
        throw new Error("Gemini context delivery duplicate mismatch");
      return "duplicate";
    }
    this.#staged.set(webContentsId, value);
    this.#last.set(webContentsId, value);
    return "staged";
  }

  consume(webContentsId: number, identity: DesktopControlIdentity): ContextSnapshot {
    const delivery = this.#staged.get(webContentsId);
    if (!delivery) throw new Error("Gemini context snapshot is required for a fresh call");
    if (
      delivery.voiceSessionId !== identity.sessionId ||
      delivery.connectionEpoch !== identity.connectionEpoch
    )
      throw new Error("Gemini context snapshot is stale or mismatched");
    if (delivery.payload.kind !== "context_snapshot")
      throw new Error("Gemini context delivery is invalid");
    this.#staged.delete(webContentsId);
    return delivery.payload.snapshot;
  }

  validateReceipt(webContentsId: number, receipt: ClientDeliveryReceipt): void {
    const delivery = this.#last.get(webContentsId);
    if (
      !delivery ||
      receipt.voiceSessionId !== delivery.voiceSessionId ||
      receipt.recipientId !== delivery.recipientId ||
      receipt.owner !== delivery.owner ||
      receipt.connectionEpoch !== delivery.connectionEpoch ||
      receipt.expectedThreadGeneration !== delivery.threadGeneration ||
      receipt.expectedContextEpoch !== delivery.contextEpoch ||
      receipt.throughCursor < delivery.cursor
    )
      throw new Error("Gemini context delivery receipt is stale or mismatched");
  }

  clear(webContentsId: number): void {
    this.#staged.delete(webContentsId);
    this.#last.delete(webContentsId);
  }
}

function parseIdentity(input: unknown): DesktopControlIdentity {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) => key !== "sessionId" && key !== "connectionEpoch" && key !== "livePersona",
    )
  )
    throw new Error("Gemini control identity is invalid");
  const identity = input as { sessionId?: unknown; connectionEpoch?: unknown };
  if (
    typeof identity.sessionId !== "string" ||
    !identity.sessionId ||
    !Number.isInteger(identity.connectionEpoch) ||
    (identity.connectionEpoch as number) < 1
  )
    throw new Error("Gemini control identity is invalid");
  const parsed = identity as DesktopControlIdentity;
  if (
    parsed.livePersona?.provider !== "gemini" ||
    !parsed.livePersona.systemInstruction ||
    !parsed.livePersona.voice
  )
    throw new Error("Gemini persona configuration is invalid");
  return parsed;
}

export class DesktopGeminiCoordinator {
  readonly #options: DesktopGeminiCoordinatorOptions;
  readonly #hosts = new Map<number, DesktopGeminiHost>();

  constructor(options: DesktopGeminiCoordinatorOptions) {
    this.#options = options;
  }

  publicConfiguration():
    | { provider: "openai"; available: true }
    | { provider: "gemini"; available: true; model: string }
    | { provider: "gemini"; available: false; reason: string } {
    const configuration = resolveVoiceProviderConfiguration(this.#options.environment);
    if (configuration.provider === "gemini" && configuration.available)
      return { provider: "gemini", available: true, model: configuration.model };
    return configuration;
  }

  hasDifferentSession(webContentsId: number, sessionId: string): boolean {
    const host = this.#hosts.get(webContentsId);
    return host !== undefined && host.sessionId !== sessionId;
  }

  async start(
    target: GeminiRendererTarget,
    inputIdentity: unknown,
  ): Promise<{ available: true } | { available: false; reason: string }> {
    try {
      const configuration = resolveGeminiProviderConfiguration(this.#options.environment);
      if (!configuration.available) return configuration;
      const identity = parseIdentity(inputIdentity);
      const current = this.#options.currentControlIdentity(target.id);
      if (
        !current ||
        current.sessionId !== identity.sessionId ||
        current.connectionEpoch !== identity.connectionEpoch
      )
        throw new Error("Gemini control identity is stale or mismatched");
      this.#closeHost(target.id);
      const snapshot = this.#options.consumeStagedContextSnapshot?.(target.id, identity);
      const history = snapshot === undefined ? undefined : contextSnapshotToGeminiTurns(snapshot);
      const host = new DesktopGeminiHost({
        sessionId: identity.sessionId,
        controlEpoch: identity.connectionEpoch,
        logicalCallId: this.#options.createLogicalCallId(),
        apiKey: configuration.apiKey,
        model: configuration.model,
        socketFactory: this.#options.socketFactory,
        sendControl: (message) => this.#options.sendControl(target.id, message),
        emit: (event) => this.#emit(target, event),
        initialHistory: history,
        systemInstruction: identity.livePersona!.systemInstruction,
        voice: identity.livePersona!.voice,
      });
      this.#hosts.set(target.id, host);
      await host.start();
      return { available: true };
    } catch (error) {
      this.close(target.id);
      return {
        available: false,
        reason: error instanceof Error ? error.message : "Gemini provider setup failed",
      };
    }
  }

  sendAudio(webContentsId: number, input: unknown): { accepted: boolean; reason?: string } {
    const host = this.#hosts.get(webContentsId);
    if (!host) return { accepted: false, reason: "Gemini host is unavailable" };
    try {
      host.sendAudio(parseDesktopGeminiAudio(input));
      return { accepted: true };
    } catch (error) {
      return {
        accepted: false,
        reason: error instanceof Error ? error.message : "Gemini audio was rejected",
      };
    }
  }

  acceptControlMessage(target: GeminiRendererTarget, message: unknown): void {
    try {
      this.#hosts.get(target.id)?.acceptControlMessage(message);
    } catch (error) {
      this.close(target.id);
      this.#emit(target, {
        type: "closed",
        reconnectable: false,
        reason: error instanceof Error ? error.message : "Gemini control result failed",
      });
    }
  }

  controlConnected(webContentsId: number, sessionId: string, controlEpoch: number): void {
    const host = this.#hosts.get(webContentsId);
    if (host?.sessionId === sessionId) host.setControlConnected(true, controlEpoch);
  }

  controlDisconnected(webContentsId: number, controlEpoch: number): void {
    this.#hosts.get(webContentsId)?.setControlConnected(false, controlEpoch);
  }

  close(webContentsId: number): void {
    this.#closeHost(webContentsId);
    this.#options.clearStagedContextSnapshot?.(webContentsId);
  }

  #closeHost(webContentsId: number): void {
    const host = this.#hosts.get(webContentsId);
    this.#hosts.delete(webContentsId);
    host?.close();
  }

  #emit(target: GeminiRendererTarget, event: DesktopGeminiEvent): void {
    if (!target.isDestroyed()) target.send("gemini-event", JSON.stringify(event));
  }
}
