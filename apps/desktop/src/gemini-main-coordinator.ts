import type { GeminiControlClientMessage } from "@overseer/protocol";
import type { GeminiLiveSocketFactory } from "@overseer/provider-gemini";
import { resolveVoiceProviderConfiguration } from "./desktop-host-policy.ts";
import {
  DesktopGeminiHost,
  parseDesktopGeminiAudio,
  type DesktopGeminiEvent,
} from "./gemini-main-host.ts";

export interface DesktopControlIdentity {
  sessionId: string;
  connectionEpoch: number;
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
}

function parseIdentity(input: unknown): DesktopControlIdentity {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => key !== "sessionId" && key !== "connectionEpoch")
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
  return identity as DesktopControlIdentity;
}

export class DesktopGeminiCoordinator {
  readonly #options: DesktopGeminiCoordinatorOptions;
  readonly #hosts = new Map<number, DesktopGeminiHost>();

  constructor(options: DesktopGeminiCoordinatorOptions) {
    this.#options = options;
  }

  get provider(): "openai" | "gemini" {
    return resolveVoiceProviderConfiguration(this.#options.environment).provider;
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
      const configuration = resolveVoiceProviderConfiguration(this.#options.environment);
      if (configuration.provider !== "gemini" || !configuration.available)
        return configuration.provider === "gemini"
          ? configuration
          : { available: false, reason: "Gemini provider is not selected" };
      const identity = parseIdentity(inputIdentity);
      const current = this.#options.currentControlIdentity(target.id);
      if (
        !current ||
        current.sessionId !== identity.sessionId ||
        current.connectionEpoch !== identity.connectionEpoch
      )
        throw new Error("Gemini control identity is stale or mismatched");
      this.close(target.id);
      const host = new DesktopGeminiHost({
        sessionId: identity.sessionId,
        controlEpoch: identity.connectionEpoch,
        logicalCallId: this.#options.createLogicalCallId(),
        apiKey: configuration.apiKey,
        model: configuration.model,
        socketFactory: this.#options.socketFactory,
        sendControl: (message) => this.#options.sendControl(target.id, message),
        emit: (event) => this.#emit(target, event),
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
    const host = this.#hosts.get(webContentsId);
    this.#hosts.delete(webContentsId);
    host?.close();
  }

  #emit(target: GeminiRendererTarget, event: DesktopGeminiEvent): void {
    if (!target.isDestroyed()) target.send("gemini-event", JSON.stringify(event));
  }
}
