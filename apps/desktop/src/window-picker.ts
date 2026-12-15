import type { WindowLookup } from "@overseer/protocol";
import type { MacEligibleWindow, MacWindowListResult } from "./mac-snapshot.ts";

export type WindowPickerView =
  | { status: string; canConfirm: false; busy?: boolean }
  | {
      windows: readonly MacEligibleWindow[];
      selectedKey: string | undefined;
      canConfirm: boolean;
    };

export function windowKey(win: Pick<MacEligibleWindow, "pid" | "id">): string {
  return `${win.pid}:${win.id}`;
}

// Window titles can be unavailable without a separate macOS grant. Two identical rows would
// make consent ambiguous, even though the OS can distinguish their window IDs.
function distinguishable(windows: MacEligibleWindow[]) {
  return windows.filter(
    (item) =>
      !windows.some(
        (other) =>
          other !== item &&
          item.bundleId === other.bundleId &&
          item.title === other.title &&
          item.ownerName === other.ownerName,
      ),
  );
}

/**
 * Explicit one-window consent picker state machine for local Mac `/look`.
 * Never auto-selects a first window, requires fresh selection per open/refresh,
 * emits no title in the returned lookup target, and fails closed on cancel,
 * Escape, reconnect, session switch, or composer edits.
 */
export function windowPicker(io: {
  listWindows(): Promise<MacWindowListResult>;
  scope(): string | undefined;
  render(view: WindowPickerView): void;
  show(): void;
  close(): void;
}) {
  let request = 0;
  let scope: string | undefined;
  let windows: readonly MacEligibleWindow[] = [];
  let selectedKey: string | undefined;
  let resolvePending: ((value: WindowLookup | undefined) => void) | undefined;

  function settle(result: WindowLookup | undefined) {
    request++;
    scope = undefined;
    windows = [];
    selectedKey = undefined;
    const resolve = resolvePending;
    resolvePending = undefined;
    io.close();
    resolve?.(result);
  }

  function cancel() {
    if (scope === undefined && !resolvePending) return;
    settle(undefined);
  }

  function current() {
    if (scope === undefined) return false;
    if (io.scope() === scope) return true;
    cancel();
    return false;
  }

  async function refresh() {
    if (!current()) return;
    const seq = ++request;
    windows = [];
    selectedKey = undefined;
    io.render({ status: "Listing eligible windows…", canConfirm: false, busy: true });
    try {
      const result = await io.listWindows();
      if (request !== seq || !current()) return;
      if (result.status !== "ok") {
        io.render({
          status: result.message || "Could not list eligible windows.",
          canConfirm: false,
        });
        return;
      }
      windows = distinguishable(result.windows);
      if (windows.length === 0) {
        io.render({
          status: result.windows.length
            ? "Several windows look identical. Leave just one visible and refresh."
            : "No eligible windows are available to share right now.",
          canConfirm: false,
        });
        return;
      }
      selectedKey = undefined;
      io.render({ windows, selectedKey: undefined, canConfirm: false });
    } catch {
      if (request === seq && current()) {
        io.render({
          status: "Could not list eligible windows.",
          canConfirm: false,
        });
      }
    }
  }

  function open(): Promise<WindowLookup | undefined> {
    if (scope !== undefined || resolvePending) return Promise.resolve(undefined);
    const activeScope = io.scope();
    if (activeScope === undefined) return Promise.resolve(undefined);
    scope = activeScope;
    windows = [];
    selectedKey = undefined;
    return new Promise<WindowLookup | undefined>((resolve) => {
      resolvePending = resolve;
      io.show();
      void refresh();
    });
  }

  function select(key: string) {
    if (!current()) return;
    if (!windows.some((win) => windowKey(win) === key)) return;
    selectedKey = key;
    io.render({ windows, selectedKey, canConfirm: true });
  }

  async function confirm(): Promise<WindowLookup | undefined> {
    if (!current() || !selectedKey) return undefined;
    const chosen = windows.find((win) => windowKey(win) === selectedKey);
    if (!chosen) return undefined;
    const seq = ++request;
    windows = [];
    selectedKey = undefined;
    io.render({ status: "Checking the selected window…", canConfirm: false, busy: true });
    const latest = await io.listWindows().catch(() => undefined);
    if (seq !== request || !current()) return;
    if (
      latest?.status !== "ok" ||
      !distinguishable(latest.windows).some(
        (win) =>
          windowKey(win) === windowKey(chosen) &&
          win.bundleId === chosen.bundleId &&
          win.ownerName === chosen.ownerName &&
          win.title === chosen.title,
      )
    ) {
      io.render({ status: "The window changed. Refresh and choose again.", canConfirm: false });
      return;
    }
    const target: WindowLookup = {
      pid: chosen.pid,
      windowId: chosen.id,
      bundleId: chosen.bundleId,
    };
    settle(target);
    return target;
  }

  return {
    open,
    refresh,
    select,
    confirm,
    cancel,
    current,
    isOpen: () => scope !== undefined,
  };
}
