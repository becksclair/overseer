import {
  pluginsSnapshotSchema,
  pluginOAuthStartRequestSchema,
  pluginOAuthStartResponseSchema,
} from "@overseer/protocol";
import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arrival, until } from "@overseer/test-support";
import { stoppedClock } from "@overseer/test-support/clock";
import { Ledger } from "./ledger.ts";
import { PluginManager } from "./plugin-manager.ts";
import { createPluginSubagentRuntime } from "./plugin-subagent-runtime.ts";
import { discoverPortablePluginPackages } from "./portable-plugins.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  disconnectPortableMcpOAuth,
  OverseerMcpOAuthProvider,
  PortableMcpAuthRequiredError,
} from "./portable-mcp-oauth.ts";
import {
  PortableMcpPool,
  type AllowedCallOutcome,
  type PortableMcpCallAuthorization,
} from "./portable-mcp-pool.ts";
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
    /** How often it was asked what a card is to show. */
    shown: 0,
    connections: 0,
    pid: process.pid,
    /** The process before this one was still running when this one started. */
    alongside: false,
    draft: "Thursday works.",
  };
  let hangs = false;
  const annotations = { readOnlyHint: true };
  const inputSchema = { type: "object" };
  const send = {
    name: "send",
    inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    _meta: { "heliasar/message-review": { tool: "show", arguments: ["name"], digest: "name" } },
  };
  const tools = [
    ...["look_up", "answer", "state", "show", "stop", "refuse", "linger", "hang"].map((name) => ({
      name,
      inputSchema,
      annotations,
    })),
    {
      name: "book",
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: { "heliasar/action-review": { tool: "show", arguments: ["name"] } },
    },
    {
      name: "wipe",
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    send,
    {
      ...send,
      name: "confirm_draft",
      _meta: {
        "heliasar/message-review": {
          ...send["_meta"]["heliasar/message-review"],
          when: { decision: "send" },
          otherwise: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
        },
      },
    },
    {
      ...send,
      name: "send_checked",
      outputSchema: {
        type: "object",
        properties: { status: { type: "string" } },
        required: ["status"],
      },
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
    if (tool === "linger" || tool === "hang") {
      hangs = tool === "hang";
      // It does not end by itself any more.
      setInterval(() => {}, 1_000);
    }
    if (tool === "send" || tool === "wipe") state.sent += 1;
    if (tool === "show") state.shown += 1;
    return JSON.stringify(state);
  };
  return {
    state,
    answer: (name: string) => run(0, "answer", { name }),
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
      if (hangs) return new Promise(() => {});
      if (method === "ping") return reply({});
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

const stdioSource = (pidFile: string) => `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const { handle, state } = (${pluginServer.toString()})();
try {
  process.kill(Number(readFileSync(${JSON.stringify(pidFile)}, "utf8")), 0);
  state.alongside = true;
} catch {}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
for await (const line of createInterface({ input: process.stdin }))
  void handle(JSON.parse(line)).then((reply) => reply && console.log(JSON.stringify(reply)));
`;

type Transport = "http" | "stdio";

const NOTES = { plugin: "notes", server: "notes" };

const event = (message: object) => `data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`;

/** An answer that ends too early, and asks for another request for the rest. */
const brokenOff = () =>
  new Response("id: 1\nretry: 50\ndata:\n\n", { headers: { "content-type": "text/event-stream" } });

/** What a tunnel answers for a server that is not there. */
const down = () => new Response("<html>origin is unregistered</html>", { status: 530 });

const declaredSignIn = { "com.openai": { auth: { type: "oauth", client: { mode: "dcr" } } } };

async function connectedPlugin(transport: Transport, { signIn = false, idleTtlMs = 60_000 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "overseer-shared-"));
  const server = pluginServer();
  const web = {
    /** The only access token the plugin takes, when it needs a sign-in. */
    accepted: "access-0",
    renewals: 0,
    /** The sign-in that each message went out under. */
    sentAs: [] as (string | null)[],
    renewing: async () => {},
    /** Called when it turns a request away for its sign-in. */
    refusing: () => {},
    /** Answers a request in place of the plugin. */
    instead: (_message: Message): Response | Promise<Response> | undefined => undefined,
    /** Which paths a tunnel answers for, because nothing is behind it. */
    down: (_path: string) => false,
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
      if (web.down(pathname)) return down();
      if (pathname.startsWith("/.well-known/oauth-protected-resource"))
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (pathname.startsWith("/.well-known/"))
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (pathname === "/register")
        return Response.json({ client_id: "client", ...((await req.json()) as object) });
      if (pathname === "/token") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "authorization_code") {
          web.accepted = `account-${form.get("code")}`;
          return Response.json({ access_token: web.accepted, token_type: "Bearer" });
        }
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
      if (req.headers.has("last-event-id")) {
        web.resumed += 1;
        return brokenOff();
      }
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const message = (await req.json()) as Message;
      if (signIn && req.headers.get("authorization") !== `Bearer ${web.accepted}`) {
        web.refusing();
        return new Response(null, { status: 401 });
      }
      const instead = await web.instead(message);
      if (instead) return instead;
      if (message.params?.name === "send") web.sentAs.push(req.headers.get("authorization"));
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
  writeFileSync(join(plugin, "server"), stdioSource(join(root, "pid")), { mode: 0o700 });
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
  /** Saves what a finished sign-in of the owner does. */
  const signInAs = async (access_token: string) => {
    const options = { stateDirectory, id, serverUrl: url, interactive: true };
    const provider = new OverseerMcpOAuthProvider(options);
    await provider.saveClientInformation({ client_id: "client" });
    await provider.saveTokens({
      access_token,
      token_type: "Bearer",
      refresh_token: "refresh-0",
    });
    web.accepted = access_token;
  };
  if (signIn) await signInAs("access-0");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision);
  ledger.plugins.upsertInstallation({
    plugin: "notes",
    enabled: true,
    permissionTier: "allow_low_risk",
  });
  let changes = 0;
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
    idleTtlMs,
    onReachabilityChange: () => (changes += 1),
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
    /**
     * From now on this connection gets no answers, but a new one would. Answers how often it was
     * asked whether it still works.
     */
    stick() {
      const { connections } = server.state;
      let pings = 0;
      web.instead = ({ id: request, method }) => {
        if (
          request === undefined ||
          method === "initialize" ||
          server.state.connections > connections
        )
          return undefined;
        if (method === "ping") pings += 1;
        return new Promise<Response>(() => {});
      };
      return () => pings;
    },
    /** Loses the connection by accident: its process ends, or its session is forgotten. */
    async lose() {
      if (transport === "stdio") return void (await call("stop").catch(() => {}));
      const { instead } = web;
      web.instead = () => new Response("Session not found", { status: 404 });
      await call("state").catch(() => {});
      web.instead = instead;
    },
    /** The server is gone. */
    stop: () => http.stop(true),
    /** How often the plugin has become unreachable or reachable. */
    changes: () => changes,
    signInAs,
    stored: () =>
      new OverseerMcpOAuthProvider({
        stateDirectory,
        id,
        serverUrl: url,
        interactive: true,
      }).tokens(),
    /** Overseer's own handling of the plugins, as the owner's settings use it. */
    manager: () =>
      new PluginManager({ stateStore: ledger.plugins, grants, pool, stateDirectory, pluginsRoot }),
    pool,
    ledger,
    /** A worker that uses the plugin. Nobody approves a card of it. */
    async worker() {
      const { plugins } = await discoverPortablePluginPackages([pluginsRoot]);
      const [agentId, voiceSessionId] = ["ag_notes", "session-notes"];
      const model = { instanceId: "openai-codex", model: "gpt-6.1-terra", options: [] };
      const store = ledger.subagents;
      const what = { agentId, voiceSessionId, threadGeneration: 1, taskName: "Notes", model };
      ledger.startSessionConnection(voiceSessionId, "openai", "desktop");
      store.create({ ...what, agentType: "plugin", plugins: ["notes"] });
      return createPluginSubagentRuntime({
        agentId,
        voiceSessionId,
        plugins,
        pool,
        store,
        authorize: async ({ decision }) => decision !== "require_approval",
      });
    },
    /** Starts a call that needs approval, and answers once its card is up. */
    async send(signal?: AbortSignal, tool = "send") {
      const card = Promise.withResolvers<string>();
      const answer = Promise.withResolvers<boolean>();
      const ended = Promise.withResolvers<AllowedCallOutcome | undefined>();
      const authorize: PortableMcpCallAuthorization = ({ message, outcome }) => {
        card.resolve(message?.text ?? "");
        ended.resolve(outcome);
        return answer.promise;
      };
      const result = pool.callTool(id, tool, { name: "v1" }, { authorize, signal });
      result.catch(card.reject);
      return {
        shown: await card.promise,
        approve: () => answer.resolve(true),
        result,
        cameTo: ended.promise,
      };
    },
    disable: () => ledger.plugins.setEnabled("notes", false),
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

test("a correction before the wire requires a fresh card before anything goes out", async () => {
  await using plugin = await connectedPlugin("http");
  const decisions: boolean[] = [];
  const ended = Promise.withResolvers<AllowedCallOutcome | undefined>();
  const sending = plugin.pool.callTool(
    { plugin: "notes", server: "notes" },
    "send",
    { name: "v1" },
    {
      authorize({ goesAsAsked, outcome, requestChanged, message }) {
        decisions.push(!!requestChanged);
        expect(message).toBeDefined();
        if (requestChanged) return false;
        ended.resolve(outcome);
        goesAsAsked?.(() => false);
        return true;
      },
    },
  );
  await expect(sending).rejects.toThrow("denied");
  expect(decisions).toEqual([false, true]);
  expect(await ended.promise).toBe("not_run");
  expect(plugin.server.state.sent).toBe(0);
});

test("speech after a cardless approval still stops the send before it reaches the plugin", async () => {
  await using plugin = await connectedPlugin("http");
  const ended = Promise.withResolvers<AllowedCallOutcome | undefined>();
  const sending = plugin.pool.callTool(
    { plugin: "notes", server: "notes" },
    "send",
    { name: "v1" },
    {
      authorize({ goesAsAsked, outcome }) {
        ended.resolve(outcome);
        goesAsAsked?.(() => false);
        return true;
      },
    },
  );
  await expect(sending).rejects.toThrow("request changed before sending");
  expect(await ended.promise).toBe("not_run");
  expect(plugin.server.state.sent).toBe(0);
});

describe("once its job is stopped, a call", () => {
  const id = { plugin: "notes", server: "notes" };
  const held = /did not run\. The job it belongs to was stopped first\. Nothing was sent/u;

  /** Sends an approved message whose job is stopped as soon as it was last seen to go on. */
  async function stopAtTheLastMoment(plugin: Awaited<ReturnType<typeof connectedPlugin>>) {
    let isApproved = false;
    let isStopped = false;
    const ended = Promise.withResolvers<AllowedCallOutcome | undefined>();
    const result = await plugin.pool
      .callTool(
        id,
        "send",
        { name: "v1" },
        {
          authorize({ outcome }) {
            ended.resolve(outcome);
            return (isApproved = true);
          },
          isStopped() {
            if (!isApproved || isStopped) return isStopped;
            queueMicrotask(() => (isStopped = true));
            return false;
          },
        },
      )
      .then(({ text }) => text, String);
    return { result, cameTo: await ended.promise };
  }

  test("is held back while its sign-in is read", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const { result, cameTo } = await stopAtTheLastMoment(plugin);
    expect(result).toMatch(held);
    expect(cameTo).toBe("not_run");
    expect(plugin.web.sentAs).toEqual([]);
    // The connection is as good as before.
    expect(await plugin.state()).toMatchObject({ sent: 0, connections: 1 });
  });

  test("is known not to have gone out if it ends while its sign-in is read", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const stop = new AbortController();
    const ended = Promise.withResolvers<AllowedCallOutcome | undefined>();
    const reading = Promise.withResolvers<void>();
    const mayRead = Promise.withResolvers<void>();
    const tokens = OverseerMcpOAuthProvider.prototype.tokens;
    let isApproved = false;
    using _ = spyOn(OverseerMcpOAuthProvider.prototype, "tokens").mockImplementation(
      async function (this: OverseerMcpOAuthProvider) {
        if (isApproved) {
          reading.resolve();
          await mayRead.promise;
        }
        return tokens.call(this);
      },
    );
    const result = plugin.pool.callTool(
      id,
      "wipe",
      { name: "v1" },
      {
        signal: stop.signal,
        authorize({ outcome }) {
          ended.resolve(outcome);
          return (isApproved = true);
        },
      },
    );
    await reading.promise;
    stop.abort(new Error("Stopped"));
    await expect(result).rejects.toThrow("did not run");
    expect(await ended.promise).toBe("not_run");
    mayRead.resolve();
    expect(plugin.web.sentAs).toEqual([]);
  });

  test("has already gone out to a program", async () => {
    await using plugin = await connectedPlugin("stdio");
    expect((await stopAtTheLastMoment(plugin)).cameTo).toBe("done");
    expect((await plugin.state()).sent).toBe(1);
  });

  // Before the sign-in is renewed, and while it is.
  test.each(["refusing", "renewing"] as const)("is not repeated after %s", async (when) => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    let isStopped = false;
    plugin.web[when] = async () => void (isStopped = true);
    const authorize = () => {
      plugin.web.accepted = "expired";
      return true;
    };
    const options = { authorize, isStopped: () => isStopped };
    await expect(plugin.pool.callTool(id, "send", { name: "v1" }, options)).rejects.toThrow(held);
    // Other calls may be waiting for the same renewal, so it goes through.
    expect(plugin.web).toMatchObject({ sentAs: [], renewals: 1 });
    expect(await plugin.state()).toMatchObject({ sent: 0, connections: 1 });
    expect(plugin.web.renewals).toBe(1);
  });

  test("that had gone out before ends as it would have, with what the server asks meanwhile", async () => {
    await using plugin = await connectedPlugin("http");
    let isStopped = false;
    const replied = Promise.withResolvers<void>();
    plugin.web.instead = ({ id: request, method, params }) => {
      if (!method) {
        replied.resolve();
        return new Response(null, { status: 202 });
      }
      if (params?.name !== "send") return undefined;
      isStopped = true;
      const answer = new ReadableStream({
        async start(stream) {
          stream.enqueue(event({ id: "still there", method: "ping" }));
          await replied.promise;
          const result = { content: [{ type: "text", text: "Sent" }] };
          stream.enqueue(event({ id: request, result }));
          stream.close();
        },
      });
      return new Response(answer, { headers: { "content-type": "text/event-stream" } });
    };
    const options = { authorize: () => true, isStopped: () => isStopped };
    const { text } = await plugin.pool.callTool(id, "send", { name: "v1" }, options);
    expect(text).toBe("Sent");
  });

  test.each(["send", "book", "wipe"])("to %s does not come up on a card", async (tool) => {
    await using plugin = await connectedPlugin("http");
    const asked: string[] = [];
    plugin.web.instead = ({ params }) => void (params?.name && asked.push(params.name));
    let cards = 0;
    const authorize = () => (cards += 1) > 0;
    const options = { authorize, isStopped: () => true };
    await expect(plugin.pool.callTool(id, tool, { name: "v1" }, options)).rejects.toThrow(
      "did not run. The job it belongs to was stopped first.",
    );
    expect({ asked, cards }).toEqual({ asked: [], cards: 0 });
  });

  test("does not read what an action is about if the stop comes as that begins", async () => {
    await using plugin = await connectedPlugin("stdio");
    let isStopped = false;
    const options = {
      authorize: () => true,
      isStopped() {
        if (!isStopped) queueMicrotask(() => (isStopped = true));
        return isStopped;
      },
    };
    await expect(plugin.pool.callTool(id, "book", { name: "v1" }, options)).rejects.toThrow(
      "The job it belongs to was stopped first.",
    );
    expect((await plugin.state()).shown).toBe(0);
  });

  test("does not read its message again over a new connection", async () => {
    await using plugin = await connectedPlugin("http");
    const asked: string[] = [];
    let isStopped = false;
    const authorize = async () => {
      await plugin.lose();
      plugin.web.instead = ({ method, params }) => {
        if (method === "tools/list") isStopped = true;
        if (params?.name) asked.push(params.name);
        return undefined;
      };
      return true;
    };
    const options = { authorize, isStopped: () => isStopped };
    await expect(plugin.pool.callTool(id, "send", { name: "v1" }, options)).rejects.toThrow(
      "The job it belongs to was stopped first. Nothing was sent",
    );
    expect(asked).toEqual([]);
  });
});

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

