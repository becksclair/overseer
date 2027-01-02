import "@fontsource-variable/inter";
import "@overseer/ui/styles.css";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  ChevronLeft,
  HaloNavigation,
  onAppearanceChoice,
  OnePasswordPanel,
  PluginsPanel,
  RefreshCw,
  Smartphone,
  Trash2,
  StandingInstructionsPanel,
  type StandingInstructionsApi,
  PicturesPanel,
  type PicturesApi,
  WorkerProfilesPanel,
  type WorkerProfilesApi,
  UsagePanel,
  useUsageCall,
  type OnePasswordPanelApi,
  type PluginsPanelApi,
  type UsagePanelApi,
} from "@overseer/ui";
import {
  androidEnrollmentQrResponseSchema,
  connectorEventSubscriptionSummarySchema,
  connectorEventsSnapshotSchema,
  callUsageRollupSchema,
  monthlyUsageRollupSchema,
  onePasswordSettingsSnapshotSchema,
  onePasswordTestResponseSchema,
  pluginOAuthStartResponseSchema,
  pluginsSnapshotSchema,
  type AndroidEnrollmentQr,
  type EnrolledAndroidDevice,
  type PhonePhotosAccess,
} from "@overseer/protocol";
import QRCode from "qrcode";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import {
  activeDevices,
  newlyEnrolledDevice,
  secondsUntilExpiration,
  shouldApplyDeviceListResponse,
} from "./device-management.ts";

type Panel =
  | "settings"
  | "phone-line"
  | "devices"
  | "connection"
  | "plugins"
  | "onepassword"
  | "standing"
  | "history"
  | "pictures"
  | "workers"
  | "usage";

function setPanel(panel?: Panel) {
  if (panel) document.documentElement.dataset.panel = panel;
  else delete document.documentElement.dataset.panel;
  document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: panel }));
}

const currentPanel = () => document.documentElement.dataset.panel as Panel | undefined;

function usePanel() {
  const [panel, setCurrent] = useState(currentPanel);
  useEffect(() => {
    const sync = () => setCurrent(currentPanel());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-panel"],
    });
    return () => observer.disconnect();
  }, []);
  return panel;
}

const usePanelActive = (panel: Panel) => usePanel() === panel;

