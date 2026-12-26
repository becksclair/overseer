import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { migratePortableMcpGrants, PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcp } from "./portable-mcp.ts";
import { OverseerMcpOAuthProvider, renewExpiredSignIn } from "./portable-mcp-oauth.ts";
import { discoverPortablePlugins } from "./portable-plugins.ts";

const serverId = { plugin: "fixture", server: "local" };
const capability = { ...serverId, tool: "echo" };
const input = { parts: ["hello"] };
const tool = {
  name: "echo",
  inputSchema: {
    type: "object",
    properties: {
      parts: { type: "array", prefixItems: [{ type: "string" }], items: false, minItems: 1 },
    },
    required: ["parts"],
    additionalProperties: false,
  },
};

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "overseer-portable-mcp-")));
  const database = new Database(":memory:", { strict: true });
  migratePortableMcpGrants(database);
  const grants = new PortableMcpGrants(database);
  const loader = new PortableMcp(grants, join(root, "state"), [root]);
  writeFileSync(
    join(root, "plugin.json"),
    JSON.stringify({
      name: "fixture",
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    }),
  );
  return {
    root,
    grants,
    loader,
    configure(declaration: unknown) {
      writeFileSync(
        join(root, "mcp.json"),
        JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: { local: declaration },
        }),
      );
    },
    [Symbol.dispose]() {
      database.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function httpFixture() {
  let requests = 0;
  const calls: unknown[] = [];
  let destructive = false;
  let notify = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      expect(request.headers.get("x-fixture")).toBe("synthetic");
      if (request.method === "GET") return new Response(null, { status: 405 });
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      const { id, method, params } = (await request.json()) as {
        id: number;
        method: string;
        params?: { cursor?: string; arguments?: unknown };
      };
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize")
        return reply({
          protocolVersion: "2025-11-25",
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        });
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/list") {
        if (!params?.cursor) {
          const result = {
            tools: [{ ...tool, annotations: { destructiveHint: destructive } }],
            nextCursor: "second",
          };
          if (!notify) return reply(result);
          const change = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
          const response = { jsonrpc: "2.0", id, result };
          return new Response(
            `data: ${JSON.stringify(change)}\n\ndata: ${JSON.stringify(response)}\n\n`,
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        expect(params.cursor).toBe("second");
        return reply({ tools: [{ name: "other", inputSchema: { type: "object" } }] });
      }
      expect(method).toBe("tools/call");
      calls.push(params);
      return reply({ content: [{ type: "text", text: "synthetic result" }] });
    },
  });
  return {
    declaration: {
      type: "streamable-http",
      url: new URL("/mcp", server.url).href,
      headers: { "X-Fixture": "synthetic" },
    },
    get requests() {
      return requests;
    },
    calls,
    setDestructive(value: boolean, notifyChange = false) {
      destructive = value;
      notify = notifyChange;
    },
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

test("the operator CLI persists transport grants across fresh processes", async () => {
  using files = fixture();
  using remote = httpFixture();
  files.configure(remote.declaration);
  const entrypoint = join(import.meta.dir, "main.ts");
  async function cli(action: string) {
    const process = Bun.spawn(
      [
        Bun.which("bun") ?? Bun.argv[0]!,
        "--no-env-file",
        entrypoint,
        "plugins",
        "mcp",
        action,
        serverId.plugin,
        serverId.server,
        "--root",
        files.root,
      ],
      {
        cwd: files.root,
        env: {
          HOME: files.root,
          OVERSEER_PROJECT_DIR: files.root,
          OVERSEER_DATABASE: join(files.root, "overseer.sqlite"),
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(GIVE_UP_MS),
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
      new Response(process.stderr).text(),
    ]);
    return { exit, stdout, stderr };
  }

  expect((await cli("enable")).exit).toBe(0);
  expect(remote.requests).toBe(0);
  const inspected = await cli("tools");
  expect(inspected.exit).toBe(0);
  expect(JSON.parse(inspected.stdout)[0].capability).toEqual(capability);
  expect((await cli("disable")).exit).toBe(0);
  const before = remote.requests;
  expect(await cli("tools")).toMatchObject({ exit: 1, stderr: expect.stringContaining("Enable") });
  expect(remote.requests).toBe(before);
  expect(remote.calls).toEqual([]);
});

test("HTTP discovery and enablement are inert, and invocation requires current policy and schema", async () => {
  using files = fixture();
  using remote = httpFixture();
  files.configure(remote.declaration);
  const { loader } = files;
  const catalog = await discoverPortablePlugins([files.root]);
  expect(catalog.plugins[0]?.components.mcpServers).toEqual([
    { name: "local", transport: "streamable-http" },
  ]);
  await expect(loader.tools(serverId)).rejects.toThrow("Enable this plugin MCP server");
  await loader.enable(serverId);
  expect(remote.requests).toBe(0);

  const [echo, other] = await loader.tools(serverId);
  expect(echo?.capability).toEqual(capability);
  expect(other?.capability.tool).toBe("other");
  const revision = echo!.revision;
  expect(new AjvJsonSchemaValidator().getValidator(tool.inputSchema)(input).valid).toBe(false);
  await expect(loader.invoke(capability, revision, input, () => false)).rejects.toThrow(
    "not authorized",
  );
  await expect(
    loader.invoke(capability, revision, { parts: [7] }, () => {
      throw new Error("invalid arguments reached authorization");
    }),
  ).rejects.toThrow("did not match");
  expect(remote.calls).toEqual([]);
  const result = await loader.invoke(capability, revision, input, (tested) => {
    expect(tested).toEqual({ capability, revision, arguments: input });
    return true;
  });
  expect(result).toEqual({
    trust: "untrusted",
    result: { content: [{ type: "text", text: "synthetic result" }] },
  });
  expect(remote.calls).toEqual([{ name: "echo", arguments: input }]);

  remote.setDestructive(true, true);
  await expect(
    loader.invoke(capability, revision, input, () => {
      throw new Error("stale revision reached authorization");
    }),
  ).rejects.toThrow("tool catalog changed");
  remote.setDestructive(false);
  const afterDrift = remote.requests;
  await expect(loader.tools(serverId)).rejects.toThrow("Enable this plugin MCP server");
  expect(remote.requests).toBe(afterDrift);
  expect(remote.calls).toHaveLength(1);

  await loader.enable(serverId);
  await expect(loader.invoke(capability, revision, input, () => true)).rejects.toThrow(
    "revision has changed",
  );
  using newRemote = httpFixture();
  files.configure(newRemote.declaration);
  await expect(loader.tools(serverId)).rejects.toThrow("transport changed");
  expect(newRemote.requests).toBe(0);
});

test("an invocation does not open a replacement grant after the caller checked the old pin", async () => {
  using files = fixture();
  using remote = httpFixture();
  using replacement = httpFixture();
  const { loader } = files;
  files.configure(remote.declaration);
  await loader.enable(serverId);
  const [selected] = await loader.tools(serverId);
  const revision = selected!.revision;
  expect(loader.hasPinnedCapability(capability, revision)).toBe(true);

  // The operator re-enables after the caller's pin check but before the loader reads the grant.
  files.configure(replacement.declaration);
  await loader.enable(serverId);
  await expect(loader.invoke(capability, revision, input, () => true)).rejects.toThrow(
    "revision has changed",
  );
  expect(replacement.requests).toBe(0);

  const [repinned] = await loader.tools(serverId);
  expect(replacement.requests).toBeGreaterThan(0);
  expect(repinned!.revision).not.toBe(revision);
});

test("only a synchronous true authorization claim can invoke a tool", async () => {
  using files = fixture();
  using remote = httpFixture();
  files.configure(remote.declaration);
  await files.loader.enable(serverId);
  const [echo] = await files.loader.tools(serverId);
  await expect(
    files.loader.invoke(
      capability,
      echo!.revision,
      input,
      () => Promise.resolve(false) as unknown as boolean,
    ),
  ).rejects.toThrow("not authorized");
  expect(remote.calls).toEqual([]);
});

test("stdio verifies the executable content before opening the enabled server", async () => {
  using files = fixture();
  const marker = join(files.root, "started");
  const executable = join(files.root, "server");
  const source = `#!${process.execPath}
import { createInterface } from "node:readline";
await Bun.write(${JSON.stringify(marker)}, process.env.PLUGIN_ROOT + "\\n" + process.cwd());
for await (const line of createInterface({input: process.stdin})) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize"
    ? { protocolVersion: "2025-11-25", serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } }
    : method === "tools/list" ? { tools: [${JSON.stringify(tool)}] } : { content: [{ type: "text", text: "stdio result" }] };
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
`;
  writeFileSync(executable, source, { mode: 0o700 });
  files.configure({ type: "stdio", command: "./server" });
  await files.loader.enable(serverId);
  expect(existsSync(marker)).toBe(false);
  const [echo] = await files.loader.tools(serverId);
  expect(await Bun.file(marker).text()).toBe(`${files.root}\n${files.root}`);
  const result = await files.loader.invoke(capability, echo!.revision, input, () => true);
  expect(result.result).toEqual({ content: [{ type: "text", text: "stdio result" }] });
  rmSync(marker);
  writeFileSync(executable, `${source}\n// changed`);
  await expect(files.loader.tools(serverId)).rejects.toThrow("transport changed");
  expect(existsSync(marker)).toBe(false);
});

test("stdio does not start a replacement that arrives after the grant check", async () => {
  using files = fixture();
  const marker = join(files.root, "replacement-started");
  const executable = join(files.root, "server");
  writeFileSync(executable, `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o700 });
  files.configure({ type: "stdio", command: "./server" });
  await files.loader.enable(serverId);

  const get = files.grants.get.bind(files.grants);
  let reads = 0;
  files.grants.get = (id) => {
    const grant = get(id);
    // The second read is after revalidating the target, just before opening the transport.
    if (++reads === 2)
      writeFileSync(
        executable,
        `#!${process.execPath}\nawait Bun.write(${JSON.stringify(marker)}, "started");\n`,
      );
    return grant;
  };
  await expect(files.loader.tools(serverId)).rejects.toThrow("transport changed");
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(existsSync(marker)).toBe(false);
});

test("the CLI shows the pending permissions after a restart without opening a browser or printing tokens", async () => {
  using files = fixture();
  using remote = httpFixture();
  files.configure(remote.declaration);
  const serverUrl = remote.declaration.url;
  const provider = new OverseerMcpOAuthProvider({
    stateDirectory: join(files.root, "plugin-state"),
    id: serverId,
    serverUrl,
    interactive: true,
  });
  await provider.saveTokens({ access_token: "invented-token", token_type: "Bearer" });
  const send = renewExpiredSignIn(
    provider,
    serverUrl,
    async () =>
      new Response(null, {
        status: 403,
        headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="files:write"' },
      }),
  );
  await expect(send(serverUrl)).rejects.toThrow("wider permission");
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "main.ts"),
      "plugins",
      "mcp",
      "connect",
      serverId.plugin,
      serverId.server,
      "--root",
      files.root,
      "--no-open",
      "--approve-scopes",
      "0".repeat(64),
    ],
    {
      cwd: files.root,
      env: {
        HOME: files.root,
        OVERSEER_PROJECT_DIR: files.root,
        OVERSEER_DATABASE: join(files.root, "ledger.sqlite"),
      },
      stderr: "pipe",
    },
  );
  const output = await new Response(child.stderr).text();
  expect(await child.exited).toBe(1);
  expect(output).toContain('["files:write"]');
  expect(output).toMatch(/--approve-scopes [a-f0-9]{64}/);
  expect(output).not.toContain("invented-token");
  expect(remote.requests).toBe(0);
});
