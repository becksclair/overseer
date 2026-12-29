import type { AndroidScreenOffer } from "@overseer/provider-openai";
import type { ServerWebSocket } from "bun";

type Socket = Pick<ServerWebSocket, "send">;

/**
 * One user-offered assist capture. Only the phone retains its text until the reader asks. It gives
 * the text once, so whoever asks again gets it from here, for as long as the capture is on offer.
 */
export class AndroidScreenCapture implements AndroidScreenOffer {
  readonly #abort = new AbortController();
  readonly signal = this.#abort.signal;
  #read?: { id: string; resolve: (text: string) => void };
  #text?: Promise<string>;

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

  receive(requestId: unknown, text: unknown) {
    if (!this.#read || this.#read.id !== requestId || this.signal.aborted) return;
    this.#read.resolve(
      typeof text === "string" && Buffer.byteLength(text, "utf8") <= 8_000 ? text.trim() : "",
    );
    this.#read = undefined;
  }
}
