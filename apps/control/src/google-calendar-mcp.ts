import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { googleCalendarRead } from "./google-calendar-read.ts";

const endpoint = "https://calendarmcp.googleapis.com/mcp/v1self";
const maxReplyBytes = 256 * 1024;
const failed = () => new Error("The Calendar MCP read did not complete");

type Dependencies = {
  accessToken: (signal: AbortSignal) => Promise<string | undefined>;
  fetch: (url: string, init: RequestInit & { proxy: false }) => Promise<Response>;
};

/** One non-resumable Calendar session per authorized read, with no default I/O dependencies. */
export function googleCalendarMcpRead(calendarId: string, dependencies: Dependencies) {
  return {
    bind(isAuthorized: () => boolean) {
      return googleCalendarRead(calendarId, async (request, requestSignal) => {
        const client = new Client({ name: "overseerd", version: "1" });
        const lifetime = new AbortController();
        const signal = AbortSignal.any([requestSignal, lifetime.signal]);
        const cancelled = Promise.withResolvers<never>();
        const onAbort = () => cancelled.reject(failed());
        const assertAuthorized = () => {
          if (signal.aborted || isAuthorized() !== true) throw failed();
        };
        let remaining = maxReplyBytes;

        async function read() {
          assertAuthorized();
          const token = await dependencies.accessToken(signal);
          assertAuthorized();
          if (!token || !/^[a-zA-Z0-9._~+/-]+=*$/u.test(token)) throw failed();

          const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
            requestInit: { headers: { authorization: `Bearer ${token}` } },
            reconnectionOptions: {
              initialReconnectionDelay: 0,
              maxReconnectionDelay: 0,
              reconnectionDelayGrowFactor: 1,
              maxRetries: 0,
            },
            fetch: async (url, init) => {
              assertAuthorized();
              if (String(url) !== endpoint) throw failed();
              // Initialization may start an optional SSE listener. Only POST replies are used.
              if (init?.method === "GET") return new Response(null, { status: 405 });
              if (init?.method !== "POST") throw failed();

              const response = await dependencies.fetch(endpoint, {
                ...init,
                signal,
                redirect: "error",
                proxy: false,
              });
              if (
                signal.aborted ||
                isAuthorized() !== true ||
                !response.ok ||
                response.redirected ||
                (response.url !== "" && response.url !== endpoint)
              ) {
                void response.body?.cancel().catch(() => undefined);
                throw failed();
              }
              if (!response.body) return response;

              // Fetch exposes decoded bytes. Charge them before the SDK sees JSON or SSE input.
              const body = response.body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, controller) {
                    remaining -= chunk.byteLength;
                    if (remaining < 0) {
                      lifetime.abort();
                      throw failed();
                    }
                    controller.enqueue(chunk);
                  },
                }),
                { signal },
              );
              return new Response(body, { status: response.status, headers: response.headers });
            },
          });
          // The SDK calls this hook before dispatching a received message to its handlers.
          // oxlint-disable-next-line unicorn/prefer-add-event-listener -- SDK transport hook
          transport.onmessage = (message) => {
            if (isJSONRPCRequest(message)) {
              lifetime.abort();
              throw failed();
            }
          };
          // oxlint-disable-next-line unicorn/prefer-add-event-listener -- SDK client hook
          client.onerror = () => lifetime.abort();
          await client.connect(transport, { signal });
          assertAuthorized();
          const reply = await client.callTool(request, undefined, { signal });
          assertAuthorized();
          return reply;
        }

        signal.addEventListener("abort", onAbort, { once: true });
        try {
          return await Promise.race([cancelled.promise, read()]);
        } catch {
          throw failed();
        } finally {
          signal.removeEventListener("abort", onAbort);
          lifetime.abort();
          await client.close().catch(() => undefined);
        }
      }).bind(isAuthorized);
    },
  };
}
