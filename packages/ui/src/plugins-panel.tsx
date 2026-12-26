import {
  connectorEventSubscriptionSummarySchema,
  connectorEventsSnapshotSchema,
  pluginsSnapshotSchema,
  type ConnectorEventSubscriptionState,
  type ConnectorEventSubscriptionSummary,
  type ConnectorEventSubscriptionUpdateRequest,
  type ConnectorEventsRefreshRequest,
  type ConnectorEventsSnapshot,
  type InstalledPluginSummary,
  type MarketplaceSummary,
  type PluginEnableRequest,
  type PluginInstallRequest,
  type PluginMarketplaceUpsertRequest,
  type PluginOAuthDisconnectRequest,
  type PluginOAuthStartRequest,
  type PluginOAuthStartResponse,
  type PluginPermissionRequest,
  type PluginPermissionTier,
  type PluginSecretAccessRequest,
  type PluginsSnapshot,
  type PluginUninstallRequest,
} from "@overseer/protocol";
import { ChevronLeft, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog.tsx";
import { Button } from "./button.tsx";

export type PluginsPanelApi = {
  list(): Promise<PluginsSnapshot>;
  install(request: PluginInstallRequest): Promise<PluginsSnapshot>;
  uninstall(request: PluginUninstallRequest): Promise<PluginsSnapshot>;
  setEnabled(request: PluginEnableRequest): Promise<PluginsSnapshot>;
  setPermission(request: PluginPermissionRequest): Promise<PluginsSnapshot>;
  setSecretAccess?: (request: PluginSecretAccessRequest) => Promise<PluginsSnapshot>;
  startOAuth(request: PluginOAuthStartRequest): Promise<PluginOAuthStartResponse>;
  disconnectOAuth(request: PluginOAuthDisconnectRequest): Promise<PluginsSnapshot>;
  upsertMarketplace(request: PluginMarketplaceUpsertRequest): Promise<PluginsSnapshot>;
  removeMarketplace(id: string): Promise<PluginsSnapshot>;
  refreshMarketplace(id: string): Promise<PluginsSnapshot>;
  openAuthorizationUrl?: (url: string) => Promise<void>;
  listEvents?: () => Promise<ConnectorEventsSnapshot>;
  refreshEvents?: (request?: ConnectorEventsRefreshRequest) => Promise<ConnectorEventsSnapshot>;
  updateEventSubscription?: (
    id: string,
    request: ConnectorEventSubscriptionUpdateRequest,
  ) => Promise<ConnectorEventSubscriptionSummary>;
  unsubscribeEvent?: (id: string) => Promise<{ removed: boolean }>;
  allowLocalPaths?: boolean;
  isRemoteHost?: boolean;
  subscribeChanged?: (listener: () => void) => () => void;
};

export type PluginsPanelProps = {
  active: boolean;
  onBack: () => void;
  api: PluginsPanelApi;
  className?: string;
};

const TIER_LABELS: Record<PluginPermissionTier, string> = {
  ask: "Ask every time",
  allow_low_risk: "Allow low-risk",
  full_access: "Allow full access",
};

function formatEventTime(value: string | number | null | undefined): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  try {
    return new Intl.DateTimeFormat([], {
      dateStyle: "short",
      timeStyle: "short",
    }).format(date);
  } catch {
    return undefined;
  }
}

/** What automatic updates did for one plugin, and why a newer version is not installed yet. */
export function PluginUpdateStatus({ plugin }: { plugin: InstalledPluginSummary }) {
  const { lastAutoUpdate: last, pendingUpdate: pending } = plugin;
  const lastAt = formatEventTime(last?.at);
  return (
    <>
      {pending ? (
        <div className="plugin-update" data-update-state={pending.state}>
          <strong>
            {pending.state === "waiting"
              ? `v${pending.version} will install soon`
              : `Could not update to v${pending.version}`}
          </strong>
          <p>{pending.reason}</p>
          {pending.state === "failed" ? (
            <p>
              {plugin.version ? `v${plugin.version} is still installed. ` : ""}Overseer will try
              again.
            </p>
          ) : null}
        </div>
      ) : null}
      {last ? (
        <div className="plugin-card__meta">
          Updated automatically from v{last.fromVersion} to v{last.version}
          {lastAt ? `, ${lastAt}` : ""}
        </div>
      ) : null}
    </>
  );
}

/** When a marketplace was last checked, and what went wrong if the check failed. */
export function MarketplaceCheckStatus({ marketplace }: { marketplace: MarketplaceSummary }) {
  const checked = formatEventTime(marketplace.checkedAt);
  const refreshed = formatEventTime(marketplace.refreshedAt);
  return (
    <>
      <span className="plugin-card__meta">
        {checked ? `Last checked ${checked}` : "Not checked yet"}
      </span>
      {marketplace.checkError ? (
        <span className="marketplace-card__error" role="alert">
          The last check failed: {marketplace.checkError}
          {refreshed ? ` Showing the list from ${refreshed}.` : ""}
        </span>
      ) : null}
    </>
  );
}

export function formatConnectorEventArguments(argumentsRecord: Record<string, unknown>): string {
  const entries = Object.entries(argumentsRecord);
  if (entries.length === 0) return "";
  const parts = entries.map(([key, value]) => {
    let formatted: string;
    try {
      formatted = JSON.stringify(value) ?? String(value);
    } catch {
      formatted = String(value);
    }
    return `${key}: ${formatted}`;
  });
  const summary = parts.join(", ");
  return summary.length > 140 ? `${summary.slice(0, 137)}…` : summary;
}

const CONNECTOR_EVENT_STATE_LABELS: Record<ConnectorEventSubscriptionState, string> = {
  pending: "Pending",
  active: "Active",
  degraded: "Degraded",
  paused: "Paused",
  revoking: "Revoking",
};

function connectorEventStatePillClass(state: ConnectorEventSubscriptionState): string {
  if (state === "active") return "plugin-pill plugin-pill--ok";
  if (state === "degraded" || state === "pending") return "plugin-pill plugin-pill--warn";
  return "plugin-pill";
}

