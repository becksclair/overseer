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
  type PluginPendingUpdate,
  type PluginPermissionRequest,
  type PluginSecretAccessRequest,
  type PluginServerSummary,
  type PluginsSnapshot,
  type PluginUninstallRequest,
} from "@overseer/protocol";
import type { ConnectorEventManager } from "./connector-event-manager.ts";
import { ContainedDirectory } from "./contained-directory.ts";
import {
  containsOnePasswordReference,
  maskOnePasswordReferences,
  extractOnePasswordReferences,
  OnePasswordError,
  type OnePasswordSecretPlane,
} from "./onepassword-secrets.ts";
import {
  fetchMarketplaceCatalog,
  installFromMarketplace,
  installFullPluginPackage,
  isSafeHttpsArchiveUrl,
  isSameSource,
  marketplaceCatalogSchema,
  parseGitHubRepoUrl,
  PluginMarketplaceError,
  type PluginReplacement,
  uninstallFullPluginPackage,
} from "./plugin-marketplace.ts";
import type { PluginInstallSource, PluginStateStore } from "./plugin-state-store.ts";
import type { PortableMcpGrants } from "./portable-mcp-grants.ts";
import {
  disconnectPortableMcpOAuth,
  readPortableMcpSignIn,
  scopeErrors,
  PortableMcpScopeReviewRequired,
  portableMcpGrants,
  PluginOAuthCallbackRegistry,
  PortableMcpCallbackRefusedError,
  PortableMcpOutageError,
  startPortableMcpOAuthConnect,
  type OAuthConnectSession,
} from "./portable-mcp-oauth.ts";
import type { ApprovedSender } from "./plugin-approvals.ts";
import { evaluatePluginToolPermission, type PortableMcpPool } from "./portable-mcp-pool.ts";
import {
  canonicalJson,
  PortableMcpError,
  resolvePortableMcpTarget,
} from "./portable-mcp-target.ts";
import {
  discoverPortablePluginPackages,
  type DiscoveredPortablePluginPackage,
} from "./portable-plugins.ts";
import type { SessionChannelContext } from "./session-channel.ts";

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

/** The plugin is in use, so its update waits. */
class PluginBusyError extends PluginManagerError {
  constructor(reason: string) {
    super("conflict", reason, 409);
  }
}

type PluginUpdateCandidate = {
  plugin: string;
  marketplaceId: string;
  version: string;
};

const IN_USE = "The plugin is in use. Try again when it finishes.";

/** Newer by semantic versioning. A missing or unordered version is never newer. */
function isNewerVersion(candidate: string | undefined, installed: string | undefined): boolean {
  if (!candidate || !installed) return false;
  try {
    return Bun.semver.order(candidate, installed) === 1;
  } catch {
    return false;
  }
}

/** Everything that decides who receives each server's secrets. The references themselves do not. */
function secretRecipients(pkg: DiscoveredPortablePluginPackage | undefined): Map<string, string> {
  return new Map(
    pkg?.components.mcpServers.map(({ name, declaration }) => {
      if (declaration.type === "streamable-http") return [name, declaration.url];
      const env = Object.entries(declaration.env ?? {}).map(([key, value]) => [
        key,
        maskOnePasswordReferences(value),
      ]);
      return [name, canonicalJson({ ...declaration, env: Object.fromEntries(env) })];
    }),
  );
}

/** The version a marketplace offers over the installed one, if it is where the plugin came from. */
function offeredVersion(
  source: PluginInstallSource | undefined,
  marketplace: { id: string; url: string },
  listed: string | undefined,
  installed: string | undefined,
): string | undefined {
  return source?.kind === "marketplace" &&
    source.marketplaceId === marketplace.id &&
    (!source.url || source.url === marketplace.url) &&
    isNewerVersion(listed, installed)
    ? listed
    : undefined;
}

export type PluginManagerOptions = {
  stateStore: PluginStateStore;
  grants: PortableMcpGrants;
  pool: PortableMcpPool;
  stateDirectory: string;
  secretPlane?: OnePasswordSecretPlane;
  connectorEvents?: Pick<
    ConnectorEventManager,
    | "getServerEventSummary"
    | "stateFingerprint"
    | "withPluginRevocation"
    | "revokeForPlugin"
    | "reconcileOnce"
    | "revokeForServer"
    | "abandonRevocations"
    | "clearCachedEventsForPlugin"
  >;
  pluginsRoot?: string;
  discoveryRoots?: readonly string[];
  onPluginInvalidated?: (pluginName: string) => Promise<void> | void;
  /** Why replacing this plugin now would interrupt something, if it would. */
  busyReason?: (pluginName: string) => string | undefined;
  onChange?: (snapshot: PluginsSnapshot, voiceBrief: string) => void;
  fetchFn?: typeof fetch;
  githubToken?: string;
  oauthTimeoutMs?: number;
  /**
   * How long a replacement waits for Overseer's own work with the plugin before it is refused as
   * busy. The desktop app gives up on an install after a minute.
   */
  backgroundWorkMs?: number;
  /** The daemon's public address, where a sign-in can finish on any device. */
  oauthInternetOrigin?: string;
  /** Its address in the tailnet, for providers that do not take the public one. */
  oauthCallbackOrigin?: string;
  resolveOAuthCallbackOrigin?: () => Promise<string | undefined> | string | undefined;
};

function normalizeOAuthCallbackUrl(origin: string | undefined): string | undefined {
  if (!origin) return undefined;
  const parsed = URL.parse(origin.trim());
  if (
    !parsed ||
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    return undefined;
  }
  return new URL("/v1/plugins/oauth/callback", parsed.origin).href;
}

type PendingOAuthEntry = {
  connectId: string;
  plugin: string;
  server: string;
  session: OAuthConnectSession;
};

