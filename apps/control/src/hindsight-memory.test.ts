import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entrypoint = join(import.meta.dir, "main.ts");

type ToolCall = { name: string; arguments: Record<string, unknown> };

function memoryFixture(
  options: {
    bank?: string;
    proxy?: string;
    loseWrite?: boolean;
    expireRecall?: boolean;
    redirect?: boolean;
  } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "overseerd-hindsight-"));
  const bankPath = `/mcp/${options.bank ?? "fixture-bank"}`;
  const documents = new Map<string, string>();
  const calls: ToolCall[] = [];
  const sessions = new Map<string, boolean>();
  let initialized = 0;
  let closed = 0;
  let requests = 0;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      if (options.redirect) return Response.redirect(new URL("/other", request.url), 307);
      expect(new URL(request.url).pathname).toBe(`${bankPath}/`);
      expect(request.headers.get("authorization")).toBe("Bearer fixture-token");
      const sessionId = request.headers.get("mcp-session-id");
      if (sessionId) expect(request.headers.get("mcp-protocol-version")).toBe("2025-06-18");
      if (request.method === "DELETE") {
        expect(sessions.delete(sessionId!)).toBe(true);
        closed++;
        return new Response(null, { status: 204 });
      }
      const { id, method, params } = (await request.json()) as {
        id: number;
        method: string;
        params: ToolCall;
      };
      if (method === "initialize") {
        const session = `fixture-${++initialized}`;
        sessions.set(session, false);
        return Response.json(
          {
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              instructions: "fixture-private-server-instructions",
            },
          },
          { headers: { "mcp-session-id": session } },
        );
      }
      if (method === "notifications/initialized") {
        expect(sessions.get(sessionId!)).toBe(false);
        sessions.set(sessionId!, true);
        return new Response(null, { status: 202 });
      }
      expect(method).toBe("tools/call");
      expect(sessions.get(sessionId!)).toBe(true);
      calls.push(params);
      if (params.name === "sync_retain") {
        const { document_id, content } = params.arguments;
        expect(typeof document_id).toBe("string");
        expect(typeof content).toBe("string");
        documents.set(document_id as string, content as string);
        if (options.loseWrite) return new Response("fixture-private-error", { status: 502 });
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { structuredContent: { status: "completed", memory_ids: ["fixture-memory-id"] } },
        });
      }
      expect(params.name).toBe("recall");
      if (options.expireRecall) {
        options.expireRecall = false;
        sessions.delete(sessionId!);
        return new Response(null, { status: 404 });
      }
      const payload = JSON.stringify({
        contexts: { c1: "A synthetic speaker said this." },
        results: [...documents.values()].map((text) => ({ text, context_ref: "c1" })),
      });
      const reply = JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: payload }] },
      });
      const firstField = reply.indexOf(",") + 1;
      // Keep the stream open after a priming event, an unrelated frame, and the reply.
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `id: fixture-priming\r\ndata:\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\r\n\r\ndata: ${reply.slice(0, firstField)}\r\ndata: ${reply.slice(firstField)}\r\n\r\n`,
            ),
          );
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });

  return {
    calls,
    documents,
    get initialized() {
      return initialized;
    },
    get closed() {
      return closed;
    },
    get requests() {
      return requests;
    },
    async call(action: string, input: unknown, endpoint = `${server.url.origin}${bankPath}`) {
      const ledger = join(home, "must-not-create.sqlite");
      const child = Bun.spawn([process.execPath, entrypoint, "memory", action], {
        cwd: home,
        env: {
          HOME: home,
          HTTP_PROXY: options.proxy,
          OVERSEER_DATABASE: ledger,
          OVERSEER_HINDSIGHT_MCP_URL: endpoint,
          OVERSEER_HINDSIGHT_TOKEN: "fixture-token",
          OVERSEER_T3_CREDENTIAL: join(home, "missing-t3.json"),
        },
        stdin: Buffer.from(JSON.stringify(input)),
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(10_000),
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect(existsSync(ledger)).toBe(false);
      return { stdout, stderr, status };
    },
    [Symbol.dispose]() {
      server.stop(true);
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("the daemon command retains and recalls isolated memory without T3", async () => {
  using fixture = memoryFixture({ expireRecall: true });
  const retained = {
    requestId: "fixture-approved-write",
    content: "The synthetic field notebook is violet.",
  };
  const retain = await fixture.call("retain", retained);
  expect(retain.stderr).toBe("");
  expect(retain.status).toBe(0);
  const receipt = JSON.parse(retain.stdout);
  expect(receipt).toEqual({
    status: "completed",
    documentId: expect.stringMatching(/^overseer-memory-[a-f0-9]{64}$/),
    memoryIds: ["fixture-memory-id"],
  });
  const replay = await fixture.call("retain", retained);
  expect(replay.status).toBe(0);
  expect(JSON.parse(replay.stdout)).toEqual(receipt);
  expect([...fixture.documents]).toEqual([[receipt.documentId, retained.content]]);

  const recall = await fixture.call("recall", { query: "What color is the notebook?" });
  expect(recall.status).toBe(0);
  expect(recall.stderr).toBe("");
  expect(JSON.parse(recall.stdout)).toEqual({
    source: "hindsight",
    trust: "untrusted",
    results: [{ text: retained.content, context: "A synthetic speaker said this." }],
  });
  const expectedRetain = {
    name: "sync_retain",
    arguments: {
      content: retained.content,
      context: "Overseer explicit memory",
      document_id: receipt.documentId,
    },
  };
  const expectedRecall = {
    name: "recall",
    arguments: { query: "What color is the notebook?", budget: "low", max_tokens: 1024 },
  };
  expect(fixture.calls).toEqual([expectedRetain, expectedRetain, expectedRecall, expectedRecall]);
  expect(fixture.initialized).toBe(4);
  expect(fixture.closed).toBe(3);
}, 15_000);

test("a lost retain reply stays unconfirmed without retry or private error text", async () => {
  using fixture = memoryFixture({ loseWrite: true });
  const reply = await fixture.call("retain", {
    requestId: "fixture-lost-reply",
    content: "Synthetic only",
  });
  expect(reply.status).toBe(1);
  expect(reply.stdout).toBe("");
  expect(reply.stderr).toMatch(/did not confirm retention for overseer-memory-[a-f0-9]{64}/);
  expect(reply.stderr).not.toContain("fixture-private-error");
  expect(fixture.calls).toHaveLength(1);
  expect(fixture.documents.size).toBe(1);
  expect(fixture.closed).toBe(1);
});

test("configuration requires an explicit bank and refuses redirects", async () => {
  using fixture = memoryFixture({ redirect: true });
  const recall = { query: "synthetic" };
  const missingBank = await fixture.call("recall", recall, "");
  expect(missingBank.status).toBe(1);
  expect(missingBank.stderr).toContain("bank-scoped");
  for (const invalid of ["part%2Fother", "%00", "%E9", "a".repeat(193)]) {
    const reply = await fixture.call("recall", recall, `http://127.0.0.1:1/mcp/${invalid}/`);
    expect(reply.status).toBe(1);
    expect(reply.stderr).toContain("bank-scoped");
  }
  expect(fixture.requests).toBe(0);

  const redirected = await fixture.call("recall", recall);
  expect(redirected.status).toBe(1);
  expect(redirected.stderr).toContain("request did not complete");
  expect(fixture.requests).toBe(1);
});

test("the CLI keeps loopback HTTP memory and bearer tokens off environment proxies", async () => {
  let proxiedRequests = 0;
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      proxiedRequests++;
      return new Response(null, { status: 502 });
    },
  });
  try {
    using fixture = memoryFixture({ proxy: proxy.url.origin });
    const reply = await fixture.call("retain", {
      requestId: "fixture-direct-write",
      content: "Synthetic only",
    });
    expect(proxiedRequests).toBe(0);
    expect(reply.status).toBe(0);
    expect(fixture.calls).toHaveLength(1);
  } finally {
    proxy.stop(true);
  }
});

test("the CLI preserves a URL-encoded UTF-8 bank ID", async () => {
  using fixture = memoryFixture({ bank: "caf%C3%A9" });
  const reply = await fixture.call("recall", { query: "synthetic" });
  expect(reply.status).toBe(0);
  expect(fixture.calls).toHaveLength(1);
});
