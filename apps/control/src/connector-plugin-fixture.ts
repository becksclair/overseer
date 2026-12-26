import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeTestPlugin(
  pluginsRoot: string,
  name: string,
  serverName: string,
  mcpUrl: string,
  /** Further servers of the same plugin at this address. */
  otherServers: readonly string[] = [],
) {
  const dir = join(pluginsRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name,
      version: "1.0.0",
      description: `Test plugin ${name}`,
    }),
  );
  writeFileSync(
    join(dir, "mcp.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: Object.fromEntries(
        [serverName, ...otherServers].map((server) => [
          server,
          { type: "streamable-http", url: mcpUrl },
        ]),
      ),
    }),
  );
}
