import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  pluginAppliedUpdateSchema,
  pluginPendingUpdateSchema,
  type PluginAppliedUpdate,
  type PluginPendingUpdate,
} from "@overseer/protocol";
import { z } from "zod";
import type { KnownRecipients } from "./owner-asked.ts";
import { canonicalJson } from "./portable-mcp-target.ts";

export const DEFAULT_MARKETPLACE_ID = "heliasar";
export const DEFAULT_MARKETPLACE_NAME = "Heliasar";
export const DEFAULT_MARKETPLACE_URL = "https://github.com/becksclair/heliasar-marketplace";

export const pluginPermissionTierSchema = z.enum(["ask", "allow_low_risk", "full_access"]);
export type PluginPermissionTier = z.infer<typeof pluginPermissionTierSchema>;

export const pluginInstallSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), path: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("archive"),
    path: z.string().min(1),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("marketplace"),
    marketplaceId: z.string().min(1),
    plugin: z.string().min(1),
    url: z.string().min(1).optional(),
  }),
]);
export type PluginInstallSource = z.infer<typeof pluginInstallSourceSchema>;

export const cachedMcpToolAnnotationsSchema = z.object({
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  openWorldHint: z.boolean().optional(),
});
export type CachedMcpToolAnnotations = z.infer<typeof cachedMcpToolAnnotationsSchema>;

export const cachedMcpToolSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown()).optional(),
  annotations: cachedMcpToolAnnotationsSchema.optional(),
  /** It sends messages for the owner, who sees each one first unless the plugin has full access. */
  sendsMessage: z.boolean().optional(),
});
export type CachedMcpTool = z.infer<typeof cachedMcpToolSchema>;

export type PluginInstallationRecord = {
  plugin: string;
  enabled: boolean;
  permissionTier: PluginPermissionTier;
  source?: PluginInstallSource;
  installedAt: string;
  updatedAt: string;
};

export type PluginMarketplaceRecord = {
  id: string;
  name: string;
  url: string;
  builtin: boolean;
  cachedCatalogJson: string | null;
  refreshedAt: string | null;
  checkedAt: string | null;
  checkError: string | null;
};

export type PluginUpdateRecord = {
  applied?: PluginAppliedUpdate;
  pending?: PluginPendingUpdate;
};

export type CachedMcpCatalogRecord = {
  plugin: string;
  server: string;
  toolsRevision: string;
  tools: CachedMcpTool[];
  updatedAt: string;
};

/** Schema 58: daemon-owned plugin installations, permission tiers, marketplaces, and tool cache. */
export function migratePluginStateStore(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS plugin_installations (
      plugin TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      permission_tier TEXT NOT NULL DEFAULT 'allow_low_risk'
        CHECK (permission_tier IN ('ask', 'allow_low_risk', 'full_access')),
      source_json TEXT,
      installed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS plugin_marketplaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
      cached_catalog_json TEXT,
      refreshed_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS portable_mcp_tool_cache (
      plugin TEXT NOT NULL,
      server TEXT NOT NULL,
      tools_revision TEXT NOT NULL,
      catalog_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin, server)
    ) STRICT;
  `);

  database
    .query(
      `INSERT OR IGNORE INTO plugin_marketplaces (id, name, url, builtin)
       VALUES (?, ?, ?, 1)`,
    )
    .run(DEFAULT_MARKETPLACE_ID, DEFAULT_MARKETPLACE_NAME, DEFAULT_MARKETPLACE_URL);
}

/** To whom a name goes in a plugin, as the owner approved it on a card. */
export function createPluginRecipients(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS plugin_recipients (
      plugin TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT NOT NULL,
      -- The name that the plugin showed for the address then.
      shown_name TEXT,
      approved_at TEXT NOT NULL,
      PRIMARY KEY (plugin, name, address)
    ) STRICT;
  `);
}

