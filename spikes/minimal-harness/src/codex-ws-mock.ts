/**
 * Local stand-in for ChatGPT's Codex Responses endpoint, for the Pi transport preflight.
 *
 * Serves `/backend-api/codex/responses` over both WebSocket and SSE with a tiny scripted model:
 * a user turn gets a `lookup_fact` call, a tool result gets a text answer. It records only what
 * the gate needs: the handshake's `openai-beta` value and each request's transport and
 * continuation. It never reads the bearer token.
 *
 * Control endpoints (POST, JSON): /control/fail-upgrades {count} refuses WebSocket upgrades,
 * /control/fail-requests {count, after?} lets `after` WebSocket requests through, then closes the
 * socket on `response.create` before any event (a transient blip on a pooled socket), /control/slow {ms} paces events. GET /control/state returns
 * the requests so far and the open socket count.
 */
import type { Server, ServerWebSocket } from "bun";

export const CODEX_PATH = "/backend-api/codex/responses";

export type MockRequest = { transport: "websocket" | "sse"; previousResponseId?: string };

type Socket = ServerWebSocket<undefined>;
type Item = Record<string, unknown>;

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A JWT-shaped token carrying a fake ChatGPT account id. Pi needs the claim; nobody verifies it. */
export function fakeCodexToken(accountId = "acct-mock"): string {
  return [
    encode({ alg: "none", typ: "JWT" }),
    encode({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
    "mock-signature",
  ].join(".");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const completed = (id: string) => ({
  type: "response.completed",
  response: {
    id: `resp_${id}`,
    status: "completed",
    usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
  },
});

export function startCodexMock(port = 0) {
  const betaHeaders: Array<string | null> = [];
  const requests: MockRequest[] = [];
  let responses = 0;
  let failUpgrades = 0;
  let failRequests = 0;
  let failAfter = 0;
  let slowMs = 0;
  const open = new Set<Socket>();

  /** The scripted model: call the tool once, then answer from its output. */
  function script(input: Item[]): Item[] {
    const last = input.at(-1);
    const id = `${++responses}`;
    if (last?.type === "function_call_output") {
      const text = `The notebook says: ${String(last.output)}`;
      return [
        { type: "response.created", response: { id: `resp_${id}` } },
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { type: "message", id: `msg_${id}`, role: "assistant", content: [] },
        },
        ...text
          .match(/.{1,12}/gs)!
          .map((delta) => ({ type: "response.output_text.delta", output_index: 0, delta })),
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: `msg_${id}`,
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        },
        completed(id),
      ];
    }
    const args = JSON.stringify({ topic: "pharmacy" });
    const call = {
      type: "function_call",
      id: `fc_${id}`,
      call_id: `call_${id}`,
      name: "lookup_fact",
    };
    return [
      { type: "response.created", response: { id: `resp_${id}` } },
      { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: args },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...call, arguments: args, status: "completed" },
      },
      completed(id),
    ];
  }

  function record(transport: MockRequest["transport"], body: Item) {
    requests.push({
      transport,
      previousResponseId: body.previous_response_id as string | undefined,
    });
    return (body.input ?? []) as Item[];
  }

  const server: Server<undefined> = Bun.serve<undefined, never>({
    port,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === "/control/fail-upgrades") {
        failUpgrades = ((await req.json()) as { count: number }).count;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/control/fail-requests") {
        const control = (await req.json()) as { count: number; after?: number };
        failRequests = control.count;
        failAfter = control.after ?? 0;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/control/slow") {
        slowMs = ((await req.json()) as { ms: number }).ms;
        return Response.json({ ok: true });
      }
      if (url.pathname === "/control/state") {
        return Response.json({ requests, openSockets: open.size });
      }
      if (url.pathname !== CODEX_PATH) return new Response("not found", { status: 404 });

      if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
        betaHeaders.push(req.headers.get("openai-beta"));
        if (failUpgrades > 0) {
          failUpgrades--;
          return new Response("upgrade refused by mock", { status: 503 });
        }
        if (srv.upgrade(req, { data: undefined })) return undefined;
        return new Response("upgrade failed", { status: 400 });
      }

      if (req.method === "POST") {
        const raw = new Uint8Array(await req.arrayBuffer());
        const decoded =
          req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw;
        const input = record("sse", JSON.parse(new TextDecoder().decode(decoded)) as Item);
        const events = script(input);
        const body = new ReadableStream({
          async start(controller) {
            for (const event of events) {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
              if (slowMs) await sleep(slowMs);
            }
            controller.close();
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("method not allowed", { status: 405 });
    },
    websocket: {
      open(ws: Socket) {
        open.add(ws);
      },
      close(ws: Socket) {
        open.delete(ws);
      },
      async message(ws: Socket, message) {
        const body = JSON.parse(String(message)) as Item;
        if (body.type !== "response.create") return;
        const input = record("websocket", body);
        if (failRequests > 0 && failAfter > 0) failAfter--;
        else if (failRequests > 0) {
          failRequests--;
          ws.close(1011, "mock transient failure");
          return;
        }
        for (const event of script(input)) {
          if (ws.readyState !== 1) return;
          ws.send(JSON.stringify(event));
          if (slowMs) await sleep(slowMs);
        }
      },
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    betaHeaders,
    requests,
    openSockets: () => open.size,
    stop: () => server.stop(true),
  };
}
