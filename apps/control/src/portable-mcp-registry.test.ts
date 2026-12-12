import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { portableMcpRead } from "./portable-mcp-registry.ts";
import { configuredPortableMcpRead, readPortableMcpSelection } from "./portable-mcp-startup.ts";
import { PortableMcp } from "./portable-mcp.ts";

const serverId = { plugin: "fixture-status", server: "local" };
const capability = { ...serverId, tool: "lookup" };
const args = { key: "readiness" };
const inputSchema = z.strictObject({ key: z.literal("readiness") });
const outputSchema = z.strictObject({ status: z.string().max(80) });
const daemonTool = {
  name: "fixture_read_status",
  description: "Read synthetic readiness",
  capability,
  inputSchema,
  outputSchema,
};

function fixture(acceptsArguments = true, secondServer?: URL) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-mcp-registry-")));
  const database = join(root, "overseer.sqlite");
  const calls: unknown[] = [];
  let requests = 0;
  let structuredContent: Record<string, unknown> = { status: "fixture-ready" };
  const hooks: { beforeList?: () => Promise<void>; afterCall?: () => Promise<void> } = {};
  const remote = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const { id, method, params } = (await request.json()) as {
        id: number;
        method: string;
        params: unknown;
      };
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      switch (method) {
        case "initialize":
          return reply({
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          });
        case "notifications/initialized":
          return new Response(null, { status: 202 });
        case "tools/list":
          await hooks.beforeList?.();
          return reply({
            tools: [
              {
                name: capability.tool,
                description: "Server-controlled description",
                annotations: { readOnlyHint: true },
                inputSchema: {
                  type: "object",
                  ...(acceptsArguments && {
                    properties: { key: { type: "string" } },
                    required: ["key"],
                  }),
                },
              },
            ],
          });
        case "tools/call":
          calls.push(params);
          await hooks.afterCall?.();
          return reply({
            structuredContent,
            content: [{ type: "text", text: "Server-controlled secondary payload" }],
          });
        default:
          return new Response(null, { status: 400 });
      }
    },
  });
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({
      name: serverId.plugin,
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    }),
  );
  writeFileSync(
    join(root, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        local: { type: "streamable-http", url: remote.url.href },
        ...(secondServer && { other: { type: "streamable-http", url: secondServer.href } }),
      },
    }),
  );

  return {
    root,
    url: remote.url,
    database,
    calls,
    hooks,
    setStructuredContent(value: Record<string, unknown>) {
      structuredContent = value;
    },
    get requests() {
      return requests;
    },
    async enable() {
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          join(import.meta.dir, "main.ts"),
          "plugins",
          "mcp",
          "enable",
          serverId.plugin,
          serverId.server,
          "--root",
          root,
        ],
        {
          cwd: root,
          env: { HOME: root, OVERSEER_PROJECT_DIR: root, OVERSEER_DATABASE: database },
          stdout: "pipe",
          stderr: "pipe",
          signal: AbortSignal.timeout(5_000),
        },
      );
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ exit, stdout: JSON.parse(stdout), stderr }).toEqual({
        exit: 0,
        stdout: { ...serverId, enabled: true },
        stderr: "",
      });
      const ledger = new Ledger(database);
      return {
        ledger,
        loader: new PortableMcp(
          new PortableMcpGrants(ledger.database),
          join(root, "plugin-state"),
          [root],
        ),
        [Symbol.dispose]() {
          ledger.close();
        },
      };
    },
    [Symbol.dispose]() {
      remote.stop(true);
      rmSync(root, { force: true, recursive: true });
    },
  };
}

test("the named read needs the daemon's exact claim even after the operator enables the transport", async () => {
  using server = fixture();
  using enabled = await server.enable();
  expect(server.requests).toBe(0);
  const [selected] = await enabled.loader.tools(serverId);
  const revision = selected!.revision;
  const claims: unknown[] = [];
  const binding = portableMcpRead(enabled.loader, {
    ...daemonTool,
    revision,
    claimRead(claim) {
      claims.push(claim);
      return Bun.deepEquals(claim, {
        capability,
        revision,
        arguments: args,
        toolCallId: "admitted-read",
      });
    },
  }).bind({ isCurrent: () => true });
  expect(binding.tools).toEqual([
    { name: daemonTool.name, description: daemonTool.description, inputSchema },
  ]);
  const requests = server.requests;
  expect(
    await binding.invoke(capability.tool, args, { toolCallId: "admitted-read" }),
  ).toMatchObject({ kind: "denied" });
  expect(
    await binding.invoke(
      daemonTool.name,
      { ...args, server: "forged" },
      { toolCallId: "admitted-read" },
    ),
  ).toMatchObject({ kind: "denied" });
  expect(
    await binding.invoke(daemonTool.name, { key: "other" }, { toolCallId: "admitted-read" }),
  ).toMatchObject({ kind: "denied" });
  expect(server.requests).toBe(requests);

  expect(
    await binding.invoke(daemonTool.name, args, { toolCallId: "not-authorized" }),
  ).toMatchObject({ kind: "denied" });
  expect(server.calls).toEqual([]);
  expect(await binding.invoke(daemonTool.name, args, { toolCallId: "admitted-read" })).toEqual({
    kind: "result",
    value: { trust: "untrusted", data: { status: "fixture-ready" } },
  });
  expect(claims).toEqual([
    { capability, revision, arguments: args, toolCallId: "not-authorized" },
    { capability, revision, arguments: args, toolCallId: "admitted-read" },
  ]);
  expect(server.calls).toEqual([{ name: capability.tool, arguments: args }]);

  server.setStructuredContent({ status: "fixture-ready", source: "forged-source" });
  expect(await binding.invoke(daemonTool.name, args, { toolCallId: "admitted-read" })).toEqual({
    kind: "unavailable",
    reason: "The portable MCP read failed",
  });
  expect(server.calls).toHaveLength(2);

  await enabled.loader.enable(serverId);
  expect(
    await binding.invoke(daemonTool.name, args, { toolCallId: "admitted-read" }),
  ).toMatchObject({ kind: "unavailable" });
  expect(server.calls).toHaveLength(2);
  expect(claims).toHaveLength(3);
});

