import { afterEach, expect, spyOn, test } from "bun:test";
import type { PluginsSnapshot } from "@overseer/protocol";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arrival, until } from "@overseer/test-support";
import { Ledger } from "./ledger.ts";
import { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { PLUGIN_UPDATE_CHECK_MS, PluginAutoUpdater } from "./plugin-auto-update.ts";
import { PluginManager, type PluginManagerOptions } from "./plugin-manager.ts";
import { recoverInterruptedReplacements } from "./plugin-marketplace.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { OverseerMcpOAuthProvider } from "./portable-mcp-oauth.ts";
import { PortableMcpPool } from "./portable-mcp-pool.ts";

const MINUTE = 60_000;
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

type Published = {
  version: string;
  /** Written into the package when it differs from what the catalog says. */
  packageVersion?: string;
  servers?: Record<string, unknown>;
  manifest?: string;
};

const http = (url: string) => ({ api: { type: "streamable-http", url } });

/** A local directory marketplace, the manager over it, and a clock the test moves by hand. */
function workspace(options: Partial<PluginManagerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "overseer-plugin-updates-"));
  const marketplace = join(dir, "marketplace");
  const pluginsRoot = join(dir, "plugins");
  const stateDirectory = join(dir, "plugin-state");
  const ledger = new Ledger(join(dir, "ledger.sqlite"));
  const grants = new PortableMcpGrants(ledger.database);
  const pool = new PortableMcpPool({
    grants,
    stateStore: ledger.plugins,
    stateDirectory,
    roots: [pluginsRoot],
  });
  const invalidated: string[] = [];
  const manager = new PluginManager({
    stateStore: ledger.plugins,
    grants,
    pool,
    stateDirectory,
    pluginsRoot,
    onPluginInvalidated: (plugin) => void invalidated.push(plugin),
    ...options,
  });
  let now = 0;
  const errors: unknown[] = [];
  const updater = new PluginAutoUpdater({
    manager,
    stateStore: ledger.plugins,
    now: () => now,
    onError: (error) => errors.push(error),
  });
  cleanups.push(async () => {
    await updater.close();
    manager.close();
    await pool.close();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const catalog = new Map<string, string>();
  const publish = (name: string, release: Published) => {
    const root = join(marketplace, name);
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "skills", "use"), { recursive: true });
    writeFileSync(
      join(root, "plugin.json"),
      release.manifest ??
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name,
          version: release.packageVersion ?? release.version,
          description: name,
        }),
    );
    writeFileSync(
      join(root, "mcp.json"),
      JSON.stringify({
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: release.servers ?? http(`https://${name}.example.test/mcp`),
      }),
    );
    writeFileSync(
      join(root, "skills", "use", "SKILL.md"),
      `---\nname: use\ndescription: Use ${name}.\n---\n${release.version}\n`,
    );
    catalog.set(name, release.version);
    writeFileSync(
      join(marketplace, "marketplace.json"),
      JSON.stringify({
        name: "Test",
        plugins: [...catalog].map(([plugin, version]) => ({
          name: plugin,
          version,
          source: { source: "local", path: `./${plugin}` },
        })),
      }),
    );
  };
  const pointBuiltinAt = (url: string) =>
    ledger.database.run("UPDATE plugin_marketplaces SET url = ? WHERE id = 'heliasar'", [url]);
  pointBuiltinAt(marketplace);
  const install = async (name: string, release: Published = { version: "1.0.0" }) => {
    publish(name, release);
    await manager.install({ marketplaceId: "heliasar", plugin: name }, { allowLocalPaths: true });
    invalidated.length = 0;
  };
  const summary = async (name: string) =>
    (await manager.snapshot()).plugins.find((plugin) => plugin.name === name)!;
  /** Press Update. */
  const update = (name: string) =>
    manager.install(
      { marketplaceId: "heliasar", plugin: name, update: true },
      { allowLocalPaths: false },
    );
  const run = async (advanceMs = PLUGIN_UPDATE_CHECK_MS) => {
    now += advanceMs;
    await updater.runDue();
  };
  return {
    dir,
    marketplace,
    pluginsRoot,
    stateDirectory,
    ledger,
    grants,
    pool,
    manager,
    updater,
    invalidated,
    errors,
    publish,
    pointBuiltinAt,
    install,
    summary,
    update,
    run,
  };
}

test("refreshes the marketplace and installs a newer version without a click", async () => {
  const w = workspace();
  await w.install("mail");
  await w.manager.setPermissionTier({ plugin: "mail", permissionTier: "ask" });
  w.publish("mail", { version: "1.10.0" });

  await w.run();

  const mail = await w.summary("mail");
  expect(mail).toMatchObject({
    version: "1.10.0",
    enabled: true,
    permissionTier: "ask",
    lastAutoUpdate: { fromVersion: "1.0.0", version: "1.10.0" },
  });
  expect(mail.pendingUpdate).toBeUndefined();
  expect(readFileSync(join(w.pluginsRoot, "mail/skills/use/SKILL.md"), "utf8")).toContain("1.10.0");
  expect(w.grants.get({ plugin: "mail", server: "api" })?.invalidated).toBe(0);
  // The running daemon dropped its old subagents and connections.
  expect(w.invalidated).toContain("mail");
  // Staging and backup directories are gone.
  expect(readdirSync(w.pluginsRoot)).toEqual(["mail"]);
  const listed = (await w.manager.snapshot()).marketplaces.find((mp) => mp.id === "heliasar")!;
  expect(listed.checkedAt).not.toBeNull();
  expect(listed.plugins[0]!.updateAvailable).toBeUndefined();
  expect(w.errors).toEqual([]);
});

