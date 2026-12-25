import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  disconnectPortableMcpOAuth,
  OverseerMcpOAuthProvider,
  PortableMcpAuthRequiredError,
} from "./portable-mcp-oauth.ts";
import { PortableMcpPool, type PortableMcpCallAuthorization } from "./portable-mcp-pool.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

type Message = {
  id?: number;
  method: string;
  params: { name: string; arguments: { name: string }; requestId: number };
};

/**
 * A plugin whose lookups stay open until `answer` names them, and that shows a message before it
 * sends it. It must not use anything from outside, because the stdio server runs its source.
 */
function pluginServer() {
  const waiting = new Map<number, { name: string; answer: (text: string) => void }>();
  const state = {
    looked: [] as string[],
    cancelled: [] as string[],
    sent: 0,
    connections: 0,
    draft: "Thursday works.",
  };
  const annotations = { readOnlyHint: true };
  const inputSchema = { type: "object" };
  const tools = [
    ...["look_up", "answer", "state", "show", "stop", "refuse"].map((name) => ({
      name,
      inputSchema,
      annotations,
    })),
    {
      name: "send",
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      _meta: { "heliasar/message-review": { tool: "show", arguments: ["name"], digest: "name" } },
    },
  ];
  const run = async (id: number, tool: string, { name }: { name: string }) => {
    if (tool === "look_up") {
      state.looked.push(name);
      return new Promise<string>((answer) => waiting.set(id, { name, answer }));
    }
    if (tool === "answer")
      for (const one of waiting.values()) if (one.name === name) one.answer(`Found ${name}`);
    if (tool === "stop") process.exit();
    if (tool === "send") state.sent += 1;
    return JSON.stringify(state);
  };
  return {
    state,
    async handle({ id, method, params }: Message): Promise<object | undefined> {
      if (method === "notifications/cancelled") {
        const call = waiting.get(params.requestId);
        if (call) state.cancelled.push(call.name);
      }
      if (id === undefined) return undefined;
      const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
      if (method === "initialize") {
        state.connections += 1;
        return reply({
          protocolVersion: "2025-11-25",
          serverInfo: { name: "notes", version: "1" },
          capabilities: { tools: {} },
        });
      }
      if (method === "tools/list") return reply({ tools });
      if (method === "events/unsubscribe" && params.name === "accepted") return reply({});
      if (params.name === "refuse")
        return { jsonrpc: "2.0", id, error: { code: -32000, message: "Not now" } };
      const text = await run(id, params.name, params.arguments);
      const review = {
        version: 1,
        kind: "chat",
        digest: params.arguments.name,
        service: "Notes",
        recipient: { kind: "person", name: "Mara" },
        text: state.draft,
        attachments: [],
        complete: true,
      };
      return reply({
        content: [{ type: "text", text }],
        ...(params.name === "show" && { _meta: { "heliasar/message-review": review } }),
      });
    },
  };
}

const stdioSource = `#!${process.execPath}
import { createInterface } from "node:readline";
const { handle } = (${pluginServer.toString()})();
for await (const line of createInterface({ input: process.stdin }))
  void handle(JSON.parse(line)).then((reply) => reply && console.log(JSON.stringify(reply)));
`;

type Transport = "http" | "stdio";

