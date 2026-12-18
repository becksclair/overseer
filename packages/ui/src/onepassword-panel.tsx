import {
  onePasswordSettingsSnapshotSchema,
  onePasswordTestResponseSchema,
  type OnePasswordModeTestResult,
  type OnePasswordSettingsSnapshot,
  type OnePasswordSettingsUpdate,
  type OnePasswordTestResponse,
  type OnePasswordTokenStatus,
} from "@overseer/protocol";
import { ChevronLeft, KeyRound, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "./button.tsx";

export type OnePasswordPanelApi = {
  get(): Promise<OnePasswordSettingsSnapshot>;
  update(request: OnePasswordSettingsUpdate): Promise<OnePasswordSettingsSnapshot>;
  testConnection(): Promise<OnePasswordTestResponse>;
};

export type OnePasswordPanelProps = {
  active: boolean;
  onBack: () => void;
  api: OnePasswordPanelApi;
  className?: string;
};

function parseVaultList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]/u)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function formatVaultList(vaults: readonly string[]): string {
  return vaults.join(", ");
}

export function listAuthorizedPluginSecretBindings(
  bindings: Readonly<Record<string, readonly string[]>> | undefined,
): Array<{ serverKey: string; reference: string }> {
  if (!bindings) return [];
  const rows: Array<{ serverKey: string; reference: string }> = [];
  for (const [serverKey, refs] of Object.entries(bindings).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    for (const reference of refs) rows.push({ serverKey, reference });
  }
  return rows;
}

function tokenStatusBadge(status: OnePasswordTokenStatus | undefined): {
  label: string;
  tone: "ok" | "warn" | "neutral";
} {
  switch (status) {
    case "ok":
      return { label: "Token configured", tone: "ok" };
    case "insecure_permissions":
      return { label: "Insecure permissions", tone: "warn" };
    case "not_regular_file":
      return { label: "Invalid file type", tone: "warn" };
    case "unreadable":
      return { label: "Unreadable token file", tone: "warn" };
    case "empty":
      return { label: "Empty token file", tone: "warn" };
    case "missing":
    default:
      return { label: "Not configured", tone: "neutral" };
  }
}

function ModeTestStatusRow({
  title,
  result,
  unsupportedHint,
}: {
  title: string;
  result: OnePasswordModeTestResult;
  unsupportedHint?: string;
}) {
  const pillClass = result.ok
    ? "onepassword-pill onepassword-pill--ok"
    : result.configured
      ? "onepassword-pill onepassword-pill--warn"
      : "onepassword-pill";
  const pillLabel = result.ok
    ? "Connected"
    : result.configured
      ? "Failed"
      : (unsupportedHint ?? "Not configured");

  return (
    <div className="onepassword-test-row">
      <div className="onepassword-test-row__top">
        <strong>{title}</strong>
        <span className={pillClass}>{pillLabel}</span>
      </div>
      {result.ok ? (
        <p className="onepassword-test-row__meta">
          {result.reachableAllowlistedVaultCount} of {result.allowlistedVaults.length} allowlisted{" "}
          {result.allowlistedVaults.length === 1 ? "vault" : "vaults"} reachable
          {result.matchedVaults.length > 0 ? ` (${result.matchedVaults.join(", ")})` : ""}
        </p>
      ) : null}
      {result.ok && result.missingVaults.length > 0 ? (
        <p className="onepassword-test-row__error">
          Not found or not granted: {result.missingVaults.join(", ")}
        </p>
      ) : null}
      {result.error ? (
        <p className="onepassword-test-row__error" role="alert">
          {result.error}
        </p>
      ) : null}
    </div>
  );
}

export function AuthorizedPluginSecretsList({
  bindings,
  busy,
  onRevoke,
}: {
  bindings: ReadonlyArray<{ serverKey: string; reference: string }>;
  busy: boolean;
  onRevoke: (serverKey: string, reference: string) => void;
}) {
  if (bindings.length === 0) return null;
  return (
    <div className="onepassword-bindings">
      <span className="onepassword-bindings__label">Authorized plugin secrets</span>
      {bindings.map(({ serverKey, reference }) => (
        <div className="onepassword-binding-row" key={`${serverKey}:${reference}`}>
          <div className="onepassword-binding-row__copy">
            <strong>{serverKey}</strong>
            <code>{reference}</code>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => onRevoke(serverKey, reference)}
          >
            Revoke
          </Button>
        </div>
      ))}
    </div>
  );
}

