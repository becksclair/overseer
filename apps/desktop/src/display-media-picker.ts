import {
  normalizeDisplayMediaPickerSources,
  toDisplayMediaPickerSource,
  type DisplayMediaPickerSource,
  type DisplayMediaSourceKind,
  type DisplayMediaSourceLike,
  type DisplayMediaSourcePreference,
} from "./desktop-host-policy.ts";
import type { ScreenSharePhase } from "./live-video-transport.ts";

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
  getSources(options: {
    types: Array<"screen" | "window">;
  }): Promise<readonly DisplayMediaSourceLike[]>;
  readPreference?: () => DisplayMediaSourcePreference | null;
  writePreference?: (preference: DisplayMediaSourcePreference) => void;
  clearPreference?: () => void;
  notifySourceGranted?: (source: DisplayMediaPickerSource) => void;
}

/**
 * Coordinates one-step ambient screen sharing and the optional "Switch source" picker in the
 * Electron main process:
 * - Tracks the user's remembered preferred display/window (persisted via optional store callbacks).
 * - Stages a strictly validated, one-shot `requestedSourceId` when the user picks a source via
 *   "Switch source", and remembers that choice once granted.
 * - Never allows a spoofed source ID to bypass fresh `desktopCapturer.getSources` validation.
 */
export function createMainDisplayMediaCoordinator(host: MainDisplayMediaCoordinatorHost) {
  let preferredSource: DisplayMediaSourcePreference | null = host.readPreference?.() ?? null;
  let pendingRequestedSourceId: string | null = null;
  let activeSource: DisplayMediaPickerSource | null = null;

  return {
    getPreferredSource(): DisplayMediaSourcePreference | null {
      return preferredSource;
    },

    getActiveSource(): DisplayMediaPickerSource | null {
      return activeSource;
    },

    consumeRequestedSourceId(): string | null {
      const requested = pendingRequestedSourceId;
      pendingRequestedSourceId = null;
      return requested;
    },

    cancelPendingSwitch(): void {
      pendingRequestedSourceId = null;
    },

    clearActiveSource(): void {
      activeSource = null;
      pendingRequestedSourceId = null;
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
        pendingRequestedSourceId = null;
        return { ok: false, reason: "Selected screen or window is no longer available." };
      }
      const normalized = toDisplayMediaPickerSource(matched);
      pendingRequestedSourceId = normalized.id;
      return { ok: true, source: normalized };
    },

    resetPreference(): void {
      preferredSource = null;
      pendingRequestedSourceId = null;
      try {
        host.clearPreference?.();
      } catch {
        // Persistence errors must not break screen sharing.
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

export interface RendererDisplayMediaSwitcherView {
  show(sources: readonly DisplayMediaPickerSource[], activeSourceId: string | null): void;
  renderSelection(selectedId: string | null, selected: DisplayMediaPickerSource | null): void;
  close(): void;
}

export interface RendererDisplayMediaSwitcherOptions {
  view: RendererDisplayMediaSwitcherView;
  onConfirmSource: (source: DisplayMediaPickerSource) => Promise<void> | void;
  onCancel?: () => void;
}

interface ActiveRendererSwitcherState {
  sources: readonly DisplayMediaPickerSource[];
  activeSourceId: string | null;
  selectedId: string | null;
}

/**
 * Pure state machine for the optional in-app "Switch source" dialog.
 * Cancelling closes cleanly and leaves any active screen share unchanged; confirming switches to
 * the explicitly selected display or window.
 */
export function createRendererDisplayMediaSwitcher(options: RendererDisplayMediaSwitcherOptions) {
  let active: ActiveRendererSwitcherState | null = null;

  return {
    open(
      sources: readonly DisplayMediaPickerSource[],
      activeSourceId: string | null = null,
    ): boolean {
      if (sources.length === 0) return false;
      active = {
        sources,
        activeSourceId,
        selectedId: null,
      };
      options.view.show(sources, activeSourceId);
      options.view.renderSelection(null, null);
      return true;
    },

    select(sourceId: string): DisplayMediaPickerSource | null {
      if (!active) return null;
      const chosen = active.sources.find((candidate) => candidate.id === sourceId) ?? null;
      if (!chosen) return null;
      active.selectedId = chosen.id;
      options.view.renderSelection(chosen.id, chosen);
      return chosen;
    },

    confirm(): DisplayMediaPickerSource | null {
      if (!active || !active.selectedId) return null;
      const chosen =
        active.sources.find((candidate) => candidate.id === active?.selectedId) ?? null;
      if (!chosen) return null;
      active = null;
      options.view.close();
      try {
        void Promise.resolve(options.onConfirmSource(chosen)).catch(() => {});
      } catch {
        // Confirm handler errors are handled inside the caller's live-video flow.
      }
      return chosen;
    },

    cancel(): boolean {
      if (!active) return false;
      active = null;
      options.view.close();
      options.onCancel?.();
      return true;
    },

    isOpen(): boolean {
      return active !== null;
    },

    selectedSource(): DisplayMediaPickerSource | null {
      if (!active || !active.selectedId) return null;
      return active.sources.find((candidate) => candidate.id === active?.selectedId) ?? null;
    },
  };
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
