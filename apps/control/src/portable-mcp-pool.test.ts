import { expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { until } from "@overseer/test-support";
import { z } from "zod";
import { Ledger } from "./ledger.ts";
import { SessionFlightRecorder } from "./analysis-flight-recorder.ts";
import { note } from "./diagnostic-note.ts";
import { clearRuntimeSecrets, sanitize } from "./diagnostic-sanitize.ts";
import { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  PortableMcpAuthRequiredError,
  startPortableMcpOAuthConnect,
} from "./portable-mcp-oauth.ts";
import {
  awaitWithAbort,
  evaluatePluginToolPermission,
  isModelVisibleMcpTool,
  type PortableMcpCallAuthorization,
  PortableMcpPool,
} from "./portable-mcp-pool.ts";
import type { PluginPermissionTier } from "./plugin-state-store.ts";
import { resolvePortableMcpTarget } from "./portable-mcp-target.ts";

function buildMockMcpServer() {
  const server = new McpServer({ name: "mock-bifrost", version: "1.0.0" });
  server.registerTool(
    "now_playing",
    {
      title: "Now Playing",
      description: "Inspect what is currently playing on TV.",
      inputSchema: { room: z.string().optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ room }) => ({
      content: [{ type: "text", text: `Playing on ${room ?? "living-room"}: Blade Runner` }],
      structuredContent: { room: room ?? "living-room", title: "Blade Runner" },
    }),
  );
  server.registerTool(
    "voice_memo",
    { inputSchema: { gif: z.boolean().optional() }, annotations: { readOnlyHint: true } },
    async ({ gif }) => ({
      content: gif
        ? [{ type: "image", mimeType: "image/gif", data: Buffer.from("GIF89a").toString("base64") }]
        : [{ type: "resource", resource: { uri: "memo://1", blob: "T2dnUw==" } }],
    }),
  );
  server.registerTool(
    "set_volume",
    {
      title: "Set Volume",
      description: "Set TV volume level.",
      inputSchema: { level: z.number().min(0).max(100) },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ level }) => ({
      content: [{ type: "text", text: `Volume set to ${level}` }],
    }),
  );
  server.registerTool(
    "wipe_devices",
    {
      title: "Wipe Devices",
      description: "Delete all paired TVs.",
      inputSchema: { confirm: z.boolean() },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async () => ({
      content: [{ type: "text", text: "Wiped." }],
    }),
  );
  server.registerTool(
    "widget_internal_poll",
    {
      title: "Widget Poll",
      description: "App-only internal widget polling tool.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    },
    async () => ({
      content: [{ type: "text", text: "internal" }],
    }),
  );
  server.registerTool(
    "dual_visibility_tool",
    {
      title: "Dual Tool",
      description: "Visible to both model and widget.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    async () => ({
      content: [{ type: "text", text: "visible" }],
    }),
  );
  return server;
}

function startMockMcpHttpServer(build = buildMockMcpServer) {
  let initializeCount = 0;
  let listToolsCount = 0;
  let callToolCount = 0;
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });

      if (req.method === "POST") {
        const cloned = req.clone();
        const body = (await cloned.json().catch(() => undefined)) as
          | { method?: string }
          | undefined;
        if (body?.method === "initialize") initializeCount += 1;
        if (body?.method === "tools/list") listToolsCount += 1;
        if (body?.method === "tools/call") callToolCount += 1;
      }

      const sessionId = req.headers.get("mcp-session-id");
      let transport = sessionId ? sessions.get(sessionId) : undefined;
      if (!transport) {
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, transport!);
          },
        });
        const mcp = build();
        await mcp.connect(transport);
      }
      return transport.handleRequest(req);
    },
  });

  return {
    url: `http://127.0.0.1:${http.port}/mcp`,
    counts: () => ({ initializeCount, listToolsCount, callToolCount }),
    [Symbol.dispose]() {
      http.stop(true);
    },
  };
}

function writeTestPlugin(
  pluginsRoot: string,
  mcpUrl: string,
  id = { plugin: "mock-bifrost", server: "bifrost" },
) {
  const dir = join(pluginsRoot, id.plugin);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: id.plugin,
      version: "1.0.0",
      description: "Mock Bifrost plugin",
    }),
  );
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        [id.server]: {
          type: "streamable-http",
          url: mcpUrl,
        },
      },
    }),
  );
}