export function OnePasswordPanel({ active, onBack, api, className }: OnePasswordPanelProps) {
  const [snapshot, setSnapshot] = useState<OnePasswordSettingsSnapshot>();
  const [enabled, setEnabled] = useState(false);
  const [tokenInput, setTokenInput] = useState("");
  const [desktopAccountName, setDesktopAccountName] = useState("");
  const [saVaultsText, setSaVaultsText] = useState("");
  const [desktopVaultsText, setDesktopVaultsText] = useState("");
  const [loading, setLoading] = useState(false);
  const [savingCount, setSavingCount] = useState(0);
  const [testingCount, setTestingCount] = useState(0);
  const [error, setError] = useState<string>();
  const [statusMessage, setStatusMessage] = useState<string>();
  const [testResult, setTestResult] = useState<OnePasswordTestResponse>();
  const activeRef = useRef(active);
  const loadSeq = useRef(0);
  activeRef.current = active;

  const saving = savingCount > 0;
  const testing = testingCount > 0;

  const applySnapshot = (next: OnePasswordSettingsSnapshot) => {
    setSnapshot(next);
    setEnabled(next.enabled);
    setDesktopAccountName(next.desktopAccountName ?? "");
    setSaVaultsText(formatVaultList(next.allowedServiceAccountVaults));
    setDesktopVaultsText(formatVaultList(next.allowedDesktopVaults));
    // Never retain or echo the raw token input after load or save.
    setTokenInput("");
  };

  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    try {
      const next = onePasswordSettingsSnapshotSchema.parse(await api.get());
      if (!activeRef.current || seq !== loadSeq.current) return;
      applySnapshot(next);
      setError(undefined);
    } catch (cause) {
      if (!activeRef.current || seq !== loadSeq.current) return;
      setError(cause instanceof Error ? cause.message : "Could not load 1Password settings.");
    } finally {
      if (activeRef.current && seq === loadSeq.current) setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!active) {
      loadSeq.current += 1;
      setLoading(false);
      setError(undefined);
      setStatusMessage(undefined);
      setTokenInput("");
      return;
    }
    void refresh();
  }, [active, refresh]);

  const busy = loading || saving || testing;

  const handleSave = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !snapshot) return;
    const seq = ++loadSeq.current;
    setSavingCount((count) => count + 1);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const trimmedToken = tokenInput.trim();
      const trimmedAccount = desktopAccountName.trim();
      const payload: OnePasswordSettingsUpdate = {
        enabled,
        ...(trimmedToken ? { serviceAccountToken: trimmedToken } : {}),
        desktopAccountName: trimmedAccount ? trimmedAccount : null,
        allowedServiceAccountVaults: parseVaultList(saVaultsText),
        allowedDesktopVaults: parseVaultList(desktopVaultsText),
      };
      const next = onePasswordSettingsSnapshotSchema.parse(await api.update(payload));
      if (!activeRef.current || seq !== loadSeq.current) return;
      applySnapshot(next);
      setTestResult(undefined);
      setStatusMessage(
        trimmedToken
          ? "Saved 1Password settings and updated the Service Account token."
          : "Saved 1Password settings.",
      );
    } catch (cause) {
      if (activeRef.current && seq === loadSeq.current) {
        setError(cause instanceof Error ? cause.message : "Could not save 1Password settings.");
      }
    } finally {
      setSavingCount((count) => Math.max(0, count - 1));
    }
  };

  const handleClearToken = async () => {
    if (busy) return;
    const seq = ++loadSeq.current;
    setSavingCount((count) => count + 1);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const next = onePasswordSettingsSnapshotSchema.parse(
        await api.update({
          clearServiceAccountToken: true,
        }),
      );
      if (!activeRef.current || seq !== loadSeq.current) return;
      applySnapshot(next);
      setTestResult(undefined);
      setStatusMessage("Cleared the Service Account token.");
    } catch (cause) {
      if (activeRef.current && seq === loadSeq.current) {
        setError(cause instanceof Error ? cause.message : "Could not clear Service Account token.");
      }
    } finally {
      setSavingCount((count) => Math.max(0, count - 1));
    }
  };

  const handleRevokePluginSecret = async (serverKey: string, reference: string) => {
    if (busy || !snapshot) return;
    const seq = ++loadSeq.current;
    setSavingCount((count) => count + 1);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const next = onePasswordSettingsSnapshotSchema.parse(
        await api.update({ revokePluginSecret: { serverKey, reference } }),
      );
      if (!activeRef.current || seq !== loadSeq.current) return;
      setSnapshot(next);
      setStatusMessage(`Revoked ${reference} for ${serverKey}.`);
    } catch (cause) {
      if (activeRef.current && seq === loadSeq.current) {
        setError(cause instanceof Error ? cause.message : "Could not revoke plugin secret.");
      }
    } finally {
      setSavingCount((count) => Math.max(0, count - 1));
    }
  };

  const handleTestConnection = async () => {
    if (busy) return;
    const seq = ++loadSeq.current;
    setTestingCount((count) => count + 1);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const result = onePasswordTestResponseSchema.parse(await api.testConnection());
      if (!activeRef.current || seq !== loadSeq.current) return;
      setTestResult(result);
      setStatusMessage(
        result.ok
          ? "1Password connection check passed."
          : "1Password connection check reported issues below.",
      );
    } catch (cause) {
      if (activeRef.current && seq === loadSeq.current) {
        setError(cause instanceof Error ? cause.message : "Connection test failed.");
      }
    } finally {
      setTestingCount((count) => Math.max(0, count - 1));
    }
  };

  const badge = tokenStatusBadge(snapshot?.tokenStatus);
  const desktopSupported = snapshot?.desktopAuthSupported ?? true;
  const authorizedPluginBindings = listAuthorizedPluginSecretBindings(
    snapshot?.allowedPluginSecretRefs,
  );

  return (
    <aside
      className={className ? `${className} onepassword-panel` : "onepassword-panel"}
      aria-labelledby="onepassword-panel-title"
    >
      <div className="onepassword-panel__heading">
        <Button variant="ghost" size="icon" aria-label="Back to settings" onClick={onBack}>
          <ChevronLeft aria-hidden="true" />
        </Button>
        <div>
          <span className="eyebrow">App settings</span>
          <h2 id="onepassword-panel-title">1Password</h2>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Refresh 1Password settings"
          disabled={busy}
          onClick={() => void refresh()}
        >
          <RefreshCw aria-hidden="true" />
        </Button>
        <button className="panel-close" data-close-panel type="button" aria-label="Close">
          ×
        </button>
      </div>

      <form className="onepassword-panel__body" onSubmit={(event) => void handleSave(event)}>
        {error ? (
          <p className="onepassword-panel__error" role="alert">
            {error}
          </p>
        ) : null}
        {statusMessage ? (
          <p className="onepassword-panel__status" role="status" aria-live="polite">
            {statusMessage}
          </p>
        ) : null}

        <section className="onepassword-card" aria-labelledby="op-enable-heading">
          <div className="onepassword-card__header">
            <div>
              <h3 id="op-enable-heading">Secret plane</h3>
              <p className="onepassword-card__sub">
                Resolve plugin op:// headers/env silently via Service Account and allow foreground
                vault lookups. Secret values are scrubbed from logs and excluded from Hindsight.
              </p>
            </div>
            <label className="onepassword-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label="Enable 1Password integration"
                checked={enabled}
                disabled={busy}
                onChange={(event) => setEnabled(event.target.checked)}
              />
              <span>{enabled ? "On" : "Off"}</span>
            </label>
          </div>
        </section>

        <section className="onepassword-card" aria-labelledby="op-sa-heading">
          <div className="onepassword-card__header">
            <div>
              <h3 id="op-sa-heading">Service Account (headless)</h3>
              <p className="onepassword-card__sub">
                Used for shared/agent vaults and plugin op:// secrets. Approve individual plugin
                secrets on each plugin’s card in Settings → Plugins.
              </p>
            </div>
            <span
              className={
                badge.tone === "ok"
                  ? "onepassword-pill onepassword-pill--ok"
                  : badge.tone === "warn"
                    ? "onepassword-pill onepassword-pill--warn"
                    : "onepassword-pill"
              }
            >
              {badge.label}
            </span>
          </div>

          <label className="onepassword-field">
            <span className="onepassword-field__label-row">
              <span>Service Account token</span>
              <KeyRound size={14} aria-hidden="true" />
            </span>
            <input
              type="password"
              autoComplete="off"
              disabled={busy}
              value={tokenInput}
              onChange={(event) => setTokenInput(event.target.value)}
              placeholder={
                snapshot?.tokenConfigured
                  ? "Saved locally — paste new token to replace"
                  : "Paste ops_... token from 1Password"
              }
            />
            <span className="onepassword-field__hint">
              Stored in an owner-only file managed by Overseer — never echoed back or saved in
              SQLite, transcripts, or daemon.env.
            </span>
          </label>

          {snapshot?.tokenStatusMessage && snapshot.tokenStatus !== "missing" ? (
            <p className="onepassword-panel__error" role="alert">
              {snapshot.tokenStatusMessage}
            </p>
          ) : null}

          <label className="onepassword-field">
            <span>Allowed Service Account vaults</span>
            <textarea
              disabled={busy}
              value={saVaultsText}
              onChange={(event) => setSaVaultsText(event.target.value)}
              placeholder="Agents, Shared"
            />
            <span className="onepassword-field__hint">
              Comma- or newline-separated vault names. Only listed vaults can be resolved.
            </span>
          </label>

          <AuthorizedPluginSecretsList
            bindings={authorizedPluginBindings}
            busy={busy}
            onRevoke={(serverKey, reference) => void handleRevokePluginSecret(serverKey, reference)}
          />

          {snapshot?.tokenConfigured ? (
            <div className="onepassword-actions">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void handleClearToken()}
              >
                Clear token
              </Button>
            </div>
          ) : null}
        </section>

        <section className="onepassword-card" aria-labelledby="op-desktop-heading">
          <div className="onepassword-card__header">
            <div>
              <h3 id="op-desktop-heading">Desktop App (macOS Touch ID)</h3>
              <p className="onepassword-card__sub">
                Optional secondary auth for foreground Personal/Private vault lookups on macOS.
                Never used for background plugin injection.
              </p>
            </div>
            {!desktopSupported ? <span className="onepassword-pill">macOS only</span> : null}
          </div>

          <label className="onepassword-field">
            <span>1Password desktop account name</span>
            <input
              type="text"
              disabled={busy || !desktopSupported}
              value={desktopAccountName}
              onChange={(event) => setDesktopAccountName(event.target.value)}
              placeholder="Account name or UUID from 1Password sidebar"
            />
          </label>

          <label className="onepassword-field">
            <span>Allowed Desktop / Personal vaults</span>
            <textarea
              disabled={busy || !desktopSupported}
              value={desktopVaultsText}
              onChange={(event) => setDesktopVaultsText(event.target.value)}
              placeholder="Personal, Private"
            />
            <span className="onepassword-field__hint">
              Comma- or newline-separated vault names accessible on demand via Desktop App auth.
            </span>
          </label>
        </section>

        <div className="onepassword-actions">
          <Button type="submit" size="sm" disabled={busy || !snapshot}>
            {saving ? "Saving…" : "Save settings"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void handleTestConnection()}
          >
            <ShieldCheck size={15} aria-hidden="true" />
            {testing ? "Testing…" : "Test Connection"}
          </Button>
        </div>

        {testResult ? (
          <section className="onepassword-card" aria-labelledby="op-test-heading">
            <div className="onepassword-card__header">
              <h3 id="op-test-heading">Connection test</h3>
              <span
                className={
                  testResult.ok
                    ? "onepassword-pill onepassword-pill--ok"
                    : "onepassword-pill onepassword-pill--warn"
                }
              >
                {testResult.ok ? "Ready" : "Check issues"}
              </span>
            </div>
            <div className="onepassword-test-grid">
              <ModeTestStatusRow title="Service Account" result={testResult.serviceAccount} />
              <ModeTestStatusRow
                title="Desktop App"
                result={testResult.desktopApp}
                unsupportedHint={desktopSupported ? "Not configured" : "macOS only"}
              />
            </div>
          </section>
        ) : null}
      </form>
    </aside>
  );
}
