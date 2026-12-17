import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  marketplaceIdSchema,
  type InstalledPluginSummary,
  type MarketplaceSummary,
  type PluginEnableRequest,
  type PluginInstallRequest,
  type PluginMarketplaceUpsertRequest,
  type PluginOAuthDisconnectRequest,
  type PluginOAuthStartRequest,
  type PluginOAuthStartResponse,
  type PluginOAuthStatus,
  type PluginPermissionRequest,
  type PluginServerSummary,
  type PluginsSnapshot,
  type PluginUninstallRequest,
} from "@overseer/protocol";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  fetchMarketplaceCatalog,
  installFromMarketplace,
  installFullPluginPackage,
  isSafeHttpsArchiveUrl,
  marketplaceCatalogSchema,
  parseGitHubRepoUrl,
  PluginMarketplaceError,
  uninstallFullPluginPackage,
} from "./plugin-marketplace.ts";
import type { PluginStateStore } from "./plugin-state-store.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  disconnectPortableMcpOAuth,
  getPortableMcpOAuthStatus,
  startPortableMcpOAuthConnect,
  type OAuthConnectSession,
} from "./portable-mcp-oauth.ts";
import type { PortableMcpPool } from "./portable-mcp-pool.ts";
import { PortableMcpError, resolvePortableMcpTarget } from "./portable-mcp-target.ts";
import {
  discoverPortablePluginPackages,
  type DiscoveredPortablePluginPackage,
} from "./portable-plugins.ts";

const MAX_ICON_BYTES = 64 * 1024;
const ALLOWED_ICON_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export class PluginManagerError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "PluginManagerError";
  }
}

export type PluginManagerOptions = {
  stateStore: PluginStateStore;
  grants: PortableMcpGrants;
  pool: PortableMcpPool;
  stateDirectory: string;
  pluginsRoot?: string;
  discoveryRoots?: readonly string[];
  onPluginInvalidated?: (pluginName: string) => Promise<void> | void;
  onChange?: (snapshot: PluginsSnapshot, voiceBrief: string) => void;
  fetchFn?: typeof fetch;
  githubToken?: string;
  oauthTimeoutMs?: number;
};

type PendingOAuthEntry = {
  connectId: string;
  plugin: string;
  server: string;
  session: OAuthConnectSession;
};

function serverKey(plugin: string, server: string): string {
  return `${plugin}\0${server}`;
}

function within(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local);
}

