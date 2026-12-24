import { registerPlugin } from "@capacitor/core";
import {
  connectorEventSubscriptionSummarySchema,
  connectorEventsSnapshotSchema,
  callUsageRollupSchema,
  monthlyUsageRollupSchema,
  pluginOAuthStartResponseSchema,
  pluginsSnapshotSchema,
  type ConnectorEventSubscriptionUpdateRequest,
  type ConnectorEventsRefreshRequest,
  type PluginEnableRequest,
  type PluginInstallRequest,
  type PluginMarketplaceUpsertRequest,
  type PluginOAuthDisconnectRequest,
  type PluginOAuthStartRequest,
  type PluginPermissionRequest,
  type PluginUninstallRequest,
} from "@overseer/protocol";
import "@overseer/ui/styles.css";
import {
  HaloNavigation,
  onAppearanceChoice,
  PluginsPanel,
  StandingInstructionsPanel,
  type StandingInstructionsApi,
  WorkerProfilesPanel,
  type WorkerProfilesApi,
  UsagePanel,
  useUsageCall,
  type PluginsPanelApi,
  type UsagePanelApi,
} from "@overseer/ui";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { chooseAppearance, initialAppearance } from "./appearance.ts";
import { keepFocusedFieldVisible } from "./focused-field.ts";

type Panel = "sessions" | "settings" | "plugins" | "standing" | "workers" | "usage";

type PluginsNativeBridge = {
  listPlugins(): Promise<unknown>;
  installPlugin(options: PluginInstallRequest): Promise<unknown>;
  uninstallPlugin(options: PluginUninstallRequest): Promise<unknown>;
  setPluginEnabled(options: PluginEnableRequest): Promise<unknown>;
  setPluginPermission(options: PluginPermissionRequest): Promise<unknown>;
  startPluginOAuth(options: PluginOAuthStartRequest): Promise<unknown>;
  disconnectPluginOAuth(options: PluginOAuthDisconnectRequest): Promise<unknown>;
  upsertPluginMarketplace(options: PluginMarketplaceUpsertRequest): Promise<unknown>;
  removePluginMarketplace(options: { id: string }): Promise<unknown>;
  refreshPluginMarketplace(options: { id: string }): Promise<unknown>;
  openExternalUrl(options: { url: string }): Promise<void>;
  listPluginEvents(): Promise<unknown>;
  refreshPluginEvents(options?: ConnectorEventsRefreshRequest): Promise<unknown>;
  updatePluginEventSubscription(
    options: { id: string } & ConnectorEventSubscriptionUpdateRequest,
  ): Promise<unknown>;
  unsubscribePluginEvent(options: { id: string }): Promise<unknown>;
  getStandingInstructions(): Promise<unknown>;
  changeStandingInstruction(
    options: import("@overseer/protocol").StandingInstructionChange,
  ): Promise<unknown>;
  getWorkerProfiles(): Promise<unknown>;
  putWorkerProfiles(options: import("@overseer/protocol").WorkerProfileSettings): Promise<unknown>;
  getUsage(options?: { month?: string } | { sessionId: string; callId: string }): Promise<unknown>;
};

const NativePlugins = registerPlugin<PluginsNativeBridge>("SecureCredential");
document.documentElement.dataset.appearance = initialAppearance();
onAppearanceChoice(chooseAppearance);

keepFocusedFieldVisible();

function setPanel(panel?: Panel) {
  if (panel) document.documentElement.dataset.panel = panel;
  else delete document.documentElement.dataset.panel;
  document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: panel }));
}

function readActivePanel(): Panel | undefined {
  const value = document.documentElement.dataset.panel;
  return value === "sessions" ||
    value === "settings" ||
    value === "plugins" ||
    value === "standing" ||
    value === "workers" ||
    value === "usage"
    ? value
    : undefined;
}

function useCurrentPanel(): Panel | undefined {
  const [current, setCurrent] = useState<Panel | undefined>(readActivePanel);
  useEffect(() => {
    const sync = () => setCurrent(readActivePanel());
    sync();
    document.addEventListener("overseer-panel-change", sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-panel"],
    });
    return () => {
      document.removeEventListener("overseer-panel-change", sync);
      observer.disconnect();
    };
  }, []);
  return current;
}

function usePanelActive(panel: Panel) {
  return useCurrentPanel() === panel;
}

function PanelBackdrop() {
  const active = useCurrentPanel() !== undefined;
  useEffect(() => {
    if (!active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector(
          'dialog[open], :popover-open, [role="listbox"], [role="menu"], [role="alertdialog"]',
        )
      ) {
        return;
      }
      event.preventDefault();
      setPanel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active]);
  if (!active) return null;
  const host = document.querySelector("#app") ?? document.body;
  return createPortal(
    <div className="panel-backdrop" aria-hidden="true" onClick={() => setPanel()} />,
    host,
  );
}