test("an answer that keeps breaking off is not asked for again once its call was cancelled", async () => {
  await using plugin = await connectedPlugin("http");
  await plugin.state();
  using timers = stoppedClock();
  plugin.web.instead = ({ params }) => (params?.name === "look_up" ? brokenOff() : undefined);
  const cancelled = new AbortController();
  const slow = plugin.call("look_up", "slow", { signal: cancelled.signal });
  slow.catch(() => {});
  // Left alone, the client asks for the rest again and again. No time passes after this.
  await timers.until(() => plugin.web.resumed >= 3, "the client to ask for the rest");
  const { resumed } = plugin.web;
  cancelled.abort(new Error("No longer needed"));
  await expect(slow).rejects.toThrow("No longer needed");
  await timers.pass(5_000);
  expect(plugin.web.resumed).toBe(resumed);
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

/** How a call failed. */
const failure = (call: Promise<unknown>) => call.then(() => "It did not fail", String);

/** A held-back approval says that nothing was sent, and that it cannot be used again. */
const nothingSent = /did not run.*Nothing was sent.*approval is used up/u;

describe.each<Transport>(["http", "stdio"])("a card whose %s connection was lost", (transport) => {
  test("still sends exactly what it showed, once", async () => {
    await using plugin = await connectedPlugin(transport);
    const sending = await plugin.send();
    expect(sending.shown).toBe("Thursday works.");
    await plugin.lose();
    sending.approve();
    await sending.result;
    expect(await plugin.state()).toMatchObject({
      sent: 1,
      connections: transport === "http" ? 2 : 1,
    });
  });

  test("does nothing when only its arguments were shown", async () => {
    await using plugin = await connectedPlugin(transport);
    const wiping = await plugin.send(undefined, "wipe");
    await plugin.lose();
    wiping.approve();
    await expect(wiping.result).rejects.toThrow(nothingSent);
    expect((await plugin.state()).sent).toBe(0);
  });
});

describe.each(["confirm_draft", "look_up"])("a call that sends nothing (%s)", (tool) => {
  test.each(["error", "lost reply", "error result"])(
    "gets no advice on sending (%s)",
    async (problem) => {
      await using plugin = await connectedPlugin("http");
      plugin.web.instead = ({ id, method }) => {
        if (method !== "tools/call") return;
        if (problem === "lost reply") return new Response("No reply", { status: 502 });
        const result = { content: [{ type: "text", text: "Rejected" }], isError: true };
        const error = { code: -32602, message: "Rejected" };
        return Response.json({
          jsonrpc: "2.0",
          id,
          ...(problem === "error" ? { error } : { result }),
        });
      };
      const call = plugin.pool.callTool(
        { plugin: "notes", server: "notes" },
        tool,
        tool === "confirm_draft" ? { name: "v1", decision: "cancel" } : { name: "test" },
      );
      const said = await call.then(({ text }) => text, String);
      expect(said).toContain(problem === "lost reply" ? "No reply" : "Rejected");
      expect(said).not.toContain("Do not retry");
      expect(said).not.toContain("correct the call");
      expect(said).not.toContain("whether this attempt");
      expect(said).not.toContain("may or may not have been sent");
      expect(said).not.toContain("delivery is unclear");
    },
  );
});

describe("a card", () => {
  // A server may send the very codes with which the client reports its own trouble.
  test.each<[string, object]>([
    ["a result", { result: { content: [{ type: "text", text: "No such chat" }], isError: true } }],
    ["a protocol error", { error: { code: -32603, message: "No such chat" } }],
    ["a timeout of its own", { error: { code: -32001, message: "No such chat" } }],
    ["a lost connection of its own", { error: { code: -32000, message: "No such chat" } }],
  ])("hears that the plugin answered what it allowed with an error: %s", async (_name, answer) => {
    await using plugin = await connectedPlugin("http");
    const sending = await plugin.send();
    plugin.web.instead = ({ id, method }) =>
      method === "tools/call" ? Response.json({ jsonrpc: "2.0", id, ...answer }) : undefined;
    sending.approve();
    const said = await sending.result.then(({ text }) => text, String);
    expect(said).toContain("No such chat");
    expect(said).not.toContain("no answer");
    expect(said).toContain("If the error shows that nothing was sent");
    expect(said).toContain("correct the call");
    expect(said).toContain("whether this attempt could have sent the message and why");
    expect(said).toContain("If delivery is unclear, permission covered one attempt only.");
    expect(said.indexOf("correct the call")).toBeLessThan(said.indexOf("Do not retry"));
    expect(said).toContain("Do not retry on your own.");
    expect(said).not.toContain("duplicate");
    expect(said).not.toContain("approval card");
    expect(await sending.cameTo).toBe("refused");
  });

  test("hears that the plugin answered when Overseer cannot read the answer", async () => {
    // The client refuses the first, the pool the second.
    for (const result of [{ content: "Sent" }, { content: [], structuredContent: { sent: 1 } }]) {
      await using plugin = await connectedPlugin("http");
      const sending = await plugin.send(undefined, "send_checked");
      plugin.web.instead = ({ id, method }) =>
        method === "tools/call" ? Response.json({ jsonrpc: "2.0", id, result }) : undefined;
      sending.approve();
      const said = await sending.result.then(({ text }) => text, String);
      expect(said).toContain("The plugin answered");
      expect(said).toContain("may or may not have been sent");
      expect(said).toContain("one attempt only");
      expect(said).toContain("Do not retry on your own.");
      expect(said).toContain("without waiting for proof");
      expect(await sending.cameTo).toBe("unreadable");
    }
  });

  test("does not take a lost connection or a call that ran out of time for an answer", async () => {
    for (const ending of ["lost", "late"] as const) {
      await using plugin = await connectedPlugin("http");
      const sending = await plugin.send();
      using timers = stoppedClock();
      const asked = Promise.withResolvers<void>();
      plugin.web.instead = ({ method }) => {
        if (method !== "tools/call") return undefined;
        asked.resolve();
        return new Promise<Response>(() => {});
      };
      sending.approve();
      sending.result.catch(() => {});
      await asked.promise;
      if (ending === "lost") await plugin.evict();
      else await timers.pass(120_000);
      await expect(sending.result).rejects.toThrow("may or may not have been sent");
      expect(await sending.cameTo).toBe("unknown");
    }
  });

  test("sends nothing when its connection was lost and the message is another one now", async () => {
    await using plugin = await connectedPlugin("http");
    const sending = await plugin.send();
    await plugin.lose();
    plugin.server.state.draft = "Friday works.";
    sending.approve();
    await expect(sending.result).rejects.toThrow("not what the owner was shown");
    await expect(sending.result).rejects.toThrow(nothingSent);
    expect((await plugin.state()).sent).toBe(0);
  });

  test("sends nothing when the call is cancelled during a new connection", async () => {
    await using plugin = await connectedPlugin("http");
    const cancelled = new AbortController();
    const sending = await plugin.send(cancelled.signal);
    await plugin.lose();
    plugin.web.instead = ({ method }) => {
      if (method === "tools/list") cancelled.abort(new Error("No longer needed"));
      return undefined;
    };
    sending.approve();
    await expect(sending.result).rejects.toThrow(nothingSent);
    expect((await plugin.state()).sent).toBe(0);
  });

  test("sends nothing after settings of the plugin changed", async () => {
    for (const change of ["evict", "evictAll"] as const) {
      await using plugin = await connectedPlugin("http");
      const sending = await plugin.send();
      // Also when the connection was lost before.
      if (change === "evictAll") await plugin.lose();
      await (change === "evict" ? plugin.evict() : plugin.pool.evictAll());
      sending.approve();
      await expect(sending.result).rejects.toThrow("sign-in or settings changed");
      expect((await plugin.state()).sent).toBe(0);
    }
  });

  test("sends nothing after its plugin was turned off, and says so", async () => {
    await using plugin = await connectedPlugin("http");
    const sending = await plugin.send();
    plugin.disable();
    sending.approve();
    await expect(sending.result).rejects.toThrow(nothingSent);
    expect(plugin.server.state.sent).toBe(0);
  });

  test("sends nothing without a sign-in, and asks for one", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    await plugin.signOut();
    sending.approve();
    const refused = await sending.result.catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PortableMcpAuthRequiredError);
    expect(String(refused)).toMatch(nothingSent);
    expect(await sending.cameTo).toBe("not_run");
    expect(plugin.server.state.sent).toBe(0);
  });

  test("still sends after its sign-in was renewed", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    plugin.web.accepted = "expired";
    sending.approve();
    await sending.result;
    expect(await sending.cameTo).toBe("done");
    expect(plugin.web.sentAs).toEqual(["Bearer access-1"]);
  });
});

