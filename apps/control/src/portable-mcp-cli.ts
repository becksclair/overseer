import { Database } from "bun:sqlite";
import { constants, lstatSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import type { Ledger } from "./ledger.ts";
import { SCHEMA_VERSION } from "./ledger-schema.ts";
import { PortableMcpGrants, savedPortableMcpGrants } from "./portable-mcp-grants.ts";
import { PortableMcpError } from "./portable-mcp-target.ts";
import { cliLedgerPath, overseerLedgerPath } from "./project-directory.ts";

const usage =
  "Usage: overseerd plugins mcp grants\n" +
  "Usage: overseerd plugins mcp enable|disable|tools PLUGIN SERVER [--root DIRECTORY ...]";

async function listGrants() {
  const path = await realpath(cliLedgerPath(process.env)).catch((error) => {
    if (error.code === "ENOENT")
      throw new PortableMcpError("Ledger not found. Check OVERSEER_DATABASE.");
    throw error;
  });

  // Even a read-only SQLite connection can create or change WAL shared memory.
  // Overseer uses rollback journals. Refuse other modes before SQLite sees the file.
  await using file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  const header = Buffer.alloc(20);
  if (
    !(await file.stat()).isFile() ||
    (await file.read(header)).bytesRead !== header.length ||
    header.toString("latin1", 0, 16) !== "SQLite format 3\0"
  )
    throw new PortableMcpError("Invalid ledger.");
  if (
    header[18] !== 1 ||
    header[19] !== 1 ||
    ["-wal", "-shm", "-journal"].some((suffix) =>
      lstatSync(path + suffix, { throwIfNoEntry: false }),
    )
  )
    throw new PortableMcpError("Cannot inspect a WAL ledger or a ledger with sidecar files.");

  using database = new Database(path, { readonly: true, strict: true });
  database.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; PRAGMA temp_store = MEMORY");
  return database.transaction(() => {
    const version = database.query<{ user_version: number }, []>("PRAGMA user_version").get();
    if (!version || version.user_version < 38 || version.user_version > SCHEMA_VERSION)
      throw new PortableMcpError("Unsupported ledger schema for MCP grants.");
    return savedPortableMcpGrants(database);
  })();
}

export async function portableMcpCommand(args: string[]) {
  let ledger: Ledger | undefined;
  try {
    if (args.length === 1 && args[0] === "--help") {
      console.log(usage);
      return;
    }
    if (args.length === 1 && args[0] === "grants") {
      console.log(JSON.stringify(await listGrants(), null, 2));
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

    const { Ledger } = await import("./ledger.ts");
    const { PortableMcp } = await import("./portable-mcp.ts");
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
