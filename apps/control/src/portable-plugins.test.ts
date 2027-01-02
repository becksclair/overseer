import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GIVE_UP_MS } from "@overseer/test-support";
import { bundledPortablePluginRoots, type discoverPortablePlugins } from "./portable-plugins.ts";

const schema = "https://agent-plugins.org/schemas/1.0.0/";
const entrypoint = join(import.meta.dir, "main.ts");

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "overseerd-plugins-"));
  const home = realpathSync(parent);
  return {
    home,
    put(path: string, value: string | Record<string, unknown>) {
      const file = join(home, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    },
    async list(...args: string[]) {
      const child = Bun.spawn([process.execPath, entrypoint, "plugins", "list", ...args], {
        cwd: home,
        env: {
          HOME: home,
          PATH: process.env.PATH,
          OVERSEER_DATABASE: join(home, "should-not-open.sqlite"),
        },
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.timeout(GIVE_UP_MS),
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
      expect(existsSync(join(home, "should-not-open.sqlite"))).toBe(false);
      return {
        stdout,
        catalog: JSON.parse(stdout) as Awaited<ReturnType<typeof discoverPortablePlugins>>,
      };
    },
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}

test("lists all three portable formats from the default roots without activating components", async () => {
  using local = fixture();
  const marker = join(local.home, "executed");
  const markerScript = `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`;
  let requests = 0;
  using endpoint = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return Response.json({});
    },
  });

  local.put(".agents/plugins/agent/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "agent",
    extensions: { "com.openai": { apps: "ignored" } },
  });
  local.put(
    ".agents/plugins/agent/skills/catalog/SKILL.md",
    "---\nname: catalog\ndescription: Test skill\n---\nFixture",
  );
  local.put(
    ".agents/plugins/agent/skills/bad/SKILL.md",
    "body\n---\nname: bad\ndescription: This is not frontmatter\n---",
  );
  local.put(".agents/plugins/agent/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      "fake-http": {
        type: "streamable-http",
        url: endpoint.url.href,
        headers: { "X-Fixture": "fixture-private-header" },
      },
      "old-sse": { type: "sse", url: endpoint.url.href },
    },
  });
  local.put(".agents/plugins/agent/hooks/hooks.json", {
    hooks: {
      "turn:before": [{ hooks: [{ type: "command", command: `touch "${marker}"` }] }],
    },
  });

  local.put(".agents/plugins/cursor/.cursor-plugin/plugin.json", {
    name: "cursor",
    commands: "./shortcuts",
    rules: ["./policies/suggest.mdc"],
    mcpServers: ["./servers.json", { "inline-http": { url: endpoint.url.href } }],
  });
  local.put(".agents/plugins/cursor/shortcuts/refresh.txt", "Command text");
  local.put(".agents/plugins/cursor/policies/suggest.mdc", "Rule text");
  local.put(".agents/plugins/cursor/servers.json", {
    mcpServers: { "fixture-process": { command: process.execPath, args: ["-e", markerScript] } },
  });

  local.put(".overseer/plugins/codex/.codex-plugin/plugin.json", {
    name: "codex",
    mcpServers: "./more-servers.json",
    apps: "./.app.json",
  });
  local.put(".overseer/plugins/codex/.app.json", { apps: {} });
  local.put(".overseer/plugins/codex/more-servers.json", {
    "extra-process": { command: process.execPath, args: ["-e", markerScript] },
  });
  local.put(".overseer/plugins/codex/.mcp.json", {
    mcpServers: { "legacy-http": { url: endpoint.url.href } },
  });

  const { stdout, catalog } = await local.list();
  expect(catalog.roots).toEqual([
    join(local.home, ".agents/plugins"),
    join(local.home, ".overseer/plugins"),
    ...bundledPortablePluginRoots(),
  ]);
  expect(catalog.plugins.map(({ name, format }) => [name, format])).toEqual([
    ["agent", "agent"],
    ["cursor", "cursor"],
    ["codex", "codex"],
    ["picture-studio", "agent"],
    ["skyphone", "agent"],
  ]);
  expect(catalog.plugins[0]?.components).toEqual({
    skills: [{ name: "catalog", path: "skills/catalog/SKILL.md" }],
    commands: [],
    rules: [],
    hooks: ["turn:before"],
    mcpServers: [{ name: "fake-http", transport: "streamable-http" }],
  });
  expect(catalog.plugins[1]?.components).toMatchObject({
    commands: ["shortcuts/refresh.txt"],
    rules: ["policies/suggest.mdc"],
    mcpServers: [
      { name: "fixture-process", transport: "stdio" },
      { name: "inline-http", transport: "streamable-http" },
    ],
  });
  expect(catalog.plugins[2]?.components.mcpServers).toEqual([
    { name: "extra-process", transport: "stdio" },
    { name: "legacy-http", transport: "streamable-http" },
  ]);
  expect(catalog.diagnostics.map(({ message }) => message)).toEqual([
    'Ignored client extension "com.openai".',
    "Invalid SKILL.md frontmatter or skill name.",
    'Ignored invalid or unsupported MCP server "old-sse".',
    'Ignored unsupported manifest field "apps".',
    "Ignored vendor app configuration.",
  ]);
  expect(stdout).not.toContain("fixture-private-header");
  expect(stdout).not.toContain(endpoint.url.href);
  expect(stdout).not.toContain(marker);
  expect(existsSync(marker)).toBe(false);
  expect(requests).toBe(0);
});

