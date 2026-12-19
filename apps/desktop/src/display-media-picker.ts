import {
  getScreenRecordingAccessState,
  hasScreenRecordingAccess,
  MACOS_SCREEN_RECORDING_DENIED_REASON,
  normalizeDisplayMediaPickerSources,
  toDisplayMediaPickerSource,
  type DisplayMediaPickerSource,
  type DisplayMediaRequestIntent,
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
  type PendingRequestState =
    | { readonly kind: "ambient" }
    | { readonly kind: "explicit"; readonly sourceId: string; readonly stagedAtMs: number }
    | { readonly kind: "aborted-explicit" };
  let pendingRequest: PendingRequestState = { kind: "ambient" };
  let pendingSwitchEpoch = 0;
  let activeSource: DisplayMediaPickerSource | null = null;
  let pendingGrant: {
    readonly source: DisplayMediaPickerSource;
    readonly explicitSwitch: boolean;
  } | null = null;

  const resetPendingRequestToAmbient = () => {
    pendingSwitchEpoch += 1;
    pendingRequest = { kind: "ambient" };
  };

  /**
   * Invalidates any staged explicit switch (e.g. on window `hide`, prevented `close`, or active
   * share stop) by marking it `aborted-explicit` so an already-in-flight explicit `getDisplayMedia`
   * fails closed instead of silently falling back to ambient display selection.
   */
  const invalidatePendingSwitch = () => {
    pendingSwitchEpoch += 1;
    if (pendingRequest.kind === "explicit") {
      pendingRequest = { kind: "aborted-explicit" };
    }
  };

  const screenRecordingAccessState = () =>
    getScreenRecordingAccessState({
      platform: host.platform,
      getScreenAccessStatus: host.getScreenAccessStatus,
    });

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

    prepareAmbientShare(): void {
      resetPendingRequestToAmbient();
      pendingGrant = null;
    },

    consumeDisplayMediaRequest(): DisplayMediaRequestIntent {
      const current = pendingRequest;
      pendingRequest = { kind: "ambient" };
      if (current.kind === "aborted-explicit") {
        return { kind: "aborted-explicit" };
      }
      if (current.kind === "explicit") {
        if (now() - current.stagedAtMs >= pendingSwitchTtlMs) {
          return { kind: "aborted-explicit" };
        }
        return { kind: "explicit", sourceId: current.sourceId };
      }
      return { kind: "ambient" };
    },

    consumeRequestedSourceId(): string | null {
      const intent = this.consumeDisplayMediaRequest();
      return intent.kind === "explicit" ? intent.sourceId : null;
    },

    invalidatePendingSwitch(): void {
      invalidatePendingSwitch();
    },

    cancelPendingSwitch(): void {
      resetPendingRequestToAmbient();
      pendingGrant = null;
    },

    discardPendingGrant(): void {
      pendingGrant = null;
    },

    commitGrantedSource(): boolean {
      const grant = pendingGrant;
      if (!grant) return false;
      pendingGrant = null;
      activeSource = grant.source;
      if (grant.explicitSwitch) {
        const nextPreference: DisplayMediaSourcePreference = {
          sourceId: grant.source.id,
          kind: grant.source.kind,
          name: grant.source.name,
          ...(grant.source.displayId ? { displayId: grant.source.displayId } : {}),
        };
        preferredSource = nextPreference;
        try {
          host.writePreference?.(nextPreference);
        } catch {
          // Persistence failure must not break active sharing.
        }
      }
      return true;
    },

    clearActiveSource(): void {
      activeSource = null;
      pendingGrant = null;
      invalidatePendingSwitch();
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
      if (screenRecordingAccessState() === "denied") {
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
        if (!isScreenRecordingAllowed()) {
          return {
            available: false,
            sources: [],
            activeSourceId: activeSource?.id ?? null,
            preferredSource,
            reason: MACOS_SCREEN_RECORDING_DENIED_REASON,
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
          reason: isScreenRecordingAllowed()
            ? "Could not list available screens and windows."
            : MACOS_SCREEN_RECORDING_DENIED_REASON,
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
      if (screenRecordingAccessState() === "denied") {
        invalidatePendingSwitch();
        return { ok: false, reason: MACOS_SCREEN_RECORDING_DENIED_REASON };
      }
      const epoch = pendingSwitchEpoch;
      let rawSources: readonly DisplayMediaSourceLike[];
      try {
        rawSources = await host.getSources({ types: ["screen", "window"] });
      } catch {
        return {
          ok: false,
          reason: isScreenRecordingAllowed()
            ? "Could not verify available screens and windows."
            : MACOS_SCREEN_RECORDING_DENIED_REASON,
        };
      }
      if (host.isWindowDestroyed()) {
        return { ok: false, reason: "Window is no longer available." };
      }
      if (!isScreenRecordingAllowed()) {
        invalidatePendingSwitch();
        return { ok: false, reason: MACOS_SCREEN_RECORDING_DENIED_REASON };
      }
      if (epoch !== pendingSwitchEpoch) {
        return { ok: false, reason: "Screen share source switch was cancelled." };
      }
      const matched = rawSources.find((candidate) => candidate.id === payload.sourceId);
      if (!matched) {
        invalidatePendingSwitch();
        return { ok: false, reason: "Selected screen or window is no longer available." };
      }
      const normalized = toDisplayMediaPickerSource(matched);
      pendingRequest = { kind: "explicit", sourceId: normalized.id, stagedAtMs: now() };
      return { ok: true, source: normalized };
    },

    resetPreference(): void {
      preferredSource = null;
      invalidatePendingSwitch();
      try {
        host.clearPreference?.();
      } catch {
        // Persistence errors must not break screen sharing.
      }
    },

    reportPermissionDenied(reason: string): void {
      invalidatePendingSwitch();
      pendingGrant = null;
      if (!host.isWindowDestroyed()) {
        try {
          host.notifyPermissionDenied?.(reason);
        } catch {
          // Renderer may be tearing down.
        }
      }
    },

    reportNeedsSourceChoice(sources: readonly DisplayMediaPickerSource[]): void {
      invalidatePendingSwitch();
      pendingGrant = null;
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
      // Stage as a pending grant until the renderer commits the track onto the WebRTC sender so
      // a failed switch never overwrites the still-running activeSource or preferredSource.
      pendingGrant = { source, explicitSwitch: details.explicitSwitch };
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
