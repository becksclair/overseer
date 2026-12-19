import {
  hasScreenRecordingAccess,
  MACOS_SCREEN_RECORDING_DENIED_REASON,
  normalizeDisplayMediaPickerSources,
  toDisplayMediaPickerSource,
  type DisplayMediaPickerSource,
  type DisplayMediaSourceKind,
  type DisplayMediaSourceLike,
  type DisplayMediaSourcePreference,
} from "./desktop-host-policy.ts";
import type { ScreenSharePhase } from "./live-video-transport.ts";

export const DEFAULT_PENDING_SWITCH_TTL_MS = 15_000;

export type DisplayMediaSwitcherMode = "switch" | "start";

export interface ScreenShareListSourcesResult {
  readonly available: boolean;
  readonly sources: readonly DisplayMediaPickerSource[];
  readonly activeSourceId: string | null;
  readonly preferredSource: DisplayMediaSourcePreference | null;
  readonly reason?: string;
}

export interface ScreenShareSelectSourcePayload {
  readonly sourceId: string;
}

export type ScreenShareSelectSourceResult =
  | { readonly ok: true; readonly source: DisplayMediaPickerSource }
  | { readonly ok: false; readonly reason: string };

export function displayMediaSourceKindLabel(kind: DisplayMediaSourceKind): "Screen" | "Window" {
  return kind === "screen" ? "Screen" : "Window";
}

export function parseScreenShareSelectSourcePayload(
  raw: unknown,
): ScreenShareSelectSourcePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.sourceId !== "string" || candidate.sourceId.trim().length === 0) {
    return null;
  }
  return { sourceId: candidate.sourceId };
}

export interface MainDisplayMediaCoordinatorHost {
  isWindowDestroyed(): boolean;
  platform?: NodeJS.Platform;
  /** Returns Electron `systemPreferences.getMediaAccessStatus("screen")` on macOS. */
  getScreenAccessStatus?: () => string;
  getSources(options: {
    types: Array<"screen" | "window">;
  }): Promise<readonly DisplayMediaSourceLike[]>;
  now?: () => number;
  pendingSwitchTtlMs?: number;
  readPreference?: () => DisplayMediaSourcePreference | null;
  writePreference?: (preference: DisplayMediaSourcePreference) => void;
  clearPreference?: () => void;
  notifySourceGranted?: (source: DisplayMediaPickerSource) => void;
  notifyPermissionDenied?: (reason: string) => void;
  notifyNeedsSourceChoice?: (sources: readonly DisplayMediaPickerSource[]) => void;
}

/**
 * Coordinates one-step ambient screen sharing and the optional "Switch source" picker in the
 * Electron main process:
 * - Enforces macOS Screen Recording OS consent before listing or staging sources.
 * - Tracks the user's remembered preferred display/window (persisted via optional store callbacks).
 * - Stages a strictly validated, one-shot `requestedSourceId` with a short TTL when the user picks
 *   a source, so abandoned switches expire and never hijack a later one-step share.
 * - Never allows a spoofed source ID to bypass fresh `desktopCapturer.getSources` validation.
 */
