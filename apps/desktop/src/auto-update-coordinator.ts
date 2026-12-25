import type { MacUpdateState } from "./mac-release-updater.ts";

export type DesktopIdleSnapshot = {
  /** True when no voice call, task, approval, question, modal dialog, live phone call, or unsaved composer draft is active. */
  idle: boolean;
  /** True when a settings/devices/phone-line/plugins/sessions drawer is currently open. */
  panelOpen: boolean;
  /** Optional diagnostic reason while busy. */
  busyReason?: string;
};

export type ReleaseUpdaterController = {
  check(): void;
  install(): Promise<void>;
  getState(): MacUpdateState | undefined;
};

export const AUTO_UPDATE_HIDDEN_IDLE_DELAY_MS = 10_000;
export const AUTO_UPDATE_VISIBLE_IDLE_DELAY_MS = 30_000;
export const AUTO_UPDATE_DAEMON_BUSY_RETRY_MS = 30_000;
export const AUTO_UPDATE_MIN_CHECK_INTERVAL_MS = 2 * 60 * 1000;
export const AUTO_UPDATE_DAEMON_RECENT_HTTP_MS = 60_000;
export const RELEASE_UPDATE_POLL_INTERVAL_MS = 10 * 60 * 1000;

/** Formats a desktop or Android version string as a compact `vX.Y.Z` header label. */
export function formatAppVersionLabel(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  if (/^v/i.test(trimmed)) return `v${trimmed.slice(1)}`;
  if (/^dev(elopment)?$/i.test(trimmed)) return "dev";
  return `v${trimmed}`;
}

/**
 * Validates responses from bundled `overseerd` (`/v1/phone-line/active-call` and
 * `/v1/android/devices/activity`) before restarting the desktop app that owns the daemon.
 * Fails closed on missing/malformed responses so that an active phone call, a mobile session, or
 * work and cards of any other device are never interrupted.
 */
export function isDaemonActivityIdle(
  activeCallBody: unknown,
  deviceActivityBody: unknown,
  recentWindowMs = AUTO_UPDATE_DAEMON_RECENT_HTTP_MS,
): boolean {
  if (!activeCallBody || typeof activeCallBody !== "object") return false;
  if ((activeCallBody as { active?: unknown }).active !== false) return false;

  if (!deviceActivityBody || typeof deviceActivityBody !== "object") return false;
  const activity = deviceActivityBody as {
    nowMs?: unknown;
    devices?: unknown;
    losesWork?: unknown;
  };
  if (activity.losesWork !== false) return false;
  if (typeof activity.nowMs !== "number" || !Number.isFinite(activity.nowMs)) return false;
  if (!Array.isArray(activity.devices)) return false;

  for (const entry of activity.devices) {
    if (!entry || typeof entry !== "object") return false;
    const device = entry as { connected?: unknown; lastHttpAtMs?: unknown };
    if (device.connected === true) return false;
    if (
      typeof device.lastHttpAtMs === "number" &&
      Number.isFinite(device.lastHttpAtMs) &&
      activity.nowMs - device.lastHttpAtMs < recentWindowMs
    ) {
      return false;
    }
  }
  return true;
}

export function isValidDesktopIdleSnapshot(raw: unknown): raw is DesktopIdleSnapshot {
  if (!raw || typeof raw !== "object") return false;
  const record = raw as Record<string, unknown>;
  if (typeof record.idle !== "boolean" || typeof record.panelOpen !== "boolean") return false;
  if (record.busyReason !== undefined && typeof record.busyReason !== "string") return false;
  return true;
}

export type AutoUpdateCoordinatorOptions = {
  checkForUpdates: () => void;
  installUpdate: () => Promise<void> | void;
  isDaemonIdle?: () => Promise<boolean>;
  hiddenIdleDelayMs?: number;
  visibleIdleDelayMs?: number;
  daemonBusyRetryMs?: number;
  minCheckIntervalMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  log?: (message: string) => void;
};

/**
 * Coordinates automatic background update restarts once a release update is downloaded (`ready`)
 * and both the desktop renderer and (when desktop-owned) bundled `overseerd` are completely idle.
 */
