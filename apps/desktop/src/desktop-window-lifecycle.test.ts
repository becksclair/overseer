import { describe, expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  installBubbleFocusSync,
  installCloseToTray,
  showDesktopWindow,
} from "./desktop-window-lifecycle";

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
  test.each(["desktop", "bubble"])("stops pending hide work when the %s closes first", (first) => {
    jest.useFakeTimers();
    try {
      const desktop = Object.assign(new EventEmitter(), {
        webContents: new EventEmitter(),
        isFocused: jest.fn(() => false),
      });
      const bubble = { webContents: new EventEmitter() };
      const update = jest.fn();
      installBubbleFocusSync(desktop, bubble, update);

      desktop.emit("hide");
      jest.advanceTimersByTime(150);
      expect(update).toHaveBeenCalledWith(false);
      desktop.emit("blur");
      desktop.emit("focus");
      jest.advanceTimersByTime(150);
      expect(update.mock.calls).toEqual([[false], [true]]);

      desktop.emit("hide");
      jest.advanceTimersByTime(119);
      (first === "bubble" ? bubble : desktop).webContents.emit("destroyed");
      jest.advanceTimersByTime(150);
      desktop.emit("show");
      desktop.emit("blur");
      jest.advanceTimersByTime(150);
      expect(desktop.isFocused).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  test("hides instead of closing until the application explicitly quits", () => {
    const state = harness();
    installCloseToTray(state.application, state.window, () =>
      state.calls.push("interrupt-dictation"),
    );

    state.close();
    expect(state.calls).toEqual(["prevent-default", "interrupt-dictation", "hide"]);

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

  test("treats minimize and restore as blur and focus updates for the voice bubble", () => {
    jest.useFakeTimers();
    try {
      let focused = true;
      const desktop = Object.assign(new EventEmitter(), {
        webContents: new EventEmitter(),
        isFocused: () => focused,
      });
      const bubble = { webContents: new EventEmitter() };
      const update = jest.fn();
      installBubbleFocusSync(desktop, bubble, update);

      focused = false;
      desktop.emit("minimize");
      jest.advanceTimersByTime(150);
      expect(update).toHaveBeenLastCalledWith(false);

      focused = true;
      desktop.emit("restore");
      expect(update).toHaveBeenLastCalledWith(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