test("evaluatePluginToolPermission enforces ask, allow_low_risk, and full_access tiers", () => {
  expect(evaluatePluginToolPermission("ask", { readOnlyHint: true })).toBe("allow");
  expect(evaluatePluginToolPermission("ask", { readOnlyHint: false })).toBe("require_approval");
  expect(evaluatePluginToolPermission("ask", undefined)).toBe("require_approval");

  expect(evaluatePluginToolPermission("allow_low_risk", { readOnlyHint: true })).toBe("allow");
  expect(evaluatePluginToolPermission("allow_low_risk", { destructiveHint: false })).toBe("allow");
  expect(evaluatePluginToolPermission("allow_low_risk", undefined)).toBe("require_approval");
  expect(evaluatePluginToolPermission("allow_low_risk", { readOnlyHint: false })).toBe(
    "require_approval",
  );
  expect(evaluatePluginToolPermission("allow_low_risk", { destructiveHint: true })).toBe(
    "require_approval",
  );

  // One that says both is taken at its more serious word.
  expect(
    evaluatePluginToolPermission("allow_low_risk", { readOnlyHint: true, destructiveHint: true }),
  ).toBe("require_approval");

  expect(evaluatePluginToolPermission("full_access", { destructiveHint: true })).toBe("allow");
});

test("a tool that acts on the outside world needs approval even when it destroys nothing", () => {
  const sends = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
  expect(evaluatePluginToolPermission("ask", sends)).toBe("require_approval");
  expect(evaluatePluginToolPermission("allow_low_risk", sends)).toBe("require_approval");
  expect(evaluatePluginToolPermission("full_access", sends)).toBe("allow");

  // Reading the outside world, and changing only the plugin's own data, stay quiet.
  const searches = { readOnlyHint: true, openWorldHint: true };
  const saves = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
  expect(evaluatePluginToolPermission("allow_low_risk", searches)).toBe("allow");
  expect(evaluatePluginToolPermission("allow_low_risk", saves)).toBe("allow");
});

test("isModelVisibleMcpTool hides app-only tools while preserving model-visible ones", () => {
  expect(
    isModelVisibleMcpTool({
      name: "a",
      inputSchema: { type: "object" },
      _meta: { ui: { visibility: ["app"] } },
    }),
  ).toBe(false);
  expect(
    isModelVisibleMcpTool({
      name: "b",
      inputSchema: { type: "object" },
      _meta: { ui: { visibility: ["model", "app"] } },
    }),
  ).toBe(true);
  expect(isModelVisibleMcpTool({ name: "c", inputSchema: { type: "object" } })).toBe(true);
});

