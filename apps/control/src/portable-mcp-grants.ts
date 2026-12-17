import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { PortableMcpServerId } from "./portable-mcp-target.ts";

type Grant = {
  id: string;
  transportRevision: string;
  toolsRevision: string | null;
  invalidated: number;
};

export function migratePortableMcpGrants(database: Database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS portable_mcp_grants (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      id TEXT NOT NULL,
      transport_revision TEXT NOT NULL,
      tools_revision TEXT,
      invalidated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (plugin, server)
    );
  `);
}

/** Saved state only. No package lookup or transport verification. */
export function savedPortableMcpGrants(database: Database) {
  const table = database
    .query(
      `SELECT 1 FROM main.sqlite_schema
       WHERE name = 'portable_mcp_grants' AND type = 'table' AND rootpage > 0`,
    )
    .get();
  if (!table) throw new Error("Missing MCP grants table");

  type Row = PortableMcpServerId & { invalidated: number; toolsPinned: number };
  return database
    .query<Row, []>(
      `SELECT plugin, server, invalidated, tools_revision IS NOT NULL AS toolsPinned
       FROM portable_mcp_grants ORDER BY plugin, server`,
    )
    .all()
    .map(({ plugin, server, invalidated, toolsPinned }) => {
      if (
        typeof plugin !== "string" ||
        !plugin.trim() ||
        typeof server !== "string" ||
        !server.trim() ||
        (invalidated !== 0 && invalidated !== 1)
      )
        throw new Error("Invalid MCP grant");
      return { plugin, server, invalidated: invalidated === 1, toolsPinned: toolsPinned === 1 };
    });
}

/** Transport enablement applies to one exact plugin and server in the daemon database. */
export class PortableMcpGrants {
  constructor(private readonly database: Database) {}

  enable({ plugin, server }: PortableMcpServerId, transportRevision: string) {
    this.database.run(
      `INSERT INTO portable_mcp_grants (plugin, server, id, transport_revision)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (plugin, server) DO UPDATE SET
         id = excluded.id, transport_revision = excluded.transport_revision,
         tools_revision = NULL, invalidated = 0`,
      [plugin, server, randomUUID(), transportRevision],
    );
  }

  disable({ plugin, server }: PortableMcpServerId) {
    this.database.run("DELETE FROM portable_mcp_grants WHERE plugin = ? AND server = ?", [
      plugin,
      server,
    ]);
  }

  /** Remove every MCP grant belonging to one plugin (even if its manifest is no longer on disk). */
  disablePlugin(plugin: string) {
    this.database.run("DELETE FROM portable_mcp_grants WHERE plugin = ?", [plugin]);
  }

  get({ plugin, server }: PortableMcpServerId) {
    return this.database
      .query<Grant, [string, string]>(
        `SELECT id, transport_revision AS transportRevision, tools_revision AS toolsRevision, invalidated
         FROM portable_mcp_grants WHERE plugin = ? AND server = ?`,
      )
      .get(plugin, server);
  }

  pin({ plugin, server }: PortableMcpServerId, grant: Grant, toolsRevision: string) {
    this.database.run(
      `UPDATE portable_mcp_grants SET tools_revision = ?
       WHERE plugin = ? AND server = ? AND id = ? AND invalidated = 0 AND tools_revision IS NULL`,
      [toolsRevision, plugin, server, grant.id],
    );
    return this.get({ plugin, server });
  }

  /** Atomically update the pinned tool catalog revision on an active, non-invalidated grant. */
  repin({ plugin, server }: PortableMcpServerId, grant: Grant, toolsRevision: string) {
    this.database.run(
      `UPDATE portable_mcp_grants SET tools_revision = ?
       WHERE plugin = ? AND server = ? AND id = ? AND invalidated = 0`,
      [toolsRevision, plugin, server, grant.id],
    );
    return this.get({ plugin, server });
  }

  invalidate({ plugin, server }: PortableMcpServerId, grant: Grant) {
    this.database.run(
      "UPDATE portable_mcp_grants SET invalidated = 1 WHERE plugin = ? AND server = ? AND id = ?",
      [plugin, server, grant.id],
    );
  }
}
