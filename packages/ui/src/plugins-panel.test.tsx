import { expect, test } from "bun:test";
import type {
  ConnectorEventSubscriptionSummary,
  ConnectorEventsSnapshot,
  InstalledPluginSummary,
} from "@overseer/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { Root as AlertDialog, Content as DialogContent } from "@radix-ui/react-alert-dialog";
import {
  ConnectorEventsSection,
  MarketplaceCheckStatus,
  PluginServerEventBadges,
  PluginScopeActions,
  PluginScopeReview,
  PluginServerSecretReferences,
  PluginServerStatus,
  PluginUpdateStatus,
  PluginsPanel,
  formatConnectorEventArguments,
  performConnectorEventMutation,
  prunePendingAuthUrls,
  refreshConnectorEvents,
  revokeConnectorEventSubscription,
  shouldOpenPluginAuthUrlInBrowser,
  updateConnectorEventSubscription,
  type PluginsPanelApi,
} from "./plugins-panel.tsx";

const noopApi: PluginsPanelApi = {
  list: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  install: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  uninstall: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  setEnabled: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  setPermission: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  startOAuth: async () => ({ plugin: "p", server: "s", alreadyAuthorized: true }),
  disconnectOAuth: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  upsertMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  removeMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  refreshMarketplace: async () => ({ fingerprint: "abc", plugins: [], marketplaces: [] }),
  allowLocalPaths: true,
};

test("PluginsPanel renders accessible structure and theme-aware CSS across light and dark modes", async () => {
  const html = renderToStaticMarkup(
    <PluginsPanel active={true} onBack={() => {}} api={noopApi} className="devices-panel" />,
  );
  expect(html).toContain('aria-labelledby="plugins-panel-title"');
  expect(html).toContain("Plugins");
  expect(html).toContain("Installed plugins");
  expect(html).toContain("Marketplaces");
  expect(html).toContain("Install directly");
  expect(html).toContain('placeholder="https://github.com/owner/plugin or /path/to/plugin"');

  const mobileHtml = renderToStaticMarkup(
    <PluginsPanel
      active={true}
      onBack={() => {}}
      api={{ ...noopApi, allowLocalPaths: false }}
      className="panel"
    />,
  );
  expect(mobileHtml).toContain('placeholder="https://github.com/owner/plugin"');
  expect(mobileHtml).not.toContain("/path/to/plugin");

  const css = await Bun.file(new URL("./plugins-panel.css", import.meta.url)).text();
  expect(css).toContain("var(--t3-foreground)");
  expect(css).toContain("var(--t3-grouped-card)");
  expect(css).toContain("var(--t3-input)");
  expect(css).toContain("var(--t3-danger)");
  // Never hardcode hex/rgb colors inside plugins-panel.css — keep everything driven by theme.css tokens.
  expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  expect(css).not.toMatch(/\brgba?\(/);
  expect(css).toContain("white-space: normal");
  expect(css).toContain(".plugin-secret-refs");
  expect(css).toContain(".plugin-secret-ref");

  const androidHtml = await Bun.file(
    new URL("../../../apps/android/index.html", import.meta.url),
  ).text();
  expect(androidHtml).toContain('data-section="plugins"');
  expect(androidHtml).toContain("data-open-plugins");
});

const noopOpen = async () => {};

test("shouldOpenPluginAuthUrlInBrowser opens remote HTTPS callbacks everywhere and gates loopback on remote clients", () => {
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: false },
      "127.0.0.1",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: false },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(true);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "127.0.0.1",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "localhost",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "LOCALHOST",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      "127.0.1.1",
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: noopOpen, isRemoteHost: true },
      undefined,
    ),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser({ openAuthorizationUrl: noopOpen, isRemoteHost: true }, "::1"),
  ).toBe(false);
  expect(
    shouldOpenPluginAuthUrlInBrowser(
      { openAuthorizationUrl: undefined, isRemoteHost: false },
      "svartal.stegosaurus-aeolian.ts.net",
    ),
  ).toBe(false);
});

