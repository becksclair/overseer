import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "@overseer/test-support";
import { pluginsSnapshotSchema, type PluginsChangedControlMessage } from "@overseer/protocol";
import { Ledger } from "./ledger.ts";
import { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { formatEnabledPluginsVoiceBrief, PluginManager } from "./plugin-manager.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";
import { fingerprint } from "./portable-mcp-target.ts";
import { createControlService } from "./service.ts";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function createSamplePluginDir(
  rootDir: string,
  name: string,
  options: { mcpUrl?: string; logo?: string; logoBytes?: Buffer; client?: object } = {},
) {
  const dir = join(rootDir, name);
  mkdirSync(join(dir, "skills", `${name}-skill`), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  const logo = options.logo ?? "./assets/icon.png";
  writeFileSync(join(dir, logo.replace(/^\.\//, "")), options.logoBytes ?? TINY_PNG);
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name,
      version: "2.0.0",
      description: `Controls ${name} connector`,
      extensions: {
        "com.openai": {
          interface: {
            displayName: `${name} Display`,
            shortDescription: `Controls ${name}`,
            category: "Home",
            logo,
          },
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        api: {
          type: "streamable-http",
          url: options.mcpUrl ?? `https://${name}.example.test/mcp`,
          extensions: {
            "com.openai": {
              auth: {
                type: "oauth",
                client: options.client ?? { mode: "dcr" },
                baseScopes: ["read"],
                defaultScopes: ["read", "write"],
              },
            },
          },
        },
      },
    }),
  );
  writeFileSync(
    join(dir, "skills", `${name}-skill`, "SKILL.md"),
    `---\nname: ${name}-skill\ndescription: Use for ${name}.\n---\nBe careful.\n`,
  );
  return dir;
}

/** A plugin root, its ledger-backed grants and the MCP pool over them. */
function pluginWorkspace(
  dir: string,
  options: Pick<ConstructorParameters<typeof PortableMcpPool>[0], "secretPlane"> = {},
) {
  const pluginsRoot = join(dir, "plugins");
  const stateDirectory = join(dir, "plugin-state");
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
    ...options,
  });
  return {
    dir,
    pluginsRoot,
    stateDirectory,
    ledger,
    grants,
    pool,
    async close() {
      await pool.close();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("/v1/plugins HTTP API, admin vs device boundary, icon safety, and PluginsChanged WS broadcast", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-api-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;
  const invalidated: string[] = [];
  const voiceBriefs: string[] = [];

  const sampleDir = createSamplePluginDir(dir, "bifrost");
  const svgDir = createSamplePluginDir(dir, "svg-plug", {
    logo: "./assets/icon.svg",
    logoBytes: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    ),
  });

  // Local marketplace fixture
  const mpDir = join(dir, "local-mp");
  mkdirSync(join(mpDir, ".agents/plugins"), { recursive: true });
  writeFileSync(
    join(mpDir, ".agents/plugins/marketplace.json"),
    JSON.stringify({
      name: "Local Test",
      plugins: [
        {
          name: "bifrost",
          description: "Bifrost TV",
          category: "Home",
          source: { source: "local", path: "./bifrost" },
        },
      ],
    }),
  );
  createSamplePluginDir(mpDir, "bifrost");

  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    onPluginInvalidated: (plugin) => {
      invalidated.push(plugin);
    },
  });

  const service = createControlService({
    port: 0,
    hostname: "127.0.0.1",
    ledger,
    plugins: manager,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin-token") return { kind: "admin", ownedDesktop: true };
      if (auth === "Bearer device-token") return { kind: "device", deviceId: "dev-1" };
      return false;
    },
  });

  const unsub = manager.onChange((snapshot, brief) => {
    service.broadcastPluginsChanged(snapshot.fingerprint);
    voiceBriefs.push(brief);
  });

  const baseUrl = `http://127.0.0.1:${service.port}`;
  const adminHeaders = {
    authorization: "Bearer admin-token",
    "content-type": "application/json",
  };
  const deviceHeaders = {
    authorization: "Bearer device-token",
    "content-type": "application/json",
  };

  // Connect a WebSocket client to observe PluginsChanged broadcasts.
  const wsMessages: PluginsChangedControlMessage[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${service.port}/v1/control`, {
    headers: { authorization: "Bearer admin-token" },
  } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WS failed")), { once: true });
  });
  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data));
    if (parsed.type === "PluginsChanged") wsMessages.push(parsed);
  });

  try {
    // Initial snapshot has pre-seeded Heliasar marketplace and 0 plugins.
    const initialRes = await fetch(`${baseUrl}/v1/plugins`, { headers: adminHeaders });
    expect(initialRes.status).toBe(200);
    const initial = pluginsSnapshotSchema.parse(await initialRes.json());
    expect(initial.plugins).toEqual([]);
    expect(initial.marketplaces.map((m) => m.id)).toEqual(["heliasar"]);

    // Device principal CANNOT install from a local filesystem path (403).
    const deviceLocalInstall = await fetch(`${baseUrl}/v1/plugins/install`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ source: sampleDir }),
    });
    expect(deviceLocalInstall.status).toBe(403);

    // Device principal CANNOT add a local filesystem marketplace (403).
    const deviceLocalMp = await fetch(`${baseUrl}/v1/plugins/marketplaces`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ name: "Local", url: mpDir }),
    });
    expect(deviceLocalMp.status).toBe(403);

    // Admin installs bifrost (PNG icon) and svg-plug (SVG icon must be omitted!).
    const installRes = await fetch(`${baseUrl}/v1/plugins/install`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ source: sampleDir, permissionTier: "allow_low_risk" }),
    });
    expect(installRes.status).toBe(201);
    const afterInstall = pluginsSnapshotSchema.parse(await installRes.json());
    const bifrost = afterInstall.plugins.find((p) => p.name === "bifrost");
    expect(bifrost).toBeDefined();
    expect(bifrost!.enabled).toBe(true);
    expect(bifrost!.managed).toBe(true);
    expect(bifrost!.permissionTier).toBe("allow_low_risk");
    expect(bifrost!.iconDataUrl?.startsWith("data:image/png;base64,")).toBe(true);
    expect(bifrost!.mcpServers[0]?.oauthStatus).toBe("needs_auth");

    const svgRes = await fetch(`${baseUrl}/v1/plugins/install`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ source: svgDir }),
    });
    expect(svgRes.status).toBe(201);
    const afterSvg = pluginsSnapshotSchema.parse(await svgRes.json());
    expect(afterSvg.plugins.find((p) => p.name === "svg-plug")?.iconDataUrl).toBeUndefined();

    // Device principal CAN toggle permission tier & enable/disable.
    const tierRes = await fetch(`${baseUrl}/v1/plugins/permission`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ plugin: "bifrost", permissionTier: "full_access" }),
    });
    expect(tierRes.status).toBe(200);
    expect(
      pluginsSnapshotSchema.parse(await tierRes.json()).plugins.find((p) => p.name === "bifrost")
        ?.permissionTier,
    ).toBe("full_access");

    const disableRes = await fetch(`${baseUrl}/v1/plugins/enable`, {
      method: "POST",
      headers: deviceHeaders,
      body: JSON.stringify({ plugin: "bifrost", enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(invalidated).toContain("bifrost");
    expect(grants.get({ plugin: "bifrost", server: "api" })).toBeNull();

    // Built-in Heliasar marketplace cannot be deleted (403).
    const deleteBuiltin = await fetch(`${baseUrl}/v1/plugins/marketplaces/heliasar`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(deleteBuiltin.status).toBe(403);

    // Admin can add, refresh, and remove a custom local marketplace.
    const addMpRes = await fetch(`${baseUrl}/v1/plugins/marketplaces`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ id: "local-test", name: "Local Test", url: mpDir }),
    });
    expect(addMpRes.status).toBe(201);
    const withMp = pluginsSnapshotSchema.parse(await addMpRes.json());
    const localMp = withMp.marketplaces.find((m) => m.id === "local-test");
    expect(localMp?.plugins.map((p) => p.name)).toEqual(["bifrost"]);
    expect(localMp?.plugins[0]?.installed).toBe(true);

    const delMpRes = await fetch(`${baseUrl}/v1/plugins/marketplaces/local-test`, {
      method: "DELETE",
      headers: adminHeaders,
    });
    expect(delMpRes.status).toBe(200);
    expect(
      pluginsSnapshotSchema
        .parse(await delMpRes.json())
        .marketplaces.some((m) => m.id === "local-test"),
    ).toBe(false);

    // Uninstall removes plugin cleanly.
    const uninstallRes = await fetch(`${baseUrl}/v1/plugins/uninstall`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ plugin: "bifrost" }),
    });
    expect(uninstallRes.status).toBe(200);
    const afterUninstall = pluginsSnapshotSchema.parse(await uninstallRes.json());
    expect(afterUninstall.plugins.some((p) => p.name === "bifrost")).toBe(false);

    // Voice brief reflects enabled plugins cleanly.
    expect(formatEnabledPluginsVoiceBrief(afterInstall)).toContain("bifrost Display");
    expect(voiceBriefs.length).toBeGreaterThan(0);

    // Wait briefly for WS frames to flush.
    await Bun.sleep(50);
    expect(wsMessages.length).toBeGreaterThanOrEqual(4);
  } finally {
    ws.close();
    unsub();
    manager.close();
    await service.close();
    await workspace.close();
  }
});

test("PluginManager startOAuth -> loopback callback -> connected -> disconnect updates state cleanly", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-oauth-mgr-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;

  // Minimal local mock OAuth + PRM server (RFC 7591 DCR echoes requested redirect_uris).
  const mockOAuthFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: "https://oauth-plug.example.test/mcp",
        authorization_servers: ["https://auth.example.test"],
        scopes_supported: ["read", "write"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      return Response.json(
        {
          client_id: "dcr-client-1",
          redirect_uris: reqBody.redirect_uris ?? ["http://127.0.0.1/oauth/callback"],
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (url.pathname === "/token") {
      return Response.json({
        access_token: "tok_live_123",
        refresh_token: "ref_live_456",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const sampleDir = createSamplePluginDir(dir, "oauth-plug", {
    mcpUrl: "https://oauth-plug.example.test/mcp",
  });
  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    fetchFn: mockOAuthFetch,
    oauthTimeoutMs: 10_000,
  });

  try {
    await manager.install({ source: sampleDir, enable: true }, { allowLocalPaths: true });
    // Loading the tools after signing in must not stop an update.
    const inUse: boolean[] = [];
    const { listTools } = pool;
    spyOn(pool, "listTools").mockImplementation((...args) => {
      const tools = listTools.apply(pool, args);
      inUse.push(pool.hasActiveWork("oauth-plug"));
      return tools;
    });
    const started = await manager.startOAuth({ plugin: "oauth-plug", server: "api" });
    expect(started.alreadyAuthorized).toBe(false);
    expect(started.authorizationUrl).toContain("https://auth.example.test/authorize");

    const duringConnect = await manager.snapshot();
    expect(duringConnect.plugins[0]?.mcpServers[0]?.oauthStatus).toBe("connecting");

    const authUrl = new URL(started.authorizationUrl!);
    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    const state = authUrl.searchParams.get("state")!;

    const completed = new Promise<void>((resolve) => {
      const off = manager.onChange((snap) => {
        if (snap.plugins[0]?.mcpServers[0]?.oauthStatus === "connected") {
          off();
          resolve();
        }
      });
    });

    const cbRes = await fetch(
      `${redirectUri}?code=test-code-123&state=${encodeURIComponent(state)}`,
    );
    expect(cbRes.status).toBe(200);
    await completed;

    const connectedSnap = await manager.snapshot();
    expect(connectedSnap.plugins[0]?.mcpServers[0]?.oauthStatus).toBe("connected");
    expect(inUse).toEqual([false]);

    const disconnectedSnap = await manager.disconnectOAuth({
      plugin: "oauth-plug",
      server: "api",
    });
    expect(disconnectedSnap.plugins[0]?.mcpServers[0]?.oauthStatus).toBe("needs_auth");
  } finally {
    manager.close();
    await workspace.close();
  }
});

test("rejects spoofed PNG icons, clamps oversized fields, and cancels in-flight OAuth token writes on disconnect", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-hardening-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;

  // Spoofed .png with HTML payload must not produce iconDataUrl.
  const spoofDir = createSamplePluginDir(dir, "spoof-plug", {
    logo: "./assets/icon.png",
    logoBytes: Buffer.from("<html>not a png</html>"),
  });

  let releaseToken!: () => void;
  const tokenStarted = new Promise<void>((resolve) => {
    const gate = new Promise<void>((r) => {
      releaseToken = r;
    });
    void gate;
    resolve();
  });
  let tokenEntered!: () => void;
  const waitTokenEntered = new Promise<void>((r) => {
    tokenEntered = r;
  });
  const tokenRelease = new Promise<void>((r) => {
    releaseToken = r;
  });

  const slowTokenFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: "https://spoof-plug.example.test/mcp",
        authorization_servers: ["https://auth.example.test"],
        scopes_supported: ["read"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      return Response.json(
        {
          client_id: "dcr-client-2",
          redirect_uris: reqBody.redirect_uris ?? ["http://127.0.0.1/oauth/callback"],
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (url.pathname === "/token") {
      tokenEntered();
      await tokenRelease;
      if (init?.signal?.aborted) throw new Error("aborted");
      return Response.json({
        access_token: "should_never_be_saved",
        token_type: "Bearer",
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    fetchFn: slowTokenFetch,
    oauthTimeoutMs: 10_000,
  });

  try {
    await tokenStarted;
    await manager.install({ source: spoofDir, enable: false }, { allowLocalPaths: true });

    // Seed an oversized cached tool name (>160 chars) and ensure snapshot clamps cleanly.
    ledger.plugins.saveCachedTools("spoof-plug", "api", "rev-1", [
      {
        name: "x".repeat(250),
        inputSchema: { type: "object" },
      },
    ]);

    const snap = pluginsSnapshotSchema.parse(await manager.snapshot());
    expect(snap.plugins[0]?.iconDataUrl).toBeUndefined();
    expect(snap.plugins[0]?.mcpServers[0]?.cachedTools?.[0]?.length).toBe(160);

    // Start OAuth, deliver callback so /token POST begins, then disconnect mid-exchange.
    const started = await manager.startOAuth({ plugin: "spoof-plug", server: "api" });
    const authUrl = new URL(started.authorizationUrl!);
    const redirectUri = authUrl.searchParams.get("redirect_uri")!;
    const state = authUrl.searchParams.get("state")!;
    const cbPromise = fetch(`${redirectUri}?code=code-abc&state=${encodeURIComponent(state)}`);

    await waitTokenEntered;
    await manager.disconnectOAuth({ plugin: "spoof-plug", server: "api" });
    releaseToken();
    const cbRes = await cbPromise;
    expect(cbRes.status).toBe(400);
    await Bun.sleep(50);

    const afterRace = pluginsSnapshotSchema.parse(await manager.snapshot());
    expect(afterRace.plugins[0]?.mcpServers[0]?.oauthStatus).toBe("needs_auth");
  } finally {
    releaseToken();
    manager.close();
    await workspace.close();
  }
});

test("service routes unauthenticated GET /v1/plugins/oauth/callback to PluginManager and broadcasts completion", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-remote-oauth-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;
  const plugDir = createSamplePluginDir(dir, "remote-plug");
  let registeredRedirectUris: string[] = [];

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: "https://remote-plug.example.test/mcp",
        authorization_servers: ["https://auth.example.test"],
        scopes_supported: ["read", "write"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      registeredRedirectUris = reqBody.redirect_uris ?? [];
      return Response.json(
        {
          client_id: "dcr-remote-client",
          redirect_uris: registeredRedirectUris,
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    if (url.pathname === "/token") {
      return Response.json({
        access_token: "remote_access_token",
        refresh_token: "remote_refresh_token",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    fetchFn: mockFetch,
    oauthTimeoutMs: 10_000,
    oauthCallbackOrigin: "https://svartal.example.ts.net/",
  });

  const service = createControlService({
    ledger,
    plugins: manager,
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin-token") return { kind: "admin" };
      if (auth === "Bearer device-token") return { kind: "device", deviceId: "dev-1" };
      return false;
    },
  });

  const base = `http://127.0.0.1:${service.port}`;
  try {
    await manager.install({ source: plugDir, enable: false }, { allowLocalPaths: true });

    // Even a remote device (Android/iPad) can start OAuth and receives the daemon's HTTPS callback host.
    const startRes = await fetch(`${base}/v1/plugins/oauth/start`, {
      method: "POST",
      headers: {
        authorization: "Bearer device-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ plugin: "remote-plug", server: "api" }),
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as {
      alreadyAuthorized: boolean;
      authorizationUrl?: string;
      callbackHost?: string;
    };
    expect(started.alreadyAuthorized).toBe(false);
    expect(started.callbackHost).toBe("svartal.example.ts.net");
    expect(registeredRedirectUris).toEqual([
      "https://svartal.example.ts.net/v1/plugins/oauth/callback",
    ]);

    const authUrl = new URL(started.authorizationUrl!);
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "https://svartal.example.ts.net/v1/plugins/oauth/callback",
    );
    const state = authUrl.searchParams.get("state")!;

    // Non-GET methods on the callback endpoint must be rejected with 405 without auth.
    const postCb = await fetch(`${base}/v1/plugins/oauth/callback`, { method: "POST" });
    expect(postCb.status).toBe(405);
    expect(postCb.headers.get("allow")).toBe("GET");

    // Unauthenticated forged state returns 400 and leaves pending OAuth intact.
    const badCb = await fetch(`${base}/v1/plugins/oauth/callback?code=evil&state=forged`);
    expect(badCb.status).toBe(400);

    // Unauthenticated browser callback with the real CSRF state completes token exchange.
    const okCb = await fetch(
      `${base}/v1/plugins/oauth/callback?code=good-code&state=${encodeURIComponent(state)}`,
    );
    expect(okCb.status).toBe(200);
    expect(okCb.headers.get("cache-control")).toBe("no-store");
    expect(okCb.headers.get("referrer-policy")).toBe("no-referrer");
    expect(await okCb.text()).toContain("Connected to Overseer");

    await until(async () => {
      const snap = pluginsSnapshotSchema.parse(await manager.snapshot());
      return snap.plugins[0]?.mcpServers[0]?.oauthStatus === "connected";
    }, "the snapshot after signing in");
  } finally {
    service.close();
    manager.close();
    await workspace.close();
  }
});

test("PluginManager handles failing/invalid callback origin fallback, superseded origin resolution, and close() callback clearing", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-origin-edge-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;
  const plugDir = createSamplePluginDir(dir, "edge-plug");

  const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return Response.json({
        resource: "https://edge-plug.example.test/mcp",
        authorization_servers: ["https://auth.example.test"],
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return Response.json({
        issuer: "https://auth.example.test",
        authorization_endpoint: "https://auth.example.test/authorize",
        token_endpoint: "https://auth.example.test/token",
        registration_endpoint: "https://auth.example.test/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/register") {
      const reqBody = init?.body ? JSON.parse(String(init.body)) : {};
      return Response.json(
        {
          client_id: "dcr-edge-client",
          redirect_uris: reqBody.redirect_uris ?? ["http://127.0.0.1/oauth/callback"],
          token_endpoint_auth_method: "none",
        },
        { status: 201 },
      );
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  let originBehavior: "throw" | "http" | "slow" | "https" = "throw";
  let releaseSlowOrigin!: () => void;
  let slowOriginEntered!: () => void;
  const waitSlowOriginEntered = new Promise<void>((r) => {
    slowOriginEntered = r;
  });
  const waitSlowOriginRelease = new Promise<void>((r) => {
    releaseSlowOrigin = r;
  });

  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    fetchFn: mockFetch,
    oauthTimeoutMs: 10_000,
    resolveOAuthCallbackOrigin: async () => {
      if (originBehavior === "throw") throw new Error("tailscale missing");
      if (originBehavior === "http") return "http://insecure.example.test";
      if (originBehavior === "slow") {
        slowOriginEntered();
        await waitSlowOriginRelease;
        return "https://svartal.example.ts.net";
      }
      return "https://svartal.example.ts.net";
    },
  });

  try {
    await manager.install({ source: plugDir, enable: false }, { allowLocalPaths: true });

    // 1. Throwing resolver falls back cleanly to 127.0.0.1 loopback.
    const fromThrow = await manager.startOAuth({ plugin: "edge-plug", server: "api" });
    expect(fromThrow.callbackHost).toBe("127.0.0.1");

    // 2. Non-HTTPS origin falls back cleanly to 127.0.0.1 loopback.
    originBehavior = "http";
    const fromHttp = await manager.startOAuth({ plugin: "edge-plug", server: "api" });
    expect(fromHttp.callbackHost).toBe("127.0.0.1");

    // 3. Concurrent startOAuth superseding a slow resolver rejects the superseded attempt with 409.
    originBehavior = "slow";
    const slowAttempt = manager.startOAuth({ plugin: "edge-plug", server: "api" });
    await waitSlowOriginEntered;
    originBehavior = "https";
    const winner = await manager.startOAuth({ plugin: "edge-plug", server: "api" });
    expect(winner.callbackHost).toBe("svartal.example.ts.net");
    releaseSlowOrigin();
    await expect(slowAttempt).rejects.toThrow("superseded or cancelled");

    // 4. manager.close() clears the callback registry so a subsequent callback returns 400.
    const winnerState = new URL(winner.authorizationUrl!).searchParams.get("state")!;
    manager.close();
    const afterClose = await manager.handleOAuthCallback(
      new URL(
        `https://svartal.example.ts.net/v1/plugins/oauth/callback?code=late&state=${encodeURIComponent(winnerState)}`,
      ),
    );
    expect(afterClose.status).toBe(400);
  } finally {
    releaseSlowOrigin();
    manager.close();
    await workspace.close();
  }
});

test("a sign-in returns to the public address, unless the provider only takes the tailnet one", async () => {
  const workspace = pluginWorkspace(mkdtempSync(join(tmpdir(), "overseer-plugin-addresses-")));
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;
  const [internet, tailnet] = ["overseer.example.com", "computer.example.ts.net"];
  let accepted = [internet, tailnet, "127.0.0.1"];
  const provider = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { origin, pathname } = new URL(String(input));
    if (pathname.startsWith("/.well-known/oauth-protected-resource"))
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    if (pathname === "/.well-known/oauth-authorization-server")
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    const { redirect_uris } = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
    return redirect_uris.every((uri) => accepted.includes(new URL(uri).hostname))
      ? Response.json({ client_id: "registered", redirect_uris }, { status: 201 })
      : Response.json(
          { error: "invalid_redirect_uri", error_description: "Address not allowed" },
          { status: 400 },
        );
  }) as typeof fetch;

  const daemon = (addresses: { internet?: string; tailnet?: string }) =>
    new PluginManager({
      stateStore: ledger.plugins,
      grants,
      pool,
      stateDirectory,
      pluginsRoot,
      fetchFn: provider,
      ...(addresses.internet && { oauthInternetOrigin: `https://${addresses.internet}` }),
      resolveOAuthCallbackOrigin: () => addresses.tailnet && `https://${addresses.tailnet}`,
    });
  const returnsTo = async (addresses: { internet?: string; tailnet?: string }, plugin: string) => {
    const manager = daemon(addresses);
    try {
      const started = await manager.startOAuth({ plugin, server: "api" });
      const back = new URL(started.authorizationUrl!).searchParams.get("redirect_uri")!;
      expect(started.callbackHost).toBe(new URL(back).hostname);
      return started.callbackHost;
    } finally {
      manager.close();
    }
  };

  try {
    const installer = daemon({});
    const fixed = { mode: "static", clientId: "registered-by-hand" };
    for (const source of [
      createSamplePluginDir(dir, "notes"),
      createSamplePluginDir(dir, "fixed", { client: fixed }),
    ])
      await installer.install({ source, enable: false }, { allowLocalPaths: true });
    installer.close();

    expect(await returnsTo({ internet, tailnet }, "notes")).toBe(internet);
    expect(await returnsTo({ internet }, "notes")).toBe(internet);
    expect(await returnsTo({ tailnet }, "notes")).toBe(tailnet);
    expect(await returnsTo({}, "notes")).toBe("127.0.0.1");
    // Its provider knows the address it was registered with by hand, and no other.
    expect(await returnsTo({ internet, tailnet }, "fixed")).toBe(tailnet);

    accepted = [];
    await expect(returnsTo({ internet, tailnet }, "notes")).rejects.toThrow(
      `refused to register Overseer at ${internet}: Address not allowed`,
    );
    accepted = [tailnet];
    expect(await returnsTo({ internet, tailnet }, "notes")).toBe(tailnet);
  } finally {
    await workspace.close();
  }
});

test("POST /v1/plugins/secret-access authorizes and revokes declared op:// refs (admin-only) and cleans up on uninstall", async () => {
  const dir = mkdtempSync(join(tmpdir(), "overseer-plugin-secret-access-"));
  const onePassword = new OnePasswordSecretPlane({
    configPath: join(dir, "onepassword.json"),
    defaultTokenPath: join(dir, "1password-sa.token"),
    platform: "darwin",
  });
  const workspace = pluginWorkspace(dir, { secretPlane: onePassword });
  const { pluginsRoot, stateDirectory, ledger, grants, pool } = workspace;
  const invalidated: string[] = [];
  let settingsChangedCount = 0;
  let changeBroadcasts = 0;

  // Create a plugin whose MCP server declares an op:// header reference.
  const secretRef = "op://Agents/Fastmail/api_key";
  const plugDir = join(dir, "secret-plug");
  mkdirSync(plugDir, { recursive: true });
  writeFileSync(
    join(plugDir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "secret-plug",
      version: "1.0.0",
      description: "Uses 1Password API key",
    }),
  );
  writeFileSync(
    join(plugDir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        api: {
          type: "streamable-http",
          url: "https://secret-plug.example.test/mcp",
          headers: {
            Authorization: `Bearer ${secretRef}`,
          },
        },
      },
    }),
  );

  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    secretPlane: onePassword,
    pluginsRoot,
    onPluginInvalidated: (name) => {
      invalidated.push(name);
    },
    onChange: () => {
      changeBroadcasts += 1;
    },
  });

  const service = createControlService({
    ledger,
    plugins: manager,
    onePassword,
    onOnePasswordSettingsChanged: async () => {
      settingsChangedCount += 1;
      await pool.evictAll();
      await manager.notifyChanged();
    },
    authenticate: (request) => {
      const auth = request.headers.get("authorization");
      if (auth === "Bearer admin-token") return { kind: "admin" };
      if (auth === "Bearer device-token") return { kind: "device", deviceId: "dev-1" };
      return false;
    },
  });

  const base = `http://127.0.0.1:${service.port}`;
  try {
    await manager.install({ source: plugDir, enable: false }, { allowLocalPaths: true });

    const initial = pluginsSnapshotSchema.parse(await manager.snapshot());
    const initialServer = initial.plugins[0]?.mcpServers[0];
    expect(initialServer?.secretReferences).toEqual([secretRef]);
    expect(initialServer?.allowedSecretReferences).toBeUndefined();

    // Enrolled mobile device cannot authorize plugin 1Password secrets (403).
    const deviceRes = await fetch(`${base}/v1/plugins/secret-access`, {
      method: "POST",
      headers: {
        authorization: "Bearer device-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        plugin: "secret-plug",
        server: "api",
        reference: secretRef,
        allowed: true,
      }),
    });
    expect(deviceRes.status).toBe(403);

    // Missing server returns 404.
    const missingServerRes = await fetch(`${base}/v1/plugins/secret-access`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        plugin: "secret-plug",
        server: "nonexistent",
        reference: secretRef,
        allowed: true,
      }),
    });
    expect(missingServerRes.status).toBe(404);

    // Admin cannot authorize an undeclared op:// reference (400).
    const undeclaredRes = await fetch(`${base}/v1/plugins/secret-access`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        plugin: "secret-plug",
        server: "api",
        reference: "op://Agents/Other/secret",
        allowed: true,
      }),
    });
    expect(undeclaredRes.status).toBe(400);

    // Admin authorizes the declared op:// reference inline.
    const allowRes = await fetch(`${base}/v1/plugins/secret-access`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        plugin: "secret-plug",
        server: "api",
        reference: secretRef,
        allowed: true,
      }),
    });
    expect(allowRes.status).toBe(200);
    const allowedSnap = pluginsSnapshotSchema.parse(await allowRes.json());
    expect(allowedSnap.plugins[0]?.mcpServers[0]?.allowedSecretReferences).toEqual([secretRef]);
    expect(allowedSnap.fingerprint).not.toBe(initial.fingerprint);
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({
      "secret-plug/api": [secretRef],
    });

    // Atomic revocation via PUT /v1/settings/onepassword triggers onOnePasswordSettingsChanged + PluginsChanged.
    const broadcastsBefore = changeBroadcasts;
    const opRevokeRes = await fetch(`${base}/v1/settings/onepassword`, {
      method: "PUT",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        revokePluginSecret: { serverKey: "secret-plug/api", reference: secretRef },
      }),
    });
    expect(opRevokeRes.status).toBe(200);
    expect(settingsChangedCount).toBe(1);
    expect(changeBroadcasts).toBeGreaterThan(broadcastsBefore);
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({});

    // Re-allow via POST /v1/plugins/secret-access, then revoke via POST /v1/plugins/secret-access.
    await manager.setSecretAccess({
      plugin: "secret-plug",
      server: "api",
      reference: secretRef,
      allowed: true,
    });
    const revokeRes = await fetch(`${base}/v1/plugins/secret-access`, {
      method: "POST",
      headers: {
        authorization: "Bearer admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        plugin: "secret-plug",
        server: "api",
        reference: secretRef,
        allowed: false,
      }),
    });
    expect(revokeRes.status).toBe(200);
    const revokedSnap = pluginsSnapshotSchema.parse(await revokeRes.json());
    expect(revokedSnap.plugins[0]?.mcpServers[0]?.allowedSecretReferences).toBeUndefined();
    expect(invalidated).toContain("secret-plug");
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({});

    // Reinstalling from the same source is an update, so it keeps what the owner approved.
    await manager.setSecretAccess({
      plugin: "secret-plug",
      server: "api",
      reference: secretRef,
      allowed: true,
    });
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({
      "secret-plug/api": [secretRef],
    });
    const replacedSnap = await manager.install(
      { source: plugDir, replace: true, enable: false },
      { allowLocalPaths: true },
    );
    expect(replacedSnap.plugins[0]?.mcpServers[0]?.allowedSecretReferences).toEqual([secretRef]);
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({
      "secret-plug/api": [secretRef],
    });

    // Uninstalling purges the authorized secret binding.
    await manager.uninstall({ plugin: "secret-plug" });
    expect(await onePassword.listAllowedPluginSecretRefs()).toEqual({});

    // Without secretPlane wired, setSecretAccess fails closed with 503.
    const noSecretManager = new PluginManager({
      stateStore: ledger.plugins,
      grants,
      pool,
      stateDirectory,
      pluginsRoot,
    });
    try {
      await expect(
        noSecretManager.setSecretAccess({
          plugin: "secret-plug",
          server: "api",
          reference: secretRef,
          allowed: true,
        }),
      ).rejects.toMatchObject({ status: 503 });
    } finally {
      noSecretManager.close();
    }
  } finally {
    service.close();
    manager.close();
    await workspace.close();
  }
});