/** Schema 75: what automatic updates did, what they are waiting for, and when they last looked. */
export function migratePluginUpdates(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS plugin_updates (
      plugin TEXT PRIMARY KEY,
      applied_json TEXT CHECK (applied_json IS NULL OR json_valid(applied_json)),
      pending_json TEXT CHECK (pending_json IS NULL OR json_valid(pending_json))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS plugin_replacements (
      plugin TEXT PRIMARY KEY,
      backup TEXT NOT NULL
    ) STRICT;
  `);
  const columns = database
    .query<{ name: string }, []>("PRAGMA table_info(plugin_marketplaces)")
    .all();
  if (!columns.some((column) => column.name === "checked_at"))
    database.exec(`
      ALTER TABLE plugin_marketplaces ADD COLUMN checked_at TEXT;
      ALTER TABLE plugin_marketplaces ADD COLUMN check_error TEXT;
      UPDATE plugin_marketplaces SET checked_at = refreshed_at;
    `);
}

type InstallationRow = {
  plugin: string;
  enabled: number;
  permission_tier: string;
  source_json: string | null;
  installed_at: string;
  updated_at: string;
};

type MarketplaceRow = {
  id: string;
  name: string;
  url: string;
  builtin: number;
  cached_catalog_json: string | null;
  refreshed_at: string | null;
  checked_at: string | null;
  check_error: string | null;
};

type CacheRow = {
  plugin: string;
  server: string;
  tools_revision: string;
  catalog_json: string;
  updated_at: string;
};

function mapInstallation(row: InstallationRow): PluginInstallationRecord {
  const tier = pluginPermissionTierSchema.parse(row.permission_tier);
  let source: PluginInstallSource | undefined;
  if (row.source_json) {
    const parsed = pluginInstallSourceSchema.safeParse(JSON.parse(row.source_json));
    if (parsed.success) source = parsed.data;
  }
  return {
    plugin: row.plugin,
    enabled: row.enabled === 1,
    permissionTier: tier,
    ...(source && { source }),
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}

function mapMarketplace(row: MarketplaceRow): PluginMarketplaceRecord {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    builtin: row.builtin === 1,
    cachedCatalogJson: row.cached_catalog_json,
    refreshedAt: row.refreshed_at,
    checkedAt: row.checked_at,
    checkError: row.check_error,
  };
}

/** Persistent plugin enablement, permission tier, marketplace registry, and cached MCP tool catalog. */
export class PluginStateStore {
  constructor(private readonly database: Database) {}

  readonly knownRecipients: KnownRecipients = {
    of: (plugin, name) =>
      this.database
        .query<{ address: string; name: string | null }, [string, string]>(
          "SELECT address, shown_name AS name FROM plugin_recipients WHERE plugin = ? AND name = ?",
        )
        .all(plugin, name)
        .map(({ address, name: shown }) => (shown ? { address, name: shown } : { address })),
    add: (plugin, name, { address, name: shown = null }) =>
      this.database.run(
        `INSERT INTO plugin_recipients (plugin, name, address, shown_name, approved_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (plugin, name, address) DO UPDATE SET
           shown_name = excluded.shown_name, approved_at = excluded.approved_at`,
        [plugin, name, address, shown, new Date().toISOString()],
      ),
  };

  listInstallations(): PluginInstallationRecord[] {
    return this.database
      .query<InstallationRow, []>(
        `SELECT plugin, enabled, permission_tier, source_json, installed_at, updated_at
         FROM plugin_installations ORDER BY plugin`,
      )
      .all()
      .map(mapInstallation);
  }

  getInstallation(plugin: string): PluginInstallationRecord | undefined {
    const row = this.database
      .query<InstallationRow, [string]>(
        `SELECT plugin, enabled, permission_tier, source_json, installed_at, updated_at
         FROM plugin_installations WHERE plugin = ?`,
      )
      .get(plugin);
    return row ? mapInstallation(row) : undefined;
  }

  /** Save several plugin changes as one, so a crash keeps all of them or none. */
  atomically<T>(work: () => T): T {
    return this.database.transaction(work)();
  }

  upsertInstallation(input: {
    plugin: string;
    enabled?: boolean;
    permissionTier?: PluginPermissionTier;
    source?: PluginInstallSource;
    now?: string;
  }): PluginInstallationRecord {
    return this.database.transaction(() => {
      const timestamp = input.now ?? new Date().toISOString();
      const existing = this.getInstallation(input.plugin);
      const enabled = input.enabled ?? existing?.enabled ?? false;
      const permissionTier = pluginPermissionTierSchema.parse(
        input.permissionTier ?? existing?.permissionTier ?? "allow_low_risk",
      );
      const source = input.source ?? existing?.source;
      const sourceJson = source ? JSON.stringify(pluginInstallSourceSchema.parse(source)) : null;

      this.database.run(
        `INSERT INTO plugin_installations (plugin, enabled, permission_tier, source_json, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (plugin) DO UPDATE SET
           enabled = excluded.enabled,
           permission_tier = excluded.permission_tier,
           source_json = COALESCE(excluded.source_json, plugin_installations.source_json),
           updated_at = excluded.updated_at`,
        [input.plugin, enabled ? 1 : 0, permissionTier, sourceJson, timestamp, timestamp],
      );
      return this.getInstallation(input.plugin)!;
    })();
  }

  setEnabled(
    plugin: string,
    enabled: boolean,
    now = new Date().toISOString(),
  ): PluginInstallationRecord {
    return this.upsertInstallation({ plugin, enabled, now });
  }

  setPermissionTier(
    plugin: string,
    permissionTier: PluginPermissionTier,
    now = new Date().toISOString(),
  ): PluginInstallationRecord {
    return this.upsertInstallation({ plugin, permissionTier, now });
  }

  removeInstallation(plugin: string): void {
    this.database.transaction(() => {
      this.database.run("DELETE FROM plugin_installations WHERE plugin = ?", [plugin]);
      this.database.run("DELETE FROM plugin_recipients WHERE plugin = ?", [plugin]);
      this.database.run("DELETE FROM portable_mcp_tool_cache WHERE plugin = ?", [plugin]);
      this.clearUpdate(plugin);
      this.finishReplacement(plugin);
    })();
  }

  /** Remember which backup holds the installed version until its replacement is saved. */
  startReplacement(plugin: string, backup: string): void {
    this.database.run("INSERT OR REPLACE INTO plugin_replacements (plugin, backup) VALUES (?, ?)", [
      plugin,
      backup,
    ]);
  }

  finishReplacement(plugin: string): void {
    this.database.run("DELETE FROM plugin_replacements WHERE plugin = ?", [plugin]);
  }

  /** The backup an unsaved replacement left behind. */
  unfinishedReplacement(plugin: string): string | undefined {
    return this.database
      .query<{ backup: string }, [string]>(
        "SELECT backup FROM plugin_replacements WHERE plugin = ?",
      )
      .get(plugin)?.backup;
  }

  listUpdates(): Map<string, PluginUpdateRecord> {
    const rows = this.database
      .query<{ plugin: string; applied_json: string | null; pending_json: string | null }, []>(
        "SELECT plugin, applied_json, pending_json FROM plugin_updates",
      )
      .all();
    return new Map(
      rows.map((row) => [
        row.plugin,
        {
          ...(row.applied_json && {
            applied: pluginAppliedUpdateSchema.parse(JSON.parse(row.applied_json)),
          }),
          ...(row.pending_json && {
            pending: pluginPendingUpdateSchema.parse(JSON.parse(row.pending_json)),
          }),
        },
      ]),
    );
  }

  /** Record an automatic update. Whatever was pending is now installed. */
  saveAppliedUpdate(plugin: string, applied: PluginAppliedUpdate): void {
    this.database.run(
      `INSERT INTO plugin_updates (plugin, applied_json) VALUES (?, ?)
       ON CONFLICT (plugin) DO UPDATE SET applied_json = excluded.applied_json, pending_json = NULL`,
      [plugin, JSON.stringify(applied)],
    );
  }

  savePendingUpdate(plugin: string, pending: PluginPendingUpdate | undefined): void {
    this.database.run(
      `INSERT INTO plugin_updates (plugin, pending_json) VALUES (?, ?)
       ON CONFLICT (plugin) DO UPDATE SET pending_json = excluded.pending_json`,
      [plugin, pending ? JSON.stringify(pending) : null],
    );
  }

  /** Forget update history that no longer describes what is on disk. */
  clearUpdate(plugin: string): void {
    this.database.run("DELETE FROM plugin_updates WHERE plugin = ?", [plugin]);
  }

  listMarketplaces(): PluginMarketplaceRecord[] {
    return this.database
      .query<MarketplaceRow, []>(
        `SELECT id, name, url, builtin, cached_catalog_json, refreshed_at, checked_at, check_error
         FROM plugin_marketplaces ORDER BY builtin DESC, name ASC, id ASC`,
      )
      .all()
      .map(mapMarketplace);
  }

  getMarketplace(id: string): PluginMarketplaceRecord | undefined {
    const row = this.database
      .query<MarketplaceRow, [string]>(
        `SELECT id, name, url, builtin, cached_catalog_json, refreshed_at, checked_at, check_error
         FROM plugin_marketplaces WHERE id = ?`,
      )
      .get(id);
    return row ? mapMarketplace(row) : undefined;
  }

  upsertMarketplace(input: { id: string; name: string; url: string }): PluginMarketplaceRecord {
    return this.database.transaction(() => {
      const existing = this.getMarketplace(input.id);
      if (existing?.builtin) {
        throw new Error(`Built-in marketplace "${input.id}" cannot be overwritten.`);
      }
      const urlChanged = existing !== undefined && existing.url !== input.url;
      this.database.run(
        `INSERT INTO plugin_marketplaces (id, name, url, builtin)
         VALUES (?, ?, ?, 0)
         ON CONFLICT (id) DO UPDATE SET
           name = excluded.name,
           url = excluded.url,
           cached_catalog_json = CASE WHEN ? THEN NULL ELSE plugin_marketplaces.cached_catalog_json END,
           refreshed_at = CASE WHEN ? THEN NULL ELSE plugin_marketplaces.refreshed_at END,
           checked_at = CASE WHEN ? THEN NULL ELSE plugin_marketplaces.checked_at END,
           check_error = CASE WHEN ? THEN NULL ELSE plugin_marketplaces.check_error END`,
        [input.id, input.name, input.url, ...Array<number>(4).fill(urlChanged ? 1 : 0)],
      );
      return this.getMarketplace(input.id)!;
    })();
  }

  saveMarketplaceCatalog(
    id: string,
    catalogJson: string,
    refreshedAt = new Date().toISOString(),
  ): void {
    this.database.run(
      `UPDATE plugin_marketplaces
       SET cached_catalog_json = ?, refreshed_at = ?, checked_at = ?, check_error = NULL
       WHERE id = ?`,
      [catalogJson, refreshedAt, refreshedAt, id],
    );
  }

  /** The last good catalog stays in place when a check fails. */
  saveMarketplaceCheckError(id: string, error: string, now = new Date().toISOString()): void {
    this.database.run(
      "UPDATE plugin_marketplaces SET checked_at = ?, check_error = ? WHERE id = ?",
      [now, error.slice(0, 400), id],
    );
  }

  removeMarketplace(id: string): boolean {
    const existing = this.getMarketplace(id);
    if (!existing || existing.builtin) return false;
    this.database.run("DELETE FROM plugin_marketplaces WHERE id = ? AND builtin = 0", [id]);
    return true;
  }

  getCachedTools(plugin: string, server: string): CachedMcpCatalogRecord | undefined {
    const row = this.database
      .query<CacheRow, [string, string]>(
        `SELECT plugin, server, tools_revision, catalog_json, updated_at
         FROM portable_mcp_tool_cache WHERE plugin = ? AND server = ?`,
      )
      .get(plugin, server);
    if (!row) return;
    try {
      const parsed = z.array(cachedMcpToolSchema).safeParse(JSON.parse(row.catalog_json));
      if (!parsed.success) return;
      return {
        plugin: row.plugin,
        server: row.server,
        toolsRevision: row.tools_revision,
        tools: parsed.data,
        updatedAt: row.updated_at,
      };
    } catch {
      return;
    }
  }

  saveCachedTools(
    plugin: string,
    server: string,
    toolsRevision: string,
    tools: readonly CachedMcpTool[],
    now = new Date().toISOString(),
  ): void {
    const validated = z.array(cachedMcpToolSchema).parse(tools);
    this.database.run(
      `INSERT INTO portable_mcp_tool_cache (plugin, server, tools_revision, catalog_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (plugin, server) DO UPDATE SET
         tools_revision = excluded.tools_revision,
         catalog_json = excluded.catalog_json,
         updated_at = excluded.updated_at`,
      [plugin, server, toolsRevision, JSON.stringify(validated), now],
    );
  }

  clearCachedTools(plugin: string, server?: string): void {
    if (server !== undefined) {
      this.database.run("DELETE FROM portable_mcp_tool_cache WHERE plugin = ? AND server = ?", [
        plugin,
        server,
      ]);
      return;
    }
    this.database.run("DELETE FROM portable_mcp_tool_cache WHERE plugin = ?", [plugin]);
  }

  /** Deterministic fingerprint of enabled plugins, tiers, and cached tool revisions. */
  stateFingerprint(): string {
    const installations = this.listInstallations().map(({ plugin, enabled, permissionTier }) => ({
      plugin,
      enabled,
      permissionTier,
    }));
    const caches = this.database
      .query<{ plugin: string; server: string; tools_revision: string }, []>(
        `SELECT plugin, server, tools_revision FROM portable_mcp_tool_cache ORDER BY plugin, server`,
      )
      .all();
    return createHash("sha256").update(canonicalJson({ installations, caches })).digest("hex");
  }
}