export async function refreshConnectorEvents(
  api: Pick<PluginsPanelApi, "refreshEvents">,
  request?: ConnectorEventsRefreshRequest,
): Promise<ConnectorEventsSnapshot> {
  if (!api.refreshEvents) throw new Error("Refreshing connector events is not available.");
  return connectorEventsSnapshotSchema.parse(await api.refreshEvents(request));
}

export async function updateConnectorEventSubscription(
  api: Pick<PluginsPanelApi, "updateEventSubscription">,
  id: string,
  request: ConnectorEventSubscriptionUpdateRequest,
): Promise<ConnectorEventSubscriptionSummary> {
  if (!api.updateEventSubscription) {
    throw new Error("Updating connector event subscriptions is not available.");
  }
  return connectorEventSubscriptionSummarySchema.parse(
    await api.updateEventSubscription(id, request),
  );
}

export async function revokeConnectorEventSubscription(
  api: Pick<PluginsPanelApi, "unsubscribeEvent">,
  id: string,
): Promise<{ removed: boolean }> {
  if (!api.unsubscribeEvent) {
    throw new Error("Revoking connector event subscriptions is not available.");
  }
  const result = await api.unsubscribeEvent(id);
  if (typeof result?.removed !== "boolean") {
    throw new Error("Invalid connector event unsubscribe response.");
  }
  return { removed: result.removed };
}

export async function performConnectorEventMutation<T>(options: {
  action: () => Promise<T>;
  refresh: () => Promise<void>;
}): Promise<T> {
  const result = await options.action();
  await options.refresh();
  return result;
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    /^127\.(?:[0-9]{1,3}\.){2}[0-9]{1,3}$/.test(normalized)
  );
}

export function shouldOpenPluginAuthUrlInBrowser(
  api: Pick<PluginsPanelApi, "openAuthorizationUrl" | "isRemoteHost">,
  callbackHost: string | undefined,
): boolean {
  if (!api.openAuthorizationUrl) return false;
  if (api.isRemoteHost && (!callbackHost || isLoopbackHost(callbackHost))) return false;
  return true;
}

export function prunePendingAuthUrls(
  pending: Record<string, string>,
  snapshot: PluginsSnapshot,
): Record<string, string> {
  const keys = Object.keys(pending);
  if (keys.length === 0) return pending;
  const connectingKeys = new Set<string>();
  for (const plugin of snapshot.plugins) {
    for (const server of plugin.mcpServers) {
      if (server.oauthStatus === "connecting") {
        connectingKeys.add(`oauth:${plugin.name}:${server.name}`);
      }
    }
  }
  let changed = false;
  const next: Record<string, string> = {};
  for (const key of keys) {
    if (connectingKeys.has(key)) next[key] = pending[key]!;
    else changed = true;
  }
  return changed ? next : pending;
}