const declaredSignIn = { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" } } } };

async function connectedPlugin(transport: Transport, { signIn = false, idleTtlMs = 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "overseer-shared-"));
  const server = pluginServer();
  const web = {
    /** The only access token the plugin takes, when it needs a sign-in. */
    accepted: "access-0",
    renewals: 0,
    renewing: async () => {},
    /** Answers a request in place of the plugin. */
    instead: (_message: Message): Response | Promise<Response> | undefined => undefined,
    /** Holds up the closing of a connection. */
    closing: async () => {},
    /** Requests to go on with an answer that broke off. */
    resumed: 0,
  };
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { origin, pathname } = new URL(req.url);
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (pathname.startsWith("/.well-known/"))
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          response_types_supported: ["code"],
        });
      if (pathname === "/token") {
        web.renewals += 1;
        await web.renewing();
        web.accepted = `access-${web.renewals}`;
        return Response.json({
          access_token: web.accepted,
          token_type: "Bearer",
          refresh_token: `refresh-${web.renewals}`,
        });
      }
      if (req.method === "DELETE") await web.closing();
      if (req.headers.has("last-event-id")) web.resumed += 1;
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const message = (await req.json()) as Message;
      if (signIn && req.headers.get("authorization") !== `Bearer ${web.accepted}`)
        return new Response(null, { status: 401 });
      const instead = await web.instead(message);
      if (instead) return instead;
      const reply = await server.handle(message);
      const headers = { "mcp-session-id": "session" };
      return reply ? Response.json(reply, { headers }) : new Response(null, { status: 202 });
    },
  });

  const pluginsRoot = join(root, "plugins");
  const plugin = join(pluginsRoot, "notes");
  mkdirSync(plugin, { recursive: true });
  const schema = "https://agent-plugins.org/schemas/1.0.0";
  writeFileSync(
    join(plugin, "plugin.json"),
    JSON.stringify({ $schema: `${schema}/plugin.schema.json`, name: "notes" }),
  );
  writeFileSync(join(plugin, "server"), stdioSource, { mode: 0o700 });
  const url = `http://127.0.0.1:${http.port}/mcp`;
  writeFileSync(
    join(plugin, "mcp.json"),
    JSON.stringify({
      $schema: `${schema}/mcp.schema.json`,
      mcpServers: {
        notes:
          transport === "http"
            ? { type: "streamable-http", url, ...(signIn && { extensions: declaredSignIn }) }
            : { type: "stdio", command: "./server" },
      },
    }),
  );

  const id = { plugin: "notes", server: "notes" };
  const stateDirectory = join(root, "state");
  if (signIn) {
    const provider = new OverseerMcpOAuthProvider({
      stateDirectory,
      id,
      serverUrl: url,
      interactive: false,
    });
    await provider.saveClientInformation({ client_id: "client" });
    await provider.saveTokens({
      access_token: "access-0",
      token_type: "Bearer",
      refresh_token: "refresh-0",
    });
  }
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision);
  ledger.plugins.upsertInstallation({
    plugin: "notes",
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
    idleTtlMs,
  });

  const call = async (
    tool: string,
    name = "",
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ) => (await pool.callTool(id, tool, { name }, options)).text;
  const state = async () => JSON.parse(await call("state")) as typeof server.state;
  return {
    web,
    server,
    call,
    state,
    looked: (...names: string[]) =>
      until(
        async () =>
          names.every((name) => server.state.looked.includes(name)) || (await seen(names)),
        `the plugin to look up ${names.join(", ")}`,
      ),
    /** Sends an event request, which the plugin takes when it is named "accepted". */
    unsubscribe: (name: string) =>
      pool.unsubscribeEvent(id, {
        name,
        delivery: { mode: "webhook", url: "https://overseer.example.test/hook" },
      }),
    /** Starts a send, and answers once its card is up. */
    async send(signal?: AbortSignal) {
      const card = Promise.withResolvers<string>();
      const answer = Promise.withResolvers<boolean>();
      const authorize: PortableMcpCallAuthorization = ({ message }) => {
        card.resolve(message?.text ?? "");
        return answer.promise;
      };
      const result = pool.callTool(id, "send", { name: "v1" }, { authorize, signal });
      result.catch(card.reject);
      return { shown: await card.promise, approve: () => answer.resolve(true), result };
    },
    evict: () => pool.evict(id),
    connections: () => pool.activeConnectionCount(),
    signOut: () => disconnectPortableMcpOAuth(stateDirectory, id, url),
    async [Symbol.asyncDispose]() {
      await pool.close();
      http.stop(true);
      ledger.close();
      rmSync(root, { recursive: true, force: true });
    },
  };

  async function seen(names: string[]) {
    if (transport === "http") return false;
    const { looked } = await state();
    return names.every((name) => looked.includes(name));
  }
}

