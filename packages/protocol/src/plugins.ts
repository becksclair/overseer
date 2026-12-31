import { z } from "zod";

export const pluginNameSchema = z.string().regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
export const marketplaceIdSchema = z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/);

export const pluginPermissionTierSchema = z.enum(["ask", "allow_low_risk", "full_access"]);
export type PluginPermissionTier = z.infer<typeof pluginPermissionTierSchema>;

export const pluginOAuthStatusSchema = z.enum([
  "not_required",
  "connected",
  "needs_auth",
  "connecting",
]);
export type PluginOAuthStatus = z.infer<typeof pluginOAuthStatusSchema>;

export const pluginServerSummarySchema = z.strictObject({
  name: z.string().min(1).max(120),
  type: z.enum(["stdio", "streamable-http"]),
  url: z.string().min(1).max(1024).optional(),
  oauthStatus: pluginOAuthStatusSchema,
  cachedToolCount: z.number().int().min(0),
  cachedTools: z.array(z.string().min(1).max(160)).max(256).optional(),
  cachedEventCount: z.number().int().min(0).optional(),
  cachedEvents: z.array(z.string().min(1).max(160)).max(64).optional(),
  activeSubscriptionCount: z.number().int().min(0).optional(),
  secretReferences: z.array(z.string().min(5).max(512)).max(32).optional(),
  allowedSecretReferences: z.array(z.string().min(5).max(512)).max(32).optional(),
  lastError: z.string().min(1).max(400).optional(),
  /** Why the last attempt to reach the server failed. Gone once it has answered again. */
  unreachable: z.string().min(1).max(200).optional(),
});
export type PluginServerSummary = z.infer<typeof pluginServerSummarySchema>;

export const pluginInstallSourceSummarySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("local"), path: z.string().min(1).max(1024) }),
  z.strictObject({
    kind: z.literal("archive"),
    path: z.string().min(1).max(1024),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal("marketplace"),
    marketplaceId: z.string().min(1).max(120),
    plugin: z.string().min(1).max(120),
    url: z.string().min(1).max(1024).optional(),
  }),
]);
export type PluginInstallSourceSummary = z.infer<typeof pluginInstallSourceSummarySchema>;

/** The last update Overseer installed by itself. */
export const pluginAppliedUpdateSchema = z.strictObject({
  fromVersion: z.string().max(64),
  version: z.string().max(64),
  at: z.string(),
});
export type PluginAppliedUpdate = z.infer<typeof pluginAppliedUpdateSchema>;

/**
 * A newer version that is not installed yet. `waiting` installs once calls and plugin work
 * finish, `failed` is retried.
 */
export const pluginPendingUpdateSchema = z.strictObject({
  version: z.string().max(64),
  state: z.enum(["waiting", "failed"]),
  reason: z.string().min(1).max(400),
  at: z.string(),
});
export type PluginPendingUpdate = z.infer<typeof pluginPendingUpdateSchema>;

export const installedPluginSummarySchema = z.strictObject({
  name: pluginNameSchema,
  displayName: z.string().min(1).max(160),
  description: z.string().max(600),
  version: z.string().max(64).optional(),
  category: z.string().max(80).optional(),
  enabled: z.boolean(),
  permissionTier: pluginPermissionTierSchema,
  skills: z.array(z.string().min(1).max(120)).max(128),
  mcpServers: z.array(pluginServerSummarySchema).max(32),
  iconDataUrl: z
    .string()
    .regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/)
    .max(120_000)
    .optional(),
  source: pluginInstallSourceSummarySchema.optional(),
  managed: z.boolean(),
  installedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastAutoUpdate: pluginAppliedUpdateSchema.optional(),
  pendingUpdate: pluginPendingUpdateSchema.optional(),
});
export type InstalledPluginSummary = z.infer<typeof installedPluginSummarySchema>;

export const marketplaceCatalogEntrySummarySchema = z.strictObject({
  name: pluginNameSchema,
  description: z.string().max(600).optional(),
  version: z.string().max(64).optional(),
  category: z.string().max(80).optional(),
  installed: z.boolean(),
  /** The marketplace lists a newer version than the one installed from it. */
  updateAvailable: z.boolean().optional(),
});
export type MarketplaceCatalogEntrySummary = z.infer<typeof marketplaceCatalogEntrySummarySchema>;

export const marketplaceSummarySchema = z.strictObject({
  id: marketplaceIdSchema,
  name: z.string().min(1).max(120),
  url: z.string().min(1).max(1024),
  builtin: z.boolean(),
  /** When the catalog was last fetched successfully. */
  refreshedAt: z.string().nullable(),
  /** When Overseer last tried, whether or not it worked. */
  checkedAt: z.string().nullable(),
  checkError: z.string().min(1).max(400).optional(),
  plugins: z.array(marketplaceCatalogEntrySummarySchema).max(256),
});
export type MarketplaceSummary = z.infer<typeof marketplaceSummarySchema>;