test("prunePendingAuthUrls drops completed, disconnected, and removed servers while retaining active connecting URLs", () => {
  const pending = {
    "oauth:bifrost:api": "https://auth.example.test/authorize?state=1",
    "oauth:media:api": "https://auth.example.test/authorize?state=2",
    "oauth:removed:api": "https://auth.example.test/authorize?state=3",
  };
  const next = prunePendingAuthUrls(pending, {
    fingerprint: "fp1",
    marketplaces: [],
    plugins: [
      {
        name: "bifrost",
        displayName: "Bifrost",
        description: "",
        enabled: true,
        permissionTier: "allow_low_risk",
        skills: [],
        managed: true,
        mcpServers: [
          { name: "api", type: "streamable-http", oauthStatus: "connecting", cachedToolCount: 0 },
        ],
      },
      {
        name: "media",
        displayName: "Media",
        description: "",
        enabled: true,
        permissionTier: "allow_low_risk",
        skills: [],
        managed: true,
        mcpServers: [
          { name: "api", type: "streamable-http", oauthStatus: "connected", cachedToolCount: 3 },
        ],
      },
    ],
  });
  expect(next).toEqual({
    "oauth:bifrost:api": "https://auth.example.test/authorize?state=1",
  });
  // When nothing needs pruning, returns the same object reference.
  expect(
    prunePendingAuthUrls(next, {
      fingerprint: "fp2",
      marketplaces: [],
      plugins: [
        {
          name: "bifrost",
          displayName: "Bifrost",
          description: "",
          enabled: true,
          permissionTier: "allow_low_risk",
          skills: [],
          managed: true,
          mcpServers: [
            { name: "api", type: "streamable-http", oauthStatus: "connecting", cachedToolCount: 0 },
          ],
        },
      ],
    }),
  ).toBe(next);
});

test("a signed-in server that cannot be reached is not shown as connected", () => {
  const server = {
    name: "api",
    type: "streamable-http" as const,
    oauthStatus: "connected" as const,
    cachedToolCount: 3,
  };
  const status = (more: { unreachable?: string }) =>
    renderToStaticMarkup(<PluginServerStatus server={{ ...server, ...more }} />);
  expect(status({})).toContain("Connected");
  expect(status({ unreachable: "Its server did not answer in time." })).toContain("Not reachable");
});

const noopIsBusy = () => false;
const noopToggleSecret = () => {};

const baseSubscription: ConnectorEventSubscriptionSummary = {
  id: "sub-active",
  plugin: "linear",
  server: "api",
  eventName: "issue.updated",
  arguments: { team: "ENG", status: "open" },
  remoteSubscriptionId: "remote-1",
  state: "active",
  ttlMs: 3_600_000,
  refreshBeforeMs: Date.now() + 3_600_000,
  hydrationMode: "read_only_summary",
  deliveryAction: "auto",
  instructions: null,
  createdAt: "2026-12-18T09:00:00.000Z",
  updatedAt: "2026-12-18T09:00:00.000Z",
  lastEventAt: "2026-12-18T09:15:00.000Z",
  lastError: null,
  consecutiveFailures: 0,
};

const eventsSnapshot = (
  overrides: Partial<ConnectorEventsSnapshot> = {},
): ConnectorEventsSnapshot => ({
  configured: true,
  eventsOrigin: "https://events.example.test",
  allowLoopback: false,
  catalogs: [],
  subscriptions: [baseSubscription],
  ...overrides,
});