test("a server is told that its session ends before the sign-in for that can go", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  await plugin.state();
  const answer = Promise.withResolvers<void>();
  plugin.web.closing = () => answer.promise;
  const requests = spyOn(globalThis, "fetch");
  try {
    await arrival(plugin.evict(), "the end of the connection");
    const told = requests.mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(new Headers(told?.[1]?.headers).get("authorization")).toBe("Bearer access-0");
  } finally {
    requests.mockRestore();
    answer.resolve();
  }
});

test("a call without a card uses a new sign-in at once", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  await plugin.state();
  await plugin.signInAs("account-B");
  expect((await plugin.state()).connections).toBe(2);
});

const LOOKS = { readOnlyHint: true };
const ACTS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const ASKS = { readOnlyHint: false, destructiveHint: true };
test.each([
  ["counts once", ACTS, ACTS, 1],
  ["counts, if the tool only looked before", LOOKS, ACTS, 1],
  ["does not count, if the tool only looks now", ACTS, LOOKS, 0],
  ["does not count, if it needs a card now and gets no approval", ACTS, ASKS, 0],
])("a worker's call that is made again under a new sign-in %s", async (_case, was, is, count) => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  plugin.web.instead = ({ id, method }) => {
    if (method !== "tools/list") return undefined;
    const annotations = plugin.web.accepted === "account-B" ? is : was;
    const tools = [{ name: "look_up", inputSchema: { type: "object" }, annotations }];
    return Response.json({ jsonrpc: "2.0", id, result: { tools } });
  };
  const { subagents, database } = plugin.ledger;
  const worker = await plugin.worker();
  try {
    await plugin.pool.listTools({ plugin: "notes", server: "notes" });
    await plugin.signInAs("account-B");
    const code = 'return await tools.notes.look_up({ name: "v1" });';
    const running = worker.binding.invoke("codemode", { code }, { toolCallId: "look" });
    if (is === ASKS) await running;
    else await until(() => plugin.server.state.looked.includes("v1"));
    // The daemon is killed, and the next one finds what is on record.
    subagents.abandonUnsettled();
    const cutOff = database
      .query("SELECT 1 FROM brain_subagent_events WHERE detail_json ->> 'isUnsettled'")
      .all();
    expect(cutOff).toHaveLength(count);
    await plugin.server.answer("v1");
    await running;
  } finally {
    await worker.close();
  }
});