test("moving the shared camera needs an enabled plugin, its permission level and camera.control", async () => {
  const { dir, pluginsRoot, stateDirectory, ledger, grants, pool, close } = pluginWorkspace(
    mkdtempSync(join(tmpdir(), "overseer-camera-control-")),
  );
  const manager = new PluginManager({
    pluginsRoot,
    stateDirectory,
    stateStore: ledger.plugins,
    grants,
    pool,
  });
  try {
    const url = "https://camera.example.test/mcp";
    const pkg = createSamplePluginDir(dir, "cam-kontrol", { mcpUrl: url });
    const mcp = join(pkg, "mcp.json");
    writeFileSync(mcp, readFileSync(mcp, "utf8").replace('"api"', '"camera"'));
    await manager.install({ source: pkg, enable: true }, { allowLocalPaths: true });

    const signIn = (scope: string | undefined, requested = "camera.read camera.control") => {
      const id = ["cam-kontrol", "camera", url];
      const file = join(stateDirectory, "oauth", `${fingerprint(id)}.json`);
      mkdirSync(join(stateDirectory, "oauth"), { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          plugin: "cam-kontrol",
          server: "camera",
          serverUrl: url,
          scope: requested,
          tokens: { access_token: "a", refresh_token: "r", token_type: "Bearer", scope },
        }),
        { mode: 0o600 },
      );
    };
    const nudge = (destructiveHint: boolean) =>
      ledger.plugins.saveCachedTools("cam-kontrol", "camera", "1", [
        {
          name: "camera_nudge",
          inputSchema: { type: "object" },
          annotations: { readOnlyHint: false, destructiveHint },
        },
      ]);

    nudge(false);
    expect(await manager.cameraControlAllowed()).toBe(false);
    signIn("camera.read");
    expect(await manager.cameraControlAllowed()).toBe(false);
    signIn("camera.read camera.control");
    expect(await manager.cameraControlAllowed()).toBe(true);
    signIn(undefined);
    expect(await manager.cameraControlAllowed()).toBe(true);

    ledger.plugins.setPermissionTier("cam-kontrol", "ask");
    expect(await manager.cameraControlAllowed()).toBe(false);
    ledger.plugins.setPermissionTier("cam-kontrol", "allow_low_risk");
    nudge(true);
    expect(await manager.cameraControlAllowed()).toBe(false);
    nudge(false);
    expect(await manager.cameraControlAllowed()).toBe(true);
    ledger.plugins.setEnabled("cam-kontrol", false);
    expect(await manager.cameraControlAllowed()).toBe(false);
  } finally {
    await close();
  }
});
