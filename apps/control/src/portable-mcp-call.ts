import {
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  FetchLike,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { AsyncLocalStorage } from "node:async_hooks";

/** Aborts when the call being made is over. */
const callOver = new AsyncLocalStorage<AbortSignal>();

/** Makes one call. Once it was cancelled, ran out of time or failed, nothing more is sent for it. */
export async function makeCall<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const failed = new AbortController();
  const over = signal ? AbortSignal.any([failed.signal, signal]) : failed.signal;
  try {
    return await callOver.run(over, send);
  } catch (error) {
    failed.abort();
    throw error;
  }
}

/**
 * The MCP client stops waiting for a call that is over, but does not tell its transport. A call that
 * still waits, as for a sign-in to be renewed, would be sent afterwards. This transport ends it.
 */
export class CallHttpTransport extends StreamableHTTPClientTransport {
  constructor(url: URL, options: StreamableHTTPClientTransportOptions & { fetch: FetchLike }) {
    super(url, {
      ...options,
      fetch: (resource, init) => {
        const over = callOver.getStore();
        // The client also renews a sign-in through here. Other calls need the answer to that.
        if (!over || String(resource) !== url.href) return options.fetch(resource, init);
        const signal = init?.signal ? AbortSignal.any([init.signal, over]) : over;
        return options.fetch(resource, { ...init, signal });
      },
    });
  }

  override send(
    message: JSONRPCMessage | JSONRPCMessage[],
    options?: TransportSendOptions,
  ): Promise<void> {
    const send = () => super.send(message, options);
    // The notice that a call was cancelled goes out after the call is over.
    return "method" in message && !("id" in message) ? callOver.exit(send) : send();
  }
}