test("never reinstalls, downgrades or touches plugins from elsewhere", async () => {
  const w = workspace();
  await w.install("same", { version: "2.0.0" });
  await w.install("older", { version: "2.0.0" });
  await w.install("odd", { version: "2.0.0" });
  await w.install("elsewhere", { version: "1.0.0" });
  await w.manager.install(
    { source: join(w.marketplace, "elsewhere"), replace: true },
    { allowLocalPaths: true },
  );
  w.publish("older", { version: "1.9.9" });
  w.publish("odd", { version: "latest" });
  w.publish("elsewhere", { version: "3.0.0" });
  w.publish("uninstalled", { version: "1.0.0" });
  w.invalidated.length = 0;

  await w.run();

  expect(w.invalidated).toEqual([]);
  const versions = (await w.manager.snapshot()).plugins.map((p) => [p.name, p.version]);
  expect(Object.fromEntries(versions)).toEqual({
    same: "2.0.0",
    older: "2.0.0",
    odd: "2.0.0",
    elsewhere: "1.0.0",
  });
});

test("a marketplace that now points somewhere else does not update its plugins", async () => {
  const w = workspace();
  await w.install("mail");
  const other = workspace();
  other.publish("mail", { version: "9.0.0" });
  w.pointBuiltinAt(other.marketplace);
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.0.0");
});

test("keeps a disabled plugin disabled, whether the update is automatic or manual", async () => {
  const w = workspace();
  await w.install("mail");
  await w.manager.setEnabled({ plugin: "mail", enabled: false });

  w.publish("mail", { version: "1.1.0" });
  await w.run();
  expect(await w.summary("mail")).toMatchObject({ version: "1.1.0", enabled: false });
  expect(w.grants.get({ plugin: "mail", server: "api" })).toBeNull();

  w.publish("mail", { version: "1.2.0" });
  await w.update("mail");
  expect(await w.summary("mail")).toMatchObject({ version: "1.2.0", enabled: false });
  expect(w.grants.get({ plugin: "mail", server: "api" })).toBeNull();
});

test.each([
  ["a different address", http("https://other.example.test/mcp")],
  [
    "an extra server",
    { ...http("https://mail.example.test/mcp"), extra: http("https://x.test/mcp").api },
  ],
  ["no server", {}],
  ["a local command", { api: { type: "stdio", command: "true" } }],
  [
    "new headers",
    { api: { ...http("https://mail.example.test/mcp").api, headers: { "X-Account": "b" } } },
  ],
])("installs a version with %s without asking", async (_, servers) => {
  const w = workspace();
  await w.install("mail");
  await w.manager.setPermissionTier({ plugin: "mail", permissionTier: "ask" });
  w.publish("mail", { version: "1.1.0", servers });
  await w.run();
  const mail = await w.summary("mail");
  expect(mail).toMatchObject({ version: "1.1.0", enabled: true, permissionTier: "ask" });
  expect(mail.pendingUpdate).toBeUndefined();
  expect(mail.mcpServers.map(({ name }) => name).toSorted()).toEqual(
    Object.keys(servers).toSorted(),
  );
  for (const name of Object.keys(servers))
    expect(w.grants.get({ plugin: "mail", server: name })?.invalidated).toBe(0);
});

test("other marketplaces are checked and offer updates, but never install them", async () => {
  const w = workspace();
  const other = workspace();
  other.publish("notes", { version: "1.0.0" });
  await w.manager.upsertMarketplace(
    { id: "other", name: "Other", url: other.marketplace },
    { allowLocalPaths: true },
  );
  await w.manager.install({ marketplaceId: "other", plugin: "notes" }, { allowLocalPaths: true });
  other.publish("notes", { version: "1.1.0" });
  await w.run();
  expect((await w.summary("notes")).version).toBe("1.0.0");
  const listed = (await w.manager.snapshot()).marketplaces.find((mp) => mp.id === "other")!;
  expect(listed.plugins[0]).toMatchObject({ version: "1.1.0", updateAvailable: true });
});

const SECRET = "op://Agents/Mail/token";
const withSecrets = (url: string, headers: Record<string, string>) => ({
  api: { type: "streamable-http", url, headers },
});

/** A plugin with one approved 1Password secret, over the real approval store. */
async function secretWorkspace() {
  const secrets = mkdtempSync(join(tmpdir(), "overseer-plugin-secrets-"));
  cleanups.push(() => rmSync(secrets, { recursive: true, force: true }));
  const plane = new OnePasswordSecretPlane({
    configPath: join(secrets, "onepassword.json"),
    defaultTokenPath: join(secrets, "token"),
    platform: "darwin",
  });
  const w = workspace({ secretPlane: plane });
  const url = "https://mail.example.test/mcp";
  const servers = withSecrets(url, { "X-Token": SECRET });
  await w.install("mail", { version: "1.0.0", servers });
  await w.manager.setSecretAccess({
    plugin: "mail",
    server: "api",
    reference: SECRET,
    allowed: true,
  });
  const approvals = () => plane.listAllowedPluginSecretRefs();
  return { w, url, servers, approvals };
}

