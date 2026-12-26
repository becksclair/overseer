/**
 * Shared UI state and keyboard shortcut handling for Analysis Mode across Desktop, Android, and iPadOS.
 *
 * The controller owns only presentation: it mirrors the active flag onto the root element and
 * banner/pill, exposes an accessible toggle button, and routes user actions to the callbacks
 * supplied by the host app. It never decides on its own whether a call is running.
 */
import { leavesNoFocus } from "./leaving-focus.ts";

export type AnalysisModeUiState = {
  active: boolean;
  callRunning: boolean;
  busy: boolean;
};

export type AnalysisModeShortcutEvent = {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
};

function tagNameOf(target: EventTarget | null | undefined): string {
  if (!target || typeof target !== "object") return "";
  const element = target as { tagName?: unknown; nodeName?: unknown };
  if (typeof element.tagName === "string") return element.tagName.toUpperCase();
  if (typeof element.nodeName === "string") return element.nodeName.toUpperCase();
  return "";
}

function isEditableTarget(target: EventTarget | null | undefined): boolean {
  const tag = tagNameOf(target);
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target && typeof target === "object") {
    const element = target as { isContentEditable?: unknown };
    if (element.isContentEditable === true) return true;
  }
  return false;
}

/**
 * Returns true for Cmd+Shift+A / Ctrl+Shift+A (outside text inputs) or
 * Cmd+Alt+Shift+A / Ctrl+Alt+Shift+A (anywhere) to toggle Analysis Mode.
 */
export function isAnalysisModeShortcut(event: AnalysisModeShortcutEvent): boolean {
  if (event.repeat || event.defaultPrevented) return false;
  const isKeyA =
    event.code === "KeyA" || (typeof event.key === "string" && event.key.toLowerCase() === "a");
  if (!isKeyA) return false;
  if (!event.shiftKey) return false;
  if (!event.metaKey && !event.ctrlKey) return false;
  if (event.altKey) return true;
  return !isEditableTarget(event.target);
}

export interface AnalysisModeElements {
  root: HTMLElement; // e.g. document.documentElement (sets data-analysis-mode)
  pill: HTMLElement; // active ANALYSIS MODE status banner/pill
  toggleButton: HTMLButtonElement; // toggle enter/exit button
  /** Keeps the toggle in place between calls. */
  showWhenIdle?: boolean;
  inspectButton?: HTMLButtonElement; // optional expand/collapse button for visual companion
  exitButton?: HTMLButtonElement; // explicit Exit button inside pill
  forgetButton?: HTMLButtonElement; // explicit Exit & forget button inside pill
  liveRegion?: HTMLElement; // screen-reader role="status" aria-live="polite"
}

export interface AnalysisModeCallbacks {
  /**
   * Start a voice call, or join one that is still connecting. Analysis opens once it runs.
   * Return false after telling the user why a call cannot start.
   */
  onStartCall?: () => boolean;
  onEnter: () => Promise<void> | void;
  onExit: (options: { forget: boolean }) => Promise<void> | void;
  onInspectToggle?: () => void;
}

export interface AnalysisModeController {
  getState(): AnalysisModeUiState;
  setActive(active: boolean): void;
  setCallRunning(running: boolean): void;
  /** The call that was going to open Analysis failed or ended. Later calls start normally. */
  dropPendingEntry(): void;
  setCompanionExpanded(expanded: boolean): void;
  toggle(): Promise<void>;
  /** Leave Analysis Mode from another control. Rejects when the call refuses the change. */
  exit(options: { forget: boolean }): Promise<void>;
  handleKeydown(event: AnalysisModeShortcutEvent & { preventDefault?: () => void }): boolean;
  dispose(): void;
}