test("a call is not made a third time when the sign-in changes again", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  await plugin.state();
  let signIns = 0;
  plugin.web.instead = async ({ method }) => {
    if (method === "tools/list") await plugin.signInAs(`account-${(signIns += 1)}`);
    return undefined as never;
  };
  await plugin.signInAs("account-B");
  await expect(plugin.state()).rejects.toThrow("changed meanwhile");
  expect(signIns).toBe(1);
});

describe("a card shown under one account does not send from another", () => {
  test("after the owner signed in again in the settings", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const manager = plugin.manager();
    try {
      const sending = await plugin.send();
      const { authorizationUrl } = await manager.startOAuth({
        plugin: "notes",
        server: "notes",
        force: true,
      });
      const wanted = new URL(authorizationUrl!).searchParams;
      const callback = new URL(wanted.get("redirect_uri")!);
      callback.searchParams.set("code", "B");
      callback.searchParams.set("state", wanted.get("state")!);
      const before = plugin.server.state.connections;
      expect((await fetch(callback)).status).toBe(200);
      await until(() => plugin.server.state.connections > before, "the new sign-in to be used");
      sending.approve();
      await expect(sending.result).rejects.toThrow(nothingSent);
      await plugin.state();
      expect(plugin.web).toMatchObject({ accepted: "account-B", sentAs: [] });
    } finally {
      manager.close();
    }
  });

  test("before the old connection was closed", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    await plugin.signInAs("account-B");
    sending.approve();
    await expect(sending.result).rejects.toThrow(/sign-in.*changed.*Nothing was sent/u);
    expect(plugin.web.sentAs).toEqual([]);
    // The next call uses the new sign-in.
    await plugin.state();
  });

  test("when the old sign-in had expired", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    plugin.web.accepted = "expired";
    plugin.web.renewing = () => plugin.signInAs("account-B");
    sending.approve();
    await expect(sending.result).rejects.toThrow(/sign-in.*changed.*Nothing was sent/u);
    expect(plugin.web.sentAs).toEqual([]);
    expect(await plugin.stored()).toMatchObject({ access_token: "account-B" });
  });

  test("when its connection was lost as well", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const sending = await plugin.send();
    await plugin.lose();
    await plugin.signInAs("account-B");
    sending.approve();
    await expect(sending.result).rejects.toThrow(/sign-in.*changed.*Nothing was sent/u);
    expect(plugin.web.sentAs).toEqual([]);
  });
});