test("PluginServerEventBadges renders event capabilities and server-specific refresh control", () => {
  const html = renderToStaticMarkup(
    <PluginServerEventBadges
      serverName="api"
      cachedEventCount={3}
      activeSubscriptionCount={2}
      canRefresh={true}
      anyBusy={false}
      refreshing={false}
      onRefresh={() => {}}
    />,
  );
  expect(html).toContain("3 events");
  expect(html).toContain("2 active subscriptions");
  expect(html).toContain('aria-label="Refresh events for api"');
  expect(html).toContain("Refresh events");

  const singular = renderToStaticMarkup(
    <PluginServerEventBadges
      serverName="api"
      cachedEventCount={1}
      activeSubscriptionCount={1}
      canRefresh={false}
      anyBusy={false}
      refreshing={false}
      onRefresh={() => {}}
    />,
  );
  expect(singular).toContain("1 event");
  expect(singular).toContain("1 active subscription");
  expect(singular).not.toContain("Refresh events");

  const none = renderToStaticMarkup(
    <PluginServerEventBadges
      serverName="api"
      cachedEventCount={0}
      activeSubscriptionCount={0}
      canRefresh={true}
      anyBusy={false}
      refreshing={false}
      onRefresh={() => {}}
    />,
  );
  expect(none).toBe("");
});

test("ConnectorEventsSection shows OVERSEER_EVENTS_ORIGIN callout when unconfigured and origin when configured", () => {
  const unconfigured = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={eventsSnapshot({ configured: false, eventsOrigin: null, subscriptions: [] })}
      canRefresh={true}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
    />,
  );
  expect(unconfigured).toContain("OVERSEER_EVENTS_ORIGIN");
  expect(unconfigured).toContain("Tailscale Serve");
  expect(unconfigured).toContain("Webhook origin not configured");
  expect(unconfigured).toContain("No connector event subscriptions yet.");

  const configured = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={eventsSnapshot({ allowLoopback: true })}
      canRefresh={true}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
    />,
  );
  expect(configured).toContain("Webhook origin ready");
  expect(configured).toContain("https://events.example.test");
  expect(configured).toContain("loopback dev");
  expect(configured).toContain('aria-label="Refresh events"');
});

test("ConnectorEventsSection renders active, paused, and degraded subscriptions with metadata and controls", () => {
  const paused: ConnectorEventSubscriptionSummary = {
    ...baseSubscription,
    id: "sub-paused",
    plugin: "fastmail",
    server: "mail",
    eventName: "email.received",
    arguments: {},
    state: "paused",
    hydrationMode: "pointer_only",
    deliveryAction: "nudge",
    lastEventAt: null,
    refreshBeforeMs: null,
  };
  const degraded: ConnectorEventSubscriptionSummary = {
    ...baseSubscription,
    id: "sub-degraded",
    plugin: "calendar",
    server: "cal",
    eventName: "event.created",
    state: "degraded",
    deliveryAction: "badge",
    lastError: "Upstream connector unavailable",
    consecutiveFailures: 3,
  };
  const html = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={eventsSnapshot({ subscriptions: [baseSubscription, paused, degraded] })}
      canRefresh={true}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
      onUpdateSubscription={() => {}}
      onUnsubscribe={() => {}}
    />,
  );

  expect(html).toContain("linear / api");
  expect(html).toContain("issue.updated");
  expect(html).toContain("team: &quot;ENG&quot;, status: &quot;open&quot;");
  expect(html).toContain("read_only_summary");
  expect(html).toContain("auto");
  expect(html).toContain("Last event:");
  expect(html).toContain("Next renewal:");
  expect(html).toContain('aria-label="Pause issue.updated"');

  expect(html).toContain("fastmail / mail");
  expect(html).toContain("email.received");
  expect(html).toContain("Paused");
  expect(html).toContain("pointer_only");
  expect(html).toContain("nudge");
  expect(html).toContain("Last event: None yet");
  expect(html).toContain("Next renewal: Not scheduled");
  expect(html).toContain('aria-label="Resume email.received"');

  expect(html).toContain("calendar / cal");
  expect(html).toContain("event.created");
  expect(html).toContain("Degraded");
  expect(html).toContain("badge");
  expect(html).toContain("Upstream connector unavailable");
  expect(html).toContain("3 consecutive failures");
  expect(html).toContain('aria-label="Pause event.created"');
  expect(html).toContain('aria-label="Revoke event.created"');
  expect(formatConnectorEventArguments({ status: "open", count: 2 })).toBe(
    'status: "open", count: 2',
  );
});