export function createAnalysisModeController(
  elements: AnalysisModeElements,
  callbacks: AnalysisModeCallbacks,
): AnalysisModeController {
  const { root, pill, toggleButton, inspectButton, exitButton, forgetButton, liveRegion } =
    elements;
  const state: AnalysisModeUiState = { active: false, callRunning: false, busy: false };
  let companionExpanded = false;
  let callEpoch = 0;
  let pendingEntry = false;

  const announce = (message: string) => {
    if (liveRegion) liveRegion.textContent = message;
  };

  const render = () => {
    const { active, callRunning, busy } = state;

    if (active) root.dataset.analysisMode = "true";
    else delete root.dataset.analysisMode;

    const wasPillFocused =
      !active &&
      typeof document !== "undefined" &&
      document.activeElement !== null &&
      typeof pill.contains === "function" &&
      pill.contains(document.activeElement);

    pill.hidden = !active;

    toggleButton.hidden = !callRunning && !elements.showWhenIdle;
    toggleButton.disabled = busy || (!callRunning && !callbacks.onStartCall);
    if (!callRunning && !busy) toggleButton.dataset.idle = "true";
    else delete toggleButton.dataset.idle;
    toggleButton.setAttribute("aria-pressed", String(active));
    toggleButton.setAttribute("aria-label", active ? "Exit analysis" : "Analysis");
    toggleButton.title = pendingEntry
      ? "Analysis opens when the call connects"
      : !callRunning
        ? "Open Analysis Mode in a voice call"
        : active
          ? "Exit Analysis Mode"
          : "Enter Analysis Mode";
    toggleButton.dataset.state = active ? "active" : "inactive";
    if (busy) toggleButton.setAttribute("aria-busy", "true");
    else toggleButton.removeAttribute("aria-busy");

    const actionsEnabled = callRunning && !busy;
    if (inspectButton) {
      inspectButton.disabled = !actionsEnabled || !active;
      inspectButton.setAttribute("aria-expanded", String(active && companionExpanded));
      inspectButton.dataset.expanded = active && companionExpanded ? "true" : "false";
    }
    if (exitButton) exitButton.disabled = !actionsEnabled;
    if (forgetButton) forgetButton.disabled = !actionsEnabled;

    if (wasPillFocused && !toggleButton.hidden && !toggleButton.disabled) {
      toggleButton.focus?.();
    }
  };

  const setActive = (active: boolean) => {
    if (!active) companionExpanded = false;
    if (state.active === active) {
      render();
      return;
    }
    state.active = active;
    announce(active ? "Analysis mode active." : "Analysis mode exited.");
    render();
  };

  const setCompanionExpanded = (expanded: boolean) => {
    companionExpanded = expanded && state.active;
    render();
  };

  const setCallRunning = (running: boolean) => {
    if (state.callRunning !== running) callEpoch += 1;
    state.callRunning = running;
    if (!running && state.active) {
      state.active = false;
      announce("Analysis mode exited.");
    }
    if (running && pendingEntry) {
      pendingEntry = false;
      state.busy = false;
      if (!state.active) void toggle().catch(() => undefined);
    }
    render();
  };

  const dropPendingEntry = () => {
    if (!pendingEntry) return;
    pendingEntry = false;
    state.busy = false;
    announce("");
    render();
  };

  const enterWithCall = () => {
    if (!callbacks.onStartCall) return;
    pendingEntry = true;
    state.busy = true;
    announce("Connecting. Analysis opens with the call.");
    render();
    if (!callbacks.onStartCall()) dropPendingEntry();
  };

  const toggle = async () => {
    if (state.busy) return;
    if (!state.callRunning) return enterWithCall();
    const startedEpoch = callEpoch;
    state.busy = true;
    render();
    try {
      if (state.active) {
        await callbacks.onExit({ forget: false });
        if (callEpoch === startedEpoch) setActive(false);
      } else {
        await callbacks.onEnter();
        if (state.callRunning && callEpoch === startedEpoch) setActive(true);
      }
    } finally {
      state.busy = false;
      render();
    }
  };

  const exitWith = async (forget: boolean) => {
    if (state.busy || !state.callRunning || !state.active) return;
    const startedEpoch = callEpoch;
    const restoreFocus = typeof document !== "undefined" && leavesNoFocus(pill);
    state.busy = true;
    render();
    try {
      await callbacks.onExit({ forget });
      if (callEpoch === startedEpoch) setActive(false);
    } finally {
      state.busy = false;
      render();
      // The owner can be writing by the time the answer comes.
      const isLost = restoreFocus && leavesNoFocus(pill);
      if (isLost && !state.active && !toggleButton.hidden && !toggleButton.disabled) {
        toggleButton.focus?.();
      }
    }
  };

  const handleKeydown = (
    event: AnalysisModeShortcutEvent & { preventDefault?: () => void },
  ): boolean => {
    if (!state.callRunning || state.busy) return false;
    if (!isAnalysisModeShortcut(event)) return false;
    event.preventDefault?.();
    void toggle().catch(() => undefined);
    return true;
  };

  const handleToggleClick = () => {
    void toggle().catch(() => undefined);
  };
  const handleInspectClick = () => {
    if (!state.active || !state.callRunning || state.busy) return;
    callbacks.onInspectToggle?.();
  };
  const handleExitClick = () => {
    void exitWith(false).catch(() => undefined);
  };
  const handleForgetClick = () => {
    void exitWith(true).catch(() => undefined);
  };

  toggleButton.addEventListener("click", handleToggleClick);
  inspectButton?.addEventListener("click", handleInspectClick);
  exitButton?.addEventListener("click", handleExitClick);
  forgetButton?.addEventListener("click", handleForgetClick);

  render();

  return {
    getState: () => ({ ...state }),
    setActive,
    setCallRunning,
    dropPendingEntry,
    setCompanionExpanded,
    toggle,
    exit: ({ forget }) => exitWith(forget),
    handleKeydown,
    dispose() {
      toggleButton.removeEventListener("click", handleToggleClick);
      inspectButton?.removeEventListener("click", handleInspectClick);
      exitButton?.removeEventListener("click", handleExitClick);
      forgetButton?.removeEventListener("click", handleForgetClick);
    },
  };
}