export function createMainDisplayMediaCoordinator(host: MainDisplayMediaCoordinatorHost) {
  const now = host.now ?? Date.now;
  const pendingSwitchTtlMs = host.pendingSwitchTtlMs ?? DEFAULT_PENDING_SWITCH_TTL_MS;
  let preferredSource: DisplayMediaSourcePreference | null = host.readPreference?.() ?? null;
  let pendingRequestedSourceId: string | null = null;
  let pendingRequestedAtMs: number | null = null;
  let activeSource: DisplayMediaPickerSource | null = null;

  const clearPendingSwitch = () => {
    pendingRequestedSourceId = null;
    pendingRequestedAtMs = null;
  };

  const isScreenRecordingAllowed = () =>
    hasScreenRecordingAccess({
      platform: host.platform,
      getScreenAccessStatus: host.getScreenAccessStatus,
    });

  return {
    getPreferredSource(): DisplayMediaSourcePreference | null {
      return preferredSource;
    },

    getActiveSource(): DisplayMediaPickerSource | null {
      return activeSource;
    },

    consumeRequestedSourceId(): string | null {
      const requested = pendingRequestedSourceId;
      const stagedAt = pendingRequestedAtMs;
      clearPendingSwitch();
      if (!requested || stagedAt === null) return null;
      if (now() - stagedAt >= pendingSwitchTtlMs) return null;
      return requested;
    },

    cancelPendingSwitch(): void {
      clearPendingSwitch();
    },

    clearActiveSource(): void {
      activeSource = null;
      clearPendingSwitch();
    },

    async listSources(): Promise<ScreenShareListSourcesResult> {
      if (host.isWindowDestroyed()) {
        return {
          available: false,
          sources: [],
          activeSourceId: null,
          preferredSource,
          reason: "Window is no longer available.",
        };
      }
      if (!isScreenRecordingAllowed()) {
        return {
          available: false,
          sources: [],
          activeSourceId: activeSource?.id ?? null,
          preferredSource,
          reason: MACOS_SCREEN_RECORDING_DENIED_REASON,
        };
      }
      try {
        const rawSources = await host.getSources({ types: ["screen", "window"] });
        if (host.isWindowDestroyed()) {
          return {
            available: false,
            sources: [],
            activeSourceId: null,
            preferredSource,
            reason: "Window is no longer available.",
          };
        }
        return {
          available: true,
          sources: normalizeDisplayMediaPickerSources(rawSources),
          activeSourceId: activeSource?.id ?? null,
          preferredSource,
        };
      } catch {
        return {
          available: false,
          sources: [],
          activeSourceId: activeSource?.id ?? null,
          preferredSource,
          reason: "Could not list available screens and windows.",
        };
      }
    },

    async selectSource(rawPayload: unknown): Promise<ScreenShareSelectSourceResult> {
      if (host.isWindowDestroyed()) {
        return { ok: false, reason: "Window is no longer available." };
      }
      const payload = parseScreenShareSelectSourcePayload(rawPayload);
      if (!payload) {
        return { ok: false, reason: "Invalid screen share source." };
      }
      if (!isScreenRecordingAllowed()) {
        clearPendingSwitch();
        return { ok: false, reason: MACOS_SCREEN_RECORDING_DENIED_REASON };
      }
      let rawSources: readonly DisplayMediaSourceLike[];
      try {
        rawSources = await host.getSources({ types: ["screen", "window"] });
      } catch {
        return { ok: false, reason: "Could not verify available screens and windows." };
      }
      if (host.isWindowDestroyed()) {
        return { ok: false, reason: "Window is no longer available." };
      }
      const matched = rawSources.find((candidate) => candidate.id === payload.sourceId);
      if (!matched) {
        clearPendingSwitch();
        return { ok: false, reason: "Selected screen or window is no longer available." };
      }
      const normalized = toDisplayMediaPickerSource(matched);
      pendingRequestedSourceId = normalized.id;
      pendingRequestedAtMs = now();
      return { ok: true, source: normalized };
    },

    resetPreference(): void {
      preferredSource = null;
      clearPendingSwitch();
      try {
        host.clearPreference?.();
      } catch {
        // Persistence errors must not break screen sharing.
      }
    },

    reportPermissionDenied(reason: string): void {
      clearPendingSwitch();
      if (!host.isWindowDestroyed()) {
        try {
          host.notifyPermissionDenied?.(reason);
        } catch {
          // Renderer may be tearing down.
        }
      }
    },

    reportNeedsSourceChoice(sources: readonly DisplayMediaPickerSource[]): void {
      clearPendingSwitch();
      if (!host.isWindowDestroyed()) {
        try {
          host.notifyNeedsSourceChoice?.(sources);
        } catch {
          // Renderer may be tearing down.
        }
      }
    },

    recordSourceGranted(
      source: DisplayMediaPickerSource,
      details: { explicitSwitch: boolean },
    ): void {
      activeSource = source;
      if (details.explicitSwitch) {
        const nextPreference: DisplayMediaSourcePreference = {
          sourceId: source.id,
          kind: source.kind,
          name: source.name,
          ...(source.displayId ? { displayId: source.displayId } : {}),
        };
        preferredSource = nextPreference;
        try {
          host.writePreference?.(nextPreference);
        } catch {
          // Persistence failure must not break active sharing.
        }
      }
      if (!host.isWindowDestroyed()) {
        try {
          host.notifySourceGranted?.(source);
        } catch {
          // Renderer may be tearing down.
        }
      }
    },
  };
}

