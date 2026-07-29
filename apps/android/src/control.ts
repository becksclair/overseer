import { parseCommandEnvelope, type CommandEnvelope, type Provider } from "@overseer/protocol";

export type AndroidControlIdentity = {
  sessionId: string;
  connectionEpoch: number;
  provider: Provider;
};

export class VoiceStartupFence {
  #generation = 0;

  begin(): number {
    this.#generation += 1;
    return this.#generation;
  }

  invalidate(): void {
    this.#generation += 1;
  }

  assertCurrent(generation: number): void {
    if (generation !== this.#generation) throw new Error("Voice startup was cancelled");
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
