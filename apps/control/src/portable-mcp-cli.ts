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
  "Usage: overseerd plugins mcp enable|disable|tools|connect|disconnect PLUGIN SERVER [--root DIRECTORY ...] [--read-only] [--approve-scopes ID] [--force] [--no-open]";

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
        options: {
          root: { type: "string", multiple: true },
          "read-only": { type: "boolean" },
          "approve-scopes": { type: "string" },
          force: { type: "boolean", default: false },
          "no-open": { type: "boolean", default: false },
        },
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
      (action !== "enable" &&
        action !== "disable" &&
        action !== "tools" &&
        action !== "connect" &&
        action !== "disconnect")
    )
      throw new PortableMcpError(usage);

    const { Ledger } = await import("./ledger.ts");
    const databasePath = await overseerLedgerPath(process.env, false);
    ledger = new Ledger(databasePath);
    const stateDirectory = join(dirname(databasePath), "plugin-state");
    const grants = new PortableMcpGrants(ledger.database);
    const id = { plugin, server };

    if (action === "connect" || action === "disconnect") {
      const { resolvePortableMcpTarget } = await import("./portable-mcp-target.ts");
      const resolved = await resolvePortableMcpTarget(id, stateDirectory, parsed.values.root);
      if (resolved.target.type !== "streamable-http") {
        throw new PortableMcpError(
          `MCP server "${plugin}/${server}" uses stdio and does not support OAuth connect.`,
        );
      }
      if (action === "disconnect") {
        const { disconnectPortableMcpOAuth } = await import("./portable-mcp-oauth.ts");
        await disconnectPortableMcpOAuth(stateDirectory, id, resolved.target.url);
        ledger.plugins.clearCachedTools(plugin, server);
        console.log(JSON.stringify({ ...id, status: "disconnected" }));
        return;
      }

      const {
        isSafeAuthorizationUrl,
        startPortableMcpOAuthConnect,
        PortableMcpScopeReviewRequired,
      } = await import("./portable-mcp-oauth.ts");
      const session = await startPortableMcpOAuthConnect({
        stateDirectory,
        id,
        serverUrl: resolved.target.url,
        oauth: resolved.target.oauth,
        readOnly: parsed.values["read-only"],
        force: parsed.values.force,
        scopeApproval: parsed.values["approve-scopes"],
      }).catch((error: unknown) => {
        if (!(error instanceof PortableMcpScopeReviewRequired)) throw error;
        const { additional, approval } = error.review;
        const es =
          new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).language === "es";
        console.error(
          es
            ? "El servidor pide permisos adicionales que podrían permitir cambios."
            : "The server requests additional permissions that may allow changes.",
        );
        console.error(JSON.stringify(additional));
        throw new PortableMcpError(
          es
            ? `Para aceptarlos, repite el comando con --approve-scopes ${approval}`
            : `To accept, repeat the command with --approve-scopes ${approval}`,
        );
      });
      if (!session.alreadyAuthorized && session.authorizationUrl) {
        if (!isSafeAuthorizationUrl(new URL(session.authorizationUrl))) {
          session.cancel();
          throw new PortableMcpError("OAuth server returned an unsafe authorization URL.");
        }
        console.error(
          `Open this URL to authorize "${plugin}/${server}":\n${session.authorizationUrl}`,
        );
        if (
          !parsed.values["no-open"] &&
          (process.platform === "darwin" || process.platform === "linux")
        ) {
          Bun.spawn(
            process.platform === "darwin"
              ? ["open", session.authorizationUrl]
              : ["xdg-open", session.authorizationUrl],
            { stdout: "ignore", stderr: "ignore" },
          );
        }
        await session.waitForCompletion();
      }
      grants.enable(id, resolved.revision);
      ledger.plugins.upsertInstallation({ plugin, enabled: true });
      const { PortableMcpPool } = await import("./portable-mcp-pool.ts");
      const pool = new PortableMcpPool({
        grants,
        stateStore: ledger.plugins,
        stateDirectory,
        roots: parsed.values.root,
      });
      try {
        const tools = await pool.listTools(id, { refresh: true });
        console.log(
          JSON.stringify({
            ...id,
            status: "connected",
            alreadyAuthorized: session.alreadyAuthorized,
            toolCount: tools.length,
          }),
        );
      } finally {
        await pool.close();
      }
      return;
    }

    const { PortableMcp } = await import("./portable-mcp.ts");
    const mcp = new PortableMcp(grants, stateDirectory, parsed.values.root);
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