export interface RendererDisplayMediaSwitcherCloseDetails {
  readonly reason: "confirm" | "cancel";
  readonly mode: DisplayMediaSwitcherMode;
}

export interface RendererDisplayMediaSwitcherView {
  show(
    sources: readonly DisplayMediaPickerSource[],
    activeSourceId: string | null,
    mode: DisplayMediaSwitcherMode,
  ): void;
  renderSelection(
    selectedId: string | null,
    selected: DisplayMediaPickerSource | null,
    mode: DisplayMediaSwitcherMode,
  ): void;
  close(details: RendererDisplayMediaSwitcherCloseDetails): void;
}

export interface RendererDisplayMediaSwitcherOptions {
  view: RendererDisplayMediaSwitcherView;
  onConfirmSource: (
    source: DisplayMediaPickerSource,
    mode: DisplayMediaSwitcherMode,
  ) => Promise<void> | void;
  onCancel?: (mode: DisplayMediaSwitcherMode) => void;
}

interface ActiveRendererSwitcherState {
  sources: readonly DisplayMediaPickerSource[];
  activeSourceId: string | null;
  selectedId: string | null;
  mode: DisplayMediaSwitcherMode;
}

/**
 * Pure state machine for the optional in-app "Switch source" / initial-choice dialog.
 * Cancelling closes cleanly and leaves sharing unchanged (or off in `"start"` mode); confirming
 * switches or starts capture with the explicitly selected display or window.
 */
export function createRendererDisplayMediaSwitcher(options: RendererDisplayMediaSwitcherOptions) {
  let active: ActiveRendererSwitcherState | null = null;

  return {
    open(
      sources: readonly DisplayMediaPickerSource[],
      activeSourceId: string | null = null,
      mode: DisplayMediaSwitcherMode = "switch",
    ): boolean {
      if (sources.length === 0) return false;
      active = {
        sources,
        activeSourceId,
        selectedId: null,
        mode,
      };
      options.view.show(sources, activeSourceId, mode);
      options.view.renderSelection(null, null, mode);
      return true;
    },

    select(sourceId: string): DisplayMediaPickerSource | null {
      if (!active) return null;
      const chosen = active.sources.find((candidate) => candidate.id === sourceId) ?? null;
      if (!chosen) return null;
      active.selectedId = chosen.id;
      options.view.renderSelection(chosen.id, chosen, active.mode);
      return chosen;
    },

    confirm(): DisplayMediaPickerSource | null {
      if (!active || !active.selectedId) return null;
      const chosen =
        active.sources.find((candidate) => candidate.id === active?.selectedId) ?? null;
      if (!chosen) return null;
      const mode = active.mode;
      active = null;
      options.view.close({ reason: "confirm", mode });
      try {
        void Promise.resolve(options.onConfirmSource(chosen, mode)).catch(() => {});
      } catch {
        // Confirm handler errors are handled inside the caller's live-video flow.
      }
      return chosen;
    },

    cancel(): boolean {
      if (!active) return false;
      const mode = active.mode;
      active = null;
      options.view.close({ reason: "cancel", mode });
      options.onCancel?.(mode);
      return true;
    },

    isOpen(): boolean {
      return active !== null;
    },

    mode(): DisplayMediaSwitcherMode | null {
      return active?.mode ?? null;
    },

    selectedSource(): DisplayMediaPickerSource | null {
      if (!active || !active.selectedId) return null;
      return active.sources.find((candidate) => candidate.id === active?.selectedId) ?? null;
    },
  };
}