test("event subscription actions invoke API with expected arguments and refresh state", async () => {
  const calls: unknown[] = [];
  let refreshes = 0;
  const api: PluginsPanelApi = {
    ...noopApi,
    listEvents: async () => eventsSnapshot(),
    refreshEvents: async (request) => {
      calls.push(["refreshEvents", request]);
      return eventsSnapshot();
    },
    updateEventSubscription: async (id, request) => {
      calls.push(["updateEventSubscription", id, request]);
      return { ...baseSubscription, id, state: request.action === "pause" ? "paused" : "active" };
    },
    unsubscribeEvent: async (id) => {
      calls.push(["unsubscribeEvent", id]);
      return { removed: true };
    },
  };
  const refresh = async () => {
    refreshes += 1;
  };

  await performConnectorEventMutation({
    action: () => refreshConnectorEvents(api),
    refresh,
  });
  await performConnectorEventMutation({
    action: () => refreshConnectorEvents(api, { plugin: "linear", server: "api" }),
    refresh,
  });
  await performConnectorEventMutation({
    action: () => updateConnectorEventSubscription(api, "sub-active", { action: "pause" }),
    refresh,
  });
  await performConnectorEventMutation({
    action: () => updateConnectorEventSubscription(api, "sub-paused", { action: "resume" }),
    refresh,
  });
  await performConnectorEventMutation({
    action: () => revokeConnectorEventSubscription(api, "sub-active"),
    refresh,
  });

  expect(calls).toEqual([
    ["refreshEvents", undefined],
    ["refreshEvents", { plugin: "linear", server: "api" }],
    ["updateEventSubscription", "sub-active", { action: "pause" }],
    ["updateEventSubscription", "sub-paused", { action: "resume" }],
    ["unsubscribeEvent", "sub-active"],
  ]);
  expect(refreshes).toBe(5);
});

test("ConnectorEventsSection handles pending/revoking states, empty lastError, loading/error states, and invalid unsubscribe responses", async () => {
  const pendingHtml = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={eventsSnapshot({
        subscriptions: [
          {
            ...baseSubscription,
            id: "sub-pending",
            eventName: "whatsapp.chat_activity",
            state: "pending",
            lastError: "",
          },
          {
            ...baseSubscription,
            id: "sub-revoking",
            eventName: "whatsapp.send_failed",
            state: "revoking",
            lastError: null,
          },
        ],
      })}
      canRefresh={true}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
      onUpdateSubscription={() => {}}
      onUnsubscribe={() => {}}
    />,
  );
  expect(pendingHtml).toContain("Pending");
  expect(pendingHtml).toContain("Revoking");
  expect(pendingHtml).not.toContain('aria-label="Pause whatsapp.chat_activity"');
  expect(pendingHtml).not.toContain('aria-label="Resume whatsapp.chat_activity"');
  expect(pendingHtml).not.toContain('role="alert"');

  const loadingHtml = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={undefined}
      canRefresh={false}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
    />,
  );
  expect(loadingHtml).toContain("Loading connector event subscriptions");

  const errorHtml = renderToStaticMarkup(
    <ConnectorEventsSection
      snapshot={undefined}
      error="Connector events endpoint unreachable"
      canRefresh={false}
      anyBusy={false}
      isBusy={() => false}
      onRefresh={() => {}}
    />,
  );
  expect(errorHtml).toContain("Connector events endpoint unreachable");
  expect(errorHtml).toContain('role="alert"');

  const badApi: PluginsPanelApi = {
    ...noopApi,
    unsubscribeEvent: async () => ({ removed: "nope" }) as unknown as { removed: boolean },
  };
  await expect(revokeConnectorEventSubscription(badApi, "sub-active")).rejects.toThrow();
});