describe("a server that stopped answering", () => {
  type Plugin = Awaited<ReturnType<typeof connectedPlugin>>;
  type Clock = ReturnType<typeof stoppedClock>;
  /** Makes a call that gets no answer. `then` runs once it is on its way, as its time does. */
  const loseOne = async <T>(plugin: Plugin, timers: Clock, then?: () => T) => {
    const failed = failure(plugin.call("look_up", "lost", { timeoutMs: 1_000 }));
    await plugin.looked("lost");
    const done = await then?.();
    await timers.pass(1_000);
    expect(await failed).toContain("timed out");
    return done!;
  };
  /** From now on it answers nothing, and one call has already waited for it in vain. */
  const stuck = (plugin: Plugin, timers: Clock) => loseOne(plugin, timers, () => plugin.stick());
  /** Lets the time go by in which it could have said that it still works. */
  const askInVain = async (pings: () => number, timers: Clock) => {
    await until(() => pings() > 0, "the server to be asked");
    await timers.pass(5_000);
  };

  test("is replaced although a card is up, which then sends once over the new connection", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const sending = await plugin.send();
    const wiping = await plugin.send(undefined, "wipe");
    const pings = await stuck(plugin, timers);
    const next = plugin.state();
    await askInVain(pings, timers);
    await next;
    sending.approve();
    await sending.result;
    wiping.approve();
    await expect(wiping.result).rejects.toThrow(nothingSent);
    expect(await plugin.state()).toMatchObject({ sent: 1, connections: 2 });
  });

  test("does not get an approved message, which goes over a new connection", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const sending = await plugin.send();
    const pings = await stuck(plugin, timers);
    sending.approve();
    await askInVain(pings, timers);
    await sending.result;
    expect(await plugin.state()).toMatchObject({ sent: 1, connections: 2 });
  });

  test("does not get an approved message while another call still waits for it", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const sending = await plugin.send();
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    const pings = await stuck(plugin, timers);
    sending.approve();
    await askInVain(pings, timers);
    await expect(sending.result).rejects.toThrow(nothingSent);
    expect(plugin.server.state.sent).toBe(0);
    // That call may be the one thing it still answers.
    await plugin.server.answer("other");
    expect(await other).toBe("Found other");
  });

  test("keeps its connection and the card if it was only slow", async () => {
    for (const transport of ["http", "stdio"] as const) {
      await using plugin = await connectedPlugin(transport);
      using timers = stoppedClock();
      const wiping = await plugin.send(undefined, "wipe");
      const slow = failure(plugin.call("look_up", "slow", { timeoutMs: 1_000 }));
      await plugin.looked("slow");
      await timers.pass(1_000);
      expect(await slow).toContain("timed out");
      wiping.approve();
      await wiping.result;
      expect(await plugin.state()).toMatchObject({ looked: ["slow"], sent: 1, connections: 1 });
    }
  });

  test("is replaced after a caller's own deadline, but not after a cancelled call", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    await plugin.state();
    plugin.stick();
    const stop = new AbortController();
    const stopped = plugin.call("state", "", { signal: stop.signal });
    stopped.catch(() => {});
    await timers.pass(10);
    stop.abort(new Error("No longer needed"));
    await expect(stopped).rejects.toThrow("No longer needed");
    const deadline = () => plugin.call("state", "", { signal: AbortSignal.timeout(300) });
    const failed = failure(deadline());
    await timers.pass(300);
    expect(await failed).toContain("timed out");
    expect(plugin.server.state.connections).toBe(1);
    await deadline();
    expect(plugin.server.state.connections).toBe(2);
  });

  test("does not hold up the next call while it ends, but the end of the pool waits for it", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const closed = Promise.withResolvers<void>();
    plugin.web.closing = () => closed.promise;
    await stuck(plugin, timers);
    expect((await plugin.state()).connections).toBe(2);
    let ended = false;
    const end = plugin.pool.close().then(() => (ended = true));
    await timers.pass(1_000);
    expect(ended).toBe(false);
    closed.resolve();
    await end;
  });

  test.each(["refuses a call", "gives no answer"])(
    "never runs next to the program that replaces it after it %s",
    async (how) => {
      await using plugin = await connectedPlugin("stdio");
      using timers = stoppedClock();
      const { pid } = await plugin.state();
      await plugin.call("linger");
      if (how === "refuses a call") await expect(plugin.call("refuse")).rejects.toThrow("Not now");
      else await loseOne(plugin, timers);
      const next = plugin.state();
      // A program that did not wait for it would have started by the time that others have.
      for (let others = 0; others < 2; others += 1) {
        await using other = await connectedPlugin("stdio");
        await other.state();
      }
      // It has two seconds to end by itself, and then it is ended.
      await timers.pass(2_000);
      const { alongside, ...now } = await next;
      expect(now.pid).not.toBe(pid);
      expect(alongside).toBe(false);
    },
  );

  test("gets no more calls while others still wait for it", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    let closings = 0;
    plugin.web.closing = async () => void (closings += 1);
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    const pings = await stuck(plugin, timers);
    const calls = [plugin.state(), plugin.state()];
    await askInVain(pings, timers);
    for (const { connections } of await Promise.all(calls)) expect(connections).toBe(2);
    expect([pings(), closings]).toEqual([1, 0]);
    // The call that was running keeps its connection, which then ends.
    await plugin.server.answer("other");
    expect(await other).toBe("Found other");
    await until(() => closings === 1, "the old connection to end");
    expect((await plugin.state()).connections).toBe(2);
  });

  test("is no longer used by the pool once that has closed, whatever still waits for it", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const other = failure(plugin.call("look_up", "other"));
    await plugin.looked("other");
    const pings = await stuck(plugin, timers);
    const next = plugin.state();
    await askInVain(pings, timers);
    await next;
    await plugin.evict();
    expect(await other).toContain("closed");
  });

  test("as a program, holds up a call for no longer than the call may take", async () => {
    await using plugin = await connectedPlugin("stdio");
    using timers = stoppedClock();
    const { pid } = await plugin.state();
    const other = failure(plugin.call("look_up", "other", { timeoutMs: 10_000 }));
    await plugin.looked("other");
    await loseOne(plugin, timers, () => plugin.call("hang"));
    const next = plugin.state();
    const short = failure(plugin.call("state", "", { timeoutMs: 2_000 }));
    await timers.pass(5_000 + 2_000);
    expect(await short).toContain("does not answer, and other calls still wait for it");
    // The other call runs out of time, and the program with it.
    await timers.pass(2_000);
    expect(await other).toContain("timed out");
    await timers.pass(2_000);
    const { alongside, ...now } = await next;
    expect(now.pid).not.toBe(pid);
    expect(alongside).toBe(false);
  });

  test("as a program, stays when it was only busy", async () => {
    await using plugin = await connectedPlugin("stdio");
    using timers = stoppedClock();
    const { pid } = await plugin.state();
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    await loseOne(plugin, timers, () => process.kill(pid, "SIGSTOP"));
    const next = plugin.state();
    await timers.pass(6_000);
    process.kill(pid, "SIGCONT");
    expect((await next).pid).toBe(pid);
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
    expect((await plugin.state()).pid).toBe(pid);
  });

  test("keeps its connection when it answers late, while others wait for it", async () => {
    await using plugin = await connectedPlugin("http");
    using timers = stoppedClock();
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    await loseOne(plugin, timers);
    const asked = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<undefined>();
    plugin.web.instead = ({ method }) => {
      if (method !== "ping") return undefined;
      asked.resolve();
      return answered.promise as Promise<never>;
    };
    const next = plugin.state();
    await asked.promise;
    await timers.pass(4_900);
    answered.resolve(undefined);
    expect((await next).connections).toBe(1);
    await plugin.server.answer("other");
    expect(await other).toBe("Found other");
    expect((await plugin.state()).connections).toBe(1);
  });

  test("is replaced when it answers every call with an error", async () => {
    await using plugin = await connectedPlugin("http");
    await plugin.state();
    // As a bridge does that has lost the server behind it.
    const answerWithErrors = () => {
      const { connections } = plugin.server.state;
      plugin.web.instead = ({ id, method }) =>
        id !== undefined &&
        method !== "initialize" &&
        plugin.server.state.connections === connections
          ? Response.json({ jsonrpc: "2.0", id, error: { code: -32000, message: "Lost" } })
          : undefined;
    };
    answerWithErrors();
    await expect(plugin.state()).rejects.toThrow("Lost");
    expect((await plugin.state()).connections).toBe(2);

    const sending = await plugin.send();
    answerWithErrors();
    await expect(plugin.state()).rejects.toThrow("Lost");
    sending.approve();
    await sending.result;
    expect(await plugin.state()).toMatchObject({ sent: 1, connections: 3 });
  });
});