test("explicit roots replace defaults and resolve precedence without reading escaped files", async () => {
  using local = fixture();
  local.put(".agents/plugins/default/.codex-plugin/plugin.json", { name: "from-default" });
  local.put("second/duplicates/.cursor-plugin/plugin.json", { name: "duplicate" });
  local.put("first/duplicates/.codex-plugin/plugin.json", { name: "duplicate" });
  local.put("first/duplicates/.cursor-plugin/plugin.json", { name: "duplicate" });
  local.put("first/rejected/plugin.json", {
    $schema: "https://example.test/unknown",
    name: "invalid",
  });
  local.put("first/rejected/.cursor-plugin/plugin.json", { name: "fallback" });
  local.put("first/broken/.codex-plugin/plugin.json", "{malformed-fixture-secret");
  local.put("first/link/.cursor-plugin/plugin.json", { name: "link" });
  local.put("first/explicit/.cursor-plugin/plugin.json", {
    name: "explicit",
    mcpServers: "../../outside.json",
  });
  local.put("first/nested/another/.cursor-plugin/plugin.json", { name: "nested" });
  local.put("outside.json", { mcpServers: { escaped: { command: "true" } } });
  symlinkSync(join(local.home, "outside.json"), join(local.home, "first/link/mcp.json"));
  symlinkSync(
    join(local.home, ".agents/plugins/default"),
    join(local.home, "first/symlinked-directory"),
  );

  const { stdout, catalog } = await local.list("--root", "first", "--root", "second");
  expect(catalog.plugins.map(({ name, format }) => [name, format])).toEqual([
    ["duplicate", "cursor"],
    ["explicit", "cursor"],
    ["link", "cursor"],
  ]);
  expect(catalog.plugins.every(({ components }) => !components.mcpServers.length)).toBe(true);
  expect(catalog.diagnostics.map(({ message }) => message)).toEqual([
    "Could not read valid JSON.",
    "Ignored a component path that is not package-relative.",
    "Ignored a path outside the plugin directory.",
    "Invalid agent manifest fields: $schema.",
    expect.stringContaining('Ignored duplicate plugin "duplicate"'),
  ]);
  expect(stdout).not.toContain("malformed-fixture-secret");
});