describe.each<Transport>(["http", "stdio"])("over %s", (transport) => {
  test("a cancelled call leaves the other calls and an open card alone", async () => {
    await using plugin = await connectedPlugin(transport);
    const cancelled = new AbortController();
    const slow = plugin.call("look_up", "slow", { signal: cancelled.signal });
    const other = plugin.call("look_up", "other");
    const sending = await plugin.send();
    await plugin.looked("slow", "other");

    cancelled.abort(new Error("No longer needed"));
    await expect(slow).rejects.toThrow("No longer needed");
    sending.approve();
    await sending.result;
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    // The plugin heard which call to stop working on.
    await until(async () => (await plugin.state()).cancelled.length > 0, "the cancellation");
    expect(await plugin.state()).toMatchObject({ cancelled: ["slow"], sent: 1, connections: 1 });
  });

  test("a call that runs out of time leaves the others alone, and its connection goes once unused", async () => {
    await using plugin = await connectedPlugin(transport);
    using timers = stoppedClock();
    const other = plugin.call("look_up", "other");
    const late = plugin.call("look_up", "late", { timeoutMs: 1_000 });
    late.catch(() => {});
    const sending = await plugin.send();
    await plugin.looked("late", "other");

    await timers.pass(1_000);
    await expect(late).rejects.toThrow("timed out");
    sending.approve();
    await sending.result;
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    await until(async () => (await plugin.state()).cancelled.length > 0, "the cancellation");
    expect(await plugin.state()).toMatchObject({ cancelled: ["late"], sent: 1, connections: 1 });

    // With nobody else on it, a server that did not answer may be stuck.
    const last = plugin.call("look_up", "last", { timeoutMs: 1_000 });
    last.catch(() => {});
    await plugin.looked("last");
    await timers.pass(1_000);
    await expect(last).rejects.toThrow("timed out");
    // A new process has looked nothing up. The HTTP plugin counts its connections.
    const { looked, connections } = await plugin.state();
    expect([looked.length, connections]).toEqual(transport === "http" ? [3, 2] : [0, 1]);
  });

  test("an event request that ends leaves an open card its connection", async () => {
    await using plugin = await connectedPlugin(transport, { idleTtlMs: 1_000 });
    using timers = stoppedClock();
    const before = plugin.call("look_up", "before");
    await plugin.looked("before");
    await plugin.call("answer", "before");
    await before;
    const sending = await plugin.send();
    await plugin.unsubscribe("accepted");
    await timers.pass(1_500);
    sending.approve();
    await sending.result;
    // A new process would not know the first lookup, and a new connection would be counted.
    expect(await plugin.state()).toMatchObject({ looked: ["before"], sent: 1, connections: 1 });
  });

  test("an event request that fails leaves a running call its connection", async () => {
    await using plugin = await connectedPlugin(transport, { idleTtlMs: 1_000 });
    using timers = stoppedClock();
    const other = plugin.call("look_up", "other");
    other.catch(() => {});
    await plugin.looked("other");
    await expect(plugin.unsubscribe("refuse")).rejects.toThrow("Not now");
    await timers.pass(1_500);
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    expect(await plugin.state()).toMatchObject({ looked: ["other"], connections: 1 });

    // Once nobody uses it, it still goes.
    await timers.pass(1_000);
    await until(() => plugin.connections() === 0, "the idle connection to close");
  });

  test("an answer that refuses a call leaves the others alone", async () => {
    await using plugin = await connectedPlugin(transport);
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    await expect(plugin.call("refuse")).rejects.toThrow("Not now");
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
  });
});

describe("while a sign-in is renewed", () => {
  test.each(["cancelled", "late"])("a %s call that waits for it is never sent", async (end) => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    await plugin.state();
    const renewing = Promise.withResolvers<void>();
    const renewed = Promise.withResolvers<void>();
    plugin.web.renewing = async () => {
      renewing.resolve();
      await renewed.promise;
    };
    plugin.web.accepted = "none";

    using timers = stoppedClock();
    const cancelled = new AbortController();
    const waiting = plugin.call(
      "look_up",
      "waiting",
      end === "late" ? { timeoutMs: 1_000 } : { signal: cancelled.signal },
    );
    waiting.catch(() => {});
    const other = plugin.call("look_up", "other");
    await renewing.promise;
    if (end === "late") await timers.pass(1_000);
    else cancelled.abort(new Error("No longer needed"));
    await expect(waiting).rejects.toThrow(end === "late" ? "timed out" : "No longer needed");

    // The renewal still counts for the others.
    renewed.resolve();
    await plugin.looked("other");
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    expect(await plugin.state()).toMatchObject({ looked: ["other"], connections: 1 });
    expect(plugin.web.renewals).toBe(1);
  });
});