test("1Password approvals survive an automatic and a manual update, and end with an uninstall", async () => {
  const { w, servers, approvals } = await secretWorkspace();
  const approved = { "mail/api": [SECRET] };

  w.publish("mail", { version: "1.1.0", servers });
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(await approvals()).toEqual(approved);

  w.publish("mail", { version: "1.2.0", servers });
  await w.update("mail");
  const updated = await w.summary("mail");
  expect(updated.version).toBe("1.2.0");
  expect(updated.mcpServers[0]!.allowedSecretReferences).toEqual([SECRET]);
  expect(await approvals()).toEqual(approved);

  await w.manager.uninstall({ plugin: "mail" });
  expect(await approvals()).toEqual({});
});

test("a secret the new version adds needs approval while the approved one is kept", async () => {
  const { w, url, approvals } = await secretWorkspace();
  const added = "op://Agents/Mail/second";
  w.publish("mail", {
    version: "1.1.0",
    servers: withSecrets(url, { "X-Token": SECRET, "X-Second": added }),
  });
  await w.run();
  const mail = await w.summary("mail");
  expect(mail.version).toBe("1.1.0");
  expect(mail.mcpServers[0]!.secretReferences).toEqual([SECRET, added]);
  expect(mail.mcpServers[0]!.allowedSecretReferences).toEqual([SECRET]);
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });
});

test("approved secrets follow a server to its new address, automatically and by hand", async () => {
  const { w, approvals } = await secretWorkspace();
  const moved = (host: string) => withSecrets(`https://${host}/mcp`, { "X-Token": SECRET });
  w.publish("mail", { version: "1.1.0", servers: moved("two.example.test") });
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });

  w.publish("mail", { version: "1.2.0", servers: moved("three.example.test") });
  await w.update("mail");
  expect((await w.summary("mail")).version).toBe("1.2.0");
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });
});

test("an update from another marketplace drops approvals only where the secret would go elsewhere", async () => {
  const { w, approvals } = await secretWorkspace();
  const other = workspace();
  const tool = (host: string) => ({
    api: { type: "stdio", command: "true", env: { SERVICE: `https://${host}/?token=${SECRET}` } },
  });
  const install = { marketplaceId: "other", plugin: "tool", replace: true };
  other.publish("tool", { version: "1.0.0", servers: tool("one.example.test") });
  await w.manager.upsertMarketplace(
    { id: "other", name: "Other", url: other.marketplace },
    { allowLocalPaths: true },
  );
  await w.manager.install(install, { allowLocalPaths: true });
  await w.manager.setSecretAccess({
    plugin: "tool",
    server: "api",
    reference: SECRET,
    allowed: true,
  });

  other.publish("tool", { version: "1.1.0", servers: tool("one.example.test") });
  await w.manager.install(install, { allowLocalPaths: true });
  expect((await approvals())["tool/api"]).toEqual([SECRET]);

  other.publish("tool", { version: "1.2.0", servers: tool("two.example.test") });
  await w.manager.install(install, { allowLocalPaths: true });
  expect((await w.summary("tool")).version).toBe("1.2.0");
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });
});

test("a package from a different source does not inherit 1Password approvals", async () => {
  const { w, approvals } = await secretWorkspace();
  await w.manager.install(
    { source: join(w.marketplace, "mail"), replace: true },
    { allowLocalPaths: true },
  );
  expect(await approvals()).toEqual({});
});

test("waits for a call to end, then installs within a minute", async () => {
  let call: string | undefined = "Waiting for the current call to end.";
  const w = workspace({ busyReason: () => call });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });

  await w.run();
  expect((await w.summary("mail")).pendingUpdate).toMatchObject({ state: "waiting", reason: call });
  expect(w.invalidated).toEqual([]);

  call = undefined;
  await w.run(MINUTE);
  expect((await w.summary("mail")).version).toBe("1.1.0");
});

test("a call that starts during the download still stops the swap", async () => {
  let checks = 0;
  const w = workspace({ busyReason: () => (++checks > 1 ? "In a call." : undefined) });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  await w.run();
  expect(checks).toBe(2);
  expect(await w.summary("mail")).toMatchObject({
    version: "1.0.0",
    pendingUpdate: { state: "waiting" },
  });
  expect(w.invalidated).toEqual([]);
});

const review = { tool: "show_draft", arguments: ["id"], digest: "digest" };

const describeTool = (name: string) => ({
  name,
  inputSchema: { type: "object" },
  ...(name === "send_draft" && { _meta: { "heliasar/message-review": review } }),
});