const androidPluginsApi: PluginsPanelApi = {
  list: async () => pluginsSnapshotSchema.parse(await NativePlugins.listPlugins()),
  install: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.installPlugin(request)),
  uninstall: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.uninstallPlugin(request)),
  setEnabled: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.setPluginEnabled(request)),
  setPermission: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.setPluginPermission(request)),
  startOAuth: async (request) =>
    pluginOAuthStartResponseSchema.parse(await NativePlugins.startPluginOAuth(request)),
  disconnectOAuth: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.disconnectPluginOAuth(request)),
  upsertMarketplace: async (request) =>
    pluginsSnapshotSchema.parse(await NativePlugins.upsertPluginMarketplace(request)),
  removeMarketplace: async (id) =>
    pluginsSnapshotSchema.parse(await NativePlugins.removePluginMarketplace({ id })),
  refreshMarketplace: async (id) =>
    pluginsSnapshotSchema.parse(await NativePlugins.refreshPluginMarketplace({ id })),
  openAuthorizationUrl: async (url) => {
    await NativePlugins.openExternalUrl({ url });
  },
  listEvents: async () =>
    connectorEventsSnapshotSchema.parse(await NativePlugins.listPluginEvents()),
  refreshEvents: async (request) =>
    connectorEventsSnapshotSchema.parse(await NativePlugins.refreshPluginEvents(request ?? {})),
  updateEventSubscription: async (id, request) =>
    connectorEventSubscriptionSummarySchema.parse(
      await NativePlugins.updatePluginEventSubscription({ id, ...request }),
    ),
  unsubscribeEvent: async (id) => {
    const result = await NativePlugins.unsubscribePluginEvent({ id });
    if (
      typeof result !== "object" ||
      result === null ||
      typeof (result as { removed?: unknown }).removed !== "boolean"
    ) {
      throw new Error("Invalid connector event unsubscribe response.");
    }
    return { removed: (result as { removed: boolean }).removed };
  },
  allowLocalPaths: false,
  isRemoteHost: true,
  subscribeChanged: (listener) => {
    const handler = () => listener();
    document.addEventListener("overseer-plugins-changed", handler);
    return () => document.removeEventListener("overseer-plugins-changed", handler);
  },
};

function AndroidPluginsPanel() {
  const active = usePanelActive("plugins");
  const host = document.querySelector("#app") ?? document.body;
  return createPortal(
    <PluginsPanel
      active={active}
      onBack={() => setPanel("settings")}
      api={androidPluginsApi}
      className="panel"
    />,
    host,
  );
}

const androidUsageApi: UsagePanelApi = {
  getCall: async (sessionId, callId) =>
    callUsageRollupSchema.parse(await NativePlugins.getUsage({ sessionId, callId })),
  getMonthly: async (month) =>
    monthlyUsageRollupSchema.parse(await NativePlugins.getUsage(month ? { month } : {})),
  subscribeUpdated: (listener) => {
    const handler = () => listener();
    document.addEventListener("overseer-usage-updated", handler);
    return () => document.removeEventListener("overseer-usage-updated", handler);
  },
};

function AndroidUsagePanel() {
  const active = usePanelActive("usage");
  const usage = useUsageCall();
  const host = document.querySelector("#app") ?? document.body;
  return createPortal(
    <UsagePanel
      {...usage}
      active={active}
      onBack={() => setPanel("settings")}
      api={androidUsageApi}
      className="panel"
    />,
    host,
  );
}

const standingApi: StandingInstructionsApi = {
  list: () => NativePlugins.getStandingInstructions(),
  change: (request) => NativePlugins.changeStandingInstruction(request),
};

const workersApi: WorkerProfilesApi = {
  read: () => NativePlugins.getWorkerProfiles(),
  save: (settings) => NativePlugins.putWorkerProfiles(settings),
};

function AndroidShell() {
  const current = useCurrentPanel();
  return (
    <>
      <HaloNavigation panel={current} onPanel={setPanel} />
      <PanelBackdrop />
      <AndroidPluginsPanel />
      <AndroidUsagePanel />
      {current === "standing" &&
        createPortal(
          <StandingInstructionsPanel
            api={standingApi}
            className="panel"
            onBack={() => setPanel("settings")}
          />,
          document.querySelector("#app") ?? document.body,
        )}
      {current === "workers" &&
        createPortal(
          <WorkerProfilesPanel
            api={workersApi}
            className="panel"
            onBack={() => setPanel("settings")}
          />,
          document.querySelector("#app") ?? document.body,
        )}
    </>
  );
}

const root = document.querySelector("#app-chrome-root");
if (!root) throw new Error("Android app chrome root is missing");
createRoot(root).render(<AndroidShell />);

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-close-panel]")) setPanel();
  else if (target.closest("[data-open-plugins]")) setPanel("plugins");
  else if (target.closest("[data-open-standing]")) setPanel("standing");
  else if (target.closest("[data-open-workers]")) setPanel("workers");
  else if (target.closest("[data-open-usage]")) setPanel("usage");
});