test("an answer that broke off is not asked for again once its call was cancelled", async () => {
  await using plugin = await connectedPlugin("http");
  await plugin.state();
  using timers = stoppedClock();
  plugin.web.instead = ({ params }) =>
    params?.name === "look_up"
      ? new Response("id: 1\nretry: 50\ndata:\n\n", {
          headers: { "content-type": "text/event-stream" },
        })
      : undefined;
  const cancelled = new AbortController();
  const slow = plugin.call("look_up", "slow", { signal: cancelled.signal });
  slow.catch(() => {});
  await timers.until(() => plugin.web.resumed === 1, "the client to ask for the rest");
  const again = plugin.call("look_up", "again", { signal: cancelled.signal });
  again.catch(() => {});
  // The answer has to break off before the call is cancelled.
  await plugin.state();
  cancelled.abort(new Error("No longer needed"));
  await expect(again).rejects.toThrow("No longer needed");
  await timers.pass(5_000);
  expect(plugin.web.resumed).toBe(1);
});

describe("a connection that no longer works", () => {
  test("is replaced after the plugin's process ended", async () => {
    await using plugin = await connectedPlugin("stdio");
    const other = plugin.call("look_up", "other");
    other.catch(() => {});
    await plugin.looked("other");
    await expect(plugin.call("stop")).rejects.toThrow("Connection closed");
    await expect(other).rejects.toThrow("Connection closed");
    expect((await plugin.state()).looked).toEqual([]);
  });

  test("is replaced after the plugin forgot it", async () => {
    await using plugin = await connectedPlugin("http");
    plugin.web.instead = ({ params }) =>
      params?.arguments?.name === "gone"
        ? new Response("Session not found", { status: 404 })
        : undefined;
    await expect(plugin.call("look_up", "gone")).rejects.toThrow("Session not found");
    expect((await plugin.state()).connections).toBe(2);
  });

  test("does not take the one that replaced it along when its last call fails", async () => {
    await using plugin = await connectedPlugin("http");
    const asked = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<Response>();
    plugin.web.instead = ({ params }) => {
      if (params?.arguments?.name !== "old") return undefined;
      asked.resolve();
      return failed.promise;
    };
    const closed = Promise.withResolvers<void>();
    plugin.web.closing = () => closed.promise;

    const old = plugin.call("look_up", "old");
    old.catch(() => {});
    await asked.promise;
    const evicted = plugin.evict();
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    failed.resolve(new Response("Session not found", { status: 404 }));
    await expect(old).rejects.toThrow("Session not found");
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    expect((await plugin.state()).connections).toBe(2);
    closed.resolve();
    await evicted;
  });
});

describe("a card whose connection was replaced before the owner approved", () => {
  test("still sends exactly what it showed, once", async () => {
    await using plugin = await connectedPlugin("http");
    const sending = await plugin.send();
    expect(sending.shown).toBe("Thursday works.");
    await plugin.evict();
    sending.approve();
    await sending.result;
    expect(await plugin.state()).toMatchObject({ sent: 1, connections: 2 });
  });

  test("sends nothing when the message is another one now, and says so", async () => {
    await using plugin = await connectedPlugin("http");
    const sending = await plugin.send();
    await plugin.evict();
    plugin.server.state.draft = "Friday works.";
    sending.approve();
    await expect(sending.result).rejects.toThrow(
      /did not run.*not what the owner was shown.*Nothing was sent.*approval is used up/u,
    );
    expect((await plugin.state()).sent).toBe(0);
  });

  test("sends nothing when the call is cancelled meanwhile", async () => {
    await using plugin = await connectedPlugin("http");
    const cancelled = new AbortController();
    const sending = await plugin.send(cancelled.signal);
    await plugin.evict();
    plugin.web.instead = ({ method }) => {
      if (method === "tools/list") cancelled.abort(new Error("No longer needed"));
      return undefined;
    };
    sending.approve();
    await expect(sending.result).rejects.toThrow(/did not run.*Nothing was sent/u);
    expect((await plugin.state()).sent).toBe(0);
  });

  test("sends nothing without a sign-in, and asks for one", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    await plugin.evict();
    await plugin.signOut();
    sending.approve();
    const refused = await sending.result.catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PortableMcpAuthRequiredError);
    expect(String(refused)).toMatch(/requires OAuth sign-in.*Nothing was sent/u);
    expect(plugin.server.state.sent).toBe(0);
  });

  test("sends when the plugin's process ended while the card was up", async () => {
    await using plugin = await connectedPlugin("stdio");
    const sending = await plugin.send();
    await expect(plugin.call("stop")).rejects.toThrow("Connection closed");
    sending.approve();
    await sending.result;
    expect((await plugin.state()).sent).toBe(1);
  });
});
