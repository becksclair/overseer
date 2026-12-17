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

function formatPluginSecretRefs(bindings: Readonly<Record<string, readonly string[]>>): string {
  const lines: string[] = [];
  for (const [serverKey, refs] of Object.entries(bindings).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    for (const ref of refs) lines.push(`${serverKey} = ${ref}`);
  }
  return lines.join("\n");
}

function parsePluginSecretRefs(raw: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      throw new Error(
        `Invalid plugin binding "${trimmed}". Use "<plugin>/<server> = op://<vault>/<item>/<field>".`,
      );
    }
    const key = trimmed.slice(0, eq).trim();
    const ref = trimmed.slice(eq + 1).trim();
    if (!key || !ref) {
      throw new Error(
        `Invalid plugin binding "${trimmed}". Use "<plugin>/<server> = op://<vault>/<item>/<field>".`,
      );
    }
    const existing = out[key] ?? [];
    if (!existing.includes(ref)) existing.push(ref);
    out[key] = existing;
  }
  return out;
}

function tokenStatusBadge(status: OnePasswordTokenStatus | undefined): {
  label: string;
  tone: "ok" | "warn" | "neutral";
} {
  switch (status) {
    case "ok":
      return { label: "Token configured (0600)", tone: "ok" };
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

export function OnePasswordPanel({ active, onBack, api, className }: OnePasswordPanelProps) {
  const [snapshot, setSnapshot] = useState<OnePasswordSettingsSnapshot>();
  const [enabled, setEnabled] = useState(false);
  const [tokenPath, setTokenPath] = useState("");
  const [tokenInput, setTokenInput] = useState("");
  const [desktopAccountName, setDesktopAccountName] = useState("");
  const [saVaultsText, setSaVaultsText] = useState("");
  const [desktopVaultsText, setDesktopVaultsText] = useState("");
  const [pluginBindingsText, setPluginBindingsText] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string>();
  const [statusMessage, setStatusMessage] = useState<string>();
  const [testResult, setTestResult] = useState<OnePasswordTestResponse>();
  const activeRef = useRef(active);
  const loadSeq = useRef(0);
  activeRef.current = active;

  const applySnapshot = (next: OnePasswordSettingsSnapshot) => {
    setSnapshot(next);
    setEnabled(next.enabled);
    setTokenPath(next.serviceAccountTokenPath);
    setDesktopAccountName(next.desktopAccountName ?? "");
    setSaVaultsText(formatVaultList(next.allowedServiceAccountVaults));
    setDesktopVaultsText(formatVaultList(next.allowedDesktopVaults));
    setPluginBindingsText(formatPluginSecretRefs(next.allowedPluginSecretRefs));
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
    setSaving(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const trimmedToken = tokenInput.trim();
      const trimmedAccount = desktopAccountName.trim();
      const allowedPluginSecretRefs = parsePluginSecretRefs(pluginBindingsText);
      const payload: OnePasswordSettingsUpdate = {
        enabled,
        serviceAccountTokenPath: tokenPath.trim(),
        ...(trimmedToken ? { serviceAccountToken: trimmedToken } : {}),
        desktopAccountName: trimmedAccount ? trimmedAccount : null,
        allowedServiceAccountVaults: parseVaultList(saVaultsText),
        allowedDesktopVaults: parseVaultList(desktopVaultsText),
        allowedPluginSecretRefs,
      };
      const next = onePasswordSettingsSnapshotSchema.parse(await api.update(payload));
      if (!activeRef.current) return;
      applySnapshot(next);
      setTestResult(undefined);
      setStatusMessage(
        trimmedToken
          ? "Saved 1Password settings and updated the 0600 Service Account token file."
          : "Saved 1Password settings.",
      );
    } catch (cause) {
      if (activeRef.current) {
        setError(cause instanceof Error ? cause.message : "Could not save 1Password settings.");
      }
    } finally {
      if (activeRef.current) setSaving(false);
    }
  };

  const handleClearToken = async () => {
    if (busy) return;
    setSaving(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const next = onePasswordSettingsSnapshotSchema.parse(
        await api.update({
          serviceAccountTokenPath: tokenPath.trim(),
          clearServiceAccountToken: true,
        }),
      );
      if (!activeRef.current) return;
      applySnapshot(next);
      setTestResult(undefined);
      setStatusMessage("Cleared the Service Account token file.");
    } catch (cause) {
      if (activeRef.current) {
        setError(cause instanceof Error ? cause.message : "Could not clear Service Account token.");
      }
    } finally {
      if (activeRef.current) setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    if (busy) return;
    setTesting(true);
    setError(undefined);
    setStatusMessage(undefined);
    try {
      const result = onePasswordTestResponseSchema.parse(await api.testConnection());
      if (!activeRef.current) return;
      setTestResult(result);
      setStatusMessage(
        result.ok
          ? "1Password connection check passed."
          : "1Password connection check reported issues below.",
      );
    } catch (cause) {
      if (activeRef.current) {
        setError(cause instanceof Error ? cause.message : "Connection test failed.");
      }
    } finally {
      if (activeRef.current) setTesting(false);
    }
  };

  const badge = tokenStatusBadge(snapshot?.tokenStatus);
  const desktopSupported = snapshot?.desktopAuthSupported ?? true;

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
                Used for plugin op:// injection and shared/agent vaults on macOS and Linux.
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
            <span>Token file path</span>
            <input
              type="text"
              required
              disabled={busy}
              value={tokenPath}
              onChange={(event) => setTokenPath(event.target.value)}
              placeholder="~/.overseer/1password-sa.token"
            />
          </label>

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
                  ? "Saved in 0600 file — paste new token to replace"
                  : "Paste ops_... token (stored in 0600 file only)"
              }
            />
            <span className="onepassword-field__hint">
              Saved tokens are never echoed back or stored in SQLite, transcripts, or daemon.env.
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

          <label className="onepassword-field">
            <span>Allowed plugin op:// bindings</span>
            <textarea
              disabled={busy}
              value={pluginBindingsText}
              onChange={(event) => setPluginBindingsText(event.target.value)}
              placeholder="my-plugin/api = op://Agents/MyService/api_key"
            />
            <span className="onepassword-field__hint">
              One binding per line (&lt;plugin&gt;/&lt;server&gt; = op://vault/item/field). Plugins
              can only inject references you explicitly authorize here.
            </span>
          </label>

          {snapshot?.tokenConfigured ? (
            <div className="onepassword-actions">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                onClick={() => void handleClearToken()}
              >
                Clear token file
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