export function createAutoUpdateCoordinator(options: AutoUpdateCoordinatorOptions) {
  const hiddenIdleDelayMs = options.hiddenIdleDelayMs ?? AUTO_UPDATE_HIDDEN_IDLE_DELAY_MS;
  const visibleIdleDelayMs = options.visibleIdleDelayMs ?? AUTO_UPDATE_VISIBLE_IDLE_DELAY_MS;
  const daemonBusyRetryMs = options.daemonBusyRetryMs ?? AUTO_UPDATE_DAEMON_BUSY_RETRY_MS;
  const minCheckIntervalMs = options.minCheckIntervalMs ?? AUTO_UPDATE_MIN_CHECK_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
  const log = options.log ?? ((message) => console.info(message));

  let updateState: MacUpdateState | undefined;
  let rendererIdle: DesktopIdleSnapshot = {
    idle: false,
    panelOpen: false,
    busyReason: "initializing",
  };
  let windowHidden = false;
  let idleSinceMs: number | undefined;
  let daemonRetryNotBeforeMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledFireAtMs: number | undefined;
  let generation = 0;
  let checkingDaemon = false;
  let installing = false;
  let disposed = false;
  let lastCheckRequestMs = -Infinity;

  function cancelTimer() {
    if (timer !== undefined) {
      clearTimer(timer);
      timer = undefined;
      scheduledFireAtMs = undefined;
    }
  }

  function isEligibleForAutoInstall(): boolean {
    if (disposed || installing) return false;
    if (updateState !== "ready") return false;
    if (!rendererIdle.idle) return false;
    if (rendererIdle.panelOpen && !windowHidden) return false;
    return true;
  }

  function scheduleAt(targetMs: number) {
    const currentMs = now();
    const clampedTargetMs = Math.max(currentMs, targetMs);
    if (timer !== undefined && scheduledFireAtMs === clampedTargetMs) {
      return;
    }
    cancelTimer();
    const expectedGeneration = generation;
    scheduledFireAtMs = clampedTargetMs;
    timer = setTimer(
      () => {
        timer = undefined;
        scheduledFireAtMs = undefined;
        void attemptInstall(expectedGeneration);
      },
      Math.max(0, clampedTargetMs - currentMs),
    );
  }

  function reconcile(resetIdleClock = false) {
    if (!isEligibleForAutoInstall()) {
      generation += 1;
      idleSinceMs = undefined;
      cancelTimer();
      return;
    }
    const currentMs = now();
    if (resetIdleClock || idleSinceMs === undefined) {
      idleSinceMs = currentMs;
    }
    if (checkingDaemon) return;
    const requiredDelayMs = windowHidden ? hiddenIdleDelayMs : visibleIdleDelayMs;
    const idleTargetMs = idleSinceMs + requiredDelayMs;
    const targetMs =
      daemonRetryNotBeforeMs !== undefined && daemonRetryNotBeforeMs > idleTargetMs
        ? daemonRetryNotBeforeMs
        : idleTargetMs;
    scheduleAt(targetMs);
  }

  async function attemptInstall(expectedGeneration: number) {
    if (expectedGeneration !== generation || !isEligibleForAutoInstall() || checkingDaemon) return;
    if (options.isDaemonIdle) {
      checkingDaemon = true;
      let daemonIdle = false;
      try {
        daemonIdle = await options.isDaemonIdle();
      } catch {
        daemonIdle = false;
      } finally {
        checkingDaemon = false;
      }
      if (expectedGeneration !== generation) {
        if (isEligibleForAutoInstall()) reconcile(false);
        return;
      }
      if (!isEligibleForAutoInstall()) return;
      if (!daemonIdle) {
        log(
          "Overseer auto-update deferred: bundled daemon has an active call, device session or work",
        );
        daemonRetryNotBeforeMs = now() + daemonBusyRetryMs;
        reconcile(false);
        return;
      }
    }
    if (expectedGeneration !== generation || !isEligibleForAutoInstall()) return;
    installing = true;
    daemonRetryNotBeforeMs = undefined;
    cancelTimer();
    log(
      `Overseer auto-update: restarting to apply update (${windowHidden ? "window hidden" : "idle"})`,
    );
    try {
      await options.installUpdate();
    } catch {
      installing = false;
      daemonRetryNotBeforeMs = now() + daemonBusyRetryMs;
      reconcile(true);
    }
  }

  return {
    setUpdateState(next: MacUpdateState) {
      updateState = next;
      if (next !== "ready") {
        generation += 1;
        idleSinceMs = undefined;
        daemonRetryNotBeforeMs = undefined;
        cancelTimer();
        return;
      }
      reconcile(false);
    },

    setRendererIdle(next: DesktopIdleSnapshot) {
      const wasEligible = isEligibleForAutoInstall();
      rendererIdle = { ...next };
      const nowEligible = isEligibleForAutoInstall();
      reconcile(!wasEligible && nowEligible);
    },

    setWindowHidden(hidden: boolean) {
      if (windowHidden === hidden) return;
      const wasEligible = isEligibleForAutoInstall();
      windowHidden = hidden;
      const nowEligible = isEligibleForAutoInstall();
      if (!hidden) {
        generation += 1;
        cancelTimer();
        reconcile(true);
        return;
      }
      reconcile(!wasEligible && nowEligible);
    },

    /** Called on keyboard/pointer input inside a visible window to defer visible-mode restarts. */
    noteUserActivity() {
      if (windowHidden || !isEligibleForAutoInstall()) return;
      generation += 1;
      cancelTimer();
      reconcile(true);
    },

    /** Triggers a throttled background update check (for hide/minimize/resume events). */
    requestOpportunisticCheck() {
      if (disposed || installing) return;
      if (updateState === "checking" || updateState === "downloading" || updateState === "ready") {
        return;
      }
      const currentMs = now();
      if (currentMs - lastCheckRequestMs < minCheckIntervalMs) return;
      lastCheckRequestMs = currentMs;
      options.checkForUpdates();
    },

    dispose() {
      disposed = true;
      generation += 1;
      cancelTimer();
    },
  };
}
