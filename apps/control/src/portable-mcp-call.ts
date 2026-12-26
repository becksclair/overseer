import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  FetchLike,
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { AsyncLocalStorage } from "node:async_hooks";

type Answer = "result" | "error";

type Call = {
  /** Aborts when the call is over. */
  over: AbortSignal;
  /** Set as soon as the server has answered, whatever becomes of its answer. */
  answer?: Answer;
  forget?: () => void;
};

const currentCall = new AsyncLocalStorage<Call>();
const answers = new WeakMap<object, Answer>();

/**
 * What the server had answered a call that failed with this error, or undefined when it had not. The
 * MCP client raises its own errors with the same class and codes as those a server sends.
 */
export const answerBehind = (error: unknown): Answer | undefined =>
  error instanceof Error ? answers.get(error) : undefined;

/** Notes which calls the server answers over this transport. Goes before the client connects. */
export function noteAnswers(transport: Transport): void {
  const asked = new Map<number, Call>();
  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const call = currentCall.getStore();
    if (call && "method" in message && "id" in message) {
      const id = Number(message.id);
      asked.set(id, call);
      call.forget = () => asked.delete(id);
    }
    return send(message, options);
  };
  const heard = transport.onmessage;
  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- SDK transport hook
  transport.onmessage = (message, extra) => {
    if (!("method" in message)) {
      const call = asked.get(Number(message.id));
      if (call) call.answer = "error" in message ? "error" : "result";
    }
    heard?.(message, extra);
  };
}

/** Makes one call. Once it was cancelled, ran out of time or failed, nothing more is sent for it. */
export async function makeCall<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const failed = new AbortController();
  const call: Call = { over: signal ? AbortSignal.any([failed.signal, signal]) : failed.signal };
  try {
    return await currentCall.run(call, send);
  } catch (error) {
    if (call.answer && error instanceof Error) answers.set(error, call.answer);
    failed.abort();
    throw error;
  } finally {
    call.forget?.();
  }
}

/**
 * The MCP client stops waiting for a call that is over, but does not tell its transport. A call that
 * still waits, as for a sign-in to be renewed, would be sent afterwards. This transport ends it.
 */
export class CallHttpTransport extends StreamableHTTPClientTransport {
  readonly #left = Promise.withResolvers<void>();

  constructor(url: URL, options: StreamableHTTPClientTransportOptions & { fetch: FetchLike }) {
    super(url, {
      ...options,
      fetch: (resource, init) => {
        if (init?.method === "DELETE") {
          const answer = options.fetch(resource, init);
          this.#left.resolve();
          return answer;
        }
        const over = currentCall.getStore()?.over;
        // The client also renews a sign-in through here. Other calls need the answer to that.
        if (!over || String(resource) !== url.href) return options.fetch(resource, init);
        const signal = init?.signal ? AbortSignal.any([init.signal, over]) : over;
        return options.fetch(resource, { ...init, signal });
      },
    });
  }

  /** Settles once the server is being told that the session ends, before it answers that. */
  get left(): Promise<void> {
    return this.#left.promise;
  }

  override send(
    message: JSONRPCMessage | JSONRPCMessage[],
    options?: TransportSendOptions,
  ): Promise<void> {
    const send = () => super.send(message, options);
    // The notice that a call was cancelled goes out after the call is over.
    return "method" in message && !("id" in message) ? currentCall.exit(send) : send();
  }
}
