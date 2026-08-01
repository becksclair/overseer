import { describe, expect, test } from "bun:test";
import { installCloseToTray, showDesktopWindow } from "./desktop-window-lifecycle";

function harness() {
  let beforeQuit: (() => void) | undefined;
  let close: ((event: { preventDefault(): void }) => void) | undefined;
  const calls: string[] = [];
  let minimized = false;
  const application = {
    on(_event: "before-quit", listener: () => void) {
      beforeQuit = listener;
    },
  };
  const window = {
    focus: () => calls.push("focus"),
    hide: () => calls.push("hide"),
    isDestroyed: () => false,
    isMinimized: () => minimized,
    on(_event: "close", listener: (event: { preventDefault(): void }) => void) {
      close = listener;
    },
    restore: () => calls.push("restore"),
    show: () => calls.push("show"),
  };
  return {
    application,
    calls,
    close: () => close?.({ preventDefault: () => calls.push("prevent-default") }),
    quit: () => beforeQuit?.(),
    setMinimized: (value: boolean) => {
      minimized = value;
    },
    window,
  };
}

describe("desktop close-to-tray lifecycle", () => {
  test("hides instead of closing until the application explicitly quits", () => {
    const state = harness();
    installCloseToTray(state.application, state.window);

    state.close();
    expect(state.calls).toEqual(["prevent-default", "hide"]);

    state.calls.length = 0;
    state.quit();
    state.close();
    expect(state.calls).toEqual([]);
  });

  test("restores and focuses the main window", () => {
    const state = harness();
    showDesktopWindow(state.window);
    expect(state.calls).toEqual(["show", "focus"]);

    state.calls.length = 0;
    state.setMinimized(true);
    showDesktopWindow(state.window);
    expect(state.calls).toEqual(["restore", "show", "focus"]);
  });
});
