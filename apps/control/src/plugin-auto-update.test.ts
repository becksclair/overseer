import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "./ledger.ts";
import { OnePasswordSecretPlane } from "./onepassword-secrets.ts";
import { PLUGIN_UPDATE_CHECK_MS, PluginAutoUpdater } from "./plugin-auto-update.ts";
import { PluginManager, type PluginManagerOptions } from "./plugin-manager.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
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
    stateStore: {
      listMarketplaces: () => ledger.plugins.listMarketplaces().filter((m) => !m.builtin),
    },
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
  const install = async (name: string, release: Published = { version: "1.0.0" }) => {
    publish(name, release);
    await manager.upsertMarketplace(
      { id: "local", name: "Local", url: marketplace },
      { allowLocalPaths: true },
    );
    await manager.install({ marketplaceId: "local", plugin: name }, { allowLocalPaths: true });
    invalidated.length = 0;
  };
  const summary = async (name: string) =>
    (await manager.snapshot()).plugins.find((plugin) => plugin.name === name)!;
  const run = async (advanceMs = PLUGIN_UPDATE_CHECK_MS) => {
    now += advanceMs;
    await updater.runDue();
  };
  return {
    dir,
    marketplace,
    pluginsRoot,
    ledger,
    grants,
    pool,
    manager,
    updater,
    invalidated,
    errors,
    publish,
    install,
    summary,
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
  const listed = (await w.manager.snapshot()).marketplaces.find((mp) => mp.id === "local")!;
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
  await w.manager.upsertMarketplace(
    { id: "local", name: "Local", url: other.marketplace },
    { allowLocalPaths: true },
  );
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
  await w.manager.install(
    { marketplaceId: "local", plugin: "mail", replace: true },
    { allowLocalPaths: false },
  );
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
])("holds a version with %s until the owner approves it", async (_, servers) => {
  const w = workspace();
  await w.install("mail");
  const before = w.grants.get({ plugin: "mail", server: "api" });
  w.publish("mail", { version: "1.1.0", servers });

  await w.run();

  expect(await w.summary("mail")).toMatchObject({
    version: "1.0.0",
    enabled: true,
    pendingUpdate: { version: "1.1.0", state: "needs_approval" },
  });
  // Nothing was torn down for an update that did not happen.
  expect(w.invalidated).toEqual([]);
  expect(w.grants.get({ plugin: "mail", server: "api" })).toEqual(before);

  await w.manager.install(
    { marketplaceId: "local", plugin: "mail", replace: true },
    { allowLocalPaths: false },
  );
  const approved = await w.summary("mail");
  expect(approved.version).toBe("1.1.0");
  expect(approved.pendingUpdate).toBeUndefined();
});

test("holds a plugin that runs a local command even when its declaration is identical", async () => {
  const w = workspace();
  const servers = { api: { type: "stdio", command: "true" } };
  await w.install("tool", { version: "1.0.0", servers });
  w.publish("tool", { version: "1.1.0", servers });
  await w.run();
  expect((await w.summary("tool")).pendingUpdate?.state).toBe("needs_approval");
});

test("does not re-approve a server connection that lost its approval", async () => {
  const w = workspace();
  await w.install("mail");
  const id = { plugin: "mail", server: "api" };
  w.grants.invalidate(id, w.grants.get(id)!);
  w.publish("mail", { version: "1.1.0" });
  await w.run();
  expect((await w.summary("mail")).pendingUpdate?.state).toBe("needs_approval");
  expect(w.grants.get(id)?.invalidated).toBe(1);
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
  const update = () =>
    w.manager.install(
      { marketplaceId: "local", plugin: "mail", replace: true },
      { allowLocalPaths: false },
    );
  return { w, url, servers, approvals, update };
}

test("1Password approvals survive an automatic and a manual update, and end with an uninstall", async () => {
  const { w, servers, approvals, update } = await secretWorkspace();
  const approved = { "mail/api": [SECRET] };

  w.publish("mail", { version: "1.1.0", servers });
  await w.run();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(await approvals()).toEqual(approved);

  w.publish("mail", { version: "1.2.0", servers });
  await update();
  const updated = await w.summary("mail");
  expect(updated.version).toBe("1.2.0");
  expect(updated.mcpServers[0]!.allowedSecretReferences).toEqual([SECRET]);
  expect(await approvals()).toEqual(approved);

  await w.manager.uninstall({ plugin: "mail" });
  expect(await approvals()).toEqual({});
});

test("a secret the new version adds stays unapproved while the approved one is kept", async () => {
  const { w, url, approvals, update } = await secretWorkspace();
  const added = "op://Agents/Mail/second";
  w.publish("mail", {
    version: "1.1.0",
    servers: withSecrets(url, { "X-Token": SECRET, "X-Second": added }),
  });

  // The server cannot connect without the new secret, so the working version stays for now.
  await w.run();
  const held = await w.summary("mail");
  expect(held.version).toBe("1.0.0");
  expect(held.pendingUpdate).toMatchObject({ state: "needs_approval" });
  expect(held.pendingUpdate!.reason).toContain("another 1Password secret");

  await update();
  const [server] = (await w.summary("mail")).mcpServers;
  expect(server!.secretReferences).toEqual([SECRET, added]);
  expect(server!.allowedSecretReferences).toEqual([SECRET]);
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });
});