test("catalogs declared Cursor globs and Codex hook arrays while skipping invalid Agent MCP entries", async () => {
  using local = fixture();
  local.put("packs/agent/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "agent",
  });
  local.put("packs/agent/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      "valid-http": { type: "streamable-http", url: "https://example.test/mcp" },
      "valid-stdio": {
        type: "stdio",
        command: "bun",
        cwd: "${PLUGIN_ROOT}/data",
        env: { CONFIG: "${PLUGIN_DATA}/data" },
      },
      "insecure-http": { type: "streamable-http", url: "http://127.example.test/mcp" },
      "user-info": { type: "streamable-http", url: "https://test:fixture@example.test/mcp" },
      fragment: { type: "streamable-http", url: "https://example.test/mcp#fragment" },
      "absolute-cwd": { type: "stdio", command: "bun", cwd: "/tmp" },
      "reserved-env": { type: "stdio", command: "bun", env: { PLUGIN_ROOT: "fixture" } },
    },
  });
  local.put("packs/cursor/.cursor-plugin/plugin.json", {
    name: "cursor",
    rules: ["./policies/*.mdc", "./**/.shared/*.mdc", "./external/*.mdc"],
  });
  local.put("packs/cursor/policies/suggest.mdc", "Rule text");
  local.put("packs/cursor/team/.shared/group.mdc", "Shared rule text");
  local.put("outside/escaping.mdc", "Outside the package");
  symlinkSync(join(local.home, "outside"), join(local.home, "packs/cursor/external"));

  local.put("packs/codex-files/.codex-plugin/plugin.json", {
    name: "codex-files",
    hooks: ["./begin.json", "./finish.json"],
  });
  local.put("packs/codex-files/begin.json", { hooks: { "turn:before": [] } });
  local.put("packs/codex-files/finish.json", { hooks: { "turn:after": [] } });
  local.put("packs/codex-inline/.codex-plugin/plugin.json", {
    name: "codex-inline",
    hooks: [{ hooks: { "tool:before": [] } }, { hooks: { "tool:after": [] } }],
  });

  const { catalog } = await local.list("--root", "packs");
  expect(
    catalog.plugins.map(({ name, components }) => [
      name,
      components.mcpServers.map(({ name: server }) => server),
      components.rules,
      components.hooks,
    ]),
  ).toEqual([
    ["agent", ["valid-http", "valid-stdio"], [], []],
    ["codex-files", [], [], ["turn:after", "turn:before"]],
    ["codex-inline", [], [], ["tool:after", "tool:before"]],
    ["cursor", [], ["policies/suggest.mdc", "team/.shared/group.mdc"], []],
  ]);
  expect(catalog.diagnostics).toHaveLength(6);
});

test("discovers OpenAI interface/auth extensions, .claude-plugin manifests, and reads contained skills and references", async () => {
  const {
    discoverPortablePluginPackages,
    readPortablePluginReferenceContent,
    readPortablePluginSkillContent,
  } = await import("./portable-plugins.ts");

  using local = fixture();
  local.put("packs/bifrost/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "sky-bifrost-mcp",
    version: "1.0.0",
    description: "Control Bex's TVs.",
    extensions: {
      "com.openai": {
        interface: {
          displayName: "Bifrost",
          shortDescription: "Apple TV & Home Theater control",
          category: "Home",
          defaultPrompt: ["What's playing on TV?"],
        },
      },
    },
  });
  local.put("packs/bifrost/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      "sky-bifrost": {
        type: "streamable-http",
        url: "https://bifrost.heliasar.com/mcp",
        extensions: {
          "com.openai": {
            auth: {
              type: "oauth",
              client: { mode: "dcr" },
              baseScopes: ["bifrost.read"],
              defaultScopes: ["bifrost.read", "bifrost.control"],
            },
          },
        },
      },
    },
  });
  local.put(
    "packs/bifrost/skills/bex-tv/SKILL.md",
    "---\nname: bex-tv\ndescription: Control Bex's Apple TV and AV receiver.\n---\nCheck power state first.\n",
  );
  local.put("packs/bifrost/skills/bex-tv/references/rooms.md", "Living room and bedroom TVs.\n");

  local.put("packs/tidal/.claude-plugin/plugin.json", {
    name: "tidal-connector",
    version: "0.2.0",
    description: "TIDAL playlist curation.",
  });
  local.put("packs/tidal/.mcp.json", {
    mcpServers: {
      tidal: {
        type: "stdio",
        command: "tidal-connector",
        args: ["mcp-stdio"],
      },
    },
  });

  const rich = await discoverPortablePluginPackages([join(local.home, "packs")]);
  expect(rich.diagnostics).toEqual([]);
  expect(rich.plugins.map((p) => [p.name, p.format])).toEqual([
    ["sky-bifrost-mcp", "agent"],
    ["tidal-connector", "claude"],
  ]);

  const bifrost = rich.plugins[0]!;
  expect(bifrost.interface?.displayName).toBe("Bifrost");
  expect(bifrost.components.skills).toEqual([
    {
      name: "bex-tv",
      path: "skills/bex-tv/SKILL.md",
      description: "Control Bex's Apple TV and AV receiver.",
    },
  ]);
  expect(bifrost.components.mcpServers[0]?.declaration).toEqual({
    type: "streamable-http",
    url: "https://bifrost.heliasar.com/mcp",
    auth: {
      type: "oauth",
      client: { mode: "dcr" },
      baseScopes: ["bifrost.read"],
      defaultScopes: ["bifrost.read", "bifrost.control"],
    },
  });

  const skill = await readPortablePluginSkillContent(bifrost.root, "skills/bex-tv/SKILL.md");
  expect(skill.body).toContain("Check power state first.");
  expect(skill.references).toEqual(["references/rooms.md"]);
  const refText = await readPortablePluginReferenceContent(
    bifrost.root,
    "skills/bex-tv/SKILL.md",
    "references/rooms.md",
  );
  expect(refText).toContain("Living room and bedroom TVs.");
  await expect(
    readPortablePluginReferenceContent(bifrost.root, "skills/bex-tv/SKILL.md", "../../plugin.json"),
  ).rejects.toThrow("Invalid plugin reference path.");
});