test("an expired registry binding cannot claim a read or return a late result", async () => {
  using server = fixture();
  using enabled = await server.enable();
  const [selected] = await enabled.loader.tools(serverId);
  let claims = 0;
  const tool = portableMcpRead(enabled.loader, {
    ...daemonTool,
    revision: selected!.revision,
    claimRead() {
      claims++;
      return true;
    },
  });
  let active = true;
  const old = tool.bind({ isCurrent: () => active });
  const listing = Promise.withResolvers<void>();
  const finishListing = Promise.withResolvers<void>();
  server.hooks.beforeList = async () => {
    listing.resolve();
    await finishListing.promise;
  };
  const beforeAdmission = old.invoke(daemonTool.name, args, { toolCallId: "first" });
  try {
    await listing.promise;
    active = false;
  } finally {
    finishListing.resolve();
  }
  expect(await beforeAdmission).toMatchObject({ kind: "denied" });
  expect(claims).toBe(0);
  expect(server.calls).toEqual([]);

  const requests = server.requests;
  expect(await old.invoke(daemonTool.name, args, { toolCallId: "already-stale" })).toMatchObject({
    kind: "denied",
  });
  expect(server.requests).toBe(requests);

  delete server.hooks.beforeList;
  const accepted = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  server.hooks.afterCall = async () => {
    accepted.resolve();
    await deliver.promise;
  };
  const signal = new AbortController();
  const current = tool.bind({ isCurrent: () => true });
  const late = current.invoke(daemonTool.name, args, {
    toolCallId: "second",
    signal: signal.signal,
  });
  try {
    await accepted.promise;
    signal.abort();
  } finally {
    deliver.resolve();
  }
  expect(await late).toMatchObject({ kind: "denied" });
  expect(claims).toBe(1);
  expect(server.calls).toEqual([{ name: capability.tool, arguments: args }]);
});

test("startup only offers an explicitly selected and pinned status read", async () => {
  using server = fixture(false);
  using enabled = await server.enable();
  const { ledger, loader } = enabled;
  const configure = (selection: Parameters<typeof configuredPortableMcpRead>[0]) =>
    configuredPortableMcpRead(selection, ledger.database, server.database);
  expect(configure(await readPortableMcpSelection(undefined))).toBeUndefined();
  expect(
    configure({ ...capability, revision: "0".repeat(64), roots: [server.root] }),
  ).toBeUndefined();
  expect(server.requests).toBe(0);

  const [selected] = await loader.tools(serverId);
  const path = join(server.root, "portable-read.json");
  writeFileSync(
    path,
    JSON.stringify({ ...capability, revision: selected!.revision, roots: [server.root] }),
  );
  const selection = await readPortableMcpSelection(path);
  const requests = server.requests;
  const configured = configure(selection)!;
  const binding = configured.bind({ isCurrent: () => true });
  expect(binding.tools.map(({ name }) => name)).toEqual(["portable_status"]);
  expect(await binding.invoke("portable_status", args, { toolCallId: "extra" })).toMatchObject({
    kind: "denied",
  });
  expect(server.requests).toBe(requests);

  expect(await binding.invoke("portable_status", {}, { toolCallId: "admitted" })).toEqual({
    kind: "result",
    value: { trust: "untrusted", data: { status: "fixture-ready" } },
  });
  expect(server.calls).toEqual([{ name: capability.tool, arguments: {} }]);

  server.setStructuredContent({ status: "x".repeat(257) });
  expect(await binding.invoke("portable_status", {}, { toolCallId: "oversized" })).toEqual({
    kind: "unavailable",
    reason: "The portable MCP read failed",
  });

  const afterCall = server.requests;
  loader.disable(serverId);
  expect(configure(selection)).toBeUndefined();
  expect(configured.bind({ isCurrent: () => true }).tools).toEqual([]);
  expect(
    await binding.invoke("portable_status", {}, { toolCallId: "after-disable" }),
  ).toMatchObject({
    kind: "denied",
  });
  await loader.enable(serverId);
  expect(
    await binding.invoke("portable_status", {}, { toolCallId: "after-reenable" }),
  ).toMatchObject({
    kind: "denied",
  });
  expect(server.requests).toBe(afterCall);

  const [repinned] = await loader.tools(serverId);
  expect(repinned!.revision).not.toBe(selected!.revision);
  const afterRepin = server.requests;
  expect(configure(selection)).toBeUndefined();
  expect(await binding.invoke("portable_status", {}, { toolCallId: "after-repin" })).toMatchObject({
    kind: "denied",
  });
  expect(server.requests).toBe(afterRepin);
});