function declaredSecretReferencesForServer(
  declaration: DiscoveredPortablePluginPackage["components"]["mcpServers"][number]["declaration"],
): string[] {
  const declaredSecretRefs: string[] = [];
  const rawSecretRecord =
    declaration.type === "streamable-http" ? declaration.headers : declaration.env;
  if (!rawSecretRecord) return declaredSecretRefs;
  const seenRefs = new Set<string>();
  for (const rawValue of Object.values(rawSecretRecord)) {
    if (!containsOnePasswordReference(rawValue)) continue;
    try {
      for (const match of extractOnePasswordReferences(rawValue)) {
        if (seenRefs.has(match.raw) || declaredSecretRefs.length >= 32) continue;
        seenRefs.add(match.raw);
        declaredSecretRefs.push(match.raw.slice(0, 512));
      }
    } catch {
      // Malformed op:// declarations are rejected during target resolution.
    }
  }
  return declaredSecretRefs;
}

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

function hasValidImageMagic(bytes: Uint8Array, mime: string): boolean {
  if (mime === "image/png") {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === "image/webp") {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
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
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const actual = bytes.subarray(0, offset);
    if (!hasValidImageMagic(actual, mime)) return undefined;
    return `data:${mime};base64,${actual.toString("base64")}`;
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
  readonly #pendingOAuthAborts = new Map<string, AbortController>();
  readonly #oauthCallbacks = new PluginOAuthCallbackRegistry();
  readonly #oauthGeneration = new Map<string, number>();
  readonly #pluginOAuthGeneration = new Map<string, number>();
  readonly #lastErrors = new Map<string, string>();
  readonly #changeListeners = new Set<(snapshot: PluginsSnapshot, voiceBrief: string) => void>();
  #mutationQueue: Promise<void> = Promise.resolve();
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

  async snapshot(options: { session?: SessionChannelContext } = {}): Promise<PluginsSnapshot> {
    const session = options.session ?? {};
    const catalog = await discoverPortablePluginPackages(this.#rootsForDiscovery(), { session });
    const installations = new Map(
      this.options.stateStore.listInstallations().map((rec) => [rec.plugin, rec]),
    );
    const allowedRefsByServer =
      (await this.options.secretPlane?.listAllowedPluginSecretRefs().catch(() => undefined)) ?? {};
    const managedRoot = await realpath(this.#pluginsRoot).catch(() => undefined);
    const updates = this.options.stateStore.listUpdates();

    const installedNames = new Set<string>();
    const plugins: InstalledPluginSummary[] = [];
    for (const pkg of catalog.plugins.slice(0, 256)) {
      installedNames.add(pkg.name);
      const record = installations.get(pkg.name);
      const enabled =
        record?.enabled ??
        (pkg.bundled === true &&
          (pkg.sessionScope === "phone-call-only" || pkg.name === "picture-studio"));
      const pkgRealRoot = await realpath(pkg.root).catch(() => undefined);
      const managed = Boolean(managedRoot && pkgRealRoot && within(managedRoot, pkgRealRoot));

      const mcpServers: PluginServerSummary[] = [];
      for (const server of pkg.components.mcpServers.slice(0, 32)) {
        const key = serverKey(pkg.name, server.name);
        const cached = this.options.stateStore.getCachedTools(pkg.name, server.name);
        let lastError = this.#lastErrors.get(key)?.slice(0, 400);
        let oauthStatus: PluginOAuthStatus = "not_required";
        if (server.declaration.type === "streamable-http") {
          if (this.#pendingOAuth.has(key)) {
            oauthStatus = "connecting";
          } else {
            const signIn = await readPortableMcpSignIn(
              this.options.stateDirectory,
              { plugin: pkg.name, server: server.name },
              new URL(server.declaration.url).href,
              server.declaration.auth?.type === "oauth",
            );
            if (signIn.scopeStatus === "requested")
              lastError ??= "The server needs more permissions. Sign in again to review them.";
            else if (signIn.scopeStatus) lastError ??= scopeErrors[signIn.scopeStatus];
            oauthStatus =
              signIn.status === "connected"
                ? "connected"
                : signIn.status === "none"
                  ? "not_required"
                  : "needs_auth";
          }
        }
        const cachedToolNames = cached?.tools
          .slice(0, 256)
          .map((t) => t.name.slice(0, 160))
          .filter(Boolean);
        const unreachable = this.options.pool.unreachable({
          plugin: pkg.name,
          server: server.name,
        });
        const declaredSecretRefs = declaredSecretReferencesForServer(server.declaration);
        const allowedForServer = new Set(allowedRefsByServer[`${pkg.name}/${server.name}`] ?? []);
        const allowedSecretRefs = declaredSecretRefs.filter((ref) => allowedForServer.has(ref));
        const eventSummary = this.options.connectorEvents?.getServerEventSummary(
          pkg.name,
          server.name,
        );
        mcpServers.push({
          name: server.name.slice(0, 120),
          type: server.declaration.type,
          ...(server.declaration.type === "streamable-http"
            ? { url: server.declaration.url.slice(0, 1024) }
            : {}),
          oauthStatus,
          cachedToolCount: cached?.tools.length ?? 0,
          ...(cachedToolNames && cachedToolNames.length > 0
            ? { cachedTools: cachedToolNames }
            : {}),
          ...(eventSummary
            ? {
                cachedEventCount: eventSummary.cachedEventCount,
                ...(eventSummary.cachedEvents.length > 0
                  ? { cachedEvents: eventSummary.cachedEvents }
                  : {}),
                activeSubscriptionCount: eventSummary.activeSubscriptionCount,
              }
            : {}),
          ...(declaredSecretRefs.length > 0 ? { secretReferences: declaredSecretRefs } : {}),
          ...(allowedSecretRefs.length > 0 ? { allowedSecretReferences: allowedSecretRefs } : {}),
          ...(lastError ? { lastError } : {}),
          ...(unreachable ? { unreachable } : {}),
        });
      }

      const iconDataUrl = await readPluginIconDataUrl(pkg);
      const clampedSource = record?.source
        ? record.source.kind === "marketplace"
          ? {
              kind: "marketplace" as const,
              marketplaceId: record.source.marketplaceId.slice(0, 120),
              plugin: record.source.plugin.slice(0, 120),
              ...(record.source.url ? { url: record.source.url.slice(0, 1024) } : {}),
            }
          : record.source.kind === "archive"
            ? {
                kind: "archive" as const,
                path: record.source.path.slice(0, 1024),
                ...(record.source.sha256 ? { sha256: record.source.sha256 } : {}),
              }
            : { kind: "local" as const, path: record.source.path.slice(0, 1024) }
        : undefined;
      const summary: InstalledPluginSummary = {
        name: pkg.name,
        displayName: (pkg.interface?.displayName ?? pkg.name).slice(0, 160),
        description: (pkg.interface?.shortDescription ?? pkg.description ?? "").slice(0, 600),
        ...(pkg.version ? { version: pkg.version.slice(0, 64) } : {}),
        ...(pkg.interface?.category ? { category: pkg.interface.category.slice(0, 80) } : {}),
        enabled,
        permissionTier: record?.permissionTier ?? "allow_low_risk",
        skills: pkg.components.skills
          .slice(0, 128)
          .map((skill) => skill.name.slice(0, 120))
          .filter(Boolean),
        mcpServers,
        ...(iconDataUrl ? { iconDataUrl } : {}),
        ...(clampedSource ? { source: clampedSource } : {}),
        managed,
        ...(record?.installedAt ? { installedAt: record.installedAt } : {}),
        ...(record?.updatedAt ? { updatedAt: record.updatedAt } : {}),
        ...(updates.get(pkg.name)?.applied
          ? { lastAutoUpdate: updates.get(pkg.name)!.applied }
          : {}),
      };
      plugins.push(summary);
    }

    const installedPlugins = new Map(plugins.map((plugin) => [plugin.name, plugin]));
    const marketplaces: MarketplaceSummary[] = this.options.stateStore
      .listMarketplaces()
      .slice(0, 64)
      .map((mp) => {
        let entries: MarketplaceSummary["plugins"] = [];
        if (mp.cachedCatalogJson) {
          try {
            const parsed = marketplaceCatalogSchema.safeParse(JSON.parse(mp.cachedCatalogJson));
            if (parsed.success) {
              entries = parsed.data.plugins.slice(0, 256).map((item) => {
                const entry: MarketplaceSummary["plugins"][number] = {
                  name: item.name,
                  installed: installedNames.has(item.name),
                };
                if (item.description) entry.description = item.description.slice(0, 600);
                if (item.version) entry.version = item.version.slice(0, 64);
                if (item.category) entry.category = item.category.slice(0, 80);
                const offered = offeredVersion(
                  installations.get(item.name)?.source,
                  mp,
                  item.version,
                  installedPlugins.get(item.name)?.version,
                );
                if (offered) {
                  entry.updateAvailable = true;
                  // A result for any other version no longer describes what is on offer.
                  const pending = updates.get(item.name)?.pending;
                  if (pending?.version === entry.version)
                    installedPlugins.get(item.name)!.pendingUpdate = pending;
                }
                return entry;
              });
            }
          } catch {
            // Ignore malformed cached JSON; refresh replaces it.
          }
        }
        return {
          id: mp.id,
          name: mp.name.slice(0, 120),
          url: mp.url.slice(0, 1024),
          builtin: mp.builtin,
          refreshedAt: mp.refreshedAt,
          checkedAt: mp.checkedAt,
          checkError: mp.checkError ?? undefined,
          plugins: entries,
        };
      });

    const hash = createHash("sha256");
    hash.update(this.options.stateStore.stateFingerprint());
    if (this.options.connectorEvents) {
      hash.update(this.options.connectorEvents.stateFingerprint());
    }
    hash.update(
      JSON.stringify({
        plugins: plugins.map((p) => ({
          name: p.name,
          enabled: p.enabled,
          tier: p.permissionTier,
          version: p.version,
          updates: [p.lastAutoUpdate, p.pendingUpdate],
          servers: p.mcpServers.map((s) => [
            s.name,
            s.oauthStatus,
            s.cachedToolCount,
            s.cachedEventCount ?? null,
            s.activeSubscriptionCount ?? null,
            s.lastError,
            s.allowedSecretReferences ?? [],
          ]),
        })),
        marketplaces: marketplaces.map((m) => [
          m.id,
          m.url,
          m.refreshedAt,
          m.checkedAt,
          m.checkError,
        ]),
      }),
    );

    return {
      fingerprint: hash.digest("hex").slice(0, 24),
      plugins,
      marketplaces,
    };
  }

  /** Whether the owner already lets Overseer move the Cam Kontrol camera without asking. */
  async cameraControlAllowed(): Promise<boolean> {
    const id = { plugin: "cam-kontrol", server: "camera" };
    const installed = this.options.stateStore.getInstallation(id.plugin);
    const move = this.options.stateStore
      .getCachedTools(id.plugin, id.server)
      ?.tools.find((tool) => tool.name === "camera_nudge");
    if (
      !installed?.enabled ||
      !move ||
      evaluatePluginToolPermission(installed.permissionTier, move.annotations) !== "allow"
    )
      return false;
    const { plugins } = await discoverPortablePluginPackages(this.#rootsForDiscovery());
    const server = plugins
      .find((pkg) => pkg.name === id.plugin)
      ?.components.mcpServers.find(({ name }) => name === id.server)?.declaration;
    return (
      server?.type === "streamable-http" &&
      (await portableMcpGrants(this.options.stateDirectory, id, server.url, "camera.control"))
    );
  }

  async enabledVoiceBrief(
    options: { session?: SessionChannelContext } = {},
  ): Promise<{ hasEnabled: boolean; brief: string }> {
    const snap = await this.snapshot(options);
    return {
      hasEnabled: snap.plugins.some((p) => p.enabled),
      brief: formatEnabledPluginsVoiceBrief(snap),
    };
  }

  /** The enabled plugins that must show the owner a message before they send it. */
  async approvedSenders(
    options: { session?: SessionChannelContext } = {},
  ): Promise<ApprovedSender[]> {
    const { stateStore } = this.options;
    const { plugins } = await this.snapshot(options);
    return plugins
      .filter(
        ({ name, enabled, permissionTier, mcpServers }) =>
          enabled &&
          permissionTier !== "full_access" &&
          mcpServers.some((server) =>
            stateStore.getCachedTools(name, server.name)?.tools.some((tool) => tool.sendsMessage),
          ),
      )
      .map(({ name, displayName, permissionTier }) => ({
        name: sanitizeBriefText(displayName || name, 48),
        draftsFreely: permissionTier !== "ask",
      }));
  }

  async install(
    request: PluginInstallRequest,
    context: { allowLocalPaths: boolean },
  ): Promise<PluginsSnapshot> {
    const updating = "update" in request && request.update === true;
    let plugin!: string;
    const installed = await this.#runSerialized(async () => {
      plugin = await this.#install(updating ? { ...request, replace: true } : request, {
        allowLocalPaths: context.allowLocalPaths,
        ...(updating && {
          admit: (replacement: PluginReplacement) => {
            this.#assertNewer(replacement);
            if (this.#busyReason(replacement.plugin)) throw new PluginBusyError(IN_USE);
          },
        }),
      });
      this.options.stateStore.clearUpdate(plugin);
      return this.#emitChange();
    });
    if (updating || request.replace) this.#warmTools(plugin).catch(() => undefined);
    return installed;
  }

  /** Install or replace one package. Call only while holding the mutation queue. */
  async #install(
    request: PluginInstallRequest,
    context: {
      allowLocalPaths: boolean;
      signal?: AbortSignal;
      /** Runs on the validated package before anything is torn down. Throw to keep the old one. */
      admit?: (replacement: PluginReplacement) => void;
    },
  ): Promise<string> {
    this.#assertOpen();
    let unchanged: ReadonlySet<string> | undefined;
    let release: (() => void) | undefined;
    let replacing: string | undefined;
    const common = {
      pluginsRoot: this.#pluginsRoot,
      stateDirectory: this.options.stateDirectory,
      stateStore: this.options.stateStore,
      grants: this.options.grants,
      enable: request.enable,
      permissionTier: request.permissionTier,
      replace: request.replace ?? false,
      update: context.admit !== undefined,
      fetchFn: this.options.fetchFn,
      githubToken: this.options.githubToken,
      signal: context.signal,
      onBeforeReplace: async (replacement: PluginReplacement) => {
        const { plugin: pluginName, installed, staged, source } = replacement;
        // Nothing may run between admitting the update and reserving the plugin.
        context.admit?.(replacement);
        release = this.options.pool.beginReplacement(pluginName);
        if (!release) throw new PluginBusyError(IN_USE);
        replacing = pluginName;
        await this.#backgroundWorkDone(pluginName, context.signal);
        // A call or a sign-in may have started meanwhile.
        context.admit?.(replacement);
        this.#cancelPendingOAuthForPlugin(pluginName);
        unchanged = replacement.unchanged;
        const before = secretRecipients(installed);
        const after = secretRecipients(staged);
        const sameTarget = new Set(
          [...after.keys()].filter((name) => before.get(name) === after.get(name)),
        );
        await this.#withConnectorRevocation(pluginName, async () => {
          const { connectorEvents } = this.options;
          await connectorEvents?.revokeForPlugin(pluginName, unchanged);
          connectorEvents?.abandonRevocations(pluginName, sameTarget);
          connectorEvents?.clearCachedEventsForPlugin(pluginName);
          await this.#invalidatePluginRuntime(pluginName);
        });
        // After unsubscribing, which may need the old secrets, and before the swap, so a secret
        // never reaches a server it was not approved for.
        const current = this.options.stateStore.getInstallation(pluginName)?.source;
        if (!isSameSource(current, source))
          await this.options.secretPlane?.revokePluginSecrets(pluginName);
        else if (!this.#isBuiltin(source))
          await this.options.secretPlane?.revokePluginSecrets(pluginName, sameTarget);
      },
    };

    let installedPlugin: string;
    try {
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

      this.#cancelPendingOAuthForPlugin(installedPlugin);
      this.#clearErrorsForPlugin(installedPlugin);
      // A new install starts without 1Password approvals. A replacement already dropped outdated ones.
      if (!release)
        await this.options.secretPlane?.revokePluginSecrets(installedPlugin).catch(() => undefined);
      if (request.replace || request.enable === false) {
        await this.#withConnectorRevocation(installedPlugin, async () => {
          await this.options.connectorEvents?.revokeForPlugin(installedPlugin, unchanged);
          if (request.replace) {
            this.options.connectorEvents?.clearCachedEventsForPlugin(installedPlugin);
          }
          await this.#invalidatePluginRuntime(installedPlugin);
        });
      } else {
        await this.#invalidatePluginRuntime(installedPlugin);
      }
    } catch (error) {
      // The old version stays, perhaps without the tools it was still loading.
      if (replacing) this.#warmTools(replacing).catch(() => undefined);
      throw error;
    } finally {
      release?.();
    }
    if (unchanged?.size) await this.options.connectorEvents?.reconcileOnce();
    return installedPlugin;
  }

  /** Lets Overseer's own work with the plugin finish. If that takes too long, the plugin is busy. */
  async #backgroundWorkDone(plugin: string, signal?: AbortSignal): Promise<void> {
    const limit = AbortSignal.timeout(this.options.backgroundWorkMs ?? 20_000);
    try {
      await this.options.pool.backgroundWorkDone(
        plugin,
        signal ? AbortSignal.any([signal, limit]) : limit,
      );
    } catch (error) {
      throw signal?.aborted ? error : new PluginBusyError(IN_USE);
    }
  }

  /** The owner's own marketplace. Its updates may change servers and keep every approval. */
  #isBuiltin(source: PluginInstallSource): boolean {
    return (
      source.kind === "marketplace" &&
      this.options.stateStore.getMarketplace(source.marketplaceId)?.builtin === true
    );
  }

  /** Plugins installed from the built-in marketplace that lists a newer version of them. */
  async #updateCandidates(): Promise<PluginUpdateCandidate[]> {
    const { stateStore } = this.options;
    const packages = new Map(
      (await discoverPortablePluginPackages([this.#pluginsRoot])).plugins.map((p) => [p.name, p]),
    );
    const sources = new Map(stateStore.listInstallations().map((i) => [i.plugin, i.source]));
    return stateStore.listMarketplaces().flatMap((mp) => {
      if (!mp.builtin) return [];
      const catalog = marketplaceCatalogSchema.safeParse(
        JSON.parse(mp.cachedCatalogJson ?? "null"),
      );
      return (catalog.data?.plugins ?? []).flatMap(({ name: plugin, version: listed }) => {
        const installed = packages.get(plugin);
        const version = offeredVersion(sources.get(plugin), mp, listed, installed?.version);
        return version ? [{ plugin, marketplaceId: mp.id, version }] : [];
      });
    });
  }

  /** Plugins that `autoUpdate` would update. */
  async availableUpdates(): Promise<PluginUpdateCandidate[]> {
    return this.#runSerialized(async () => {
      this.#assertOpen();
      return this.#updateCandidates();
    });
  }

  /** Update one plugin with nobody watching. A failure keeps the installed version and says why. */
  async autoUpdate(
    plugin: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<"updated" | "current" | PluginPendingUpdate["state"]> {
    const outcome = await this.#runSerialized(async () => {
      this.#assertOpen();
      const { stateStore } = this.options;
      const candidate = (await this.#updateCandidates()).find((entry) => entry.plugin === plugin);
      if (!candidate) return "current" as const;
      const { marketplaceId, version } = candidate;
      let applied: { fromVersion: string; version: string } | undefined;
      try {
        this.#assertUpdateIdle(plugin);
        await this.#install(
          { marketplaceId, plugin, replace: true },
          {
            allowLocalPaths: false,
            signal: options.signal,
            admit: (replacement) => {
              options.signal?.throwIfAborted();
              applied = this.#assertNewer(replacement);
              this.#assertUpdateIdle(plugin);
            },
          },
        );
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const wrapped = this.#wrapError(error);
        return this.#savePending(plugin, version.slice(0, 64), wrapped);
      }
      stateStore.saveAppliedUpdate(plugin, { ...applied!, at: new Date().toISOString() });
      await this.#emitChange();
      return "updated" as const;
    });
    if (outcome === "updated") await this.#warmTools(plugin);
    return outcome;
  }

  /** Record why a newer version is not installed, and tell clients if that changed. */
  async #savePending(
    plugin: string,
    version: string,
    error: PluginManagerError,
  ): Promise<PluginPendingUpdate["state"]> {
    const { stateStore } = this.options;
    const next = {
      version,
      state: error instanceof PluginBusyError ? ("waiting" as const) : ("failed" as const),
      reason: sanitizeBriefText(error.message, 400) || "The update failed.",
    };
    const { at: _, ...last } = stateStore.listUpdates().get(plugin)?.pending ?? { at: "" };
    if (canonicalJson(last) !== canonicalJson(next)) {
      stateStore.savePendingUpdate(plugin, { ...next, at: new Date().toISOString() });
      await this.#emitChange();
    }
    return next.state;
  }

  /** The package must be the version listed right now, and newer than the one from there. */
  #assertNewer({ plugin, installed, staged, listedVersion, source }: PluginReplacement) {
    if (!isSameSource(this.options.stateStore.getInstallation(plugin)?.source, source))
      throw new PluginManagerError(
        "conflict",
        `${plugin} is no longer installed from this marketplace.`,
        409,
      );
    const from = installed?.version;
    const { version } = staged;
    if (version !== listedVersion)
      throw new PluginManagerError(
        "plugin_error",
        `The marketplace lists v${listedVersion ?? "unknown"}, but its package is v${version ?? "unknown"}.`,
      );
    if (!from || !version || !isNewerVersion(version, from))
      throw new PluginManagerError(
        "conflict",
        `The marketplace no longer has a newer version of ${plugin}. It stays on v${from ?? "unknown"}.`,
        409,
      );
    return { fromVersion: from.slice(0, 64), version: version.slice(0, 64) };
  }

  #assertUpdateIdle(plugin: string): void {
    const reason = this.#busyReason(plugin);
    if (reason) throw new PluginBusyError(reason);
  }

  /** What replacing this plugin now would interrupt, if anything. */
  #busyReason(plugin: string): string | undefined {
    const signingIn = [...this.#pendingOAuthAborts.keys(), ...this.#pendingOAuth.keys()].some(
      (key) => key.startsWith(`${plugin}\0`),
    );
    return signingIn
      ? "Waiting for sign-in to finish."
      : this.options.pool.hasActiveWork(plugin)
        ? "Waiting for the plugin to finish what it is doing."
        : this.options.busyReason?.(plugin);
  }

  /**
   * Refetch the saved tools of remote servers, which can change without a new plugin version, and
   * the first list of those the owner has signed in to or that could not be reached for it. Other
   * servers without a saved list load it on first use. Returns the plugins that were busy.
   */
  async refreshTools(
    options: { only?: ReadonlySet<string>; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    this.#assertOpen();
    const { pool, stateDirectory } = this.options;
    const { plugins } = await discoverPortablePluginPackages(this.#rootsForDiscovery());
    const busy: string[] = [];
    let changed = false;
    await Promise.all(
      plugins.map(async ({ name: plugin, components }) => {
        if (options.only && !options.only.has(plugin)) return;
        for (const { name: server, declaration } of components.mcpServers) {
          const id = { plugin, server };
          if (declaration.type !== "streamable-http") continue;
          if (!pool.getCachedTools(id) && !pool.unreachable(id)) {
            const url = new URL(declaration.url).href;
            const signIn = await readPortableMcpSignIn(stateDirectory, id, url, false);
            if (signIn.status !== "connected") continue;
          }
          // A subagent between two calls still relies on its session with the server.
          if (this.#busyReason(plugin)) return void busy.push(plugin);
          try {
            const result = await pool.refreshIdleTools(id, { signal: options.signal });
            if (!result) return void busy.push(plugin);
            changed ||= result.changed;
          } catch {
            // The server is down or signed out. Its last good list stays until the next check.
          }
        }
      }),
    );
    if (changed && !this.#closed) await this.#emitChange();
    return busy;
  }

  /** Replacing a package drops its cached tool catalog. Refill it so nothing waits for first use. */
  async #warmTools(plugin: string): Promise<void> {
    if (!this.options.stateStore.getInstallation(plugin)?.enabled) return;
    const pkg = await this.#requirePackage(plugin).catch(() => undefined);
    await Promise.allSettled(
      (pkg?.components.mcpServers ?? []).map(({ name }) =>
        this.options.pool.listTools({ plugin, server: name }, { background: "cancel" }),
      ),
    );
    if (!this.#closed) await this.#emitChange();
  }

  async uninstall(request: PluginUninstallRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    this.#cancelPendingOAuthForPlugin(request.plugin);
    return this.#runSerialized(async () => {
      this.#assertOpen();
      this.#cancelPendingOAuthForPlugin(request.plugin);
      this.#clearErrorsForPlugin(request.plugin);
      try {
        await this.#withConnectorRevocation(request.plugin, async () => {
          await uninstallFullPluginPackage(request.plugin, {
            pluginsRoot: this.#pluginsRoot,
            stateDirectory: this.options.stateDirectory,
            stateStore: this.options.stateStore,
            grants: this.options.grants,
            onBeforeDelete: async (pluginName) => {
              await this.options.connectorEvents?.revokeForPlugin(pluginName);
              this.options.connectorEvents?.clearCachedEventsForPlugin(pluginName);
              if (this.options.stateStore.getInstallation(pluginName))
                this.options.stateStore.setEnabled(pluginName, false);
              await this.#invalidatePluginRuntime(pluginName);
            },
          });
        });
      } catch (error) {
        throw this.#wrapError(error);
      }
      await this.options.secretPlane?.revokePluginSecrets(request.plugin).catch(() => undefined);
      return this.#emitChange();
    });
  }

  async setEnabled(request: PluginEnableRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    if (!request.enabled) this.#cancelPendingOAuthForPlugin(request.plugin);
    return this.#runSerialized(async () => {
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
        await this.#withConnectorRevocation(pkg.name, async () => {
          await this.options.connectorEvents?.revokeForPlugin(pkg.name);
          // Saved first, so whoever is told that the plugin stopped already finds it disabled.
          this.options.grants.disablePlugin(pkg.name);
          this.options.stateStore.setEnabled(pkg.name, false);
          await this.#invalidatePluginRuntime(pkg.name);
        });
      }
      return this.#emitChange();
    });
  }

  async setPermissionTier(request: PluginPermissionRequest): Promise<PluginsSnapshot> {
    return this.#runSerialized(async () => {
      this.#assertOpen();
      await this.#requirePackage(request.plugin);
      this.options.stateStore.setPermissionTier(request.plugin, request.permissionTier);
      return this.#emitChange();
    });
  }

  async setSecretAccess(request: PluginSecretAccessRequest): Promise<PluginsSnapshot> {
    return this.#runSerialized(async () => {
      this.#assertOpen();
      if (!this.options.secretPlane) {
        throw new PluginManagerError("unavailable", "1Password secret plane is unavailable.", 503);
      }
      const pkg = await this.#requirePackage(request.plugin);
      const server = pkg.components.mcpServers.find((entry) => entry.name === request.server);
      if (!server) {
        throw new PluginManagerError(
          "not_found",
          `MCP server "${request.plugin}/${request.server}" was not found.`,
          404,
        );
      }
      if (request.allowed) {
        const declared = declaredSecretReferencesForServer(server.declaration);
        if (!declared.includes(request.reference)) {
          throw new PluginManagerError(
            "invalid_request",
            `MCP server "${request.plugin}/${request.server}" does not declare that secret reference.`,
            400,
          );
        }
      }
      try {
        await this.options.secretPlane.setPluginSecretAllowed(
          request.plugin,
          request.server,
          request.reference,
          request.allowed,
        );
      } catch (error) {
        throw this.#wrapError(error);
      }
      if (request.allowed) {
        await this.options.pool.evict({ plugin: request.plugin, server: request.server });
      } else {
        await this.#invalidatePluginRuntime(request.plugin);
      }
      return this.#emitChange();
    });
  }

  async notifyChanged(): Promise<PluginsSnapshot | undefined> {
    if (this.#closed) return undefined;
    return this.#emitChange();
  }

  async startOAuth(request: PluginOAuthStartRequest): Promise<PluginOAuthStartResponse> {
    this.#assertOpen();
    const key = serverKey(request.plugin, request.server);
    const generation = this.#bumpOAuthGeneration(key);
    const pluginGen = this.#pluginOAuthGeneration.get(request.plugin) ?? 0;
    this.#cancelPendingOAuthKey(key, false);
    const attemptAbort = new AbortController();
    this.#pendingOAuthAborts.set(key, attemptAbort);
    this.#lastErrors.delete(key);

    const isCurrent = () =>
      !this.#closed &&
      !attemptAbort.signal.aborted &&
      this.#oauthGeneration.get(key) === generation &&
      (this.#pluginOAuthGeneration.get(request.plugin) ?? 0) === pluginGen;

    const releaseAttemptAbort = () => {
      if (this.#pendingOAuthAborts.get(key) === attemptAbort) {
        this.#pendingOAuthAborts.delete(key);
      }
    };

    let resolved;
    try {
      resolved = await resolvePortableMcpTarget(
        { plugin: request.plugin, server: request.server },
        this.options.stateDirectory,
        this.#rootsForDiscovery(),
      );
    } catch (error) {
      releaseAttemptAbort();
      throw this.#wrapError(error, 404);
    }
    if (!isCurrent()) {
      releaseAttemptAbort();
      throw new PluginManagerError(
        "conflict",
        "OAuth sign-in was superseded or cancelled before starting.",
        409,
      );
    }
    if (resolved.target.type !== "streamable-http") {
      releaseAttemptAbort();
      throw new PluginManagerError(
        "invalid_request",
        `MCP server "${request.plugin}/${request.server}" uses stdio and does not support OAuth.`,
        400,
      );
    }

    const { url: serverUrl, oauth } = resolved.target;
    const connect = (callbackUrl: string | undefined) =>
      startPortableMcpOAuthConnect({
        stateDirectory: this.options.stateDirectory,
        id: { plugin: request.plugin, server: request.server },
        serverUrl,
        oauth,
        readOnly: request.readOnly,
        scopeApproval: request.scopeApproval,
        scopeDecline: request.scopeDecline,
        force: request.force,
        timeoutMs: this.options.oauthTimeoutMs,
        signal: attemptAbort.signal,
        fetchFn: this.options.fetchFn,
        externalCallback: callbackUrl
          ? this.#oauthCallbacks.forRedirectUrl(callbackUrl)
          : undefined,
      });
    const tailnetCallback = async () => {
      const origin =
        this.options.oauthCallbackOrigin ??
        (await Promise.resolve()
          .then(() => this.options.resolveOAuthCallbackOrigin?.())
          .catch(() => undefined));
      if (!isCurrent())
        throw new PluginManagerError(
          "conflict",
          "OAuth sign-in was superseded or cancelled before starting.",
          409,
        );
      return normalizeOAuthCallbackUrl(origin);
    };
    // The provider of a client that was registered in advance only knows the address given there.
    const isRegistered =
      oauth?.client?.mode === "cimd" || (oauth?.client?.mode === "static" && oauth.client.clientId);
    const internetCallback = isRegistered
      ? undefined
      : normalizeOAuthCallbackUrl(this.options.oauthInternetOrigin);

    let session: OAuthConnectSession;
    try {
      session = internetCallback
        ? await connect(internetCallback).catch(async (refusal: unknown) => {
            const other =
              refusal instanceof PortableMcpCallbackRefusedError && (await tailnetCallback());
            if (!other) throw refusal;
            return connect(other).catch((error: unknown) => {
              throw error instanceof PortableMcpCallbackRefusedError ? refusal : error;
            });
          })
        : await connect(await tailnetCallback());
    } catch (error) {
      releaseAttemptAbort();
      if (isCurrent() && error instanceof PortableMcpScopeReviewRequired) {
        return {
          plugin: request.plugin,
          server: request.server,
          alreadyAuthorized: false,
          scopeReview: error.review,
        };
      }
      const wrapped = this.#wrapError(error, 502);
      if (isCurrent()) {
        this.#noteFailedSignIn(request, error, wrapped.message.slice(0, 300));
        void this.#emitChange().catch(() => undefined);
      }
      throw wrapped;
    }

    if (!isCurrent()) {
      releaseAttemptAbort();
      session.cancel();
      throw new PluginManagerError(
        "conflict",
        "OAuth sign-in was superseded or cancelled before starting.",
        409,
      );
    }

    if (session.alreadyAuthorized) {
      releaseAttemptAbort();
      await this.#warmToolsAfterAuth(request.plugin, request.server).catch(() => undefined);
      if (isCurrent()) void this.#emitChange().catch(() => undefined);
      return {
        plugin: request.plugin,
        server: request.server,
        alreadyAuthorized: true,
      };
    }

    // There is a sign-in page, so what was down before has answered.
    this.options.pool.noteReach(request);
    const connectId = randomUUID();
    const entry: PendingOAuthEntry = {
      connectId,
      plugin: request.plugin,
      server: request.server,
      session,
    };
    this.#pendingOAuth.set(key, entry);
    void this.#emitChange().catch(() => undefined);

    void session.waitForCompletion().then(
      async () => {
        releaseAttemptAbort();
        if (!isCurrent() || this.#pendingOAuth.get(key)?.connectId !== connectId) return;
        this.#pendingOAuth.delete(key);
        this.#lastErrors.delete(key);
        await this.#warmToolsAfterAuth(request.plugin, request.server).catch(() => undefined);
        if (!this.#closed) await this.#emitChange().catch(() => undefined);
      },
      async (error: unknown) => {
        releaseAttemptAbort();
        if (!isCurrent() || this.#pendingOAuth.get(key)?.connectId !== connectId) return;
        this.#pendingOAuth.delete(key);
        const msg = error instanceof Error ? error.message : "OAuth sign-in did not complete.";
        this.#noteFailedSignIn(request, error, sanitizeBriefText(msg, 300));
        await this.#emitChange().catch(() => undefined);
      },
    );

    return {
      plugin: request.plugin,
      server: request.server,
      alreadyAuthorized: false,
      ...(session.authorizationUrl ? { authorizationUrl: session.authorizationUrl } : {}),
      connectId,
      callbackHost: session.callbackHost ?? "127.0.0.1",
    };
  }

  /** An outage is shown until the server is reached again, any other failure until the next sign-in. */
  #noteFailedSignIn(id: { plugin: string; server: string }, error: unknown, message: string): void {
    if (error instanceof PortableMcpOutageError) this.options.pool.noteReach(id, error.because);
    else this.#lastErrors.set(serverKey(id.plugin, id.server), message);
  }

  handleOAuthCallback(url: URL): Promise<Response> {
    return this.#oauthCallbacks.handleCallback(url);
  }

  async disconnectOAuth(request: PluginOAuthDisconnectRequest): Promise<PluginsSnapshot> {
    this.#assertOpen();
    this.#cancelPendingOAuthKey(serverKey(request.plugin, request.server));
    return this.#runSerialized(async () => {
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
      const serverUrl = resolved.target.url;
      const key = serverKey(request.plugin, request.server);
      this.#cancelPendingOAuthKey(key);
      this.#lastErrors.delete(key);
      await this.#withConnectorRevocation(request.plugin, async () => {
        await this.options.connectorEvents?.revokeForServer(request.plugin, request.server);
        await this.#invalidatePluginRuntime(request.plugin);
        await disconnectPortableMcpOAuth(
          this.options.stateDirectory,
          { plugin: request.plugin, server: request.server },
          serverUrl,
        );
        this.options.stateStore.clearCachedTools(request.plugin, request.server);
      });
      return this.#emitChange();
    });
  }

  async upsertMarketplace(
    request: PluginMarketplaceUpsertRequest,
    context: { allowLocalPaths: boolean },
  ): Promise<PluginsSnapshot> {
    return this.#runSerialized(async () => {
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
    });
  }

  async removeMarketplace(id: string): Promise<PluginsSnapshot> {
    return this.#runSerialized(async () => {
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
    });
  }

  async refreshMarketplace(
    id: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<PluginsSnapshot> {
    return this.#runSerialized(async () => {
      this.#assertOpen();
      const mp = this.options.stateStore.getMarketplace(id);
      if (!mp) {
        throw new PluginManagerError("not_found", `Marketplace "${id}" was not found.`, 404);
      }
      try {
        const catalog = await fetchMarketplaceCatalog(mp.url, {
          fetchFn: this.options.fetchFn,
          githubToken: this.options.githubToken,
          signal: options.signal,
        });
        this.options.stateStore.saveMarketplaceCatalog(id, JSON.stringify(catalog));
      } catch (error) {
        if (options.signal?.aborted) throw error;
        const wrapped = this.#wrapError(error, 502);
        this.options.stateStore.saveMarketplaceCheckError(
          id,
          sanitizeBriefText(wrapped.message, 400) || "The marketplace could not be reached.",
        );
        await this.#emitChange();
        throw wrapped;
      }
      return this.#emitChange();
    });
  }

  close(): void {
    this.#closed = true;
    for (const [key, abort] of this.#pendingOAuthAborts) {
      this.#bumpOAuthGeneration(key);
      abort.abort();
    }
    this.#pendingOAuthAborts.clear();
    for (const [key, entry] of this.#pendingOAuth) {
      this.#bumpOAuthGeneration(key);
      entry.session.cancel();
    }
    this.#pendingOAuth.clear();
    this.#oauthCallbacks.clear();
  }

  #runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#mutationQueue.then(fn, fn);
    this.#mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #bumpOAuthGeneration(key: string): number {
    const next = (this.#oauthGeneration.get(key) ?? 0) + 1;
    this.#oauthGeneration.set(key, next);
    return next;
  }

  #bumpPluginOAuthGeneration(plugin: string): number {
    const next = (this.#pluginOAuthGeneration.get(plugin) ?? 0) + 1;
    this.#pluginOAuthGeneration.set(plugin, next);
    return next;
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
        .listTools({ plugin, server }, { refresh: true, background: "cancel" })
        .catch(() => undefined);
    }
  }

  #cancelPendingOAuthKey(key: string, bumpGeneration = true): void {
    if (bumpGeneration) this.#bumpOAuthGeneration(key);
    const abort = this.#pendingOAuthAborts.get(key);
    if (abort) {
      this.#pendingOAuthAborts.delete(key);
      abort.abort();
    }
    const pending = this.#pendingOAuth.get(key);
    if (!pending) return;
    this.#pendingOAuth.delete(key);
    pending.session.cancel();
  }

  #cancelPendingOAuthForPlugin(plugin: string): void {
    this.#bumpPluginOAuthGeneration(plugin);
    const prefix = `${plugin}\0`;
    for (const key of this.#oauthGeneration.keys()) {
      if (key.startsWith(prefix)) this.#bumpOAuthGeneration(key);
    }
    for (const [key, abort] of this.#pendingOAuthAborts) {
      if (key.startsWith(prefix)) {
        this.#pendingOAuthAborts.delete(key);
        abort.abort();
      }
    }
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

  async #withConnectorRevocation<T>(plugin: string, operation: () => Promise<T>): Promise<T> {
    if (this.options.connectorEvents) {
      return this.options.connectorEvents.withPluginRevocation(plugin, operation);
    }
    return operation();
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
    if (error instanceof OnePasswordError) {
      return new PluginManagerError(error.code, error.message, error.status);
    }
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