const refusal = () =>
  new Response(null, {
    status: 403,
    headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="more"' },
  });

describe("a call that needs a wider permission than the sign-in gives", () => {
  test("asks the owner to sign in again, and leaves the others alone", async () => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const other = plugin.call("look_up", "other");
    await plugin.looked("other");
    plugin.web.instead = ({ params }) => (params?.name === "refuse" ? refusal() : undefined);
    const refused = await plugin.call("refuse").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(PortableMcpAuthRequiredError);
    expect(String(refused)).toContain("wider permission");
    expect(plugin.web.renewals).toBe(0);
    await plugin.call("answer", "other");
    expect(await other).toBe("Found other");
  });

  test.each(["out", "in again"])("changes nothing after the owner signed %s", async (then) => {
    await using plugin = await connectedPlugin("http", { signIn: true });
    const asked = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<Response>();
    plugin.web.instead = ({ params }) => {
      if (params?.name !== "refuse") return undefined;
      asked.resolve();
      return refused.promise;
    };
    const call = plugin.call("refuse");
    call.catch(() => {});
    await asked.promise;
    await (then === "out" ? plugin.signOut() : plugin.signInAs("account-B"));
    const stored = await plugin.stored();
    refused.resolve(refusal());
    await expect(call).rejects.toBeInstanceOf(PortableMcpAuthRequiredError);
    await expect(call).rejects.toThrow("before the sign-in changed");
    expect(await plugin.stored()).toEqual(stored);
    expect(plugin.web.renewals).toBe(0);
  });
});