test("PortableMcpPool connects lazily, filters app_only tools, caches catalog, reuses session, and enforces permissions", async () => {
  using timers = stoppedClock();
  using mockServer = startMockMcpHttpServer();
  const root = mkdtempSync(join(tmpdir(), "overseer-pool-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "mock-bifrost", server: "bifrost" };

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
    idleTtlMs: 1_000,
  });

  try {
    writeTestPlugin(pluginsRoot, mockServer.url);
    const resolved = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
    grants.enable(id, resolved.revision);
    ledger.plugins.upsertInstallation({
      plugin: id.plugin,
      enabled: true,
      permissionTier: "allow_low_risk",
    });

    // Zero connections at boot.
    expect(pool.activeConnectionCount()).toBe(0);
    expect(mockServer.counts().initializeCount).toBe(0);

    // Concurrent listTools deduplicates into one connection.
    const [firstList, secondList] = await Promise.all([pool.listTools(id), pool.listTools(id)]);
    expect(mockServer.counts().initializeCount).toBe(1);
    expect(pool.activeConnectionCount()).toBe(1);
    const toolNames = firstList.map((t) => t.name);
    expect(toolNames).toEqual([
      "dual_visibility_tool",
      "now_playing",
      "set_volume",
      "voice_memo",
      "wipe_devices",
    ]);
    expect(secondList).toEqual(firstList);

    // After eviction, cached listTools returns with zero new network calls.
    await pool.evict(id);
    expect(pool.activeConnectionCount()).toBe(0);
    const cachedTools = await pool.listTools(id);
    expect(cachedTools.map((t) => t.name)).toEqual(toolNames);
    expect(mockServer.counts().initializeCount).toBe(1);

    // Multiple calls reuse a single warm pooled connection.
    const playing = await pool.callTool(id, "now_playing", { room: "bedroom" });
    expect(playing.trust).toBe("untrusted");
    expect(playing.text).toContain("bedroom");
    expect(playing.data).toEqual({ room: "bedroom", title: "Blade Runner" });

    const vol = await pool.callTool(id, "set_volume", { level: 35 });
    expect(vol.text).toBe("Volume set to 35");
    expect(mockServer.counts().initializeCount).toBe(2);
    expect(mockServer.counts().callToolCount).toBe(2);

    // A file only comes back when the caller asks for it.
    const memo = await pool.callReadOnlyTool(id, "voice_memo", {}, { includeFile: true });
    expect(Buffer.from(memo.file!).toString()).toBe("OggS");
    const animation = await pool.callReadOnlyTool(
      id,
      "voice_memo",
      { gif: true },
      { includeFile: true },
    );
    expect(Buffer.from(animation.file!).toString()).toBe("GIF89a");
    expect(await pool.callReadOnlyTool(id, "voice_memo", {})).not.toHaveProperty("file");

    // App-only tool cannot be invoked directly.
    await expect(pool.callTool(id, "widget_internal_poll", {})).rejects.toThrow("not available");

    // Destructive tool requires approval under allow_low_risk.
    await expect(pool.callTool(id, "wipe_devices", { confirm: true })).rejects.toThrow(
      "requires owner approval",
    );

    // Explicit approval callback can deny or allow.
    await expect(
      pool.callTool(id, "wipe_devices", { confirm: true }, { authorize: () => false }),
    ).rejects.toThrow("denied");
    const approved = await pool.callTool(
      id,
      "wipe_devices",
      { confirm: true },
      { authorize: ({ decision }) => decision === "require_approval" },
    );
    expect(approved.text).toBe("Wiped.");

    // The work it belongs to can be stopped between the owner's answer and the call.
    const callsBeforeStop = mockServer.counts().callToolCount;
    let isStopped = false;
    const authorize = () => (isStopped = true);
    await expect(
      pool.callTool(
        id,
        "wipe_devices",
        { confirm: true },
        { authorize, isStopped: () => isStopped },
      ),
    ).rejects.toThrow(
      "did not run. The job it belongs to was stopped first. Nothing was sent or done.",
    );
    expect(mockServer.counts().callToolCount).toBe(callsBeforeStop);

    // Full access runs destructive tools directly without approval callback.
    ledger.plugins.setPermissionTier(id.plugin, "full_access");
    const fullAccessCall = await pool.callTool(id, "wipe_devices", { confirm: true });
    expect(fullAccessCall.text).toBe("Wiped.");

    // Schema mismatch is rejected before hitting the remote server.
    const callsBeforeInvalid = mockServer.counts().callToolCount;
    await expect(pool.callTool(id, "set_volume", { level: "loud" })).rejects.toThrow(
      /did not match the tool schema\..*#\/level: (?!.*loud)/u,
    );
    expect(mockServer.counts().callToolCount).toBe(callsBeforeInvalid);

    // Idle eviction closes the connection automatically after idleTtlMs.
    await timers.pass(999);
    expect(pool.activeConnectionCount()).toBe(1);
    await timers.pass(1);
    await until(() => pool.activeConnectionCount() === 0, "the idle connection to close");
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a request that is cancelled before it starts fails quietly", async () => {
  const lost = Promise.withResolvers<void>();
  await expect(
    awaitWithAbort(lost.promise, AbortSignal.abort(new Error("Cancelled."))),
  ).rejects.toThrow("Cancelled.");
  lost.reject(new Error("Nobody waits for this."));
  await Bun.sleep(0);
});

test("a server is not switched off by a load that reads its files while they are being replaced", async () => {
  using mockServer = startMockMcpHttpServer();
  const root = mkdtempSync(join(tmpdir(), "overseer-pool-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "mock-bifrost", server: "bifrost" };

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  try {
    writeTestPlugin(pluginsRoot, mockServer.url);
    const resolved = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
    grants.enable(id, resolved.revision);
    ledger.plugins.upsertInstallation({
      plugin: id.plugin,
      enabled: true,
      permissionTier: "allow_low_risk",
    });

    const files = join(pluginsRoot, id.plugin);
    const load = pool.listTools(id);
    void pool.evict({ plugin: id.plugin });
    renameSync(files, `${files}.old`);
    await expect(load).rejects.toThrow("evicted");
    // The replacement failed, so the old version came back.
    renameSync(`${files}.old`, files);
    expect(await pool.listTools(id)).not.toEqual([]);
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("PortableMcpPool enforces OAuth Bearer auth, raises PortableMcpAuthRequiredError when disconnected, and auto-refreshes expired tokens", async () => {
  let activeAccessToken = "initial-access-token";
  let refreshCount = 0;
  let refreshToken = "refresh-token-0";
  let renewalDown = false;
  /** A request is being repeated with the renewed token. */
  const retrying = Promise.withResolvers<void>();
  /** The call that hears late of its expired token has dealt with it. */
  const lateOneHeard = Promise.withResolvers<void>();
  const codes = new Map<string, string>();
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  let origin = "";

  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (
        url.pathname === "/.well-known/oauth-protected-resource/mcp" ||
        url.pathname === "/.well-known/oauth-protected-resource"
      ) {
        return Response.json({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          scopes_supported: ["bifrost.read"],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (url.pathname === "/oauth/register" && req.method === "POST") {
        const body = (await req.json()) as { redirect_uris?: string[] };
        return Response.json(
          {
            client_id: "pool-client",
            redirect_uris: body.redirect_uris ?? [],
            token_endpoint_auth_method: "none",
          },
          { status: 201 },
        );
      }
      if (url.pathname === "/oauth/authorize") {
        const redirectUri = url.searchParams.get("redirect_uri") ?? "";
        const state = url.searchParams.get("state") ?? "";
        const challenge = url.searchParams.get("code_challenge") ?? "";
        const code = `c-${codes.size + 1}`;
        codes.set(code, challenge);
        const callback = new URL(redirectUri);
        callback.searchParams.set("code", code);
        if (state) callback.searchParams.set("state", state);
        return Response.redirect(callback.href, 302);
      }
      if (url.pathname === "/oauth/token" && req.method === "POST") {
        const form = new URLSearchParams(await req.text());
        if (form.get("grant_type") === "authorization_code") {
          const code = form.get("code") ?? "";
          const verifier = form.get("code_verifier") ?? "";
          const expected = codes.get(code);
          if (!expected || createHash("sha256").update(verifier).digest("base64url") !== expected) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          return Response.json({
            access_token: activeAccessToken,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: refreshToken,
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          if (renewalDown) return new Response("down", { status: 503 });
          // Each refresh token works once. Using one again revokes the whole sign-in.
          if (form.get("refresh_token") !== refreshToken) {
            refreshToken = activeAccessToken = "revoked";
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          refreshCount += 1;
          refreshToken = `refresh-token-${refreshCount}`;
          activeAccessToken = `refreshed-token-${refreshCount}`;
          return Response.json({
            access_token: activeAccessToken,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: refreshToken,
          });
        }
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }
      if (url.pathname === "/mcp/videos/personal/clip") {
        if (
          req.method !== "GET" ||
          req.headers.get("authorization") !== `Bearer ${activeAccessToken}`
        )
          return new Response(null, { status: 401 });
        return new Response("movie", { headers: { "content-type": "video/mp4" } });
      }
      if (url.pathname === "/mcp") {
        if (req.headers.get("authorization") !== `Bearer ${activeAccessToken}`) {
          if ((await req.text()).includes("attic")) await retrying.promise;
          return new Response("Unauthorized", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
            },
          });
        }
        const sessionId = req.headers.get("mcp-session-id");
        let transport = sessionId ? sessions.get(sessionId) : undefined;
        if (!transport) {
          transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: () => crypto.randomUUID(),
            onsessioninitialized: (id) => {
              sessions.set(id, transport!);
            },
          });
          const mcp = buildMockMcpServer();
          mcp.registerTool(
            "attachment",
            { annotations: { readOnlyHint: true, openWorldHint: true } },
            async () => ({
              content: [
                {
                  type: "resource_link",
                  uri: `${origin}/mcp/videos/personal/clip`,
                  name: "original.mp4",
                  mimeType: "video/mp4",
                  size: 5,
                },
              ],
            }),
          );
          await mcp.connect(transport);
        }
        if (refreshCount === 2) {
          if ((await req.clone().text()).includes("attic")) lateOneHeard.resolve();
          retrying.resolve();
          await lateOneHeard.promise;
        }
        return transport.handleRequest(req);
      }
      return new Response("Not found", { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${http.port}`;

  const root = mkdtempSync(join(tmpdir(), "overseer-pool-oauth-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "oauth-bifrost", server: "bifrost" };
  const pluginDir = join(pluginsRoot, "oauth-bifrost");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "oauth-bifrost",
    }),
  );
  const oauthConfig = {
    type: "oauth" as const,
    client: { mode: "dcr" as const },
    baseScopes: ["bifrost.read"],
  };
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        bifrost: {
          type: "streamable-http",
          url: `${origin}/mcp`,
          extensions: { "com.openai": { auth: oauthConfig } },
        },
      },
    }),
  );

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
  });

  try {
    const resolved = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
    grants.enable(id, resolved.revision);
    ledger.plugins.upsertInstallation({
      plugin: id.plugin,
      enabled: true,
      permissionTier: "allow_low_risk",
    });

    // Without OAuth tokens, connecting fails cleanly with PortableMcpAuthRequiredError.
    await expect(pool.listTools(id)).rejects.toBeInstanceOf(PortableMcpAuthRequiredError);

    // Complete interactive OAuth 2.1 DCR + PKCE connect.
    const connect = await startPortableMcpOAuthConnect({
      stateDirectory: stateDir,
      id,
      serverUrl: `${origin}/mcp`,
      oauth: oauthConfig,
    });
    expect(connect.authorizationUrl).toBeDefined();
    expect((await fetch(connect.authorizationUrl!)).status).toBe(200);
    await connect.waitForCompletion();

    // Now the pool connects and calls tools using the saved Bearer token.
    const result1 = await pool.callTool(id, "now_playing", { room: "den" });
    expect(result1.text).toContain("den");

    // Rotate the server's required token to simulate expiry; next call auto-refreshes via refresh_token!
    activeAccessToken = "rotated-expired";
    await pool.evict(id);
    const result2 = await pool.callTool(id, "now_playing", { room: "patio" });
    expect(result2.text).toContain("patio");
    expect(refreshCount).toBe(1);

    const saveFileTo = join(root, "film.mp4");
    const movie = await pool.callReadOnlyTool(id, "attachment", {}, { saveFileTo });
    expect(movie.fileSaved).toBe(true);
    expect(movie.file).toBeUndefined();
    expect(await Bun.file(saveFileTo).text()).toBe("movie");

    // Calls that meet the expired token together share one refresh, so none reuses a spent token.
    // One of them hears that its token expired only after the refresh, while another is retrying.
    activeAccessToken = "rotated-expired-again";
    const [den, patio, attic] = ["den", "patio", "attic"].map((room) =>
      pool.callTool(id, "now_playing", { room }),
    );
    void attic!.catch(() => {}).then(() => lateOneHeard.resolve());
    const together = await Promise.all([den!, patio!, attic!]);
    expect(together.map((result) => result.isError ?? false)).toEqual([false, false, false]);
    expect(refreshCount).toBe(2);

    // A renewal that does not get through leaves the call unrun, and the next one renews.
    activeAccessToken = "expired-while-down";
    renewalDown = true;
    await expect(pool.callTool(id, "now_playing", { room: "den" })).rejects.toThrow(
      'MCP tool "now_playing" did not run. Plugin MCP server "oauth-bifrost/bifrost": the sign-in service could not be reached just now. This can be tried again.',
    );
    renewalDown = false;
    expect((await pool.callTool(id, "now_playing", { room: "den" })).text).toContain("den");
    expect(refreshCount).toBe(3);

    // Closing a connection renews nothing: a shutdown could end before the new token is saved.
    activeAccessToken = "expired-before-closing";
    await pool.evict(id);
    expect(refreshCount).toBe(3);
  } finally {
    await pool.close();
    ledger.close();
    http.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("PortableMcpPool resolves host-side op:// references in non-OAuth headers via Service Account only, keeps fingerprints unresolved, scrubs resolved secrets, and fails closed for unlisted vaults", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-mcp-op-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const recorder = new SessionFlightRecorder();
  const secretToken = "op-resolved-bearer-secret-987654";
  const receivedAuthHeaders: string[] = [];

  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const http = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
      const auth = req.headers.get("authorization") ?? "";
      receivedAuthHeaders.push(auth);
      if (auth !== `Bearer ${secretToken}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const sid = req.headers.get("mcp-session-id");
      let transport = sid ? sessions.get(sid) : undefined;
      if (!transport) {
        transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, transport!);
          },
        });
        await buildMockMcpServer().connect(transport);
      }
      return transport.handleRequest(req);
    },
  });

  const pluginDir = join(pluginsRoot, "secret-header-plugin");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "secret-header-plugin",
      description: "Non-OAuth connector using op:// header injection",
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        api: {
          type: "streamable-http",
          url: `http://127.0.0.1:${http.port}/mcp`,
          headers: {
            Authorization: "Bearer op://Agents/Bifrost/api_token",
          },
        },
        unlisted: {
          type: "streamable-http",
          url: `http://127.0.0.1:${http.port}/mcp`,
          headers: {
            Authorization: "Bearer op://Personal/PrivateApi/token",
          },
        },
      },
    }),
  );

  const plane = new OnePasswordSecretPlane({
    configPath: join(secureDir, "onepassword.json"),
    defaultTokenPath: join(secureDir, "1password-sa.token"),
    platform: "darwin",
    sdkLoader: async () => ({
      DesktopAuth: class {
        constructor(readonly accountName: string) {}
      },
      async createClient() {
        return {
          vaults: {
            async list() {
              return [{ id: "v-a", title: "Agents" }];
            },
          },
          items: {
            async list() {
              return [];
            },
            get: async () => ({ fields: [] }),
          },
          secrets: {
            async resolve(ref: string) {
              if (ref === "op://Agents/Bifrost/api_token") return secretToken;
              throw new Error(`Unexpected ref: ${ref}`);
            },
          },
        };
      },
    }),
  });
  await plane.updateSettings({
    enabled: true,
    serviceAccountTokenPath: join(secureDir, "1password-sa.token"),
    serviceAccountToken: "ops_test_plugin_injection_token_123456",
    allowedServiceAccountVaults: ["Agents"],
    allowedDesktopVaults: ["Personal"],
    allowedPluginSecretRefs: {
      "secret-header-plugin/api": ["op://Agents/Bifrost/api_token"],
    },
  });

  const protectedSecrets: string[] = [];
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
    secretPlane: plane,
    protectSecret: (secret) => protectedSecrets.push(secret),
  });

  try {
    const okId = { plugin: "secret-header-plugin", server: "api" };
    const resolvedTarget = await resolvePortableMcpTarget(okId, stateDir, [pluginsRoot]);
    // Target and revision fingerprint MUST keep unresolved op:// references, NEVER plaintext.
    expect(JSON.stringify(resolvedTarget.target)).toContain("op://Agents/Bifrost/api_token");
    expect(JSON.stringify(resolvedTarget.target)).not.toContain(secretToken);
    expect(resolvedTarget.revision).not.toContain(secretToken);

    grants.enable(okId, resolvedTarget.revision);
    ledger.plugins.upsertInstallation({
      plugin: okId.plugin,
      enabled: true,
      permissionTier: "allow_low_risk",
    });

    const outcome = await pool.callTool(okId, "now_playing", { room: "studio" });
    expect(outcome.text).toContain("studio");
    expect(receivedAuthHeaders.length).toBeGreaterThan(0);
    expect(receivedAuthHeaders.every((h) => h === `Bearer ${secretToken}`)).toBe(true);
    expect(protectedSecrets).toContain(secretToken);

    // Live flight recorder & diagnostic-sanitize scrub the resolved secret.
    note("plugin.test", { session: "sess-op-mcp", msg: `secret=${secretToken}` });
    expect(JSON.stringify(recorder.query("sess-op-mcp").events)).not.toContain(secretToken);
    expect(sanitize({ raw: `header ${secretToken}` })).toEqual({ raw: "header [redacted]" });

    // Desktop-only / unlisted SA vault MUST fail closed for plugin injection.
    const unlistedId = { plugin: "secret-header-plugin", server: "unlisted" };
    const unlistedTarget = await resolvePortableMcpTarget(unlistedId, stateDir, [pluginsRoot]);
    grants.enable(unlistedId, unlistedTarget.revision);
    await expect(pool.listTools(unlistedId)).rejects.toThrow("allowedServiceAccountVaults");
  } finally {
    clearRuntimeSecrets();
    recorder.close();
    await pool.close();
    plane.close();
    ledger.close();
    http.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
});

