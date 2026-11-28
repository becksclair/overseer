import {
  parseCommandEnvelope,
  type CommandEnvelope,
  type OwningClientSession,
  type Provider,
} from "@overseer/protocol";

export type AndroidControlIdentity = {
  sessionId: string;
  connectionEpoch: number;
  provider: Provider;
};

export function geminiDeliveryReadRequest(
  session: OwningClientSession,
  androidDeviceId: string,
  afterCursor: number,
) {
  if (session.provider !== "gemini" || session.owner !== "android" || !androidDeviceId)
    throw new Error("Gemini delivery session is invalid");
  return {
    voiceSessionId: session.sessionId,
    recipientId: `android:${androidDeviceId}`,
    owner: "android" as const,
    connectionEpoch: session.connectionEpoch,
    expectedThreadGeneration: session.threadGeneration,
    expectedContextEpoch: session.contextEpoch,
    afterCursor,
  };
}

export class VoiceStartupFence {
  #generation = 0;

  get generation() {
    return this.#generation;
  }

  begin(): number {
    this.#generation += 1;
    return this.#generation;
  }

  invalidate(): void {
    this.#generation += 1;
  }

  isCurrent(generation: number): boolean {
    return generation === this.#generation;
  }

  assertCurrent(generation: number): void {
    if (!this.isCurrent(generation)) throw new Error("Voice startup was cancelled");
  }
}

export type Cleanup = () => void | Promise<void>;

export class PendingCleanup {
  #current: Cleanup | undefined;

  install(cleanup: Cleanup): void {
    this.#current = cleanup;
  }

  clear(cleanup: Cleanup): void {
    if (this.#current === cleanup) this.#current = undefined;
  }

  async cancel(): Promise<void> {
    const cleanup = this.#current;
    this.#current = undefined;
    await cleanup?.();
  }
}

export function createAndroidCommand(
  identity: AndroidControlIdentity,
  type: CommandEnvelope["type"],
  payload: unknown,
  taskId?: string,
): CommandEnvelope {
  const commandId = crypto.randomUUID();
  return parseCommandEnvelope({
    protocolVersion: 1,
    sessionId: identity.sessionId,
    provider: identity.provider,
    connectionEpoch: identity.connectionEpoch,
    eventId: `android:${commandId}`,
    commandId,
    source: "android",
    ingestionPolicy: "eligible",
    createdAt: new Date().toISOString(),
    type,
    payload,
    ...(taskId ? { taskId } : {}),
  });
}

export function sessionCursorKey(sessionId: string): string {
  return `overseer:android:cursor:${sessionId}`;
}

export function readSessionCursor(storage: Storage, sessionId: string): number {
  const value = Number(storage.getItem(sessionCursorKey(sessionId)) ?? "0");
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

export function writeSessionCursor(storage: Storage, sessionId: string, sequence: number): void {
  const current = readSessionCursor(storage, sessionId);
  if (Number.isSafeInteger(sequence) && sequence > current)
    storage.setItem(sessionCursorKey(sessionId), String(sequence));
}

export function clearSessionCursor(storage: Pick<Storage, "removeItem">, sessionId: string): void {
  storage.removeItem(sessionCursorKey(sessionId));
}

export type AndroidCommandReceipt = {
  sent: true;
  duplicate: boolean;
  outcome: unknown;
};

type PendingReceipt = {
  resolve(value: AndroidCommandReceipt): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

export class AndroidCommandReceipts {
  readonly #pending = new Map<string, PendingReceipt>();

  wait(commandId: string, timeoutMs = 8_000): Promise<AndroidCommandReceipt> {
    if (!commandId || this.#pending.has(commandId))
      throw new Error("Control command is already pending");
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(commandId);
        reject(new Error("Control command outcome is uncertain; refresh and retry verification"));
      }, timeoutMs);
      this.#pending.set(commandId, { resolve, reject, timer });
    });
  }

  accept(commandId: string, duplicate: boolean, outcome: unknown): boolean {
    const pending = this.#pending.get(commandId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.#pending.delete(commandId);
    pending.resolve({ sent: true, duplicate, outcome });
    return true;
  }

  reject(commandId: string, message: string): boolean {
    const pending = this.#pending.get(commandId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.#pending.delete(commandId);
    pending.reject(new Error(message));
    return true;
  }

  rejectAll(message: string): void {
    for (const [commandId, pending] of this.#pending) {
      clearTimeout(pending.timer);
      this.#pending.delete(commandId);
      pending.reject(new Error(message));
    }
  }
}