export function PluginServerSecretReferences({
  pluginName,
  serverName,
  secretReferences,
  allowedSecretReferences,
  canManage,
  anyBusy,
  isBusy,
  onToggle,
}: {
  pluginName: string;
  serverName: string;
  secretReferences: readonly string[];
  allowedSecretReferences?: readonly string[];
  canManage: boolean;
  anyBusy: boolean;
  isBusy: (key: string) => boolean;
  onToggle: (reference: string, allowed: boolean) => void;
}) {
  if (secretReferences.length === 0) return null;
  return (
    <div className="plugin-secret-refs">
      {secretReferences.map((reference) => {
        const allowed = allowedSecretReferences?.includes(reference) ?? false;
        const secretKey = `secret:${pluginName}:${serverName}:${reference}`;
        return (
          <div className="plugin-secret-ref" key={reference}>
            <div className="plugin-secret-ref__copy">
              <code>{reference}</code>
              <span
                className={
                  allowed ? "plugin-pill plugin-pill--ok" : "plugin-pill plugin-pill--warn"
                }
              >
                {allowed ? "Allowed" : canManage ? "Needs approval" : "Approve on desktop"}
              </span>
            </div>
            {canManage ? (
              <Button
                variant={allowed ? "ghost" : "outline"}
                size="sm"
                disabled={anyBusy}
                onClick={() => onToggle(reference, !allowed)}
              >
                {isBusy(secretKey) ? "Saving…" : allowed ? "Revoke" : "Allow"}
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function PluginServerEventBadges({
  serverName,
  cachedEventCount,
  activeSubscriptionCount,
  canRefresh,
  anyBusy,
  refreshing,
  onRefresh,
}: {
  serverName: string;
  cachedEventCount: number;
  activeSubscriptionCount: number;
  canRefresh: boolean;
  anyBusy: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  if (cachedEventCount <= 0 && activeSubscriptionCount <= 0) return null;
  return (
    <span className="plugin-server-row__events">
      {cachedEventCount > 0 ? (
        <span className="plugin-pill" data-event-count={cachedEventCount}>
          {cachedEventCount} {cachedEventCount === 1 ? "event" : "events"}
        </span>
      ) : null}
      {activeSubscriptionCount > 0 ? (
        <span
          className="plugin-pill plugin-pill--ok"
          data-active-subscriptions={activeSubscriptionCount}
        >
          {activeSubscriptionCount} active{" "}
          {activeSubscriptionCount === 1 ? "subscription" : "subscriptions"}
        </span>
      ) : null}
      {canRefresh ? (
        <Button
          variant="ghost"
          size="sm"
          disabled={anyBusy}
          aria-label={`Refresh events for ${serverName}`}
          onClick={onRefresh}
        >
          <RefreshCw aria-hidden="true" />
          {refreshing ? "Refreshing…" : "Refresh events"}
        </Button>
      ) : null}
    </span>
  );
}

export type ConnectorEventsSectionProps = {
  snapshot?: ConnectorEventsSnapshot;
  error?: string;
  canRefresh: boolean;
  anyBusy: boolean;
  isBusy: (key: string) => boolean;
  onRefresh: () => void;
  onUpdateSubscription?: (id: string, request: ConnectorEventSubscriptionUpdateRequest) => void;
  onUnsubscribe?: (id: string) => void;
};

export function ConnectorEventsSection({
  snapshot,
  error,
  canRefresh,
  anyBusy,
  isBusy,
  onRefresh,
  onUpdateSubscription,
  onUnsubscribe,
}: ConnectorEventsSectionProps) {
  const subscriptions = snapshot?.subscriptions ?? [];
  return (
    <section className="plugins-section" aria-labelledby="plugins-events-heading">
      <div className="plugins-section__header">
        <div>
          <h3 id="plugins-events-heading">Event subscriptions</h3>
          <p className="plugins-section__sub">Webhook callbacks from subscribed connector events</p>
        </div>
        {canRefresh ? (
          <Button
            variant="outline"
            size="sm"
            disabled={anyBusy}
            aria-label="Refresh events"
            onClick={onRefresh}
          >
            <RefreshCw aria-hidden="true" />
            {isBusy("events:refresh") ? "Refreshing…" : "Refresh events"}
          </Button>
        ) : null}
      </div>

      {error ? (
        <p className="plugins-panel__error" role="alert">
          {error}
        </p>
      ) : null}

      {!snapshot ? (
        error ? null : (
          <p className="plugins-empty">Loading connector event subscriptions…</p>
        )
      ) : (
        <>
          {snapshot.configured ? (
            <div className="plugins-events-origin" data-events-configured="true">
              <span className="plugin-pill plugin-pill--ok">Webhook origin ready</span>
              <code className="plugins-events-origin__url">
                {snapshot.eventsOrigin ?? "Configured"}
              </code>
              {snapshot.allowLoopback ? <span className="plugin-pill">loopback dev</span> : null}
            </div>
          ) : (
            <div className="plugins-events-callout" role="status" data-events-configured="false">
              <strong>Webhook origin not configured</strong>
              <p>
                Set <code>OVERSEER_EVENTS_ORIGIN</code> to a dedicated, public webhook-only HTTPS
                origin so connectors can deliver events. Do not use Tailscale Serve (
                <code>*.ts.net</code>) as this origin.
              </p>
            </div>
          )}

          {subscriptions.length === 0 ? (
            <p className="plugins-empty">No connector event subscriptions yet.</p>
          ) : (
            <div className="plugin-event-list">
              {subscriptions.map((sub) => {
                const argumentsSummary = formatConnectorEventArguments(sub.arguments);
                const lastEvent = formatEventTime(sub.lastEventAt);
                const nextRenewal = formatEventTime(sub.refreshBeforeMs);
                const canUpdate = Boolean(onUpdateSubscription);
                const canRevoke = Boolean(onUnsubscribe);
                return (
                  <article
                    className="plugin-event-sub"
                    key={sub.id}
                    data-subscription-id={sub.id}
                    data-subscription-state={sub.state}
                  >
                    <div className="plugin-event-sub__header">
                      <div className="plugin-event-sub__title">
                        <strong>
                          {sub.plugin} / {sub.server}
                        </strong>
                        <code>{sub.eventName}</code>
                        <span className={connectorEventStatePillClass(sub.state)}>
                          {CONNECTOR_EVENT_STATE_LABELS[sub.state]}
                        </span>
                      </div>
                      <div className="plugin-event-sub__actions">
                        {canUpdate && (sub.state === "active" || sub.state === "degraded") ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={anyBusy}
                            aria-label={`Pause ${sub.eventName}`}
                            onClick={() => onUpdateSubscription?.(sub.id, { action: "pause" })}
                          >
                            {isBusy(`events:pause:${sub.id}`) ? "Pausing…" : "Pause"}
                          </Button>
                        ) : null}
                        {canUpdate && sub.state === "paused" ? (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={anyBusy}
                            aria-label={`Resume ${sub.eventName}`}
                            onClick={() => onUpdateSubscription?.(sub.id, { action: "resume" })}
                          >
                            {isBusy(`events:resume:${sub.id}`) ? "Resuming…" : "Resume"}
                          </Button>
                        ) : null}
                        {canRevoke ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={anyBusy}
                            aria-label={`Revoke ${sub.eventName}`}
                            onClick={() => onUnsubscribe?.(sub.id)}
                          >
                            {isBusy(`events:revoke:${sub.id}`) ? "Revoking…" : "Revoke"}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {argumentsSummary ? (
                      <div className="plugin-event-sub__filter">
                        <span>Filter:</span> <code>{argumentsSummary}</code>
                      </div>
                    ) : null}

                    <div className="plugin-event-sub__meta">
                      <span>
                        Hydration: <code>{sub.hydrationMode}</code>
                      </span>
                      <span>
                        Delivery: <code>{sub.deliveryAction}</code>
                      </span>
                      <span>Last event: {lastEvent ?? "None yet"}</span>
                      <span>Next renewal: {nextRenewal ?? "Not scheduled"}</span>
                      {sub.consecutiveFailures > 0 ? (
                        <span className="plugin-event-sub__failures">
                          {sub.consecutiveFailures} consecutive{" "}
                          {sub.consecutiveFailures === 1 ? "failure" : "failures"}
                        </span>
                      ) : null}
                    </div>

                    {sub.instructions ? (
                      <p className="plugin-event-sub__instructions">{sub.instructions}</p>
                    ) : null}

                    {sub.lastError ? (
                      <p className="plugin-event-sub__error" role="alert">
                        {sub.lastError}
                      </p>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </section>
  );
}

type ScopeReview = NonNullable<PluginOAuthStartResponse["scopeReview"]>;

function spanish(
  language = globalThis.navigator?.language ?? Intl.DateTimeFormat().resolvedOptions().locale,
) {
  return new Intl.Locale(language).language === "es";
}

export function PluginScopeNotice({
  status,
  language,
}: {
  status: "requested" | "refused";
  language?: string;
}) {
  const es = spanish(language);
  return (
    <p className="plugin-scope-notice" role="status">
      {status === "refused"
        ? es
          ? "El servidor sigue denegando el permiso. Volver a iniciar sesión no servirá de nada."
          : "The server still refuses this permission. Signing in again will not help."
        : es
          ? "El servidor pide más permisos. Puedes revisarlos al iniciar sesión de nuevo."
          : "The server needs more permissions. Sign in again to review them."}
    </p>
  );
}

export function PluginScopeReview({
  review,
  language,
}: {
  review: ScopeReview;
  language?: string;
}) {
  const es = spanish(language);
  return (
    <>
      <p>
        {review.readOnly
          ? es
            ? "Esta conexión es de solo lectura. Los permisos adicionales podrían permitir cambios."
            : "This connection is read-only. The extra permissions could allow changes."
          : es
            ? "El servidor pide estos permisos adicionales, que podrían permitir cambios."
            : "The server requests these extra permissions, which could allow changes."}
      </p>
      <ul className="plugin-scope-list">
        {review.additional.map((scope) => (
          <li key={scope}>
            <code>{scope}</code>
          </li>
        ))}
      </ul>
    </>
  );
}

export function PluginsPanel({ active, onBack, api, className }: PluginsPanelProps) {
  const [snapshot, setSnapshot] = useState<PluginsSnapshot>();
  const [loading, setLoading] = useState(false);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [loadError, setLoadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [statusMessage, setStatusMessage] = useState<string>();
  const [pendingScopes, setPendingScopes] = useState<{
    plugin: InstalledPluginSummary;
    serverName: string;
    review: ScopeReview;
  }>();
  const [pendingUninstall, setPendingUninstall] = useState<InstalledPluginSummary>();
  const [uninstallError, setUninstallError] = useState<string>();
  const [installSource, setInstallSource] = useState("");
  const [showAddMarketplace, setShowAddMarketplace] = useState(false);
  const [marketplaceName, setMarketplaceName] = useState("");
  const [marketplaceUrl, setMarketplaceUrl] = useState("");
  const [pendingAuthUrls, setPendingAuthUrls] = useState<Record<string, string>>({});
  const [eventsSnapshot, setEventsSnapshot] = useState<ConnectorEventsSnapshot>();
  const [eventsError, setEventsError] = useState<string>();
  const loadSequence = useRef(0);
  const eventsLoadSequence = useRef(0);
  const activeLoads = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const anyBusy = busyKeys.size > 0;
  const isBusy = (key: string) => busyKeys.has(key);

  const addBusy = (key: string) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  };

  const removeBusy = (key: string) => {
    setBusyKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const refreshEventsSnapshot = useCallback(async () => {
    if (!api.listEvents) return;
    const seq = ++eventsLoadSequence.current;
    try {
      const next = connectorEventsSnapshotSchema.parse(await api.listEvents());
      if (!activeRef.current || seq !== eventsLoadSequence.current) return;
      setEventsSnapshot(next);
      setEventsError(undefined);
    } catch (cause) {
      if (!activeRef.current || seq !== eventsLoadSequence.current) return;
      setEventsError(cause instanceof Error ? cause.message : "Could not load connector events.");
    }
  }, [api]);

  const refreshList = useCallback(async () => {
    const seq = ++loadSequence.current;
    activeLoads.current += 1;
    setLoading(true);
    const eventsPromise = api.listEvents ? refreshEventsSnapshot() : undefined;
    try {
      const next = pluginsSnapshotSchema.parse(await api.list());
      if (!activeRef.current || seq !== loadSequence.current) return;
      setSnapshot(next);
      setPendingAuthUrls((prev) => prunePendingAuthUrls(prev, next));
      setLoadError(undefined);
    } catch (cause) {
      if (!activeRef.current || seq !== loadSequence.current) return;
      setLoadError(cause instanceof Error ? cause.message : "Could not load plugins.");
    } finally {
      await eventsPromise;
      activeLoads.current = Math.max(0, activeLoads.current - 1);
      if (activeRef.current) setLoading(activeLoads.current > 0);
    }
  }, [api, refreshEventsSnapshot]);

  useEffect(() => {
    return () => {
      activeRef.current = false;
      loadSequence.current += 1;
      eventsLoadSequence.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!active) {
      loadSequence.current += 1;
      eventsLoadSequence.current += 1;
      activeLoads.current = 0;
      setLoading(false);
      setLoadError(undefined);
      setActionError(undefined);
      setStatusMessage(undefined);
      setPendingScopes(undefined);
      setPendingUninstall(undefined);
      setUninstallError(undefined);
      setPendingAuthUrls({});
      setEventsSnapshot(undefined);
      setEventsError(undefined);
      return;
    }
    void refreshList();
  }, [active, refreshList]);

  useEffect(() => {
    if (!active || !api.subscribeChanged) return;
    return api.subscribeChanged(() => {
      void refreshList();
    });
  }, [active, api, refreshList]);

  useEffect(() => {
    if (!active || typeof document === "undefined" || typeof window === "undefined") return;
    const refreshOnResume = () => {
      if (document.visibilityState === "visible") void refreshList();
    };
    document.addEventListener("visibilitychange", refreshOnResume);
    window.addEventListener("focus", refreshOnResume);
    return () => {
      document.removeEventListener("visibilitychange", refreshOnResume);
      window.removeEventListener("focus", refreshOnResume);
    };
  }, [active, refreshList]);

  const runMutation = async (
    key: string,
    action: () => Promise<PluginsSnapshot>,
    options: {
      successText?: string;
      onError?: (message: string) => void;
    } = {},
  ): Promise<boolean> => {
    const seq = ++loadSequence.current;
    addBusy(key);
    setActionError(undefined);
    setStatusMessage(undefined);
    try {
      const next = pluginsSnapshotSchema.parse(await action());
      if (!activeRef.current) return true;
      if (seq >= loadSequence.current) {
        loadSequence.current = seq;
        setSnapshot(next);
        setPendingAuthUrls((prev) => prunePendingAuthUrls(prev, next));
        setLoadError(undefined);
      }
      if (api.listEvents) {
        await refreshEventsSnapshot();
      }
      if (activeRef.current && options.successText) setStatusMessage(options.successText);
      return true;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Plugin update failed.";
      if (activeRef.current) {
        if (options.onError) options.onError(message);
        else setActionError(message);
      }
      return false;
    } finally {
      removeBusy(key);
    }
  };

  const openAuthUrlSafely = async (authUrl: string): Promise<boolean> => {
    if (!api.openAuthorizationUrl) return false;
    try {
      await api.openAuthorizationUrl(authUrl);
      return true;
    } catch (cause) {
      if (activeRef.current) {
        setActionError(cause instanceof Error ? cause.message : "Could not open sign-in URL.");
      }
      return false;
    }
  };

  const handleToggleEnabled = (plugin: InstalledPluginSummary, enabled: boolean) => {
    void runMutation(
      `enable:${plugin.name}`,
      () => api.setEnabled({ plugin: plugin.name, enabled }),
      { successText: `${plugin.displayName} ${enabled ? "enabled" : "disabled"}.` },
    );
  };

  const handlePermissionChange = (plugin: InstalledPluginSummary, tier: PluginPermissionTier) => {
    void runMutation(
      `tier:${plugin.name}`,
      () => api.setPermission({ plugin: plugin.name, permissionTier: tier }),
      { successText: `${plugin.displayName} set to ${TIER_LABELS[tier]}.` },
    );
  };

  const handleSecretAccess = (
    plugin: InstalledPluginSummary,
    serverName: string,
    reference: string,
    allowed: boolean,
  ) => {
    if (!api.setSecretAccess) return;
    const setSecretAccess = api.setSecretAccess;
    void runMutation(
      `secret:${plugin.name}:${serverName}:${reference}`,
      () => setSecretAccess({ plugin: plugin.name, server: serverName, reference, allowed }),
      {
        successText: allowed
          ? `Allowed ${reference} for ${plugin.displayName} (${serverName}).`
          : `Revoked ${reference} for ${plugin.displayName} (${serverName}).`,
      },
    );
  };

  const handleConnect = async (
    plugin: InstalledPluginSummary,
    serverName: string,
    force = false,
    scopeApproval?: string,
  ) => {
    const key = `oauth:${plugin.name}:${serverName}`;
    addBusy(key);
    setActionError(undefined);
    setStatusMessage(undefined);
    try {
      const result = await api.startOAuth({
        plugin: plugin.name,
        server: serverName,
        force,
        scopeApproval,
      });
      if (!activeRef.current) return;
      if (result.scopeReview) {
        setPendingScopes({ plugin, serverName, review: result.scopeReview });
        return;
      }
      if (result.alreadyAuthorized) {
        setPendingAuthUrls((prev) => {
          if (!(key in prev)) return prev;
          const copy = { ...prev };
          delete copy[key];
          return copy;
        });
        setStatusMessage(`${plugin.displayName} (${serverName}) is already connected.`);
        await refreshList();
        return;
      }
      if (result.authorizationUrl) {
        const authUrl = result.authorizationUrl;
        const canOpenHere = shouldOpenPluginAuthUrlInBrowser(api, result.callbackHost);
        if (canOpenHere) {
          setPendingAuthUrls((prev) => ({ ...prev, [key]: authUrl }));
          const opened = await openAuthUrlSafely(authUrl);
          if (opened && activeRef.current) {
            setStatusMessage(
              `Opened sign-in for ${plugin.displayName} (${serverName}) in your browser.`,
            );
          }
        } else {
          setPendingAuthUrls((prev) => {
            if (!(key in prev)) return prev;
            const copy = { ...prev };
            delete copy[key];
            return copy;
          });
          const remoteUnreachable = Boolean(
            api.isRemoteHost && (!result.callbackHost || isLoopbackHost(result.callbackHost)),
          );
          setStatusMessage(
            remoteUnreachable
              ? `Sign-in started on the daemon host (${result.callbackHost ?? "loopback"}) for ${plugin.displayName} (${serverName}). Set OVERSEER_PUBLIC_ORIGIN on the daemon host to sign in from remote devices, or complete it on that computer.`
              : `Sign-in started on the daemon host for ${plugin.displayName} (${serverName}). Complete it on your computer or via overseerd plugins mcp connect.`,
          );
        }
      }
      await refreshList();
    } catch (cause) {
      if (activeRef.current) {
        setActionError(cause instanceof Error ? cause.message : "Could not start sign-in.");
      }
    } finally {
      removeBusy(key);
    }
  };

  const handleDisconnect = (plugin: InstalledPluginSummary, serverName: string) => {
    const key = `oauth:${plugin.name}:${serverName}`;
    setPendingAuthUrls((prev) => {
      if (!(key in prev)) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    void runMutation(
      `disconnect:${plugin.name}:${serverName}`,
      () => api.disconnectOAuth({ plugin: plugin.name, server: serverName }),
      { successText: `Disconnected ${plugin.displayName} (${serverName}).` },
    );
  };

  const handleDirectInstall = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = installSource.trim();
    if (!trimmed) return;
    void runMutation(
      "install:direct",
      async () => {
        const next = await api.install({ source: trimmed, replace: true });
        if (activeRef.current) setInstallSource("");
        return next;
      },
      { successText: "Plugin installed." },
    );
  };

  const handleAddMarketplace = (event: FormEvent) => {
    event.preventDefault();
    const name = marketplaceName.trim();
    const url = marketplaceUrl.trim();
    if (!name || !url) return;
    void runMutation(
      "marketplace:add",
      async () => {
        const next = await api.upsertMarketplace({ name, url });
        if (activeRef.current) {
          setMarketplaceName("");
          setMarketplaceUrl("");
          setShowAddMarketplace(false);
        }
        return next;
      },
      { successText: `Added marketplace "${name}".` },
    );
  };

  const handleConfirmUninstall = async (event: React.MouseEvent) => {
    event.preventDefault();
    if (!pendingUninstall || anyBusy) return;
    const target = pendingUninstall;
    setUninstallError(undefined);
    const ok = await runMutation(
      `uninstall:${target.name}`,
      () => api.uninstall({ plugin: target.name }),
      {
        successText: `Uninstalled ${target.displayName}.`,
        onError: (message) => setUninstallError(message),
      },
    );
    if (ok && activeRef.current) {
      setPendingUninstall(undefined);
      setUninstallError(undefined);
    }
  };

  const runEventAction = async (
    key: string,
    action: () => Promise<unknown>,
    successText: string,
    errorTarget: "action" | "events" = "action",
  ) => {
    addBusy(key);
    setActionError(undefined);
    setStatusMessage(undefined);
    if (errorTarget === "events") setEventsError(undefined);
    try {
      await performConnectorEventMutation({ action, refresh: refreshList });
      if (activeRef.current) setStatusMessage(successText);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Connector event request failed.";
      if (activeRef.current) {
        if (errorTarget === "events") setEventsError(message);
        else setActionError(message);
      }
    } finally {
      removeBusy(key);
    }
  };

  const handleRefreshEvents = (request?: ConnectorEventsRefreshRequest) => {
    if (!api.refreshEvents) return;
    const key = request?.plugin
      ? `events:refresh:${request.plugin}:${request.server ?? ""}`
      : "events:refresh";
    void runEventAction(
      key,
      () => refreshConnectorEvents(api, request),
      request?.server ? `Refreshed events for ${request.server}.` : "Refreshed connector events.",
      "events",
    );
  };

  const handleUpdateSubscription = (
    id: string,
    request: ConnectorEventSubscriptionUpdateRequest,
  ) => {
    if (!api.updateEventSubscription) return;
    void runEventAction(
      `events:${request.action ?? "update"}:${id}`,
      () => updateConnectorEventSubscription(api, id, request),
      request.action === "pause"
        ? "Paused event subscription."
        : request.action === "resume"
          ? "Resumed event subscription."
          : "Updated event subscription.",
    );
  };

  const handleUnsubscribeEvent = (id: string) => {
    if (!api.unsubscribeEvent) return;
    void runEventAction(
      `events:revoke:${id}`,
      () => revokeConnectorEventSubscription(api, id),
      "Revoked event subscription.",
    );
  };

  const displayError = actionError ?? loadError;
  const plugins = snapshot?.plugins ?? [];
  const marketplaces: MarketplaceSummary[] = snapshot?.marketplaces ?? [];

  return (
    <aside
      className={className ? `${className} plugins-panel` : "plugins-panel"}
      aria-labelledby="plugins-panel-title"
    >
      <div className="plugins-panel__heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div>
          <span className="eyebrow">App settings</span>
          <h2 id="plugins-panel-title">Plugins</h2>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Refresh plugins"
          disabled={loading || anyBusy}
          onClick={() => {
            setActionError(undefined);
            void refreshList();
          }}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
        <button className="panel-close" data-close-panel type="button" aria-label="Close">
          ×
        </button>
      </div>

      <div className="plugins-panel__body">
        {displayError ? (
          <p className="plugins-panel__error" role="alert">
            {displayError}
          </p>
        ) : null}
        {statusMessage ? (
          <p className="plugins-panel__status" role="status" aria-live="polite">
            {statusMessage}
          </p>
        ) : null}

        <section className="plugins-section" aria-labelledby="plugins-installed-heading">
          <div className="plugins-section__header">
            <div>
              <h3 id="plugins-installed-heading">Installed plugins</h3>
              <p className="plugins-section__sub">
                {plugins.length === 1
                  ? "1 plugin installed"
                  : `${plugins.length} plugins installed`}
              </p>
            </div>
          </div>

          {plugins.length === 0 && !loading ? (
            <p className="plugins-empty">
              No plugins installed yet. Refresh a marketplace below or install from a GitHub URL.
            </p>
          ) : null}

          {plugins.map((plugin) => (
            <article className="plugin-card" key={plugin.name} data-plugin={plugin.name}>
              <div className="plugin-card__top">
                <span className="plugin-card__icon" aria-hidden="true">
                  {plugin.iconDataUrl ? (
                    <img src={plugin.iconDataUrl} alt="" />
                  ) : (
                    <Plug size={16} />
                  )}
                </span>
                <div className="plugin-card__copy">
                  <div className="plugin-card__title-row">
                    <strong>{plugin.displayName}</strong>
                    {plugin.version ? <span className="plugin-pill">v{plugin.version}</span> : null}
                    {plugin.category ? (
                      <span className="plugin-pill">{plugin.category}</span>
                    ) : null}
                  </div>
                  {plugin.description ? (
                    <p className="plugin-card__desc">{plugin.description}</p>
                  ) : null}
                </div>
                <label className="plugin-card__switch">
                  <input
                    type="checkbox"
                    role="switch"
                    aria-label={`Enable ${plugin.displayName}`}
                    checked={plugin.enabled}
                    disabled={anyBusy}
                    onChange={(event) => handleToggleEnabled(plugin, event.target.checked)}
                  />
                </label>
              </div>

              <div className="plugin-card__controls">
                <label className="plugin-card__tier">
                  <span>Permissions</span>
                  <select
                    aria-label={`Permission tier for ${plugin.displayName}`}
                    value={plugin.permissionTier}
                    disabled={anyBusy}
                    onChange={(event) =>
                      handlePermissionChange(plugin, event.target.value as PluginPermissionTier)
                    }
                  >
                    <option value="allow_low_risk">Allow low-risk</option>
                    <option value="full_access">Allow full access</option>
                    <option value="ask">Ask every time</option>
                  </select>
                </label>

                {plugin.managed ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={`Uninstall ${plugin.displayName}`}
                    disabled={anyBusy}
                    onClick={() => {
                      setUninstallError(undefined);
                      setPendingUninstall(plugin);
                    }}
                  >
                    <Trash2 aria-hidden="true" /> Uninstall
                  </Button>
                ) : (
                  <span className="plugin-pill">External</span>
                )}
              </div>

              <PluginUpdateStatus plugin={plugin} />

              {plugin.skills.length > 0 ? (
                <div className="plugin-card__meta">
                  Skills:{" "}
                  {plugin.skills.length <= 4
                    ? plugin.skills.join(", ")
                    : `${plugin.skills.slice(0, 3).join(", ")} +${plugin.skills.length - 3} more`}
                </div>
              ) : null}

              {plugin.mcpServers.length > 0 ? (
                <div className="plugin-servers">
                  {plugin.mcpServers.map((server) => {
                    const authKey = `oauth:${plugin.name}:${server.name}`;
                    const authUrl = pendingAuthUrls[authKey];
                    return (
                      <div className="plugin-server-row" key={server.name}>
                        <div className="plugin-server-row__info">
                          <strong>{server.name}</strong>
                          {server.oauthStatus === "connected" ? (
                            <span className="plugin-pill plugin-pill--ok">Connected</span>
                          ) : server.oauthStatus === "connecting" ? (
                            <span className="plugin-pill">Waiting for sign-in…</span>
                          ) : server.oauthStatus === "needs_auth" ? (
                            <span className="plugin-pill plugin-pill--warn">Sign in required</span>
                          ) : (
                            <span className="plugin-pill">Ready</span>
                          )}
                          {server.cachedToolCount > 0 ? (
                            <span className="plugin-card__meta">
                              {server.cachedToolCount} tools
                            </span>
                          ) : null}
                          <PluginServerEventBadges
                            serverName={server.name}
                            cachedEventCount={server.cachedEventCount ?? 0}
                            activeSubscriptionCount={server.activeSubscriptionCount ?? 0}
                            canRefresh={Boolean(api.refreshEvents)}
                            anyBusy={anyBusy}
                            refreshing={isBusy(`events:refresh:${plugin.name}:${server.name}`)}
                            onRefresh={() =>
                              handleRefreshEvents({ plugin: plugin.name, server: server.name })
                            }
                          />
                        </div>

                        {server.type === "streamable-http" ? (
                          <div className="plugin-server-row__actions">
                            {server.oauthStatus === "connected" ? (
                              <>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={anyBusy}
                                  onClick={() => void handleConnect(plugin, server.name, true)}
                                >
                                  Reconnect
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={anyBusy}
                                  onClick={() => handleDisconnect(plugin, server.name)}
                                >
                                  Disconnect
                                </Button>
                              </>
                            ) : server.oauthStatus === "connecting" ? (
                              <>
                                {authUrl && api.openAuthorizationUrl ? (
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    disabled={anyBusy}
                                    onClick={() => void openAuthUrlSafely(authUrl)}
                                  >
                                    Open sign-in
                                  </Button>
                                ) : null}
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={anyBusy}
                                  onClick={() => void handleConnect(plugin, server.name, false)}
                                >
                                  Restart sign-in
                                </Button>
                              </>
                            ) : (
                              <Button
                                variant="default"
                                size="sm"
                                disabled={anyBusy}
                                onClick={() => void handleConnect(plugin, server.name, false)}
                              >
                                Connect
                              </Button>
                            )}
                          </div>
                        ) : null}

                        {server.secretReferences && server.secretReferences.length > 0 ? (
                          <PluginServerSecretReferences
                            pluginName={plugin.name}
                            serverName={server.name}
                            secretReferences={server.secretReferences}
                            allowedSecretReferences={server.allowedSecretReferences}
                            canManage={Boolean(api.setSecretAccess)}
                            anyBusy={anyBusy}
                            isBusy={isBusy}
                            onToggle={(reference, allowed) =>
                              handleSecretAccess(plugin, server.name, reference, allowed)
                            }
                          />
                        ) : null}

                        {server.scopeStatus ? (
                          <PluginScopeNotice status={server.scopeStatus} />
                        ) : null}
                        {server.lastError ? (
                          <p className="plugin-server-row__error" role="alert">
                            {server.lastError}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </article>
          ))}
        </section>

        {api.listEvents ? (
          <ConnectorEventsSection
            snapshot={eventsSnapshot}
            error={eventsError}
            canRefresh={Boolean(api.refreshEvents)}
            anyBusy={anyBusy}
            isBusy={isBusy}
            onRefresh={() => handleRefreshEvents()}
            onUpdateSubscription={
              api.updateEventSubscription ? handleUpdateSubscription : undefined
            }
            onUnsubscribe={api.unsubscribeEvent ? handleUnsubscribeEvent : undefined}
          />
        ) : null}

        <section className="plugins-section" aria-labelledby="plugins-marketplaces-heading">
          <div className="plugins-section__header">
            <div>
              <h3 id="plugins-marketplaces-heading">Marketplaces</h3>
              <p className="plugins-section__sub">
                Checked every hour. Heliasar plugins update themselves.
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={anyBusy}
              onClick={() => setShowAddMarketplace((current) => !current)}
            >
              <Plus aria-hidden="true" /> Add
            </Button>
          </div>

          {showAddMarketplace ? (
            <form className="plugins-form" onSubmit={handleAddMarketplace}>
              <label>
                Marketplace name
                <input
                  type="text"
                  required
                  placeholder="My Marketplace"
                  value={marketplaceName}
                  onChange={(event) => setMarketplaceName(event.target.value)}
                />
              </label>
              <label>
                {api.allowLocalPaths ? "GitHub URL or local path" : "GitHub repository URL"}
                <input
                  type={api.allowLocalPaths ? "text" : "url"}
                  required
                  placeholder="https://github.com/owner/marketplace"
                  value={marketplaceUrl}
                  onChange={(event) => setMarketplaceUrl(event.target.value)}
                />
              </label>
              <div className="plugins-form__row">
                <Button type="submit" size="sm" disabled={anyBusy}>
                  {isBusy("marketplace:add") ? "Adding…" : "Save marketplace"}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={anyBusy}
                  onClick={() => setShowAddMarketplace(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : null}

          {marketplaces.map((mp) => (
            <article className="marketplace-card" key={mp.id} data-marketplace={mp.id}>
              <div className="marketplace-card__header">
                <div className="marketplace-card__title">
                  <strong>{mp.name}</strong>
                  <span className="marketplace-card__url">{mp.url}</span>
                  <MarketplaceCheckStatus marketplace={mp} />
                </div>
                <div className="marketplace-card__actions">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={anyBusy}
                    onClick={() =>
                      void runMutation(`mp-refresh:${mp.id}`, () => api.refreshMarketplace(mp.id), {
                        successText: `Refreshed ${mp.name}.`,
                      })
                    }
                  >
                    <RefreshCw aria-hidden="true" />
                    {isBusy(`mp-refresh:${mp.id}`) ? "Refreshing…" : "Refresh"}
                  </Button>
                  {!mp.builtin ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${mp.name} marketplace`}
                      disabled={anyBusy}
                      onClick={() =>
                        void runMutation(`mp-remove:${mp.id}`, () => api.removeMarketplace(mp.id), {
                          successText: `Removed ${mp.name}.`,
                        })
                      }
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              </div>

              {mp.plugins.length === 0 ? (
                <p className="plugin-card__meta">
                  {mp.refreshedAt
                    ? "No plugins listed in this marketplace."
                    : "Click Refresh to load available plugins."}
                </p>
              ) : (
                <div className="marketplace-entries">
                  {mp.plugins.map((entry) => {
                    const installKey = `mp-install:${mp.id}:${entry.name}`;
                    return (
                      <div className="marketplace-entry" key={entry.name}>
                        <div className="marketplace-entry__copy">
                          <div className="plugin-card__title-row">
                            <strong>{entry.name}</strong>
                            {entry.category ? (
                              <span className="plugin-pill">{entry.category}</span>
                            ) : null}
                            {entry.version ? (
                              <span className="plugin-pill">v{entry.version}</span>
                            ) : null}
                          </div>
                          {entry.description ? <p>{entry.description}</p> : null}
                        </div>
                        <Button
                          variant={entry.installed ? "outline" : "default"}
                          size="sm"
                          disabled={anyBusy}
                          onClick={() =>
                            void runMutation(
                              installKey,
                              () =>
                                api.install({
                                  marketplaceId: mp.id,
                                  plugin: entry.name,
                                  replace: entry.installed,
                                  update: entry.updateAvailable,
                                }),
                              {
                                successText: entry.installed
                                  ? `${entry.updateAvailable ? "Updated" : "Reinstalled"} ${entry.name}.`
                                  : `Installed ${entry.name}.`,
                              },
                            )
                          }
                        >
                          {isBusy(installKey)
                            ? "Installing…"
                            : entry.updateAvailable
                              ? "Update"
                              : entry.installed
                                ? "Reinstall"
                                : "Install"}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
            </article>
          ))}
        </section>

        <section className="plugins-section" aria-labelledby="plugins-direct-heading">
          <div className="plugins-section__header">
            <div>
              <h3 id="plugins-direct-heading">Install directly</h3>
              <p className="plugins-section__sub">
                {api.allowLocalPaths
                  ? "Install from a GitHub repo URL, .tar.gz archive URL, or local folder."
                  : "Install from a GitHub repository URL or .tar.gz archive URL."}
              </p>
            </div>
          </div>
          <form className="plugins-form" onSubmit={handleDirectInstall}>
            <div className="plugins-form__row">
              <input
                type={api.allowLocalPaths ? "text" : "url"}
                aria-label="Plugin source URL or path"
                placeholder={
                  api.allowLocalPaths
                    ? "https://github.com/owner/plugin or /path/to/plugin"
                    : "https://github.com/owner/plugin"
                }
                value={installSource}
                onChange={(event) => setInstallSource(event.target.value)}
              />
              <Button type="submit" size="sm" disabled={!installSource.trim() || anyBusy}>
                {isBusy("install:direct") ? "Installing…" : "Install"}
              </Button>
            </div>
          </form>
        </section>
      </div>

      <AlertDialog
        open={!!pendingScopes}
        onOpenChange={(open) => {
          if (!open) setPendingScopes(undefined);
        }}
      >
        <AlertDialogContent className="plugin-scope-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {spanish() ? "Revisar permisos" : "Review permissions"} ·{" "}
              {pendingScopes?.plugin.displayName} ({pendingScopes?.serverName})
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>{pendingScopes && <PluginScopeReview review={pendingScopes.review} />}</div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline">{spanish() ? "Cancelar" : "Cancel"}</Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                disabled={anyBusy}
                onClick={() => {
                  if (pendingScopes)
                    void handleConnect(
                      pendingScopes.plugin,
                      pendingScopes.serverName,
                      true,
                      pendingScopes.review.approval,
                    );
                }}
              >
                {spanish() ? "Solicitar estos permisos" : "Request these permissions"}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={!!pendingUninstall}
        onOpenChange={(open) => {
          if (!open && !anyBusy) {
            setPendingUninstall(undefined);
            setUninstallError(undefined);
          }
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Uninstall {pendingUninstall?.displayName}?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the plugin files, clears its saved sign-in tokens, and disables its tools
              immediately.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {uninstallError ? (
            <p className="plugins-panel__error" role="alert">
              {uninstallError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline" disabled={anyBusy}>
                Cancel
              </Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                disabled={anyBusy}
                onClick={(event) => void handleConfirmUninstall(event)}
              >
                {anyBusy ? "Uninstalling…" : "Uninstall"}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}
