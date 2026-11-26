/**
 * Writes `codexo`, the launcher for a look-up-only Codex CLI that backs the T3 provider instance
 * the background (quiet-prep) lane runs on. That lane reads mail and messages other people write,
 * so it must not be able to act on them:
 *
 * - every app is off except the read-only tools of the apps it looks things up in (Codex hides a
 *   disabled tool from the model and refuses a call to it);
 * - every MCP server from the Codex config and every plugin is off, except the plugins behind
 *   those apps, and web search is off;
 * - the MCP servers T3 adds to each thread (through which a thread could hand work to another,
 *   unrestricted provider) are removed from the thread config on the way in, since a thread's
 *   config overrides anything set at startup.
 *
 * The allowlist comes from Codex's cached app tool list (a tool's `readOnlyHint`), so rerun this
 * after connecting or updating an app.
 *
 * Usage: bun run codex:lookup-wrapper [--out <path>] [--codex <binary>]
 *   --out    where to write the launcher (default ~/.local/bin/codexo)
 *   --codex  the Codex CLI it wraps (default: `codex` on PATH)
 */
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

/** Apps the background lane may read from, by their name in Codex. */
export const LOOKUP_APPS = [
  "Gmail",
  "Google Calendar",
  "Google Contacts",
  "Google Drive",
  "Fastmail",
  "Obsidian",
  "WhatsApp Connector",
];

interface CachedTool {
  connector_id?: string;
  connectorId?: string;
  connector_name?: string;
  connectorName?: string;
  tool?: { name?: string; title?: string; annotations?: { readOnlyHint?: boolean } };
}

const quote = (key: string) => JSON.stringify(key);

/**
 * A name used as one segment of a `-c` key. Codex splits keys on every dot, so a name with one
 * would switch off something else and leave itself on: refuse to write the launcher instead.
 */
const segment = (name: string) => {
  if (!/^[\w@-]+$/u.test(name))
    throw new Error(`Cannot lock down ${JSON.stringify(name)}: its name cannot be a config key`);
  return name;
};

/** Whether an installed plugin (`name@marketplace`) backs one of the look-up apps. */
function backsLookupApp(plugin: string, connectors: Map<string, string>): boolean {
  const name = plugin.split("@")[0]!;
  for (const [id, app] of connectors) {
    const slug = app.toLowerCase().replaceAll(" ", "-");
    const suffix = id.replace(/^asdk_app_/u, "");
    if (name === slug || name === `dev-${suffix}` || name === `app-${suffix}`) return true;
  }
  return false;
}

/**
 * The `-c` overrides that leave only read-only look-ups in a Codex app server: the look-up
 * apps' read-only tools, and nothing from any other app, MCP server, plugin or the web.
 */
export function lookupOverrides(
  tools: CachedTool[],
  config: { mcp_servers?: Record<string, unknown> },
  installedPlugins: readonly string[] = [],
  apps: readonly string[] = LOOKUP_APPS,
): string[] {
  const reads = new Map<string, Set<string>>();
  const connectors = new Map<string, string>();
  for (const entry of tools) {
    const id = entry.connector_id ?? entry.connectorId;
    const name = entry.connector_name ?? entry.connectorName;
    if (!id || !name || !apps.includes(name)) continue;
    connectors.set(id, name);
    const allowed = reads.get(id) ?? new Set<string>();
    reads.set(id, allowed);
    if (entry.tool?.annotations?.readOnlyHint !== true) continue;
    // The policy matches a tool by its name or, failing that, its title.
    for (const key of [entry.tool.name, entry.tool.title]) if (key) allowed.add(key);
  }
  const missing = apps.filter((app) => ![...connectors.values()].includes(app));
  if (missing.length) throw new Error(`Apps not in the Codex tool cache: ${missing.join(", ")}`);
  return [
    "apps._default.enabled=false",
    "apps._default.destructive_enabled=false",
    "apps._default.open_world_enabled=false",
    ...[...reads].map(
      ([id, allowed]) =>
        `apps.${segment(id)}={enabled=true, default_tools_enabled=false, destructive_enabled=false, tools={${[
          ...allowed,
        ]
          .map((key) => `${quote(key)}={enabled=true}`)
          .join(", ")}}}`,
    ),
    ...Object.keys(config.mcp_servers ?? {}).map(
      (server) => `mcp_servers.${segment(server)}.enabled=false`,
    ),
    // The default turns off what the account enabled; bundled plugins ignore it, so every
    // installed plugin is also named.
    "plugins._default.enabled=false",
    ...installedPlugins.map(
      (plugin) => `plugins.${segment(plugin)}.enabled=${backsLookupApp(plugin, connectors)}`,
    ),
    'web_search="disabled"',
  ];
}

