import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { Ledger } from "./ledger.ts";
import { PortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpError } from "./portable-mcp-target.ts";
import { PortableMcp } from "./portable-mcp.ts";
import { overseerLedgerPath } from "./project-directory.ts";

const usage =
  "Usage: overseerd plugins mcp enable|disable|tools PLUGIN SERVER [--root DIRECTORY ...]";

export async function portableMcpCommand(args: string[]) {
  let ledger: Ledger | undefined;
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.log(usage);
      return;
    }

    let parsed;
    try {
      parsed = parseArgs({
        args,
        allowPositionals: true,
        options: { root: { type: "string", multiple: true } },
      });
    } catch {
      throw new PortableMcpError(usage);
    }
    const [action, plugin, server, ...rest] = parsed.positionals;
    if (
      !plugin?.trim() ||
      !server?.trim() ||
      rest.length ||
      parsed.values.root?.some((root) => !root.trim()) ||
      (action !== "enable" && action !== "disable" && action !== "tools")
    )
      throw new PortableMcpError(usage);

    const databasePath = await overseerLedgerPath(process.env, false);
    ledger = new Ledger(databasePath);
    const mcp = new PortableMcp(
      new PortableMcpGrants(ledger.database),
      join(dirname(databasePath), "plugin-state"),
      parsed.values.root,
    );
    const id = { plugin, server };
    if (action === "tools") {
      console.log(JSON.stringify(await mcp.tools(id), null, 2));
      return;
    }
    if (action === "enable") await mcp.enable(id);
    else mcp.disable(id);
    console.log(JSON.stringify({ ...id, enabled: action === "enable" }));
  } catch (error) {
    const message =
      error instanceof PortableMcpError ? error.message : "The plugin MCP command failed.";
    console.error(`overseerd plugins mcp: ${message}`);
    process.exitCode = 1;
  } finally {
    ledger?.close();
  }
}
