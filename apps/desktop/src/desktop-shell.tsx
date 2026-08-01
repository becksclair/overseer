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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  History,
  Menu,
  RefreshCw,
  Settings,
  Smartphone,
  Trash2,
} from "@overseer/ui";
import {
  androidEnrollmentQrResponseSchema,
  type AndroidEnrollmentQr,
  type EnrolledAndroidDevice,
} from "@overseer/protocol";
import QRCode from "qrcode";
import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  activeDevices,
  newlyEnrolledDevice,
  secondsUntilExpiration,
  shouldApplyDeviceListResponse,
} from "./device-management.ts";

type Panel = "sessions" | "settings" | "devices";

function setPanel(panel?: Panel) {
  if (panel) document.documentElement.dataset.panel = panel;
  else delete document.documentElement.dataset.panel;
  document.dispatchEvent(new CustomEvent("overseer-panel-change", { detail: panel }));
}

function usePanelActive(panel: Panel) {
  const [active, setActive] = useState(document.documentElement.dataset.panel === panel);
  useEffect(() => {
    const listener = (event: Event) =>
      setActive((event as CustomEvent<Panel | undefined>).detail === panel);
    document.addEventListener("overseer-panel-change", listener);
    return () => document.removeEventListener("overseer-panel-change", listener);
  }, [panel]);
  return active;
}

function enrollmentDate(value: string) {
  return new Intl.DateTimeFormat([], { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(value),
  );
}

function DeviceManagementPanel() {
  const active = usePanelActive("devices");
  const [devices, setDevices] = useState<EnrolledAndroidDevice[]>([]);
  const [qr, setQr] = useState<AndroidEnrollmentQr>();
  const [qrDataUrl, setQrDataUrl] = useState<string>();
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
          setQrDataUrl(undefined);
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
    setQrDataUrl(undefined);
    try {
      const result = await window.overseer.devices.issueEnrollment();
      if (!result.available) throw new Error(result.reason);
      const issued = androidEnrollmentQrResponseSchema.parse(result.body).qr;
      const dataUrl = await QRCode.toDataURL(JSON.stringify(issued), {
        errorCorrectionLevel: "M",
        width: 320,
        margin: 4,
        color: { dark: "#000000", light: "#ffffff" },
      });
      if (generation !== requestGeneration.current) return;
      setQr(issued);
      setQrDataUrl(dataUrl);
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
      setQrDataUrl(undefined);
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
    <aside className="devices-panel" aria-labelledby="devices-panel-title">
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
        <button className="panel-close" data-close-panel type="button">
          Close
        </button>
      </div>

      <section className="enrollment-card" aria-live="polite">
        <div className="enrollment-card__copy">
          <h3>Enroll an Android device</h3>
          <p>Open Overseer on Android and scan this one-time code.</p>
        </div>
        {loadingQr ? <div className="qr-placeholder">Generating code…</div> : null}
        {qrDataUrl && qr ? (
          <div className="qr-frame" data-expired={expired}>
            <img src={qrDataUrl} alt={`Enrollment QR for ${qr.displayName}`} />
            {expired ? <span>Expired</span> : null}
          </div>
        ) : null}
        {qr ? (
          <div className="qr-meta">
            <strong>{qr.displayName}</strong>
            <span>
              {expired
                ? "Code expired"
                : `Expires in ${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`}
            </span>
          </div>
        ) : null}
        {enrolledLabel ? (
          <p className="device-success">{enrolledLabel} enrolled successfully.</p>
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

function DesktopShell() {
  return (
    <>
      <DeviceManagementPanel />
      <nav className="app-chrome" aria-label="Application navigation">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" aria-label="Open navigation menu">
              <Menu aria-hidden="true" />
              Browse
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuLabel>Overseer</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setPanel("sessions")}>
              <History aria-hidden="true" /> Sessions
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => setPanel("settings")}>
              <Settings aria-hidden="true" /> Voice settings
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Open session history"
          onClick={() => setPanel("sessions")}
        >
          <History aria-hidden="true" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Open voice settings"
          onClick={() => setPanel("settings")}
        >
          <Settings aria-hidden="true" />
        </Button>
      </nav>
    </>
  );
}

const root = document.querySelector("#app-chrome-root");
if (!root) throw new Error("Desktop app chrome root is missing");
createRoot(root).render(<DesktopShell />);

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.closest("[data-close-panel]")) setPanel();
  else if (target.closest("[data-open-devices]")) setPanel("devices");
});
