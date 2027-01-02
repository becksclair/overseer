import type { AndroidScreenOffer } from "@overseer/provider-openai";
import type { ServerWebSocket } from "bun";

type Socket = Pick<ServerWebSocket, "send">;

/** One request per capture, shared by every question until the phone withdraws it. */
export class AndroidScreenCapture implements AndroidScreenOffer {
  readonly #abort = new AbortController();
  readonly signal = this.#abort.signal;
  #read?: { id: string; resolve: (text: string) => void };
  #text?: Promise<string>;
  capturedAt?: string;

  constructor(
    readonly sessionId: string,
    readonly connectionEpoch: number,
    readonly captureId: string,
    private readonly socket: Socket,
    private readonly onFinish: () => void,
  ) {}

  private send(type: string, requestId?: string) {
    return this.socket.send(
      JSON.stringify({
        type,
        sessionId: this.sessionId,
        connectionEpoch: this.connectionEpoch,
        captureId: this.captureId,
        ...(requestId ? { requestId } : {}),
      }),
    );
  }

  finish() {
    if (this.signal.aborted) return;
    this.#abort.abort();
    this.onFinish();
    this.#read?.resolve("");
    this.#read = undefined;
    this.#text = undefined;
    this.send("android.screen.consumed");
  }

  async read(): Promise<string> {
    if (this.signal.aborted) return "";
    return (this.#text ??= this.request());
  }

  private request(): Promise<string> {
    const requestId = crypto.randomUUID();
    const result = Promise.withResolvers<string>();
    this.#read = { id: requestId, resolve: result.resolve };
    if (this.send("android.screen.read", requestId) === 0) this.finish();
    return result.promise;
  }

  receive(requestId: unknown, text: unknown, capturedAt?: unknown) {
    if (!this.#read || this.#read.id !== requestId || this.signal.aborted) return;
    if (typeof capturedAt === "number" && Number.isFinite(new Date(capturedAt).getTime()))
      this.capturedAt = new Date(capturedAt).toISOString();
    this.#read.resolve(typeof text === "string" ? text : "");
    this.#read = undefined;
  }
}
