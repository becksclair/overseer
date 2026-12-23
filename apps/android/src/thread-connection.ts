import type { EventEnvelope, OwningClientSession, Provider } from "@overseer/protocol";

export type AndroidThread = { sessionId: string; provider: Provider };
type Bootstrap = AndroidThread & { mode: "start" | "resume"; afterSequence: number };

/** A thread owns its replay cursor and control epoch independently of a microphone or call. */
export class AndroidThreadConnection {
  target?: AndroidThread;
  identity?: OwningClientSession;
  sequence = 0;
  ready = false;
  #epoch = 0;
  #pending?: {
    resolve(session: OwningClientSession): void;
    reject(error: Error): void;
    replayed: boolean;
    contextReady: boolean;
  };

  get opening() {
    return this.#pending !== undefined;
  }

  get confirmedSessionId() {
    return this.#epoch > 0 ? this.target?.sessionId : undefined;
  }

  async resumeIfNeeded(
    item: AndroidThread,
    connect: (mode: "resume", target: AndroidThread) => Promise<unknown>,
  ) {
    if (this.ready && this.identity?.sessionId === item.sessionId) return;
    await connect("resume", item);
  }

  async connect(
    request: Bootstrap,
    connectNative: (request: Bootstrap) => Promise<unknown>,
    requireGeminiContext = false,
  ): Promise<OwningClientSession> {
    this.disconnect();
    if (request.sessionId !== this.target?.sessionId) this.#epoch = 0;
    this.target = { sessionId: request.sessionId, provider: request.provider };
    this.sequence = request.afterSequence;
    const handshake = new Promise<OwningClientSession>((resolve, reject) => {
      this.#pending = {
        resolve,
        reject,
        replayed: false,
        contextReady: !requireGeminiContext || request.provider !== "gemini",
      };
    });
    const pending = this.#pending!;
    const timeout = setTimeout(() => pending.reject(new Error("Control session timed out")), 8_000);
    try {
      const [session] = await Promise.all([handshake, connectNative(request)]);
      if (session !== this.identity) throw new Error("Control connection was replaced");
      return session;
    } catch (error) {
      if (this.#pending === pending) this.disconnect();
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  acceptSession(session: OwningClientSession) {
    if (
      !this.#pending ||
      session.owner !== "android" ||
      session.sessionId !== this.target?.sessionId ||
      session.provider !== this.target.provider ||
      session.connectionEpoch <= this.#epoch
    )
      return false;
    this.#epoch = session.connectionEpoch;
    this.identity = session;
    return true;
  }

  acceptEvent(event: EventEnvelope, replay: boolean) {
    if (event.sessionId !== this.identity?.sessionId || event.sequence <= this.sequence)
      return false;
    this.sequence = event.sequence;
    if (
      this.#pending &&
      !replay &&
      event.type === "SessionReady" &&
      event.connectionEpoch === this.identity.connectionEpoch
    ) {
      this.#pending.replayed = true;
      this.#finish();
    }
    return true;
  }

  acceptGeminiContext(session: OwningClientSession) {
    if (!this.#pending || session !== this.identity) return;
    this.#pending.contextReady = true;
    this.#finish();
  }

  #finish() {
    if (!this.#pending?.replayed || !this.#pending.contextReady || !this.identity) return;
    this.ready = true;
    this.#pending.resolve(this.identity);
    this.#pending = undefined;
  }

  disconnect(message = "Control connection was replaced") {
    this.#pending?.reject(new Error(message));
    this.#pending = undefined;
    this.identity = undefined;
    this.ready = false;
  }

  forget() {
    this.disconnect();
    this.target = undefined;
    this.sequence = 0;
  }
}
