import type { EventEnvelope, OwningClientSession, VoiceProvider } from "@overseer/protocol";

export type AndroidThread = { sessionId: string; provider: VoiceProvider };
type Bootstrap = AndroidThread & { mode: "start" | "resume"; afterSequence: number };

/** The daemon does not connect this device to the thread, for example because it is gone. */
export class ThreadRefused extends Error {}

/** A thread owns its replay cursor and control epoch independently of a microphone or call. */
export class AndroidThreadConnection {
  target?: AndroidThread;
  identity?: OwningClientSession;
  sequence = 0;
  ready = false;
  #epoch = 0;
  #waiting?: ReturnType<typeof Promise.withResolvers<OwningClientSession>>;
  #pending?: {
    resolve(session: OwningClientSession): void;
    reject(error: Error): void;
  };

  /** Hears when the connection is ready, and each time there is none any more. */
  constructor(
    private readonly hooks: { onReady?(session: OwningClientSession): void; onLost?(): void } = {},
  ) {}

  get opening() {
    return this.#pending !== undefined;
  }

  get confirmedSessionId() {
    return this.#epoch > 0 ? this.target?.sessionId : undefined;
  }

  async connect(
    request: Bootstrap,
    connectNative: (request: Bootstrap) => Promise<unknown>,
  ): Promise<OwningClientSession> {
    this.disconnect();
    if (request.sessionId !== this.target?.sessionId) this.#epoch = 0;
    this.target = { sessionId: request.sessionId, provider: request.provider };
    this.sequence = request.afterSequence;
    const handshake = new Promise<OwningClientSession>((resolve, reject) => {
      this.#pending = {
        resolve,
        reject,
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

  /** The connection to this thread, however many tries it takes. Rejects if the thread is given up. */
  whenReady(): Promise<OwningClientSession> {
    if (this.ready && this.identity) return Promise.resolve(this.identity);
    return (this.#waiting ??= Promise.withResolvers()).promise;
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
      this.ready = true;
      this.#pending.resolve(this.identity);
      this.#pending = undefined;
      this.#waiting?.resolve(this.identity);
      this.#waiting = undefined;
      this.hooks.onReady?.(this.identity);
    }
    return true;
  }

  disconnect(reason: string | Error = "Control connection was replaced") {
    this.#pending?.reject(typeof reason === "string" ? new Error(reason) : reason);
    this.#pending = undefined;
    this.identity = undefined;
    this.ready = false;
    this.hooks.onLost?.();
  }

  forget() {
    this.disconnect();
    this.#waiting?.reject(new Error("The conversation was closed"));
    this.#waiting = undefined;
    this.target = undefined;
    this.sequence = 0;
  }
}