function enrollmentDate(value: string) {
  return new Intl.DateTimeFormat([], { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );
}

const ACCESS: Record<PhonePhotosAccess, string> = {
  on: "on",
  off: "off in the app’s settings",
  notAllowed: "not allowed by Android yet",
  selected: "only those picked in Android’s settings",
};

type PairingCode = Pick<AndroidEnrollmentQr, "displayName" | "expiresAt"> & {
  text: string;
  dataUrl: string;
};

function CopyPairingCode({ qr }: { qr: PairingCode }) {
  const [label, setLabel] = useState("Copy pairing code");
  return (
    <Button
      onClick={async () => {
        if (secondsUntilExpiration(qr.expiresAt) <= 0) return;
        try {
          await navigator.clipboard.writeText(qr.text);
          setLabel("Copied");
        } catch {
          setLabel("Copy failed. Try again");
        }
      }}
    >
      <span aria-live="polite">{label}</span>
    </Button>
  );
}

function DeviceManagementPanel() {
  const active = usePanelActive("devices");
  const [devices, setDevices] = useState<EnrolledAndroidDevice[]>([]);
  const [qr, setQr] = useState<PairingCode>();
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [loadingQr, setLoadingQr] = useState(false);
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [error, setError] = useState<string>();
  const [enrolledLabel, setEnrolledLabel] = useState<string>();
  const [selectedDevice, setSelectedDevice] = useState<EnrolledAndroidDevice>();
  const [revokeError, setRevokeError] = useState<string>();
  const [revoking, setRevoking] = useState(false);
  const baselineIds = useRef(new Set<string>());
  const requestGeneration = useRef(0);
  const panelGeneration = useRef(0);
  const listRequestSequence = useRef(0);
  const appliedListSequence = useRef(0);

  const loadDevices = useCallback(async (trackEnrollment = false) => {
    const activationGeneration = panelGeneration.current;
    const requestSequence = ++listRequestSequence.current;
    setLoadingDevices(true);
    try {
      const result = await window.overseer.devices.list();
      if (!result.available) throw new Error(result.reason);
      const currentDevices = activeDevices(result.body);
      if (
        !shouldApplyDeviceListResponse(
          requestSequence,
          appliedListSequence.current,
          activationGeneration,
          panelGeneration.current,
        )
      )
        return;
      appliedListSequence.current = requestSequence;
      setDevices(currentDevices);
      if (trackEnrollment) {
        const enrolled = newlyEnrolledDevice(currentDevices, baselineIds.current);
        if (enrolled) {
          setEnrolledLabel(enrolled.displayName);
          setQr(undefined);
          baselineIds.current = new Set(currentDevices.map(({ deviceId }) => deviceId));
        }
      } else {
        baselineIds.current = new Set(currentDevices.map(({ deviceId }) => deviceId));
      }
    } catch (cause) {
      if (activationGeneration !== panelGeneration.current) return;
      throw cause;
    } finally {
      if (
        activationGeneration === panelGeneration.current &&
        requestSequence === listRequestSequence.current
      )
        setLoadingDevices(false);
    }
  }, []);

  const issueQr = useCallback(async () => {
    const generation = ++requestGeneration.current;
    setLoadingQr(true);
    setError(undefined);
    setEnrolledLabel(undefined);
    setQr(undefined);
    try {
      const result = await window.overseer.devices.issueEnrollment();
      if (!result.available) throw new Error(result.reason);
      const code = androidEnrollmentQrResponseSchema.safeParse(result.body);
      if (!code.success) throw new Error("The enrollment code was invalid. Generate a new code.");
      const issued = code.data.qr;
      const text = JSON.stringify(issued);
      const dataUrl = await QRCode.toDataURL(text, {
        errorCorrectionLevel: "M",
        width: 320,
        margin: 4,
        color: { dark: "#000000", light: "#ffffff" },
      });
      if (generation !== requestGeneration.current) return;
      setQr({ displayName: issued.displayName, expiresAt: issued.expiresAt, text, dataUrl });
      setSecondsLeft(secondsUntilExpiration(issued.expiresAt));
    } catch (cause) {
      if (generation === requestGeneration.current)
        setError(cause instanceof Error ? cause.message : "Unable to generate enrollment QR");
    } finally {
      if (generation === requestGeneration.current) setLoadingQr(false);
    }
  }, []);

  useEffect(() => {
    if (!active) {
      requestGeneration.current += 1;
      panelGeneration.current += 1;
      setQr(undefined);
      setSecondsLeft(0);
      setEnrolledLabel(undefined);
      setError(undefined);
      setLoadingDevices(false);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        await loadDevices();
        if (!cancelled) await issueQr();
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "Unable to load devices");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, issueQr, loadDevices]);

  useEffect(() => {
    if (!active || !qr) return;
    const update = () => setSecondsLeft(secondsUntilExpiration(qr.expiresAt));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [active, qr]);

  useEffect(() => {
    if (!active || !qr) return;
    const poll = window.setInterval(() => {
      if (secondsUntilExpiration(qr.expiresAt) <= 0) {
        window.clearInterval(poll);
        return;
      }
      void loadDevices(true).catch((cause) =>
        setError(cause instanceof Error ? cause.message : "Unable to refresh devices"),
      );
    }, 2_000);
    return () => window.clearInterval(poll);
  }, [active, loadDevices, qr]);

  const revokeDevice = async (event: React.MouseEvent) => {
    event.preventDefault();
    if (!selectedDevice || revoking) return;
    setRevoking(true);
    setRevokeError(undefined);
    try {
      const result = await window.overseer.devices.revoke(selectedDevice.deviceId);
      if (!result.available) throw new Error(result.reason);
      setDevices((current) =>
        current.filter(({ deviceId }) => deviceId !== selectedDevice.deviceId),
      );
      baselineIds.current.delete(selectedDevice.deviceId);
      setSelectedDevice(undefined);
    } catch (cause) {
      setRevokeError(cause instanceof Error ? cause.message : "Unable to remove device");
    } finally {
      setRevoking(false);
    }
  };

  const expired = !!qr && secondsLeft <= 0;
  return (
    <aside className="devices-panel devices-panel--main" aria-labelledby="devices-panel-title">
      <div className="devices-panel__heading">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Back to voice settings"
          onClick={() => setPanel("settings")}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div>
          <span className="eyebrow">App settings</span>
          <h2 id="devices-panel-title">Devices</h2>
        </div>
        <button className="panel-close" data-close-panel type="button" aria-label="Close">
          ×
        </button>
      </div>

      <section className="enrollment-card">
        <div className="enrollment-card__copy">
          <h3>Connect an Android device</h3>
          <p>Scan or paste this code in Overseer. It works once and expires in five minutes.</p>
        </div>
        {loadingQr ? (
          <div className="qr-placeholder" role="status">
            Generating code…
          </div>
        ) : null}
        {qr ? (
          <>
            <div className="qr-frame" data-expired={expired}>
              <img src={qr.dataUrl} alt={`Pairing QR for ${qr.displayName}`} />
              {expired ? <span aria-hidden="true">Expired</span> : null}
            </div>
            <div className="qr-meta">
              <strong>{qr.displayName}</strong>
              <span role={expired ? "status" : "timer"}>
                {expired
                  ? "Code expired"
                  : `Expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`}
              </span>
            </div>
            {!expired ? <CopyPairingCode qr={qr} /> : null}
          </>
        ) : null}
        {enrolledLabel ? (
          <p className="device-success" role="status">
            {enrolledLabel} enrolled successfully.
          </p>
        ) : null}
        {error ? (
          <p className="devices-error" role="alert">
            {error}
          </p>
        ) : null}
        {(!qr || expired) && !loadingQr ? (
          <Button onClick={() => void issueQr()}>Generate new code</Button>
        ) : null}
      </section>

      <section className="device-list-section">
        <div className="device-list-heading">
          <div>
            <h3>Enrolled devices</h3>
            <p>{devices.length === 1 ? "1 active device" : `${devices.length} active devices`}</p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Refresh devices"
            disabled={loadingDevices}
            onClick={() =>
              void loadDevices(!!qr).catch((cause) =>
                setError(cause instanceof Error ? cause.message : "Unable to refresh devices"),
              )
            }
          >
            <RefreshCw aria-hidden="true" />
          </Button>
        </div>
        <div className="device-list">
          {devices.length === 0 && !loadingDevices ? (
            <p className="devices-empty">No devices enrolled yet.</p>
          ) : null}
          {devices.map((device) => (
            <article className="device-row" key={device.deviceId}>
              <span className="device-row__icon">
                <Smartphone aria-hidden="true" />
              </span>
              <div className="device-row__copy">
                <strong>{device.displayName}</strong>
                <span>Enrolled {enrollmentDate(device.createdAt)}</span>
                {device.texts && <span>Text messages: {ACCESS[device.texts]}</span>}
                {device.contacts && <span>Contacts: {ACCESS[device.contacts]}</span>}
                {device.photos && <span>Photos and videos: {ACCESS[device.photos]}</span>}
                {device.files && <span>Downloads and files: {ACCESS[device.files]}</span>}
              </div>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`Remove ${device.displayName}`}
                onClick={() => {
                  setRevokeError(undefined);
                  setSelectedDevice(device);
                }}
              >
                <Trash2 aria-hidden="true" />
              </Button>
            </article>
          ))}
        </div>
      </section>

      <AlertDialog
        open={!!selectedDevice}
        onOpenChange={(open) => {
          if (!open && !revoking) setSelectedDevice(undefined);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {selectedDevice?.displayName}?</AlertDialogTitle>
            <AlertDialogDescription>
              This device will be disconnected immediately and must scan a new enrollment QR to
              reconnect.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {revokeError ? (
            <p className="devices-error" role="alert">
              {revokeError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="outline" disabled={revoking}>
                Cancel
              </Button>
            </AlertDialogCancel>
            <AlertDialogAction asChild>
              <Button
                variant="destructive"
                disabled={revoking}
                onClick={(event) => void revokeDevice(event)}
              >
                {revoking ? "Removing…" : "Remove device"}
              </Button>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </aside>
  );
}

function ConnectionPanel() {
  const active = usePanelActive("connection");
  const [mode, setMode] = useState<"local" | "remote">("local");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const [savedUrl, setSavedUrl] = useState<string>();
  const [current, setCurrent] = useState<string>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!active) return;
    setError(undefined);
    setToken("");
    void window.overseer.connection.get().then(({ saved, active: route }) => {
      setMode(saved.mode === "local" ? "local" : "remote");
      setUrl(saved.mode === "remote" ? saved.url : "");
      setSavedUrl(saved.mode === "remote" ? saved.url : undefined);
      setCurrent(
        route.mode === "remote"
          ? `overseerd at ${route.url}`
          : route.mode === "unusable"
            ? "none. The saved connection can't be used; choose one below."
            : "Bundled service on this Mac",
      );
    });
  }, [active]);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      const result = await window.overseer.connection.set(
        mode === "remote" ? { mode, url, token } : { mode },
      );
      // On success the app relaunches; only failures come back here.
      if (!result.available) setError(result.reason);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't save the connection.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <aside className="devices-panel connection-panel" aria-labelledby="connection-panel-title">
      <div className="devices-panel__heading">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Back to voice settings"
          onClick={() => setPanel("settings")}
        >
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div>
          <span className="eyebrow">App settings</span>
          <h2 id="connection-panel-title">Service connection</h2>
        </div>
        <button className="panel-close" data-close-panel type="button" aria-label="Close">
          ×
        </button>
      </div>

      {current ? <p className="settings-note">Current service: {current}</p> : null}

      <form className="settings-form connection-form" onSubmit={save}>
        <fieldset>
          <legend>Overseer service</legend>
          <label className="connection-choice">
            <input
              type="radio"
              name="connection-mode"
              checked={mode === "local"}
              onChange={() => setMode("local")}
            />
            <span>
              <strong>Bundled on this Mac</strong>
              <small>Overseer starts and stops its own service.</small>
            </span>
          </label>
          <label className="connection-choice">
            <input
              type="radio"
              name="connection-mode"
              checked={mode === "remote"}
              onChange={() => setMode("remote")}
            />
            <span>
              <strong>Remote overseerd</strong>
              <small>Connect to a service that runs on its own. Quitting leaves it running.</small>
            </span>
          </label>
        </fieldset>
        {mode === "remote" ? (
          <>
            <label>
              Server address
              <input
                type="url"
                required
                placeholder="https://overseer.example.com"
                value={url}
                onChange={(event) => {
                  setUrl(event.target.value);
                  // A token typed for one address must not follow the user to another.
                  setToken("");
                }}
              />
            </label>
            <label>
              Control token
              <input
                type="password"
                autoComplete="off"
                placeholder={savedUrl && savedUrl === url ? "Saved for this server" : ""}
                value={token}
                onChange={(event) => setToken(event.target.value)}
              />
            </label>
          </>
        ) : null}
        <div className="settings-note">Overseer restarts to apply the change.</div>
        {error ? (
          <p className="devices-error" role="alert">
            {error}
          </p>
        ) : null}
        <Button type="submit" disabled={saving}>
          {saving ? "Checking…" : "Save and restart"}
        </Button>
      </form>
    </aside>
  );
}

async function unwrapPluginResult<T>(
  pending: Promise<{ available: boolean; reason?: string; body?: unknown }>,
  parse: (value: unknown) => T,
): Promise<T> {
  const result = await pending;
  if (!result.available) throw new Error(result.reason ?? "Plugins request failed.");
  return parse(result.body);
}

const desktopPluginsApi: PluginsPanelApi = {
  list: () =>
    unwrapPluginResult(window.overseer.plugins.list(), (b) => pluginsSnapshotSchema.parse(b)),
  install: (request) =>
    unwrapPluginResult(window.overseer.plugins.install(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  uninstall: (request) =>
    unwrapPluginResult(window.overseer.plugins.uninstall(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  setEnabled: (request) =>
    unwrapPluginResult(window.overseer.plugins.setEnabled(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  setPermission: (request) =>
    unwrapPluginResult(window.overseer.plugins.setPermission(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  setSecretAccess: (request) =>
    unwrapPluginResult(window.overseer.plugins.setSecretAccess(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  startOAuth: (request) =>
    unwrapPluginResult(window.overseer.plugins.startOAuth(request), (b) =>
      pluginOAuthStartResponseSchema.parse(b),
    ),
  disconnectOAuth: (request) =>
    unwrapPluginResult(window.overseer.plugins.disconnectOAuth(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  upsertMarketplace: (request) =>
    unwrapPluginResult(window.overseer.plugins.upsertMarketplace(request), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  removeMarketplace: (id) =>
    unwrapPluginResult(window.overseer.plugins.removeMarketplace(id), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  refreshMarketplace: (id) =>
    unwrapPluginResult(window.overseer.plugins.refreshMarketplace(id), (b) =>
      pluginsSnapshotSchema.parse(b),
    ),
  openAuthorizationUrl: (url) => window.overseer.plugins.openAuthorizationUrl(url),
  listEvents: () =>
    unwrapPluginResult(window.overseer.plugins.listEvents(), (b) =>
      connectorEventsSnapshotSchema.parse(b),
    ),
  refreshEvents: (request) =>
    unwrapPluginResult(window.overseer.plugins.refreshEvents(request), (b) =>
      connectorEventsSnapshotSchema.parse(b),
    ),
  updateEventSubscription: (id, request) =>
    unwrapPluginResult(window.overseer.plugins.updateEventSubscription(id, request), (b) =>
      connectorEventSubscriptionSummarySchema.parse(b),
    ),
  unsubscribeEvent: (id) =>
    unwrapPluginResult(window.overseer.plugins.unsubscribeEvent(id), (b) => {
      if (
        typeof b !== "object" ||
        b === null ||
        typeof (b as { removed?: unknown }).removed !== "boolean"
      ) {
        throw new Error("Invalid connector event unsubscribe response.");
      }
      return { removed: (b as { removed: boolean }).removed };
    }),
  allowLocalPaths: true,
  subscribeChanged: (listener) => {
    const handler = () => listener();
    document.addEventListener("overseer-plugins-changed", handler);
    return () => document.removeEventListener("overseer-plugins-changed", handler);
  },
};

function isRemoteControlUrl(url: string): boolean {
  const host = URL.parse(url)?.hostname;
  return Boolean(host && host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]");
}

function DesktopPluginsPanel() {
  const active = usePanelActive("plugins");
  const [isRemoteHost, setIsRemoteHost] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void window.overseer.connection
      .get()
      .then(({ active: route }) => {
        if (!cancelled) {
          setIsRemoteHost(route.mode === "remote" && isRemoteControlUrl(route.url));
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const api = useMemo<PluginsPanelApi>(
    () => ({ ...desktopPluginsApi, isRemoteHost }),
    [isRemoteHost],
  );

  return (
    <PluginsPanel
      active={active}
      onBack={() => setPanel("settings")}
      api={api}
      className="devices-panel"
    />
  );
}

const desktopOnePasswordApi: OnePasswordPanelApi = {
  get: () =>
    unwrapPluginResult(window.overseer.onePassword.get(), (b) =>
      onePasswordSettingsSnapshotSchema.parse(b),
    ),
  update: (request) =>
    unwrapPluginResult(window.overseer.onePassword.update(request), (b) =>
      onePasswordSettingsSnapshotSchema.parse(b),
    ),
  testConnection: () =>
    unwrapPluginResult(window.overseer.onePassword.testConnection(), (b) =>
      onePasswordTestResponseSchema.parse(b),
    ),
};

function DesktopOnePasswordPanel() {
  const active = usePanelActive("onepassword");
  return (
    <OnePasswordPanel
      active={active}
      onBack={() => setPanel("settings")}
      api={desktopOnePasswordApi}
      className="devices-panel"
    />
  );
}

const desktopUsageApi: UsagePanelApi = {
  async getCall(sessionId, callId) {
    const result = await window.overseer.usage.call(sessionId, callId);
    if (!result.available) {
      if (result.status === 404) return undefined;
      throw new Error(result.reason);
    }
    return callUsageRollupSchema.parse(result.body);
  },
  getMonthly: (month) =>
    unwrapPluginResult(window.overseer.usage.monthly(month), (body) =>
      monthlyUsageRollupSchema.parse(body),
    ),
  subscribeUpdated: (listener) => {
    const handler = () => listener();
    document.addEventListener("overseer-usage-updated", handler);
    return () => document.removeEventListener("overseer-usage-updated", handler);
  },
};

function DesktopUsagePanel() {
  const active = usePanelActive("usage");
  const usage = useUsageCall();
  return (
    <UsagePanel
      {...usage}
      active={active}
      onBack={() => setPanel("settings")}
      api={desktopUsageApi}
      className="devices-panel"
    />
  );
}

const standingApi: StandingInstructionsApi = {
  list: () => unwrapPluginResult(window.overseer.settings.standingInstructions(), (body) => body),
  change: (request) =>
    unwrapPluginResult(window.overseer.settings.changeStandingInstruction(request), (body) => body),
};

const workersApi: WorkerProfilesApi = {
  read: () => unwrapPluginResult(window.overseer.settings.workerProfiles(), (body) => body),
  save: (settings) =>
    unwrapPluginResult(window.overseer.settings.saveWorkerProfiles(settings), (body) => body),
};

const picturesApi: PicturesApi = {
  read: () => unwrapPluginResult(window.overseer.settings.pictures(), (body) => body),
  save: (settings) =>
    unwrapPluginResult(window.overseer.settings.savePictures(settings), (body) => body),
};

function DesktopShell() {
  const panel = usePanel();
  return (
    <>
      {createPortal(
        <>
          <DeviceManagementPanel />
          <ConnectionPanel />
          <DesktopPluginsPanel />
          <DesktopOnePasswordPanel />
          <DesktopUsagePanel />
          {panel === "standing" && (
            <StandingInstructionsPanel
              api={standingApi}
              className="devices-panel"
              onBack={() => setPanel("settings")}
            />
          )}
          {panel === "workers" && (
            <WorkerProfilesPanel
              api={workersApi}
              className="devices-panel"
              onBack={() => setPanel("settings")}
            />
          )}
          {panel === "pictures" && (
            <PicturesPanel
              api={picturesApi}
              className="devices-panel"
              onBack={() => setPanel("settings")}
            />
          )}
        </>,
        document.body,
      )}
      <HaloNavigation panel={panel} onPanel={setPanel} />
    </>
  );
}

const root = document.querySelector("#app-chrome-root");
if (!root) throw new Error("Desktop app chrome root is missing");
createRoot(root).render(<DesktopShell />);
onAppearanceChoice((next) => window.overseer.appearance.set(next));

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  if (target.closest("[data-close-panel]")) setPanel();
  else if (target.closest("[data-back-to-settings]")) setPanel("settings");
  else if (target.closest("[data-open-phone-line]")) setPanel("phone-line");
  else if (target.closest("[data-open-devices]")) setPanel("devices");
  else if (target.closest("[data-open-connection]")) setPanel("connection");
  else if (target.closest("[data-open-plugins]")) setPanel("plugins");
  else if (target.closest("[data-open-onepassword]")) setPanel("onepassword");
  else if (target.closest("[data-open-standing]")) setPanel("standing");
  else if (target.closest("[data-open-history]")) setPanel("history");
  else if (target.closest("[data-open-pictures]")) setPanel("pictures");
  else if (target.closest("[data-open-workers]")) setPanel("workers");
  else if (target.closest("[data-open-usage]")) setPanel("usage");
});