function sanitizeBriefText(text: string, maxLen: number): string {
  const collapsed = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen - 1)}…`;
}

function slugifyMarketplaceId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug || !marketplaceIdSchema.safeParse(slug).success) {
    throw new PluginManagerError(
      "invalid_request",
      "Marketplace name must contain letters or numbers.",
      400,
    );
  }
  return slug;
}

async function readPluginIconDataUrl(
  pkg: DiscoveredPortablePluginPackage,
): Promise<string | undefined> {
  const logoRel = pkg.interface?.logo?.replace(/^\.\//, "");
  if (
    !logoRel ||
    isAbsolute(logoRel) ||
    logoRel.includes("\\") ||
    logoRel.split("/").includes("..")
  )
    return undefined;
  const mime = ALLOWED_ICON_MIME[extname(logoRel).toLowerCase()];
  if (!mime) return undefined;
  try {
    const root = await realpath(pkg.root);
    using contained = new ContainedDirectory(root);
    await using handle = await contained.openFile(logoRel);
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_ICON_BYTES) return undefined;
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return `data:${mime};base64,${bytes.toString("base64")}`;
  } catch {
    return undefined;
  }
}

export function formatEnabledPluginsVoiceBrief(snapshot: PluginsSnapshot): string {
  const enabled = snapshot.plugins.filter((plugin) => plugin.enabled);
  if (enabled.length === 0) return "No connector plugins are currently enabled.";
  const parts = enabled.map((plugin) => {
    const label = sanitizeBriefText(plugin.displayName || plugin.name, 48);
    const desc = sanitizeBriefText(plugin.description, 80);
    return desc ? `${label} (${desc})` : label;
  });
  const header = "Enabled connector plugins (delegate requests for these to the operator): ";
  const full = `${header}${parts.join("; ")}.`;
  return full.length <= 540 ? full : `${full.slice(0, 537)}...`;
}

/**
 * Daemon-owned coordinator for plugin listing, marketplace installs, enablement,
 * permission tiers, OAuth connect/disconnect flows, and live change notifications.
 */
export class PluginManager {
  readonly #pluginsRoot: string;
  readonly #discoveryRoots: readonly string[] | undefined;
  readonly #pendingOAuth = new Map<string, PendingOAuthEntry>();
  readonly #lastErrors = new Map<string, string>();
  readonly #changeListeners = new Set<(snapshot: PluginsSnapshot, voiceBrief: string) => void>();
  #closed = false;

  constructor(private readonly options: PluginManagerOptions) {
    this.#pluginsRoot = resolve(options.pluginsRoot ?? join(homedir(), ".overseer", "plugins"));
    this.#discoveryRoots = options.discoveryRoots;
    if (options.onChange) this.#changeListeners.add(options.onChange);
  }

  onChange(listener: (snapshot: PluginsSnapshot, voiceBrief: string) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  #rootsForDiscovery(): readonly string[] | undefined {
    if (this.#discoveryRoots) return this.#discoveryRoots;
    if (this.options.pluginsRoot) return [this.#pluginsRoot];
    return undefined;
  }

  async snapshot(): Promise<PluginsSnapshot> {
    const catalog = await discoverPortablePluginPackages(this.#rootsForDiscovery());
    const installations = new Map(
      this.options.stateStore.listInstallations().map((rec) => [rec.plugin, rec]),
    );
    const managedRoot = await realpath(this.#pluginsRoot).catch(() => undefined);

    const installedNames = new Set<string>();
    const plugins: InstalledPluginSummary[] = [];
    for (const pkg of catalog.plugins) {
      installedNames.add(pkg.name);
      const record = installations.get(pkg.name);
      const pkgRealRoot = await realpath(pkg.root).catch(() => undefined);
      const managed = Boolean(managedRoot && pkgRealRoot && within(managedRoot, pkgRealRoot));

      const mcpServers: PluginServerSummary[] = [];
      for (const server of pkg.components.mcpServers) {
        const key = serverKey(pkg.name, server.name);
        const cached = this.options.stateStore.getCachedTools(pkg.name, server.name);
        const lastError = this.#lastErrors.get(key);
        let oauthStatus: PluginOAuthStatus = "not_required";
        if (server.declaration.type === "streamable-http") {
          if (this.#pendingOAuth.has(key)) {
            oauthStatus = "connecting";
          } else {
            const rawStatus = await getPortableMcpOAuthStatus(
              this.options.stateDirectory,
              { plugin: pkg.name, server: server.name },
              server.declaration.url,
              server.declaration.auth?.type === "oauth",
            );
            oauthStatus =
              rawStatus === "connected"
                ? "connected"
                : rawStatus === "none"
                  ? "not_required"
                  : "needs_auth";
          }
        }
        mcpServers.push({
          name: server.name,
          type: server.declaration.type,
          ...(server.declaration.type === "streamable-http" ? { url: server.declaration.url } : {}),
          oauthStatus,
          cachedToolCount: cached?.tools.length ?? 0,
          ...(cached && cached.tools.length > 0
            ? { cachedTools: cached.tools.slice(0, 256).map((t) => t.name) }
            : {}),
          ...(lastError ? { lastError } : {}),
        });
      }

      const iconDataUrl = await readPluginIconDataUrl(pkg);
      const summary: InstalledPluginSummary = {
        name: pkg.name,
        displayName: pkg.interface?.displayName ?? pkg.name,
        description: (pkg.interface?.shortDescription ?? pkg.description ?? "").slice(0, 600),
        ...(pkg.version ? { version: pkg.version } : {}),
        ...(pkg.interface?.category ? { category: pkg.interface.category } : {}),
        enabled: record?.enabled ?? false,
        permissionTier: record?.permissionTier ?? "allow_low_risk",
        skills: pkg.components.skills.map((skill) => skill.name),
        mcpServers,
        ...(iconDataUrl ? { iconDataUrl } : {}),
        ...(record?.source ? { source: record.source } : {}),
        managed,
        ...(record?.installedAt ? { installedAt: record.installedAt } : {}),
        ...(record?.updatedAt ? { updatedAt: record.updatedAt } : {}),
      };
      plugins.push(summary);
    }

    const marketplaces: MarketplaceSummary[] = this.options.stateStore
      .listMarketplaces()
      .map((mp) => {
        let entries: MarketplaceSummary["plugins"] = [];
        if (mp.cachedCatalogJson) {
          try {
            const parsed = marketplaceCatalogSchema.safeParse(JSON.parse(mp.cachedCatalogJson));
            if (parsed.success) {
              entries = parsed.data.plugins.map((item) => {
                const entry: MarketplaceSummary["plugins"][number] = {
                  name: item.name,
                  installed: installedNames.has(item.name),
                };
                if (item.description) entry.description = item.description.slice(0, 600);
                if (item.version) entry.version = item.version.slice(0, 64);
                if (item.category) entry.category = item.category.slice(0, 80);
                return entry;
              });
            }
          } catch {
            // Ignore malformed cached JSON; refresh replaces it.
          }
        }
        return {
          id: mp.id,
          name: mp.name,
          url: mp.url,
          builtin: mp.builtin,
          refreshedAt: mp.refreshedAt,
          plugins: entries,
        };
      });

    const hash = createHash("sha256");
    hash.update(this.options.stateStore.stateFingerprint());
    hash.update(
      JSON.stringify({
        plugins: plugins.map((p) => ({
          name: p.name,
          enabled: p.enabled,
          tier: p.permissionTier,
          servers: p.mcpServers.map((s) => [s.name, s.oauthStatus, s.cachedToolCount, s.lastError]),
        })),
        marketplaces: marketplaces.map((m) => [m.id, m.url, m.refreshedAt]),
      }),
    );

    return {
      fingerprint: hash.digest("hex").slice(0, 24),
      plugins,
      marketplaces,
    };
  }

  async enabledVoiceBrief(): Promise<{ hasEnabled: boolean; brief: string }> {
    const snap = await this.snapshot();
    return {
      hasEnabled: snap.plugins.some((p) => p.enabled),
      brief: formatEnabledPluginsVoiceBrief(snap),
    };
  }

  async install(
    request: PluginInstallRequest,
    context: { allowLocalPaths: boolean },
  ): Promise<PluginsSnapshot> {
    this.#assertOpen();
    const common = {
      pluginsRoot: this.#pluginsRoot,
      stateDirectory: this.options.stateDirectory,
      stateStore: this.options.stateStore,
      grants: this.options.grants,
      enable: request.enable ?? true,
      permissionTier: request.permissionTier,
      replace: request.replace ?? false,
      fetchFn: this.options.fetchFn,
      githubToken: this.options.githubToken,
    };

    let installedPlugin: string;
    try {
      if ("marketplaceId" in request) {
        const mp = this.options.stateStore.getMarketplace(request.marketplaceId);
        if (!mp) {
          throw new PluginManagerError(
            "not_found",
            `Unknown marketplace "${request.marketplaceId}".`,
            404,
          );
        }
        const res = await installFromMarketplace(mp.id, mp.url, request.plugin, common);
        installedPlugin = res.plugin;
      } else {
        const parsedUrl = URL.parse(request.source);
        if (parsedUrl) {
          if (parsedUrl.protocol !== "https:" || !isSafeHttpsArchiveUrl(parsedUrl)) {
            throw new PluginManagerError(
              "invalid_request",
              "Plugin install URL must be a safe HTTPS URL.",
              400,
            );
          }
        } else if (!context.allowLocalPaths) {
          throw new PluginManagerError(
            "forbidden",
            "Installing plugins from a local path requires desktop administrator access.",
            403,
          );
        }
        const res = await installFullPluginPackage(request.source, common);
        installedPlugin = res.plugin;
      }
    } catch (error) {
      throw this.#wrapError(error);
    }

    this.#clearErrorsForPlugin(installedPlugin);
    await this.#invalidatePluginRuntime(installedPlugin);
    return this.#emitChange();
  }

  async uninstall(request: PluginUninstallRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    this.#cancelPendingOAuthForPlugin(request.plugin);
    this.#clearErrorsForPlugin(request.plugin);
    try {
      await uninstallFullPluginPackage(request.plugin, {
        pluginsRoot: this.#pluginsRoot,
        stateDirectory: this.options.stateDirectory,
        stateStore: this.options.stateStore,
        grants: this.options.grants,
        onBeforeDelete: async (pluginName) => {
          await this.#invalidatePluginRuntime(pluginName);
        },
      });
    } catch (error) {
      throw this.#wrapError(error);
    }
    return this.#emitChange();
  }

  async setEnabled(request: PluginEnableRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    const pkg = await this.#requirePackage(request.plugin);
    if (request.enabled) {
      const resolvedServers: Array<{ name: string; revision: string }> = [];
      try {
        for (const server of pkg.components.mcpServers) {
          const { revision } = await resolvePortableMcpTarget(
            { plugin: pkg.name, server: server.name },
            this.options.stateDirectory,
            this.#rootsForDiscovery(),
          );
          resolvedServers.push({ name: server.name, revision });
        }
      } catch (error) {
        throw this.#wrapError(error);
      }
      this.#clearErrorsForPlugin(pkg.name);
      this.options.stateStore.setEnabled(pkg.name, true);
      for (const server of resolvedServers) {
        this.options.grants.enable({ plugin: pkg.name, server: server.name }, server.revision);
      }
    } else {
      this.#cancelPendingOAuthForPlugin(pkg.name);
      await this.#invalidatePluginRuntime(pkg.name);
      this.options.grants.disablePlugin(pkg.name);
      this.options.stateStore.setEnabled(pkg.name, false);
    }
    return this.#emitChange();
  }

  async setPermissionTier(request: PluginPermissionRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    await this.#requirePackage(request.plugin);
    this.options.stateStore.setPermissionTier(request.plugin, request.permissionTier);
    return this.#emitChange();
  }

  async startOAuth(request: PluginOAuthStartRequest): Promise<PluginOAuthStartResponse> {
    this.#assertOpen();
    let resolved;
    try {
      resolved = await resolvePortableMcpTarget(
        { plugin: request.plugin, server: request.server },
        this.options.stateDirectory,
        this.#rootsForDiscovery(),
      );
    } catch (error) {
      throw this.#wrapError(error, 404);
    }
    if (resolved.target.type !== "streamable-http") {
      throw new PluginManagerError(
        "invalid_request",
        `MCP server "${request.plugin}/${request.server}" uses stdio and does not support OAuth.`,
        400,
      );
    }

    const key = serverKey(request.plugin, request.server);
    this.#cancelPendingOAuthKey(key);
    this.#lastErrors.delete(key);

    let session: OAuthConnectSession;
    try {
      session = await startPortableMcpOAuthConnect({
        stateDirectory: this.options.stateDirectory,
        id: { plugin: request.plugin, server: request.server },
        serverUrl: resolved.target.url,
        oauth: resolved.target.oauth,
        readOnly: request.readOnly,
        force: request.force,
        timeoutMs: this.options.oauthTimeoutMs,
        fetchFn: this.options.fetchFn,
      });
    } catch (error) {
      const wrapped = this.#wrapError(error, 502);
      this.#lastErrors.set(key, wrapped.message.slice(0, 300));
      void this.#emitChange().catch(() => undefined);
      throw wrapped;
    }

    if (session.alreadyAuthorized) {
      await this.#warmToolsAfterAuth(request.plugin, request.server);
      void this.#emitChange().catch(() => undefined);
      return {
        plugin: request.plugin,
        server: request.server,
        alreadyAuthorized: true,
      };
    }

    const connectId = randomUUID();
    const entry: PendingOAuthEntry = {
      connectId,
      plugin: request.plugin,
      server: request.server,
      session,
    };
    this.#pendingOAuth.set(key, entry);
    void this.#emitChange().catch(() => undefined);

    void session
      .waitForCompletion()
      .then(async () => {
        if (this.#closed || this.#pendingOAuth.get(key)?.connectId !== connectId) return;
        this.#pendingOAuth.delete(key);
        this.#lastErrors.delete(key);
        await this.#warmToolsAfterAuth(request.plugin, request.server);
        if (!this.#closed) await this.#emitChange();
      })
      .catch(async (error: unknown) => {
        if (this.#closed || this.#pendingOAuth.get(key)?.connectId !== connectId) return;
        this.#pendingOAuth.delete(key);
        const msg = error instanceof Error ? error.message : "OAuth sign-in did not complete.";
        this.#lastErrors.set(key, sanitizeBriefText(msg, 300));
        await this.#emitChange().catch(() => undefined);
      });

    return {
      plugin: request.plugin,
      server: request.server,
      alreadyAuthorized: false,
      ...(session.authorizationUrl ? { authorizationUrl: session.authorizationUrl } : {}),
      connectId,
      callbackHost: "127.0.0.1",
    };
  }

  async disconnectOAuth(request: PluginOAuthDisconnectRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    let resolved;
    try {
      resolved = await resolvePortableMcpTarget(
        { plugin: request.plugin, server: request.server },
        this.options.stateDirectory,
        this.#rootsForDiscovery(),
      );
    } catch (error) {
      throw this.#wrapError(error, 404);
    }
    if (resolved.target.type !== "streamable-http") {
      throw new PluginManagerError(
        "invalid_request",
        `MCP server "${request.plugin}/${request.server}" uses stdio and does not use OAuth.`,
        400,
      );
    }
    const key = serverKey(request.plugin, request.server);
    this.#cancelPendingOAuthKey(key);
    this.#lastErrors.delete(key);
    await this.#invalidatePluginRuntime(request.plugin);
    await disconnectPortableMcpOAuth(
      this.options.stateDirectory,
      { plugin: request.plugin, server: request.server },
      resolved.target.url,
    );
    this.options.stateStore.clearCachedTools(request.plugin, request.server);
    return this.#emitChange();
  }

  async upsertMarketplace(
    request: PluginMarketplaceUpsertRequest,
    context: { allowLocalPaths: boolean },
  ): Promise<PluginsSnapshot> {
    this.#assertOpen();
    const github = parseGitHubRepoUrl(request.url);
    if (!github) {
      if (URL.parse(request.url)) {
        throw new PluginManagerError(
          "invalid_request",
          "Marketplace URL must be a GitHub repository URL (https://github.com/owner/repo).",
          400,
        );
      }
      if (!context.allowLocalPaths) {
        throw new PluginManagerError(
          "forbidden",
          "Adding a local marketplace directory requires desktop administrator access.",
          403,
        );
      }
      const info = await stat(request.url).catch(() => undefined);
      if (!info?.isDirectory()) {
        throw new PluginManagerError(
          "invalid_request",
          "Local marketplace path must be an existing directory.",
          400,
        );
      }
    }

    const id = request.id ?? slugifyMarketplaceId(request.name);
    const existing = this.options.stateStore.getMarketplace(id);
    if (existing?.builtin) {
      throw new PluginManagerError(
        "conflict",
        `Built-in marketplace "${id}" cannot be modified.`,
        409,
      );
    }
    try {
      this.options.stateStore.upsertMarketplace({ id, name: request.name, url: request.url });
    } catch (error) {
      throw this.#wrapError(error);
    }

    // Best-effort immediate catalog refresh so new marketplaces appear populated right away.
    try {
      const catalog = await fetchMarketplaceCatalog(request.url, {
        fetchFn: this.options.fetchFn,
        githubToken: this.options.githubToken,
      });
      this.options.stateStore.saveMarketplaceCatalog(id, JSON.stringify(catalog));
    } catch {
      // Marketplace was saved; user can retry Refresh from UI if network/auth isn't ready yet.
    }
    return this.#emitChange();
  }

  async removeMarketplace(id: string): Promise<PluginsSnapshot> {
    this.#assertOpen();
    const existing = this.options.stateStore.getMarketplace(id);
    if (!existing) {
      throw new PluginManagerError("not_found", `Marketplace "${id}" was not found.`, 404);
    }
    if (existing.builtin) {
      throw new PluginManagerError(
        "forbidden",
        `Built-in marketplace "${id}" cannot be removed.`,
        403,
      );
    }
    this.options.stateStore.removeMarketplace(id);
    return this.#emitChange();
  }

  async refreshMarketplace(id: string): Promise<PluginsSnapshot> {
    this.#assertOpen();
    const mp = this.options.stateStore.getMarketplace(id);
    if (!mp) {
      throw new PluginManagerError("not_found", `Marketplace "${id}" was not found.`, 404);
    }
    try {
      const catalog = await fetchMarketplaceCatalog(mp.url, {
        fetchFn: this.options.fetchFn,
        githubToken: this.options.githubToken,
      });
      this.options.stateStore.saveMarketplaceCatalog(id, JSON.stringify(catalog));
    } catch (error) {
      throw this.#wrapError(error, 502);
    }
    return this.#emitChange();
  }

  close(): void {
    this.#closed = true;
    for (const entry of this.#pendingOAuth.values()) {
      entry.session.cancel();
    }
    this.#pendingOAuth.clear();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new PluginManagerError("unavailable", "Plugin manager is shutting down.", 503);
    }
  }

  async #requirePackage(pluginName: string): Promise<DiscoveredPortablePluginPackage> {
    const catalog = await discoverPortablePluginPackages(this.#rootsForDiscovery());
    const pkg = catalog.plugins.find((entry) => entry.name === pluginName);
    if (!pkg) {
      throw new PluginManagerError("not_found", `Plugin "${pluginName}" is not installed.`, 404);
    }
    return pkg;
  }

  async #invalidatePluginRuntime(pluginName: string): Promise<void> {
    await this.options.onPluginInvalidated?.(pluginName);
    await this.options.pool.evict({ plugin: pluginName });
  }

  async #warmToolsAfterAuth(plugin: string, server: string): Promise<void> {
    await this.options.pool.evict({ plugin, server });
    if (this.options.grants.get({ plugin, server })) {
      await this.options.pool
        .listTools({ plugin, server }, { refresh: true })
        .catch(() => undefined);
    }
  }

  #cancelPendingOAuthKey(key: string): void {
    const pending = this.#pendingOAuth.get(key);
    if (!pending) return;
    this.#pendingOAuth.delete(key);
    pending.session.cancel();
  }

  #cancelPendingOAuthForPlugin(plugin: string): void {
    for (const [key, entry] of this.#pendingOAuth) {
      if (entry.plugin === plugin) {
        this.#pendingOAuth.delete(key);
        entry.session.cancel();
      }
    }
  }

  #clearErrorsForPlugin(plugin: string): void {
    for (const key of this.#lastErrors.keys()) {
      if (key.startsWith(`${plugin}\0`)) this.#lastErrors.delete(key);
    }
  }

  async #emitChange(): Promise<PluginsSnapshot> {
    const snap = await this.snapshot();
    const voiceBrief = formatEnabledPluginsVoiceBrief(snap);
    for (const listener of this.#changeListeners) {
      try {
        listener(snap, voiceBrief);
      } catch {
        // Notification listeners must never break mutations.
      }
    }
    return snap;
  }

  #wrapError(error: unknown, fallbackStatus = 400): PluginManagerError {
    if (error instanceof PluginManagerError) return error;
    if (error instanceof PluginMarketplaceError || error instanceof PortableMcpError) {
      return new PluginManagerError("plugin_error", error.message, fallbackStatus);
    }
    return new PluginManagerError(
      "plugin_error",
      error instanceof Error ? error.message : "Plugin operation failed.",
      fallbackStatus,
    );
  }
}