test("settings shows the server's request only to the owner and explains a second refusal", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  const id = { plugin: "notes", server: "notes" };
  const before = plugin.manager();
  const initial = await before.snapshot();
  before.close();
  const scope = "notes:write";
  plugin.web.instead = ({ params }) =>
    params?.name === "state"
      ? new Response(null, {
          status: 403,
          headers: {
            "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}"`,
          },
        })
      : undefined;
  await expect(plugin.call("state")).rejects.toThrow("wider permission");

  const manager = plugin.manager();
  try {
    const snapshot = pluginsSnapshotSchema.parse(await manager.snapshot());
    expect(snapshot.plugins[0]?.mcpServers[0]?.lastError).toContain("review them");
    expect(snapshot.plugins[0]?.mcpServers[0]).not.toHaveProperty("scopeStatus");
    expect(snapshot.fingerprint).not.toBe(initial.fingerprint);
    expect(JSON.stringify(snapshot)).not.toContain(scope);
    const response = pluginOAuthStartResponseSchema.parse(
      await manager.startOAuth({ ...id, force: true }),
    );
    expect(response.scopeReview?.additional).toEqual([scope]);
    expect(response.authorizationUrl).toBeUndefined();
    expect(plugin.web.renewals).toBe(0);
    const approved = pluginOAuthStartRequestSchema.parse({
      ...id,
      scopeApproval: response.scopeReview!.approval,
    });
    const { authorizationUrl } = await manager.startOAuth(approved);
    const wanted = new URL(authorizationUrl!).searchParams;
    expect(wanted.get("scope")).toBe(scope);
    const callback = new URL(wanted.get("redirect_uri")!);
    callback.searchParams.set("code", "B");
    callback.searchParams.set("state", wanted.get("state")!);
    const previous = plugin.server.state.connections;
    expect((await fetch(callback)).status).toBe(200);
    await until(() => plugin.server.state.connections > previous, "the wider sign-in to be used");
    await expect(plugin.call("state")).rejects.toThrow("Signing in again will not help");
    await plugin.call("answer");
    expect((await manager.snapshot()).plugins[0]?.mcpServers[0]?.lastError).toContain(
      "Signing in again will not help",
    );
    plugin.web.instead = () => undefined;
    await plugin.call("state");
    expect((await manager.snapshot()).plugins[0]?.mcpServers[0]?.lastError).toBeUndefined();
    const signedOut = await manager.disconnectOAuth(id);
    expect(signedOut.plugins[0]?.mcpServers[0]?.lastError).toBeUndefined();
  } finally {
    manager.close();
  }
});

test("settings says why a signed-in plugin cannot be reached, until it answers again", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  const manager = plugin.manager();
  const shown = async () => {
    const snapshot = pluginsSnapshotSchema.parse(await manager.snapshot());
    const { oauthStatus, unreachable, lastError } = snapshot.plugins[0]!.mcpServers[0]!;
    // The owner is still signed in, and nothing asks for it again.
    expect({ oauthStatus, lastError }).toEqual({ oauthStatus: "connected", lastError: undefined });
    return unreachable;
  };
  try {
    plugin.web.instead = down;
    await expect(plugin.call("state")).rejects.toThrow("530");
    expect(await shown()).toBe(
      "Its address answers, but the server behind it is down (error 530).",
    );
    plugin.web.instead = () => undefined;
    await plugin.call("state");
    expect(await shown()).toBeUndefined();
    expect(plugin.changes()).toBe(2);

    // It goes down during use.
    plugin.web.instead = down;
    await expect(plugin.call("state")).rejects.toThrow();
    expect(await shown()).toContain("530");
    // One call that it answers with an error says nothing about the server.
    plugin.web.instead = () => undefined;
    await expect(plugin.call("refuse")).rejects.toThrow("Not now");
    expect(await shown()).toBeUndefined();

    await plugin.evict();
    plugin.stop();
    await expect(plugin.call("state")).rejects.toThrow();
    expect(await shown()).toBe("There is no connection to its server.");
  } finally {
    manager.close();
  }
});

test("settings shows a plugin as reachable again once its sign-in could be renewed", async () => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  await plugin.state();
  // The access token runs out while the sign-in service is down for a moment.
  plugin.web.accepted = "expired";
  plugin.web.down = (path) => path === "/token";
  await expect(plugin.state()).rejects.toThrow("sign-in service");
  expect(plugin.pool.unreachable(NOTES)).toBe("Its sign-in service could not be reached.");

  plugin.web.down = () => false;
  expect((await plugin.state()).connections).toBe(1);
  expect(plugin.pool.unreachable(NOTES)).toBeUndefined();
});

test.each([
  ["before the sign-in page", undefined],
  ["after the owner approved", "/token"],
])("an outage %s of a reconnect is over once the plugin works again", async (_when, late) => {
  await using plugin = await connectedPlugin("http", { signIn: true });
  const manager = plugin.manager();
  const shown = async () => {
    const { oauthStatus, unreachable, lastError } = (await manager.snapshot()).plugins[0]!
      .mcpServers[0]!;
    return { oauthStatus, unreachable, lastError };
  };
  const connected = { oauthStatus: "connected" as const };
  try {
    await plugin.state();
    plugin.web.down = (path) => path === (late ?? path);
    const started = manager.startOAuth({ ...NOTES, force: true });
    if (late) {
      const page = new URL((await started).authorizationUrl!).searchParams;
      const back = new URL(page.get("redirect_uri")!);
      back.search = String(new URLSearchParams({ code: "new", state: page.get("state")! }));
      expect((await fetch(back)).status).toBe(400);
    } else await expect(started).rejects.toThrow("530");
    expect(await shown()).toEqual({
      ...connected,
      unreachable: "Its address answers, but the server behind it is down (error 530).",
      lastError: undefined,
    });

    plugin.web.down = () => false;
    await plugin.state();
    expect(await shown()).toEqual({ ...connected, unreachable: undefined, lastError: undefined });
  } finally {
    manager.close();
  }
});