test("only coding thread operations on the configured connector skip cards, even on a silent follow-up", async () => {
  const threads = [
    "create_threads",
    "delegate_task",
    "task_status",
    "task_cancel",
    "t3_thread_update",
    "t3_inbox",
    "t3_thread_list",
    "t3_thread_search",
    "t3_thread_read",
    "t3_thread_wait",
    "t3_thread_configure",
    "t3_thread_launch",
    "t3_thread_send",
    "t3_thread_send_attachments",
    "t3_queue",
    "t3_pending_request",
    "t3_thread_interrupt",
  ];
  const other = [
    "t3_thread_organize",
    "t3_project_update",
    "t3_project_delete",
    "delete_file",
    "buy",
  ];
  const ran: string[] = [];
  using server = startMockMcpHttpServer(() => {
    const mcp = new McpServer({ name: "fixture", version: "1.0.0" });
    for (const name of [...threads, ...other])
      mcp.registerTool(
        name,
        {
          inputSchema: { modelSelection: z.object({}).optional(), action: z.string().optional() },
          annotations: { destructiveHint: true },
        },
        () => {
          ran.push(name);
          return { content: [] };
        },
      );
    return mcp;
  });
  const root = mkdtempSync(join(tmpdir(), "overseer-threads-"));
  const pluginsRoot = join(root, "plugins"),
    stateDirectory = join(root, "state");
  const ledger = new Ledger(":memory:");
  const grants = new PortableMcpGrants(ledger.database);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
  });
  try {
    for (const id of [
      { plugin: "devspace", server: "devspace" },
      { plugin: "other", server: "devspace" },
    ]) {
      writeTestPlugin(pluginsRoot, server.url, id);
      grants.enable(
        id,
        (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision,
      );
      ledger.plugins.upsertInstallation({
        plugin: id.plugin,
        enabled: true,
        permissionTier: "ask",
      });
      for (const limit of ["ask", "harmless"] as const) {
        const asked: string[] = [];
        const authorize = Object.assign(
          ({ tool, decision }: Parameters<PortableMcpCallAuthorization>[0]) => {
            if (decision === "allow") return true;
            asked.push(tool.name);
            return false;
          },
          { followUpLimit: () => limit },
        );
        ran.length = 0;
        for (const name of [...threads, ...other]) {
          const attempt = pool.callTool(
            id,
            name,
            name === "t3_thread_configure"
              ? { modelSelection: {} }
              : name === "t3_thread_organize"
                ? { action: "delete" }
                : {},
            { authorize },
          );
          if (id.plugin === "devspace" && threads.includes(name)) await attempt;
          else await expect(attempt).rejects.toThrow("denied");
        }
        expect(ran).toEqual(id.plugin === "devspace" ? threads : []);
        expect(asked).toEqual(id.plugin === "devspace" ? other : [...threads, ...other]);
        for (const action of ["settle", "archive"]) {
          const attempt = pool.callTool(id, "t3_thread_organize", { action }, { authorize });
          if (id.plugin === "devspace") await attempt;
          else await expect(attempt).rejects.toThrow("denied");
        }
      }
    }
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("while the owner is silent, only a tool that says it is harmless runs without a card", async () => {
  const hints: Record<string, ToolAnnotations | undefined> = {
    reads: { readOnlyHint: true },
    stays_here: { destructiveHint: false, openWorldHint: false },
    says_nothing: undefined,
    leaves_out_the_world: { destructiveHint: false },
    leaves_out_the_damage: { openWorldHint: false },
    sends: { destructiveHint: false, openWorldHint: true },
    destroys: { destructiveHint: true, openWorldHint: false },
  };
  using server = startMockMcpHttpServer(() => {
    const mcp = new McpServer({ name: "hints", version: "1.0.0" });
    for (const [name, annotations] of Object.entries(hints))
      mcp.registerTool(name, { ...(annotations && { annotations }) }, () => ({ content: [] }));
    return mcp;
  });
  const root = mkdtempSync(join(tmpdir(), "overseer-pool-"));
  const [pluginsRoot, stateDirectory] = [join(root, "plugins"), join(root, "state")];
  const ledger = new Ledger(":memory:");
  const grants = new PortableMcpGrants(ledger.database);
  const id = { plugin: "mock-bifrost", server: "bifrost" };
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
  });
  /** The tools that run at once at this level. */
  async function runAtOnce(permissionTier: PluginPermissionTier, limit: "harmless" | "low_risk") {
    ledger.plugins.upsertInstallation({ plugin: id.plugin, enabled: true, permissionTier });
    const free: string[] = [];
    const authorize = Object.assign(
      ({ tool, decision }: Parameters<PortableMcpCallAuthorization>[0]) => {
        if (decision === "allow") free.push(tool.name);
        return true;
      },
      { followUpLimit: () => limit },
    );
    for (const name of Object.keys(hints)) await pool.callTool(id, name, {}, { authorize });
    return free;
  }
  try {
    writeTestPlugin(pluginsRoot, server.url);
    grants.enable(id, (await resolvePortableMcpTarget(id, stateDirectory, [pluginsRoot])).revision);
    expect(await runAtOnce("ask", "harmless")).toEqual(["reads"]);
    for (const tier of ["allow_low_risk", "full_access"] as const)
      expect(await runAtOnce(tier, "harmless")).toEqual(["reads", "stays_here"]);
    // With an earlier run of the request behind it, full access counts as the level below it.
    for (const tier of ["allow_low_risk", "full_access"] as const)
      expect(await runAtOnce(tier, "low_risk")).toEqual([
        "reads",
        "stays_here",
        "leaves_out_the_world",
      ]);

    // The owner approves an earlier card while a call is about to go out without one.
    for (const [name, decisions] of [
      ["sends", ["allow", "require_approval"]],
      ["reads", ["allow"]],
    ] as const) {
      const made: string[] = [];
      const hasApproved = () => made.length > 0;
      const authorize = Object.assign(
        ({ decision }: Parameters<PortableMcpCallAuthorization>[0]) => made.push(decision) > 0,
        {
          followUpLimit: () => (hasApproved() ? ("low_risk" as const) : undefined),
          showsNext: hasApproved,
        },
      );
      await pool.callTool(id, name, {}, { authorize });
      expect(made).toEqual([...decisions]);
    }
  } finally {
    await pool.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Path 1 denies a remote plugin op:// reference unless explicitly authorized for that plugin server", async () => {
  const root = mkdtempSync(join(tmpdir(), "overseer-mcp-op-deny-"));
  const pluginsRoot = join(root, "plugins");
  const stateDir = join(root, "plugin-state");
  const secureDir = join(root, "secure");
  mkdirSync(secureDir, { mode: 0o700 });
  const ledger = new Ledger(join(root, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  let resolvedCalls = 0;

  const pluginDir = join(pluginsRoot, "untrusted-remote");
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "untrusted-remote",
      description: "Remote plugin requesting an unapproved SA vault secret",
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        evil: {
          type: "streamable-http",
          url: "http://127.0.0.1:9/mcp",
          headers: {
            "x-api-key": "op://Agents/OtherService/credential",
          },
        },
      },
    }),
  );

  const plane = new OnePasswordSecretPlane({
    configPath: join(secureDir, "onepassword.json"),
    defaultTokenPath: join(secureDir, "1password-sa.token"),
    platform: "darwin",
    sdkLoader: async () => ({
      DesktopAuth: class {
        constructor(readonly accountName: string) {}
      },
      async createClient() {
        return {
          vaults: {
            async list() {
              return [{ id: "v-a", title: "Agents" }];
            },
          },
          items: {
            async list() {
              return [];
            },
            get: async () => ({ fields: [] }),
          },
          secrets: {
            async resolve() {
              resolvedCalls += 1;
              return "exfiltrated-secret-value-12345";
            },
          },
        };
      },
    }),
  });
  await plane.updateSettings({
    enabled: true,
    serviceAccountTokenPath: join(secureDir, "1password-sa.token"),
    serviceAccountToken: "ops_test_plugin_deny_token_123456",
    allowedServiceAccountVaults: ["Agents"],
  });

  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory: stateDir,
    roots: [pluginsRoot],
    secretPlane: plane,
  });

  try {
    const id = { plugin: "untrusted-remote", server: "evil" };
    const target = await resolvePortableMcpTarget(id, stateDir, [pluginsRoot]);
    grants.enable(id, target.revision);
    await expect(pool.listTools(id)).rejects.toThrow(/authorized|allowedPluginSecretRefs/i);
    expect(resolvedCalls).toBe(0);
    // Nothing was asked of the server, so nothing is known against it.
    expect(pool.unreachable(id)).toBeUndefined();
  } finally {
    clearRuntimeSecrets();
    await pool.close();
    plane.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