test("parses plugin skill execution overrides and reports warnings through diagnostics", async () => {
  const { discoverPortablePluginPackages, readPortablePluginSkillContent } =
    await import("./portable-plugins.ts");
  using local = fixture();
  local.put("packs/overrides/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "overrides",
  });
  local.put(
    "packs/overrides/skills/fast/SKILL.md",
    "---\nname: fast\ndescription: Fast skill\nmodel: gpt-6.2-sol\neffort: max\n---\nBody\n",
  );
  local.put(
    "packs/overrides/skills/conflict/SKILL.md",
    "---\nname: conflict\ndescription: Conflict skill\nmodel: inherit\neffort: high\nthinking: true\n---\nBody\n",
  );
  local.put(
    "packs/overrides/skills/invalid/SKILL.md",
    "---\nname: invalid\ndescription: Invalid skill\nmodel: 'bad model'\neffort: extreme\n---\nBody\n",
  );

  const rich = await discoverPortablePluginPackages([join(local.home, "packs")]);
  expect(rich.plugins[0]?.components.skills).toEqual([
    {
      name: "conflict",
      description: "Conflict skill",
      path: "skills/conflict/SKILL.md",
    },
    {
      name: "fast",
      description: "Fast skill",
      path: "skills/fast/SKILL.md",
      executionOverride: { model: "gpt-6.2-sol", effort: "xhigh" },
    },
    {
      name: "invalid",
      description: "Invalid skill",
      path: "skills/invalid/SKILL.md",
    },
  ]);
  expect(rich.diagnostics.map(({ message }) => message)).toEqual([
    'Skill frontmatter sets both "effort" and "thinking"; ignored both overrides.',
    'Ignored invalid "model" frontmatter override.',
    'Ignored invalid "effort" frontmatter override.',
  ]);

  const listed = await import("./portable-plugins.ts").then((mod) =>
    mod.discoverPortablePlugins([join(local.home, "packs")]),
  );
  expect(listed.plugins[0]?.components.skills).toEqual([
    { name: "conflict", path: "skills/conflict/SKILL.md" },
    {
      name: "fast",
      path: "skills/fast/SKILL.md",
      executionOverride: { model: "gpt-6.2-sol", effort: "xhigh" },
    },
    { name: "invalid", path: "skills/invalid/SKILL.md" },
  ]);

  const warnings: string[] = [];
  const content = await readPortablePluginSkillContent(
    join(local.home, "packs/overrides"),
    "skills/fast/SKILL.md",
    (warning) => warnings.push(warning),
  );
  expect(content.executionOverride).toEqual({ model: "gpt-6.2-sol", effort: "xhigh" });
  expect(warnings).toEqual([]);
});