export interface ConfirmDisplayMediaSelectionOptions {
  source: DisplayMediaPickerSource;
  mode: DisplayMediaSwitcherMode;
  selectSource: (payload: ScreenShareSelectSourcePayload) => Promise<ScreenShareSelectSourceResult>;
  cancelSwitch: () => Promise<unknown>;
  getScreenSharePhase: () => ScreenSharePhase;
  canStartScreenShare: () => boolean;
  setPendingSourceName: (name: string | null) => void;
  switchScreenShare: () => Promise<{ switched: boolean; reason?: string }>;
  startScreenShare: () => Promise<{ started: boolean; reason?: string }>;
  showNotice: (message: string) => void;
}

/**
 * Executes a confirmed source pick from the in-app dialog while guarding against stop-mid-switch
 * restart races and clearing any unconsumed main-process switch target in `finally`.
 */
export async function confirmDisplayMediaSelection(
  options: ConfirmDisplayMediaSelectionOptions,
): Promise<boolean> {
  let succeeded = false;
  try {
    const selected = await options.selectSource({ sourceId: options.source.id });
    if (!selected.ok) {
      options.showNotice(selected.reason);
      return false;
    }

    if (options.mode === "switch") {
      if (options.getScreenSharePhase() !== "on") {
        return false;
      }
      options.setPendingSourceName(selected.source.name);
      const result = await options.switchScreenShare();
      succeeded = result.switched;
      return succeeded;
    }

    if (options.getScreenSharePhase() !== "off" || !options.canStartScreenShare()) {
      return false;
    }
    options.setPendingSourceName(selected.source.name);
    const result = await options.startScreenShare();
    succeeded = result.started;
    return succeeded;
  } finally {
    if (!succeeded) {
      options.setPendingSourceName(null);
      await Promise.resolve(options.cancelSwitch()).catch(() => {});
    }
  }
}

export interface ScreenShareBadgeCopy {
  panelTitle: string;
  sourceLabel: string | null;
  panelAriaLabel: string;
  toggleAriaLabel: string;
  toggleTitle: string;
}

/**
 * Formats the visible screen-share status/control badge so the user always sees what is shared.
 */
export function formatScreenShareBadge(
  phase: ScreenSharePhase,
  sourceName: string | null | undefined,
  options: { visible: boolean; canStart: boolean },
): ScreenShareBadgeCopy {
  const cleanName = typeof sourceName === "string" && sourceName.trim() ? sourceName.trim() : null;
  if (phase === "on") {
    return {
      panelTitle: "Sharing",
      sourceLabel: cleanName ?? "Screen",
      panelAriaLabel: cleanName ? `Screen share: ${cleanName}` : "Screen share",
      toggleAriaLabel: cleanName ? `Share screen: On (${cleanName})` : "Share screen: On",
      toggleTitle: cleanName ? `Stop sharing ${cleanName}` : "Stop sharing screen",
    };
  }
  if (phase === "starting") {
    return {
      panelTitle: "Starting screen share…",
      sourceLabel: null,
      panelAriaLabel: "Starting screen share",
      toggleAriaLabel: "Share screen: Starting",
      toggleTitle: "Cancel screen share",
    };
  }
  return {
    panelTitle: "Sharing screen",
    sourceLabel: null,
    panelAriaLabel: "Screen share",
    toggleAriaLabel: "Share screen: Off",
    toggleTitle:
      !options.canStart && options.visible
        ? "Live video is not available on this call"
        : "Share screen (view only)",
  };
}