/**
 * One line from T3 to the Codex app server, with every MCP server dropped from the thread config
 * it carries. Returns undefined for a line that is not JSON, which is then not forwarded.
 */
export function withoutThreadMcpServers(line: string): string | undefined {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return undefined;
  }
  const config = (message as { params?: { config?: unknown } } | null)?.params?.config;
  if (config && typeof config === "object")
    for (const key of Object.keys(config))
      if (key === "mcp_servers" || key.startsWith("mcp_servers."))
        delete (config as Record<string, unknown>)[key];
  return JSON.stringify(message);
}

/**
 * The launcher: an app-server run gets the overrides and its input filtered line by line; any
 * other run passes straight through to Codex.
 */
export function launcherScript(bun: string, codex: string, overrides: string[]): string {
  return `#!${bun}
// codexo, generated by scripts/codex-lookup-wrapper.ts: a look-up-only Codex for Overseer's
// background lane. Rerun the script after connecting or updating an app.
const codex = ${JSON.stringify(codex)};
const overrides = ${JSON.stringify(overrides, null, 2)};
${withoutThreadMcpServers.toString()}
const args = process.argv.slice(2);
if (args[0] !== "app-server") {
  const child = Bun.spawn([codex, ...args], { stdio: ["inherit", "inherit", "inherit"] });
  process.exit(await child.exited);
}
const child = Bun.spawn([codex, ...args, ...overrides.flatMap((o) => ["-c", o])], {
  stdin: "pipe",
  stdout: "inherit",
  stderr: "inherit",
});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
void child.exited.then((code) => process.exit(code));
const decoder = new TextDecoder();
let pending = "";
for await (const chunk of Bun.stdin.stream()) {
  pending += decoder.decode(chunk, { stream: true });
  let end;
  while ((end = pending.indexOf("\\n")) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (!line.trim()) continue;
    const filtered = withoutThreadMcpServers(line);
    if (filtered !== undefined) child.stdin.write(filtered + "\\n");
  }
  child.stdin.flush();
}
child.stdin.end();
process.exit(await child.exited);
`;
}

const dirs = (path: string) =>
  readdirSync(path, { withFileTypes: true })
    // Not isDirectory(): a symlinked plugin must still be named, and anything else fails loudly.
    .filter((entry) => !entry.isFile())
    .map((entry) => entry.name);

/**
 * Plugins in Codex's plugin cache, as `name@marketplace`. A remote marketplace is cached under
 * `<marketplace>-remote`, so both spellings are listed. Stray files (`.DS_Store`) are skipped; a
 * cache that cannot be read is an error, since a plugin left out stays on.
 */
export function cachedPlugins(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return dirs(dir).flatMap((marketplace) =>
    dirs(join(dir, marketplace)).flatMap((plugin) =>
      [...new Set([marketplace, marketplace.replace(/-remote$/u, "")])].map(
        (name) => `${plugin}@${name}`,
      ),
    ),
  );
}

function newestToolCache(dir: string): CachedTool[] {
  const files = readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => join(dir, file))
    .toSorted((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!files[0]) throw new Error(`No Codex app tool cache in ${dir}; open Codex once first`);
  return (JSON.parse(readFileSync(files[0], "utf8")) as { tools: CachedTool[] }).tools;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { out: { type: "string" }, codex: { type: "string" } },
  });
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const out = values.out ?? join(homedir(), ".local/bin/codexo");
  const codex = values.codex ?? Bun.which("codex");
  if (!codex) throw new Error("No codex on PATH; pass --codex <binary>");
  const config = Bun.TOML.parse(readFileSync(join(codexHome, "config.toml"), "utf8")) as Parameters<
    typeof lookupOverrides
  >[1];
  const overrides = lookupOverrides(
    newestToolCache(join(codexHome, "cache/codex_apps_tools")),
    config,
    cachedPlugins(join(codexHome, "plugins/cache")),
  );
  writeFileSync(out, launcherScript(process.execPath, codex, overrides));
  chmodSync(out, 0o755);
  console.log(`Wrote ${out} (${overrides.length} overrides)`);
}