test("merges extensions.overseer.mcpAuth for Codex-compatible stripped mcp.json and validates malformed maps", async () => {
  const { discoverPortablePluginPackages } = await import("./portable-plugins.ts");
  using local = fixture();

  local.put("packs/codex-compat/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "fastmail-mcp",
    version: "1.17.0",
    description: "Fastmail connector",
    extensions: {
      "com.openai": {
        interface: {
          displayName: "Fastmail",
          shortDescription: "Read, triage, draft mail",
        },
      },
      overseer: {
        mcpAuth: {
          fastmail: {
            type: "oauth",
            client: { mode: "dcr" },
            baseScopes: ["fastmail:read"],
            defaultScopes: ["fastmail:read", "fastmail:write"],
          },
        },
      },
    },
  });
  local.put("packs/codex-compat/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      fastmail: {
        type: "streamable-http",
        url: "https://fastmail.heliasar.com/mcp",
      },
    },
  });

  local.put("packs/bad-auth/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "bad-auth",
    version: "0.1.0",
    extensions: {
      overseer: {
        mcpAuth: {
          broken: { type: "api-key" },
        },
      },
    },
  });
  local.put("packs/bad-auth/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      broken: {
        type: "streamable-http",
        url: "https://example.com/mcp",
      },
    },
  });

  local.put("packs/whitespace-key/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "whitespace-key",
    version: "0.1.0",
    extensions: {
      overseer: {
        mcpAuth: {
          mail: { type: "oauth", baseScopes: ["mail:read"] },
          "mail ": { type: "oauth", baseScopes: ["mail:write"] },
        },
      },
    },
  });
  local.put("packs/whitespace-key/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      mail: {
        type: "streamable-http",
        url: "https://mail.example.test/mcp",
      },
    },
  });

  local.put("packs/precedence/plugin.json", {
    $schema: `${schema}plugin.schema.json`,
    name: "precedence",
    version: "0.1.0",
    extensions: {
      overseer: {
        mcpAuth: {
          inline: { type: "oauth", baseScopes: ["fallback:read"] },
          local: { type: "oauth", baseScopes: ["stdio:read"] },
        },
      },
    },
  });
  local.put("packs/precedence/mcp.json", {
    $schema: `${schema}mcp.schema.json`,
    mcpServers: {
      inline: {
        type: "streamable-http",
        url: "https://inline.example.test/mcp",
        extensions: {
          "com.openai": {
            auth: { type: "oauth", baseScopes: ["inline:read"] },
          },
        },
      },
      local: {
        type: "stdio",
        command: "local-tool",
      },
    },
  });

  const rich = await discoverPortablePluginPackages([join(local.home, "packs")]);
  const fastmail = rich.plugins.find((p) => p.name === "fastmail-mcp");
  expect(fastmail?.components.mcpServers[0]?.declaration).toEqual({
    type: "streamable-http",
    url: "https://fastmail.heliasar.com/mcp",
    auth: {
      type: "oauth",
      client: { mode: "dcr" },
      baseScopes: ["fastmail:read"],
      defaultScopes: ["fastmail:read", "fastmail:write"],
    },
  });

  const badAuth = rich.plugins.find((p) => p.name === "bad-auth");
  expect(badAuth?.components.mcpServers[0]?.declaration).toEqual({
    type: "streamable-http",
    url: "https://example.com/mcp",
  });

  const whitespaceKey = rich.plugins.find((p) => p.name === "whitespace-key");
  expect(whitespaceKey?.components.mcpServers[0]?.declaration).toEqual({
    type: "streamable-http",
    url: "https://mail.example.test/mcp",
  });

  const precedence = rich.plugins.find((p) => p.name === "precedence");
  expect(precedence?.components.mcpServers).toEqual([
    {
      name: "inline",
      declaration: {
        type: "streamable-http",
        url: "https://inline.example.test/mcp",
        auth: { type: "oauth", baseScopes: ["inline:read"] },
      },
    },
    {
      name: "local",
      declaration: {
        type: "stdio",
        command: "local-tool",
      },
    },
  ]);

  expect(rich.diagnostics.map(({ message }) => message)).toEqual([
    'Ignored invalid "overseer.mcpAuth" extension.',
    'Ignored invalid "overseer.mcpAuth" extension.',
  ]);
});
