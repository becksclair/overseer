import { afterEach, describe, expect, test } from "bun:test";
import { T3McpClient, T3McpError } from "./mcp-client.ts";

type Responder = (message: { id?: number; method: string }) => Response;
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

function serve(toolReply: Responder) {
  const methods: string[] = [];
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const message = (await request.json()) as { id?: number; method: string };
      methods.push(message.method);
      const headers = { "content-type": "application/json", "mcp-session-id": "s1" };
      if (message.id === undefined) return new Response(null, { status: 202, headers });
      if (message.method !== "tools/call")
        return Response.json({ jsonrpc: "2.0", id: message.id, result: {} }, { headers });
      return toolReply(message);
    },
  });
  const client = new T3McpClient({
    origin: `http://127.0.0.1:${server.port}`,
    accessToken: () => "token",
  });
  return { client, methods };
}

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as T3McpError;
  }
  throw new Error("expected a failure");
};

describe("T3McpClient", () => {
  test("an empty reply to a request is ambiguous, not success", async () => {
    const { client } = serve(() => new Response("", { status: 200 }));
    const error = await failure(client.call("t3_thread_send", {}));
    expect(error).toBeInstanceOf(T3McpError);
    expect(error.kind).toBe("ambiguous");
  });

  test("a malformed reply is ambiguous, not a rejection", async () => {
    const { client } = serve(
      () =>
        new Response('{"jsonrpc":"2.0","id":', { headers: { "content-type": "application/json" } }),
    );
    expect((await failure(client.call("t3_thread_send", {}))).kind).toBe("ambiguous");
  });

  test("a reply with neither result nor error is ambiguous", async () => {
    const { client } = serve((message) => Response.json({ jsonrpc: "2.0", id: message.id }));
    expect((await failure(client.call("t3_thread_send", {}))).kind).toBe("ambiguous");
  });

  test("a reply with a null error and no result is ambiguous", async () => {
    const { client } = serve((message) =>
      Response.json({ jsonrpc: "2.0", id: message.id, error: null }),
    );
    expect((await failure(client.call("t3_thread_send", {}))).kind).toBe("ambiguous");
  });

  test("an expired session handshakes again and retries the call once", async () => {
    let expired = true;
    const { client, methods } = serve((message) => {
      if (expired) {
        expired = false;
        // T3's reply to a session it no longer knows.
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            error: {
              code: -32600,
              message:
                "Unknown or expired MCP-Session-Id; send initialize without an MCP-Session-Id header to start a new session",
            },
          },
          { status: 404 },
        );
      }
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { structuredContent: { ok: 1 } },
      });
    });
    expect(await client.call<{ ok: number }>("t3_thread_read", {})).toEqual({ ok: 1 });
    expect(methods.filter((method) => method === "initialize")).toHaveLength(2);
    expect(methods.filter((method) => method === "tools/call")).toHaveLength(2);
  });

  test("a rejected credential drops the session so the next call handshakes again", async () => {
    let unauthorized = true;
    const { client, methods } = serve((message) =>
      unauthorized
        ? new Response(null, { status: 401 })
        : Response.json({ jsonrpc: "2.0", id: message.id, result: { structuredContent: {} } }),
    );
    expect((await failure(client.call("t3_thread_read", {}))).code).toBe("unauthorized");
    unauthorized = false;
    await client.call("t3_thread_read", {});
    expect(methods.filter((method) => method === "initialize")).toHaveLength(2);
  });
});