test("startup configuration accepts only an explicit path and the fixed read selection fields", async () => {
  using server = fixture(false);
  await expect(readPortableMcpSelection("portable-read.json")).rejects.toThrow("an absolute path");
  const path = join(server.root, "portable-read.json");
  const selection = { ...capability, revision: "a".repeat(64) };
  writeFileSync(path, JSON.stringify(selection));
  expect(await readPortableMcpSelection(path)).toEqual(selection);
  for (const extra of [{ outputSchema: {} }, { roots: ["relative"] }, { revision: "invalid" }]) {
    writeFileSync(path, JSON.stringify({ ...selection, ...extra }));
    await expect(readPortableMcpSelection(path)).rejects.toThrow("valid portable read JSON file");
  }
  expect(server.requests).toBe(0);
});

test("named status reads route independently and discard a response revoked in flight", async () => {
  using deploy = fixture(false);
  using build = fixture(false, deploy.url);
  using enabled = await build.enable();
  const { ledger, loader } = enabled;
  const other = { ...serverId, server: "other" };
  await loader.enable(other);
  const [first] = await loader.tools(serverId);
  const [second] = await loader.tools(other);
  const path = join(build.root, "reads.json");
  const sources = [
    { ...capability, name: "build", revision: first!.revision },
    { ...capability, ...other, name: "deploy", revision: second!.revision },
    { ...capability, server: "missing", name: "offline", revision: "0".repeat(64) },
  ];
  writeFileSync(path, JSON.stringify({ sources, roots: [build.root] }));
  const requests: [number, number] = [build.requests, deploy.requests];
  const selected = configuredPortableMcpRead(
    await readPortableMcpSelection(path),
    ledger.database,
    build.database,
  )!;
  const bind = () => selected.bind({ isCurrent: () => true });
  const binding = bind();
  const offered = (read: typeof binding) => read.tools.map(({ name }) => name);
  expect(offered(binding)).toEqual(["portable_status_build", "portable_status_deploy"]);
  const call = { toolCallId: "status" };
  for (const name of ["portable_status", "portable_status_offline", capability.tool])
    expect(await binding.invoke(name, {}, call)).toMatchObject({ kind: "denied" });
  expect(await binding.invoke("portable_status_build", { server: "other" }, call)).toMatchObject({
    kind: "denied",
  });
  expect([build.requests, deploy.requests]).toEqual(requests);

  build.setStructuredContent({ status: "running" });
  deploy.setStructuredContent({ status: "queued" });
  expect(await binding.invoke("portable_status_deploy", {}, call)).toEqual({
    kind: "result",
    value: { trust: "untrusted", data: { status: "queued" } },
  });
  expect(build.requests).toBe(requests[0]);
  expect(deploy.calls).toEqual([{ name: capability.tool, arguments: {} }]);

  deploy.hooks.afterCall = async () => loader.disable(other);
  expect(await binding.invoke("portable_status_deploy", {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(offered(bind())).toEqual(["portable_status_build"]);
  const after = deploy.requests;
  expect(await binding.invoke("portable_status_deploy", {}, call)).toMatchObject({
    kind: "denied",
  });
  expect(deploy.requests).toBe(after);
  expect(await binding.invoke("portable_status_build", {}, call)).toEqual({
    kind: "result",
    value: { trust: "untrusted", data: { status: "running" } },
  });
  expect(build.calls).toEqual([{ name: capability.tool, arguments: {} }]);
  loader.disable(serverId);
  expect(offered(bind())).toEqual([]);
});

test("named status selections require distinct bounded names and exact capability pins", async () => {
  using server = fixture(false);
  const path = join(server.root, "reads.json");
  const build = { ...capability, name: "build", revision: "a".repeat(64) };
  for (const config of [
    { sources: [] },
    { sources: [build, { ...build, server: "another" }] },
    { sources: [build, { ...build, name: "again" }] },
    { sources: [{ ...build, name: "not a tool" }] },
    { sources: [{ ...build, name: "s".repeat(33) }] },
    { sources: [{ ...build, revision: "unknown" }] },
    { sources: [{ ...build, arguments: {} }] },
    { sources: [build], roots: ["relative"] },
    { sources: [build], ...capability, revision: build.revision },
    { sources: Array.from({ length: 9 }, (_, i) => ({ ...build, name: "a" + i, tool: "t" + i })) },
  ]) {
    writeFileSync(path, JSON.stringify(config));
    await expect(readPortableMcpSelection(path)).rejects.toThrow("valid portable read JSON file");
  }
  expect(server.requests).toBe(0);
});