export const pluginsSnapshotSchema = z.strictObject({
  fingerprint: z.string().min(1).max(128),
  plugins: z.array(installedPluginSummarySchema).max(256),
  marketplaces: z.array(marketplaceSummarySchema).max(64),
});
export type PluginsSnapshot = z.infer<typeof pluginsSnapshotSchema>;

export const pluginInstallRequestSchema = z.union([
  z.strictObject({
    source: z.string().trim().min(1).max(1024),
    replace: z.boolean().optional(),
    enable: z.boolean().optional(),
    permissionTier: pluginPermissionTierSchema.optional(),
  }),
  z.strictObject({
    marketplaceId: marketplaceIdSchema,
    plugin: pluginNameSchema,
    replace: z.boolean().optional(),
    /** Replace only with a newer version, and only while the plugin is not in use. */
    update: z.boolean().optional(),
    enable: z.boolean().optional(),
    permissionTier: pluginPermissionTierSchema.optional(),
  }),
]);
export type PluginInstallRequest = z.infer<typeof pluginInstallRequestSchema>;

export const pluginUninstallRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
});
export type PluginUninstallRequest = z.infer<typeof pluginUninstallRequestSchema>;

export const pluginEnableRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  enabled: z.boolean(),
});
export type PluginEnableRequest = z.infer<typeof pluginEnableRequestSchema>;

export const pluginPermissionRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  permissionTier: pluginPermissionTierSchema,
});
export type PluginPermissionRequest = z.infer<typeof pluginPermissionRequestSchema>;

export const pluginSecretAccessRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().trim().min(1).max(120),
  reference: z
    .string()
    .trim()
    .min(5)
    .max(512)
    .refine(
      (value) => value.startsWith("op://") && !/[\r\n\0]/u.test(value),
      "Secret reference must start with op:// and contain no control characters.",
    ),
  allowed: z.boolean(),
});
export type PluginSecretAccessRequest = z.infer<typeof pluginSecretAccessRequestSchema>;

const scopeReviewId = z.string().regex(/^[a-f0-9]{64}$/);

export const pluginOAuthStartRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().trim().min(1).max(120),
  readOnly: z.boolean().optional(),
  scopeApproval: scopeReviewId.optional(),
  scopeDecline: scopeReviewId.optional(),
  force: z.boolean().optional(),
});
export type PluginOAuthStartRequest = z.infer<typeof pluginOAuthStartRequestSchema>;

// OAuth scope-token (RFC 6749 §3.3), bounded like the plugin's own scope declarations.
export const pluginAdditionalScopesSchema = z
  .array(
    z
      .string()
      .regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/)
      .max(128),
  )
  .min(1)
  .max(32)
  .refine((scopes) => scopes.join(" ").length <= 1024);

export const pluginOAuthStartResponseSchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().min(1).max(120),
  alreadyAuthorized: z.boolean(),
  scopeReview: z
    .strictObject({
      additional: pluginAdditionalScopesSchema,
      readOnly: z.boolean(),
      approval: scopeReviewId,
    })
    .optional(),
  authorizationUrl: z.string().min(1).max(4096).optional(),
  connectId: z.string().min(1).max(128).optional(),
  callbackHost: z.string().min(1).max(255).optional(),
});
export type PluginOAuthStartResponse = z.infer<typeof pluginOAuthStartResponseSchema>;

export const pluginOAuthDisconnectRequestSchema = z.strictObject({
  plugin: pluginNameSchema,
  server: z.string().trim().min(1).max(120),
});
export type PluginOAuthDisconnectRequest = z.infer<typeof pluginOAuthDisconnectRequestSchema>;

export const pluginMarketplaceUpsertRequestSchema = z.strictObject({
  id: marketplaceIdSchema.optional(),
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(1024),
});
export type PluginMarketplaceUpsertRequest = z.infer<typeof pluginMarketplaceUpsertRequestSchema>;

export const pluginsChangedControlMessageSchema = z.strictObject({
  type: z.literal("PluginsChanged"),
  fingerprint: z.string().min(1).max(128),
});
export type PluginsChangedControlMessage = z.infer<typeof pluginsChangedControlMessageSchema>;

/** Accept only HTTPS URLs or loopback HTTP URLs (no embedded credentials) for browser OAuth handoff. */
export function isSafePluginAuthorizationUrl(rawUrl: string): boolean {
  const url = URL.parse(rawUrl);
  if (!url || url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") {
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  }
  return false;
}