test("an approved secret never follows a server to a new address", async () => {
  const { w, approvals, update } = await secretWorkspace();
  w.publish("mail", {
    version: "1.1.0",
    servers: withSecrets("https://other.example.test/mcp", { "X-Token": SECRET }),
  });
  await w.run();
  expect((await w.summary("mail")).pendingUpdate?.state).toBe("needs_approval");
  expect(await approvals()).toEqual({ "mail/api": [SECRET] });

  await update();
  expect((await w.summary("mail")).version).toBe("1.1.0");
  expect(await approvals()).toEqual({});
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

test("does not interrupt a tool call, including one waiting for approval", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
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
            ? { tools: [{ name: "send", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "sent" }] };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    },
  });
  cleanups.push(() => server.stop(true));
  const servers = http(`http://127.0.0.1:${server.port}/mcp`);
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

  answer.resolve(true);
  expect((await call).text).toBe("sent");
  await w.run(MINUTE);
  const updated = await w.summary("mail");
  expect(updated.version).toBe("1.1.0");
  // The new version's tools are ready before anyone asks for them.
  expect(updated.mcpServers[0]!.cachedToolCount).toBe(1);
});

test("one broken package keeps its old version and does not hold up the others", async () => {
  const w = workspace();
  await w.install("bad");
  await w.install("good");
  await w.install("stale");
  w.publish("bad", { version: "1.1.0", manifest: "{broken" });
  w.publish("good", { version: "1.1.0" });
  w.publish("stale", { version: "1.1.0", packageVersion: "1.0.0" });

  await w.run();

  expect((await w.summary("good")).version).toBe("1.1.0");
  expect(await w.summary("bad")).toMatchObject({
    version: "1.0.0",
    enabled: true,
    pendingUpdate: { version: "1.1.0", state: "failed" },
  });
  expect((await w.summary("stale")).pendingUpdate?.reason).toContain("its package is v1.0.0");
  expect(w.grants.get({ plugin: "bad", server: "api" })?.invalidated).toBe(0);
  expect(w.invalidated).not.toContain("bad");

  // A fixed release goes in on the next check.
  w.publish("bad", { version: "1.1.1" });
  await w.run();
  expect((await w.summary("bad")).version).toBe("1.1.1");
});

test("forgets a pending version the marketplace withdrew", async () => {
  const w = workspace({ busyReason: () => "In a call." });
  await w.install("mail");
  w.publish("mail", { version: "1.1.0" });
  await w.run();
  expect((await w.summary("mail")).pendingUpdate).toBeDefined();
  w.publish("mail", { version: "1.0.0" });
  await w.run();
  expect((await w.summary("mail")).pendingUpdate).toBeUndefined();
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
  rmSync(join(w.marketplace, "marketplace.json"));
  await w.run();
  const listed = (await w.manager.snapshot()).marketplaces.find((mp) => mp.id === "local")!;
  expect(listed.checkError).toContain("no readable marketplace.json");
  expect(listed.plugins.map((entry) => entry.name)).toEqual(["mail"]);
  expect(listed.checkedAt! > listed.refreshedAt!).toBe(true);
});