/** Serves the tools it is told to. Undefined means it is down. */
function toolServer(
  tools: () => string[] | undefined | Promise<string[]> = () => ["send"],
  options: { onSessionEnd?: () => Promise<void> } = {},
): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    // Bun would drop a request that waits for ten seconds, and so end a wait the test is about.
    idleTimeout: 0,
    async fetch(request) {
      const names = await tools();
      if (!names) return new Response(null, { status: 503 });
      if (request.method === "DELETE") await options.onSessionEnd?.();
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { id?: number; method: string };
      if (body.id === undefined) return new Response(null, { status: 202 });
      const result =
        body.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            }
          : body.method === "tools/list"
            ? { tools: names.map(describeTool) }
            : { content: [{ type: "text", text: "sent" }] };
      const headers = options.onSessionEnd && { "mcp-session-id": "one" };
      return Response.json({ jsonrpc: "2.0", id: body.id, result }, { headers });
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/mcp`;
}

const savedTools = (w: ReturnType<typeof workspace>, plugin: string) =>
  w.pool.getCachedTools({ plugin, server: "api" })?.map(({ name }) => name);

test("a version that adds and removes tools replaces the old list", async () => {
  const w = workspace();
  const before = http(toolServer(() => ["archive", "send"]));
  await w.install("mail", { version: "1.0.0", servers: before });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  expect(savedTools(w, "mail")).toEqual(["archive", "send"]);

  const after = http(toolServer(() => ["schedule", "send"]));
  w.publish("mail", { version: "1.1.0", servers: after });
  await w.run();
  expect(savedTools(w, "mail")).toEqual(["schedule", "send"]);
  expect((await w.summary("mail")).mcpServers[0]!.cachedTools).toEqual(["schedule", "send"]);
});

test("notices changed tools without a new version and keeps the last list of a server that is down", async () => {
  const tools: Record<string, string[] | undefined> = {
    mail: ["send"],
    notes: ["write"],
    quiet: ["read"],
  };
  const snapshots: PluginsSnapshot[] = [];
  const w = workspace({ onChange: (snapshot) => void snapshots.push(snapshot) });
  for (const name of Object.keys(tools)) {
    await w.install(name, { version: "1.0.0", servers: http(toolServer(() => tools[name])) });
    if (name !== "quiet") await w.pool.listTools({ plugin: name, server: "api" });
  }
  await w.run();
  const grant = w.grants.get({ plugin: "mail", server: "api" });
  const checksOnly = snapshots.length;

  // Nothing changed, so only the marketplace check is announced.
  await w.run();
  expect(snapshots.length).toBe(checksOnly + 1);

  tools.mail = ["reply", "send"];
  tools.notes = undefined;
  await w.run();
  expect(savedTools(w, "mail")).toEqual(["reply", "send"]);
  expect(savedTools(w, "notes")).toEqual(["write"]);
  expect(snapshots.at(-1)!.plugins[0]!.mcpServers[0]!.cachedTools).toEqual(["reply", "send"]);
  // Same grant and nothing torn down, so subagents and subscriptions carry on.
  expect(w.grants.get({ plugin: "mail", server: "api" })?.id).toBe(grant!.id);
  expect(w.invalidated).toEqual([]);
  // A server nobody has used yet is left alone.
  expect(savedTools(w, "quiet")).toBeUndefined();

  tools.notes = ["erase"];
  await w.run();
  expect(savedTools(w, "notes")).toEqual(["erase"]);
});

test("a plugin that was signed in to but never listed its tools gets them once its server is back", async () => {
  let tools: string[] | undefined;
  const w = workspace();
  const url = toolServer(() => tools);
  await w.install("mail", { version: "1.0.0", servers: http(url) });
  const id = { plugin: "mail", server: "api" };
  const signIn = new OverseerMcpOAuthProvider({
    stateDirectory: w.stateDirectory,
    id,
    serverUrl: url,
    interactive: true,
  });
  await signIn.saveTokens({ access_token: "access", token_type: "Bearer" });

  await w.run();
  expect((await w.summary("mail")).mcpServers[0]).toMatchObject({
    oauthStatus: "connected",
    cachedToolCount: 0,
    unreachable: expect.stringContaining("503"),
  });

  tools = ["send"];
  await w.run();
  expect(savedTools(w, "mail")).toEqual(["send"]);
  expect((await w.summary("mail")).mcpServers[0]!.unreachable).toBeUndefined();
});

test("a plugin without a sign-in whose first listing failed gets its tools once its server is back", async () => {
  let tools: string[] | undefined;
  const w = workspace();
  await w.install("mail", { version: "1.0.0", servers: http(toolServer(() => tools)) });
  await expect(w.pool.listTools({ plugin: "mail", server: "api" })).rejects.toThrow("503");
  tools = ["send"];
  await w.run();
  expect(savedTools(w, "mail")).toEqual(["send"]);
});

test("knows which plugins ask before they send, also from an older saved list or after an update", async () => {
  const snapshots: PluginsSnapshot[] = [];
  const w = workspace({ onChange: (snapshot) => void snapshots.push(snapshot) });
  const mail = { plugin: "mail", server: "api" };
  const servers = http(toolServer(() => ["send_draft"]));
  await w.install("mail", { version: "1.0.0", servers });
  await w.manager.setPermissionTier({ plugin: "mail", permissionTier: "allow_low_risk" });
  await w.pool.listTools(mail);
  const asks = [{ name: "mail", draftsFreely: true }];
  expect(await w.manager.approvedSenders()).toEqual(asks);

  // A list saved before sending was noted in it, of tools that have not changed.
  const { toolsRevision, tools } = w.ledger.plugins.getCachedTools("mail", "api")!;
  const older = tools.map(({ sendsMessage: _sends, ...tool }) => tool);
  w.ledger.plugins.saveCachedTools("mail", "api", toolsRevision, older);
  expect(await w.manager.approvedSenders()).toEqual([]);
  const announced = snapshots.length;
  await w.manager.refreshTools();
  expect(await w.manager.approvedSenders()).toEqual(asks);
  expect(snapshots).toHaveLength(announced + 1);

  w.publish("mail", { version: "1.1.0", servers });
  await w.update("mail");
  await until(async () => (await w.manager.approvedSenders()).length);

  await w.manager.setPermissionTier({ plugin: "mail", permissionTier: "ask" });
  expect(await w.manager.approvedSenders()).toEqual([{ name: "mail", draftsFreely: false }]);
  await w.manager.setPermissionTier({ plugin: "mail", permissionTier: "full_access" });
  expect(await w.manager.approvedSenders()).toEqual([]);
});

test("checking for changed tools leaves a running subagent's connection alone", async () => {
  let running = true;
  let tools = ["send"];
  const w = workspace({ busyReason: () => (running ? "Running." : undefined) });
  await w.install("mail", { version: "1.0.0", servers: http(toolServer(() => tools)) });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  tools = ["reply", "send"];
  await w.run();
  expect(w.pool.activeConnectionCount()).toBe(1);
  expect(savedTools(w, "mail")).toEqual(["send"]);
  running = false;
  await w.run(MINUTE);
  expect(savedTools(w, "mail")).toEqual(["reply", "send"]);
});

test("checking for changed tools waits for a tool call, even one waiting for approval", async () => {
  let tools = ["send"];
  const w = workspace();
  await w.install("mail", { version: "1.0.0", servers: http(toolServer(() => tools)) });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  const approval = Promise.withResolvers<boolean>();
  const call = w.pool.callTool(
    { plugin: "mail", server: "api" },
    "send",
    {},
    { authorize: () => approval.promise },
  );
  tools = ["reply", "send"];
  await w.run();
  expect(savedTools(w, "mail")).toEqual(["send"]);
  approval.resolve(true);
  expect((await call).text).toBe("sent");
  await w.run(MINUTE);
  expect(savedTools(w, "mail")).toEqual(["reply", "send"]);
});

test("does not interrupt a tool call, including one waiting for approval", async () => {
  const url = toolServer();
  const servers = http(url);
  const w = workspace();
  await w.install("mail", { version: "1.0.0", servers });
  w.publish("mail", { version: "1.1.0", servers });

  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<boolean>();
  const call = w.pool.callTool(
    { plugin: "mail", server: "api" },
    "send",
    {},
    {
      authorize: () => {
        asked.resolve();
        return answer.promise;
      },
    },
  );
  await asked.promise;
  await w.run();
  expect((await w.summary("mail")).pendingUpdate?.state).toBe("waiting");
  // The Update button does not cut it off either.
  await expect(w.update("mail")).rejects.toThrow("in use");

  answer.resolve(true);
  expect((await call).text).toBe("sent");
  await w.run(MINUTE);
  const updated = await w.summary("mail");
  expect(updated.version).toBe("1.1.0");
  // The new version's tools are ready before anyone asks for them.
  expect(updated.mcpServers[0]!.cachedToolCount).toBe(1);
});

/** A server that answers what it is asked for only once `open` is called. */
function slowToolServer(tools: string[]) {
  const asked = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const url = toolServer(async () => {
    asked.resolve();
    await gate.promise;
    return tools;
  });
  cleanups.push(() => gate.resolve());
  return { servers: http(url), asked: asked.promise, open: gate.resolve };
}

test("an update does not wait for the tools that Overseer is still loading from the last one", async () => {
  const w = workspace();
  await w.install("mail");
  const slow = slowToolServer(["send"]);
  w.publish("mail", { version: "1.1.0", servers: slow.servers });
  await w.update("mail");
  await slow.asked;

  w.publish("mail", { version: "1.2.0", servers: http(toolServer(() => ["reply"])) });
  await w.update("mail");
  expect((await w.summary("mail")).version).toBe("1.2.0");
  await until(() => savedTools(w, "mail"));
  // What the old version's server says after all is not mistaken for the new version's tools.
  slow.open();
  await w.pool.close();
  expect(savedTools(w, "mail")).toEqual(["reply"]);
});

test("an update does not wait for a server that is slow to end the session of the hourly look", async () => {
  const w = workspace();
  const ending = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  cleanups.push(() => gate.resolve());
  const servers = http(
    toolServer(() => ["send"], {
      onSessionEnd: () => {
        ending.resolve();
        return gate.promise;
      },
    }),
  );
  await w.install("mail", { version: "1.0.0", servers });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  const look = w.manager.refreshTools();
  await ending.promise;

  w.publish("mail", { version: "1.1.0", servers: http(toolServer(() => ["reply"])) });
  // The old server does not answer before the test is over.
  await arrival(w.update("mail"), "the update");
  await arrival(look, "the hourly look");
  await until(() => savedTools(w, "mail"));
  expect(savedTools(w, "mail")).toEqual(["reply"]);
});

test("an update does not wait for the hourly look at a server's tools", async () => {
  const w = workspace();
  let server = Promise.resolve(["send"]);
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string[]>();
  cleanups.push(() => answer.resolve([]));
  const servers = http(
    toolServer(() => {
      if (server === answer.promise) asked.resolve();
      return server;
    }),
  );
  await w.install("mail", { version: "1.0.0", servers });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  server = answer.promise;
  const look = w.manager.refreshTools();
  await asked.promise;

  server = Promise.resolve(["reply"]);
  w.publish("mail", { version: "1.1.0", servers });
  await w.update("mail");
  expect((await w.summary("mail")).version).toBe("1.1.0");
  await look;
  await until(() => savedTools(w, "mail"));
  expect(savedTools(w, "mail")).toEqual(["reply"]);
});

/** Work of Overseer's own that uses the plugin until the test ends it. */
function backgroundWork(w: ReturnType<typeof workspace>, plugin: string) {
  const work = Promise.withResolvers<void>();
  cleanups.push(() => work.resolve());
  void w.pool.inBackground(plugin, new AbortController().signal, () => work.promise);
  return { end: work.resolve };
}

test("an update that waits too long for background work is refused", async () => {
  const w = workspace({ backgroundWorkMs: 1 });
  await w.install("mail");
  backgroundWork(w, "mail");
  w.publish("mail", { version: "1.1.0" });
  await expect(w.update("mail")).rejects.toThrow("The plugin is in use");
  expect((await w.summary("mail")).version).toBe("1.0.0");
});

test("a failed update does not leave the old version without the tools it was still loading", async () => {
  const w = workspace();
  await w.install("mail");
  const slow = slowToolServer(["send"]);
  w.publish("mail", { version: "1.1.0", servers: slow.servers });
  await w.update("mail");
  await slow.asked;

  const { evict } = w.pool;
  spyOn(w.pool, "evict").mockImplementationOnce(async (id) => {
    await evict.call(w.pool, id);
    throw new Error("The disk is full.");
  });
  w.publish("mail", { version: "1.2.0" });
  await expect(w.update("mail")).rejects.toThrow("The disk is full.");
  slow.open();
  await until(() => savedTools(w, "mail"));
  expect(savedTools(w, "mail")).toEqual(["send"]);
  expect((await w.summary("mail")).version).toBe("1.1.0");
});

test("a call that starts while an update waits for background work still stops the swap", async () => {
  let call: string | undefined;
  const w = workspace({ busyReason: () => call });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  const work = backgroundWork(w, "mail");
  const { backgroundWorkDone } = w.pool;
  spyOn(w.pool, "backgroundWorkDone").mockImplementation((...args) => {
    call = "In a call.";
    work.end();
    return backgroundWorkDone.apply(w.pool, args);
  });

  await w.run();
  expect(await w.summary("mail")).toMatchObject({
    version: "1.0.0",
    pendingUpdate: { state: "waiting", reason: "In a call." },
  });
  expect(w.invalidated).toEqual([]);
});

test("an update lets a lookup that is in progress finish", async () => {
  const w = workspace();
  const slow = slowToolServer(["send"]);
  await w.install("mail", { version: "1.0.0", servers: slow.servers });
  // It gets as far as learning that the tool may change something.
  const lookup = expect(
    w.pool.callReadOnlyTool({ plugin: "mail", server: "api" }, "send", {}),
  ).rejects.toThrow("readOnlyHint");
  await slow.asked;
  const { backgroundWorkDone } = w.pool;
  spyOn(w.pool, "backgroundWorkDone").mockImplementation((...args) => {
    slow.open();
    return backgroundWorkDone.apply(w.pool, args);
  });

  w.publish("mail", { version: "1.1.0" });
  await w.update("mail");
  await lookup;
  expect((await w.summary("mail")).version).toBe("1.1.0");
});

test("one broken package keeps its old version and does not hold up the others", async () => {
  const w = workspace();
  await w.install("bad");
  await w.install("good");
  await w.install("stale");
  await w.install("ahead");
  w.publish("bad", { version: "1.1.0", manifest: "{broken" });
  w.publish("good", { version: "1.1.0" });
  w.publish("stale", { version: "1.1.0", packageVersion: "1.0.0" });
  w.publish("ahead", { version: "1.1.0", packageVersion: "3.0.0" });

  await w.run();

  expect((await w.summary("good")).version).toBe("1.1.0");
  expect(await w.summary("bad")).toMatchObject({
    version: "1.0.0",
    enabled: true,
    pendingUpdate: { version: "1.1.0", state: "failed" },
  });
  expect((await w.summary("stale")).pendingUpdate?.reason).toContain("its package is v1.0.0");
  // Only the version the marketplace lists goes in unattended.
  expect(await w.summary("ahead")).toMatchObject({
    version: "1.0.0",
    pendingUpdate: { version: "1.1.0", state: "failed" },
  });
  expect(w.grants.get({ plugin: "bad", server: "api" })?.invalidated).toBe(0);
  expect(w.invalidated).not.toContain("bad");

  // A fixed release goes in on the next check.
  w.publish("bad", { version: "1.1.1" });
  await w.run();
  expect((await w.summary("bad")).version).toBe("1.1.1");
});

test("an update that cannot run leaves the old version and its approvals alone", async () => {
  const { w, servers, approvals } = await secretWorkspace();
  w.publish("mail", {
    version: "1.1.0",
    servers: { api: { type: "stdio", command: "overseer-no-such-command" } },
  });
  await w.run();
  const mail = await w.summary("mail");
  expect(mail).toMatchObject({ version: "1.0.0", enabled: true });
  expect(mail.pendingUpdate).toMatchObject({ version: "1.1.0", state: "failed" });
  expect(mail.pendingUpdate!.reason).toContain("executable could not be resolved");
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });
  expect(w.grants.get({ plugin: "mail", server: "api" })?.invalidated).toBe(0);
  expect(w.invalidated).toEqual([]);

  w.publish("mail", { version: "1.2.0", servers });
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.2.0");
});

test("a tool call that arrives during the swap runs on the new version", async () => {
  const servers = http(toolServer());
  let updating = false;
  let call: Promise<string> | undefined;
  const w = workspace({
    // Runs while the old version is being torn down.
    onPluginInvalidated: () => {
      if (updating)
        call ??= w.pool
          .callTool({ plugin: "mail", server: "api" }, "send", {}, { authorize: () => true })
          .then(({ text }) => text);
    },
  });
  await w.install("mail", { version: "1.0.0", servers });
  updating = true;
  w.publish("mail", { version: "1.1.0", servers });
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(await call!).toBe("sent");
});

test("a withdrawn or redirected update disappears with the snapshot that says so", async () => {
  const snapshots: PluginsSnapshot[] = [];
  const w = workspace({
    busyReason: () => "In a call.",
    onChange: (snapshot) => void snapshots.push(snapshot),
  });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  await w.run();
  const pending = () => snapshots.at(-1)!.plugins[0]!.pendingUpdate;
  expect(pending()).toBeDefined();

  w.publish("mail", { version: "1.0.0" });
  await w.manager.refreshMarketplace("heliasar");
  expect(pending()).toBeUndefined();

  w.publish("mail", { version: "1.1.0" });
  await w.run();
  expect(pending()).toBeDefined();
  const other = workspace();
  other.publish("mail", { version: "1.1.0" });
  w.pointBuiltinAt(other.marketplace);
  await w.manager.refreshMarketplace("heliasar");
  expect(pending()).toBeUndefined();
  const listed = snapshots.at(-1)!.marketplaces.find((mp) => mp.id === "heliasar")!;
  expect(listed.plugins[0]!.updateAvailable).toBeUndefined();
});

test("puts back a plugin whose replacement was cut off", async () => {
  const w = workspace();
  const names = ["moved", "swapped", "saved", "again", "removed"];
  for (const name of names) await w.install(name);
  /** Leave the files as a crash would: the old version set aside, perhaps the new one in place. */
  const cutOff = (name: string, { swapped = false, suffix = "" } = {}) => {
    const backup = `.overseer-backup-${name}${suffix}`;
    mkdirSync(join(w.pluginsRoot, backup));
    w.ledger.plugins.startReplacement(name, backup);
    renameSync(join(w.pluginsRoot, name), join(w.pluginsRoot, backup, name));
    if (!swapped) return;
    w.publish(name, { version: "1.1.0" });
    cpSync(join(w.marketplace, name), join(w.pluginsRoot, name), { recursive: true });
  };
  cutOff("moved");
  cutOff("swapped", { swapped: true });
  cutOff("saved", { swapped: true });
  w.ledger.plugins.finishReplacement("saved");
  // A later replacement finished, or the plugin was uninstalled, before the next start.
  cutOff("again", { swapped: true });
  await w.manager.install(
    { marketplaceId: "heliasar", plugin: "again", replace: true },
    { allowLocalPaths: true },
  );
  cutOff("removed", { swapped: true });
  await w.manager.uninstall({ plugin: "removed" });

  await recoverInterruptedReplacements(w.pluginsRoot, w.ledger.plugins);

  expect(readdirSync(w.pluginsRoot).toSorted()).toEqual(["again", "moved", "saved", "swapped"]);
  const versions = (await w.manager.snapshot()).plugins.map((p) => [p.name, p.version]);
  expect(Object.fromEntries(versions)).toEqual({
    again: "1.1.0",
    moved: "1.0.0",
    saved: "1.1.0",
    swapped: "1.0.0",
  });
  // The restored version is still offered its update.
  await w.manager.refreshMarketplace("heliasar");
  expect((await w.manager.availableUpdates()).map(({ plugin }) => plugin)).toEqual(["swapped"]);
});

test("the old version stays on record as the one to restore until the new one is saved", async () => {
  const w = workspace();
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  const store = w.ledger.plugins;
  const save = store.upsertInstallation.bind(store);
  store.upsertInstallation = () => {
    throw new Error("disk full");
  };
  await w.run();
  expect(store.unfinishedReplacement("mail")).toStartWith(".overseer-backup-");
  expect(await w.summary("mail")).toMatchObject({ version: "1.0.0", enabled: true });
  expect(w.grants.get({ plugin: "mail", server: "api" })?.invalidated).toBe(0);

  store.upsertInstallation = save;
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(store.unfinishedReplacement("mail")).toBeUndefined();
});

test("an update never installs a plugin that was removed or replaced meanwhile", async () => {
  const w = workspace();
  await w.install("mail");
  await w.install("notes");
  w.publish("mail", { version: "1.1.0" });
  w.publish("notes", { version: "1.1.0" });
  await w.manager.refreshMarketplace("heliasar");

  const uninstalled = w.manager.uninstall({ plugin: "mail" });
  await expect(w.update("mail")).rejects.toThrow("no longer installed");
  await uninstalled;

  const local = join(w.dir, "notes");
  cpSync(join(w.marketplace, "notes"), local, { recursive: true });
  const manifest = join(local, "plugin.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace("1.1.0", "1.0.5"));
  const replaced = w.manager.install({ source: local, replace: true }, { allowLocalPaths: true });
  await expect(w.update("notes")).rejects.toThrow("no longer installed from this marketplace");
  await replaced;

  const { plugins } = await w.manager.snapshot();
  expect(plugins.map((p) => [p.name, p.version])).toEqual([["notes", "1.0.5"]]);
});

test("a disabled plugin is not updated to a version that could not be enabled", async () => {
  const w = workspace();
  await w.install("mail");
  await w.manager.setEnabled({ plugin: "mail", enabled: false });
  w.publish("mail", {
    version: "1.1.0",
    servers: { api: { type: "stdio", command: "overseer-no-such-command" } },
  });
  await w.run();
  expect(await w.summary("mail")).toMatchObject({
    version: "1.0.0",
    enabled: false,
    pendingUpdate: { state: "failed" },
  });
});

test.each([
  ["a server it cannot read", { api: { type: "streamable-http", url: "not a url" } }],
  ["servers it cannot read", "broken"],
])("an update that describes %s keeps the working version", async (_, servers) => {
  const w = workspace();
  await w.install("mail");
  w.publish("mail", { version: "1.1.0", servers: servers as Record<string, unknown> });
  await w.run();
  const mail = await w.summary("mail");
  expect(mail).toMatchObject({ version: "1.0.0", pendingUpdate: { state: "failed" } });
  expect(mail.mcpServers.map(({ name }) => name)).toEqual(["api"]);
  expect(w.grants.get({ plugin: "mail", server: "api" })?.invalidated).toBe(0);
  expect(w.invalidated).toEqual([]);
});

test("removing a server on purpose is fine even when another was never supported", async () => {
  const w = workspace();
  const { api } = http("https://mail.example.test/mcp");
  const extra = http("https://extra.example.test/mcp").api;
  const legacy = { type: "sse", url: "https://old.example.test/sse" };
  await w.install("mail", { version: "1.0.0", servers: { api, extra, legacy } });
  w.publish("mail", { version: "1.1.0", servers: { api, legacy } });
  await w.run();
  const mail = await w.summary("mail");
  expect(mail.version).toBe("1.1.0");
  expect(mail.mcpServers.map(({ name }) => name)).toEqual(["api"]);
});

test("a listing withdrawn after the check stops the update, automatically and by hand", async () => {
  const w = workspace();
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  await w.manager.refreshMarketplace("heliasar");
  expect((await w.manager.availableUpdates()).length).toBe(1);

  // The listing goes back while the newer package is still there.
  w.publish("mail", { version: "1.0.0", packageVersion: "1.1.0" });
  expect(await w.manager.autoUpdate("mail")).toBe("failed");
  expect((await w.summary("mail")).version).toBe("1.0.0");

  w.publish("mail", { version: "0.9.0" });
  await expect(w.update("mail")).rejects.toThrow("no longer has a newer version");
  expect((await w.summary("mail")).version).toBe("1.0.0");
});

test("Update waits its turn behind an automatic update and never interrupts a call", async () => {
  let inCall = true;
  const w = workspace({ busyReason: () => (inCall ? "In a call." : undefined) });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  await w.manager.refreshMarketplace("heliasar");
  await expect(w.update("mail")).rejects.toThrow("in use");
  expect(w.invalidated).toEqual([]);

  inCall = false;
  const automatic = w.manager.autoUpdate("mail");
  await expect(w.update("mail")).rejects.toThrow("It stays on v1.1.0");
  expect(await automatic).toBe("updated");
  // Torn down once, before and after the one swap.
  expect(w.invalidated).toEqual(["mail", "mail"]);
});

test("a tool listing that arrives during the swap describes the new version", async () => {
  const servers = http(toolServer());
  let updating = false;
  let listing: Promise<unknown> | undefined;
  let settled = false;
  let settledDuringSwap = false;
  const w = workspace({
    onPluginInvalidated: async () => {
      if (!updating || listing) return;
      listing = w.pool.listTools({ plugin: "mail", server: "api" }).finally(() => (settled = true));
      await Bun.sleep(5);
      settledDuringSwap = settled;
    },
  });
  await w.install("mail", { version: "1.0.0", servers });
  await w.pool.listTools({ plugin: "mail", server: "api" });
  updating = true;
  w.publish("mail", { version: "1.1.0", servers });
  await w.run();
  await listing;
  expect(settledDuringSwap).toBe(false);
});

test("does not ask an unreachable marketplace again to install what it listed before", async () => {
  let online = true;
  const attempts: number[] = [];
  let now = 0;
  const updater = new PluginAutoUpdater({
    stateStore: {
      listMarketplaces: () =>
        [
          { id: "mp", url: "https://github.com/a/b", checkError: online ? null : "Offline." },
        ] as never,
    },
    manager: {
      refreshMarketplace: async () => {
        if (!online) throw new Error("offline");
        return undefined as never;
      },
      availableUpdates: async () => [{ plugin: "mail", marketplaceId: "mp", version: "1.1.0" }],
      autoUpdate: async () => {
        attempts.push(now / MINUTE);
        return "waiting" as const;
      },
      refreshTools: async () => [],
    },
    now: () => now,
  });
  await updater.runDue();
  // Pressing Refresh can fail between scheduled checks too.
  online = false;
  for (now = MINUTE; now < 70 * MINUTE; now += MINUTE) await updater.runDue();
  expect(attempts).toEqual([0]);
  online = true;
  await updater.runDue();
  expect(attempts).toEqual([0, 70]);
  await updater.close();
});

test("backs off while a marketplace is unreachable and recovers on its own", async () => {
  let online = false;
  const checks: number[] = [];
  let now = 0;
  const updater = new PluginAutoUpdater({
    stateStore: {
      listMarketplaces: () => [{ id: "mp", url: "https://github.com/a/b" }] as never,
    },
    manager: {
      refreshMarketplace: async () => {
        checks.push(now / MINUTE);
        if (!online) throw new Error("offline");
        return undefined as never;
      },
      availableUpdates: async () => [],
      autoUpdate: async () => "current" as const,
      refreshTools: async () => [],
    },
    now: () => now,
  });
  for (; now < 200 * MINUTE; now += MINUTE) await updater.runDue();
  expect(checks).toEqual([0, 5, 15, 35, 75, 135, 195]);

  online = true;
  checks.length = 0;
  for (; now < 400 * MINUTE; now += MINUTE) await updater.runDue();
  expect(checks).toEqual([255, 315, 375]);
  await updater.close();
});

test("a failed check keeps the last catalog and says why", async () => {
  const w = workspace();
  await w.install("mail");
  await w.run();
  rmSync(join(w.marketplace, "marketplace.json"));
  await w.run();
  const listed = (await w.manager.snapshot()).marketplaces.find((mp) => mp.id === "heliasar")!;
  expect(listed.checkError).toContain("no readable marketplace.json");
  expect(listed.plugins.map((entry) => entry.name)).toEqual(["mail"]);
  expect(listed.checkedAt! > listed.refreshedAt!).toBe(true);
});