test("PluginServerSecretReferences renders desktop Allow/Revoke buttons and mobile read-only approval badges", () => {
  const desktopHtml = renderToStaticMarkup(
    <PluginServerSecretReferences
      pluginName="fastmail"
      serverName="api"
      secretReferences={["op://Agents/Fastmail/allowed", "op://Agents/Fastmail/pending"]}
      allowedSecretReferences={["op://Agents/Fastmail/allowed"]}
      canManage={true}
      anyBusy={false}
      isBusy={noopIsBusy}
      onToggle={noopToggleSecret}
    />,
  );
  expect(desktopHtml).toContain("op://Agents/Fastmail/allowed");
  expect(desktopHtml).toContain("Allowed");
  expect(desktopHtml).toContain("Revoke");
  expect(desktopHtml).toContain("op://Agents/Fastmail/pending");
  expect(desktopHtml).toContain("Needs approval");
  expect(desktopHtml).toContain("Allow");

  const mobileHtml = renderToStaticMarkup(
    <PluginServerSecretReferences
      pluginName="fastmail"
      serverName="api"
      secretReferences={["op://Agents/Fastmail/pending"]}
      allowedSecretReferences={[]}
      canManage={false}
      anyBusy={false}
      isBusy={noopIsBusy}
      onToggle={noopToggleSecret}
    />,
  );
  expect(mobileHtml).toContain("Approve on desktop");
  expect(mobileHtml).not.toContain("<button");
});

test("shows what updated, what waits and why", () => {
  const at = "2026-12-23T18:00:00.000Z";
  const plugin: InstalledPluginSummary = {
    name: "mail",
    displayName: "Mail",
    description: "",
    version: "1.1.0",
    enabled: true,
    permissionTier: "ask",
    skills: [],
    mcpServers: [],
    managed: true,
    lastAutoUpdate: { fromVersion: "1.0.0", version: "1.1.0", at },
  };
  const render = (pendingUpdate?: InstalledPluginSummary["pendingUpdate"]) =>
    renderToStaticMarkup(<PluginUpdateStatus plugin={{ ...plugin, pendingUpdate }} />);

  expect(render()).toContain("Updated automatically from v1.0.0 to v1.1.0");

  const waiting = render({ version: "1.2.0", state: "waiting", reason: "In a call.", at });
  expect(waiting).toContain("v1.2.0 will install soon");
  expect(waiting).toContain("In a call.");
  // A pending version does not hide the last one that installed.
  expect(waiting).toContain("Updated automatically from v1.0.0 to v1.1.0");

  const failed = render({ version: "1.2.0", state: "failed", reason: "HTTP 503.", at });
  expect(failed).toContain("Could not update to v1.2.0");
  expect(failed).toContain("v1.1.0 is still installed");

  const marketplace = {
    id: "mp",
    name: "MP",
    url: "https://github.com/a/b",
    builtin: false,
    refreshedAt: at,
    checkedAt: at,
    plugins: [],
  };
  expect(renderToStaticMarkup(<MarketplaceCheckStatus marketplace={marketplace} />)).toContain(
    "Last checked",
  );
  const offline = renderToStaticMarkup(
    <MarketplaceCheckStatus marketplace={{ ...marketplace, checkError: "HTTP 503." }} />,
  );
  expect(offline).toContain("The last check failed: HTTP 503.");
  expect(offline).toContain("Showing the list from");
});

test("the permission review shows plain text and offers sign-in with or without the added permissions", () => {
  const review = {
    additional: ["<script>write</script>", "files:share"],
    readOnly: true,
    approval: "private",
  };
  const html = renderToStaticMarkup(
    <AlertDialog open>
      <DialogContent forceMount>
        <PluginScopeReview review={review} />
        <PluginScopeActions disabled={false} onChoice={() => {}} />
      </DialogContent>
    </AlertDialog>,
  );
  expect(html).toContain("read-only");
  expect(html).toContain("&lt;script&gt;write&lt;/script&gt;");
  expect(html).toContain("files:share");
  expect(html).not.toContain("private");
  expect(html).toContain("Sign in without them");
  expect(html).toContain("Request these permissions");
  expect(html).toContain("Cancel");
});
