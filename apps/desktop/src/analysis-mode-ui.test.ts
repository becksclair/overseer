import { describe, expect, test } from "bun:test";
import {
  createAnalysisModeController,
  requireAnalysisState,
  isAnalysisModeShortcut,
  validateDesktopAnalysisSelectMessage,
  type AnalysisModeCallbacks,
  type AnalysisModeElements,
  type AnalysisModeShortcutEvent,
} from "./analysis-mode-ui.ts";

type Listener = (event?: unknown) => void;

class FakeElement {
  hidden = false;
  disabled = false;
  title = "";
  textContent = "";
  dataset: Record<string, string | undefined> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, Set<Listener>>();

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener) {
    const existing = this.listeners.get(type) ?? new Set<Listener>();
    existing.add(listener);
    this.listeners.set(type, existing);
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(type: string, event?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function createHarness(overrides?: {
  onEnter?: () => Promise<void> | void;
  onExit?: (options: { forget: boolean }) => Promise<void> | void;
}) {
  const root = new FakeElement();
  const pill = new FakeElement();
  const toggleButton = new FakeElement();
  const exitButton = new FakeElement();
  const forgetButton = new FakeElement();
  const liveRegion = new FakeElement();

  const elements: AnalysisModeElements = {
    root: root as unknown as HTMLElement,
    pill: pill as unknown as HTMLElement,
    toggleButton: toggleButton as unknown as HTMLButtonElement,
    exitButton: exitButton as unknown as HTMLButtonElement,
    forgetButton: forgetButton as unknown as HTMLButtonElement,
    liveRegion: liveRegion as unknown as HTMLElement,
  };

  const calls: string[] = [];
  const callbacks: AnalysisModeCallbacks = {
    onEnter:
      overrides?.onEnter ??
      (() => {
        calls.push("enter");
      }),
    onExit:
      overrides?.onExit ??
      ((options) => {
        calls.push(options.forget ? "exit:forget" : "exit");
      }),
  };

  const controller = createAnalysisModeController(elements, callbacks);
  return {
    root,
    pill,
    toggleButton,
    exitButton,
    forgetButton,
    liveRegion,
    calls,
    controller,
  };
}

const shortcut = (overrides: Partial<AnalysisModeShortcutEvent> = {}) => ({
  key: "a",
  shiftKey: true,
  metaKey: true,
  ...overrides,
});

describe("isAnalysisModeShortcut", () => {
  test("matches Cmd+Shift+A on macOS and Ctrl+Shift+A on Linux/Windows", () => {
    expect(isAnalysisModeShortcut(shortcut())).toBe(true);
    expect(isAnalysisModeShortcut({ key: "a", shiftKey: true, ctrlKey: true })).toBe(true);
    expect(isAnalysisModeShortcut({ key: "A", shiftKey: true, metaKey: true })).toBe(true);
    expect(isAnalysisModeShortcut({ key: "A", shiftKey: true, ctrlKey: true })).toBe(true);
  });

  test("rejects missing modifiers or wrong key", () => {
    expect(isAnalysisModeShortcut({ key: "a" })).toBe(false);
    expect(isAnalysisModeShortcut({ key: "a", shiftKey: true })).toBe(false);
    expect(isAnalysisModeShortcut({ key: "a", metaKey: true })).toBe(false);
    expect(isAnalysisModeShortcut({ key: "b", shiftKey: true, metaKey: true })).toBe(false);
    expect(isAnalysisModeShortcut({ key: "A", shiftKey: true, altKey: true })).toBe(false);
  });

  test("ignores repeated and already-handled events", () => {
    expect(isAnalysisModeShortcut(shortcut({ repeat: true }))).toBe(false);
    expect(isAnalysisModeShortcut(shortcut({ defaultPrevented: true }))).toBe(false);
  });

  test("Cmd/Ctrl+Shift+A is ignored inside editable elements", () => {
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "textarea" },
      { tagName: "SELECT" },
      { isContentEditable: true },
    ]) {
      expect(isAnalysisModeShortcut(shortcut({ target: target as unknown as EventTarget }))).toBe(
        false,
      );
      expect(
        isAnalysisModeShortcut({
          key: "a",
          shiftKey: true,
          ctrlKey: true,
          target: target as unknown as EventTarget,
        }),
      ).toBe(false);
    }
  });

  test("Cmd/Ctrl+Alt+Shift+A works anywhere, even inside editable elements", () => {
    for (const target of [
      { tagName: "INPUT" },
      { tagName: "TEXTAREA" },
      { isContentEditable: true },
    ]) {
      expect(
        isAnalysisModeShortcut(
          shortcut({ altKey: true, target: target as unknown as EventTarget }),
        ),
      ).toBe(true);
      expect(
        isAnalysisModeShortcut({
          key: "A",
          shiftKey: true,
          ctrlKey: true,
          altKey: true,
          target: target as unknown as EventTarget,
        }),
      ).toBe(true);
    }
    expect(
      isAnalysisModeShortcut(
        shortcut({ altKey: true, target: { tagName: "DIV" } as unknown as EventTarget }),
      ),
    ).toBe(true);
    // macOS Option+Shift+A yields key="Å" while code="KeyA".
    expect(
      isAnalysisModeShortcut({
        key: "Å",
        code: "KeyA",
        shiftKey: true,
        metaKey: true,
        altKey: true,
        target: { tagName: "INPUT" } as unknown as EventTarget,
      }),
    ).toBe(true);
  });
});

describe("createAnalysisModeController", () => {
  test("starts idle with hidden pill and hidden toggle button", () => {
    const { controller, root, pill, toggleButton, exitButton, forgetButton, liveRegion } =
      createHarness();

    expect(controller.getState()).toEqual({ active: false, callRunning: false, busy: false });
    expect(root.dataset.analysisMode).toBeUndefined();
    expect(pill.hidden).toBe(true);
    expect(toggleButton.hidden).toBe(true);
    expect(toggleButton.disabled).toBe(true);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
    expect(toggleButton.getAttribute("aria-label")).toBe("Analysis");
    expect(exitButton.disabled).toBe(true);
    expect(forgetButton.disabled).toBe(true);
    expect(liveRegion.textContent).toBe("");
  });

  test("shows toggle during a call and activates with root attribute, pill, and announcement", () => {
    const { controller, root, pill, toggleButton, exitButton, forgetButton, liveRegion } =
      createHarness();

    controller.setCallRunning(true);
    expect(controller.getState().callRunning).toBe(true);
    expect(toggleButton.hidden).toBe(false);
    expect(toggleButton.disabled).toBe(false);
    expect(toggleButton.getAttribute("aria-label")).toBe("Analysis");
    expect(pill.hidden).toBe(true);

    controller.setActive(true);
    expect(root.dataset.analysisMode).toBe("true");
    expect(pill.hidden).toBe(false);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("true");
    expect(toggleButton.getAttribute("aria-label")).toBe("Exit analysis");
    expect(toggleButton.disabled).toBe(false);
    expect(exitButton.disabled).toBe(false);
    expect(forgetButton.disabled).toBe(false);
    expect(liveRegion.textContent).toBe("Analysis mode active.");

    // Repeating the same state does not re-announce.
    liveRegion.textContent = "";
    controller.setActive(true);
    expect(liveRegion.textContent).toBe("");
  });

  test("exits cleanly and announces exit once", () => {
    const { controller, root, pill, toggleButton, liveRegion } = createHarness();
    controller.setCallRunning(true);
    controller.setActive(true);
    liveRegion.textContent = "";

    controller.setActive(false);
    expect(root.dataset.analysisMode).toBeUndefined();
    expect(pill.hidden).toBe(true);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("false");
    expect(toggleButton.getAttribute("aria-label")).toBe("Analysis");
    expect(toggleButton.hidden).toBe(false);
    expect(liveRegion.textContent).toBe("Analysis mode exited.");
  });

  test("ending the call clears active state and hides the badge", () => {
    const { controller, root, pill, toggleButton, exitButton, forgetButton, liveRegion } =
      createHarness();
    controller.setCallRunning(true);
    controller.setActive(true);
    liveRegion.textContent = "";

    controller.setCallRunning(false);
    expect(controller.getState()).toEqual({ active: false, callRunning: false, busy: false });
    expect(root.dataset.analysisMode).toBeUndefined();
    expect(pill.hidden).toBe(true);
    expect(toggleButton.hidden).toBe(true);
    expect(toggleButton.disabled).toBe(true);
    expect(exitButton.disabled).toBe(true);
    expect(forgetButton.disabled).toBe(true);
    expect(liveRegion.textContent).toBe("Analysis mode exited.");
  });

  test("toggle calls onEnter when inactive and onExit({ forget: false }) when active", async () => {
    const { controller, calls, toggleButton } = createHarness();
    controller.setCallRunning(true);

    await controller.toggle();
    expect(calls).toEqual(["enter"]);
    expect(controller.getState().active).toBe(true);
    expect(toggleButton.getAttribute("aria-pressed")).toBe("true");

    await controller.toggle();
    expect(calls).toEqual(["enter", "exit"]);
    expect(controller.getState().active).toBe(false);
  });

  test("forgetButton exits with forget: true and exitButton exits without forgetting", async () => {
    const { controller, calls, exitButton, forgetButton } = createHarness();
    controller.setCallRunning(true);
    controller.setActive(true);

    exitButton.dispatch("click");
    await Promise.resolve();
    // allow the async handler to settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["exit"]);
    expect(controller.getState().active).toBe(false);

    controller.setActive(true);
    forgetButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["exit", "exit:forget"]);
    expect(controller.getState().active).toBe(false);
  });

  test("toggle click listener enters and exits", async () => {
    const { controller, calls, toggleButton } = createHarness();
    controller.setCallRunning(true);

    toggleButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["enter"]);
    expect(controller.getState().active).toBe(true);

    toggleButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["enter", "exit"]);
    expect(controller.getState().active).toBe(false);
  });

  test("busy guard blocks re-entry until the in-flight callback resolves", async () => {
    let resolveEnter!: () => void;
    const { controller, calls, toggleButton, exitButton, forgetButton, root, pill } = createHarness(
      {
        onEnter: () =>
          new Promise<void>((resolve) => {
            calls.push("enter");
            resolveEnter = resolve;
          }),
      },
    );
    controller.setCallRunning(true);

    const pending = controller.toggle();
    expect(controller.getState().busy).toBe(true);
    await Promise.resolve();
    expect(controller.getState().busy).toBe(true);
    expect(toggleButton.disabled).toBe(true);
    expect(exitButton.disabled).toBe(true);
    expect(forgetButton.disabled).toBe(true);

    // A second toggle while busy is ignored.
    await controller.toggle();
    expect(calls).toEqual(["enter"]);

    resolveEnter();
    await pending;
    expect(controller.getState()).toEqual({ active: true, callRunning: true, busy: false });
    expect(root.dataset.analysisMode).toBe("true");
    expect(pill.hidden).toBe(false);
    expect(toggleButton.disabled).toBe(false);
  });

  test("a refused recording toggle cannot display the active banner", async () => {
    const { controller } = createHarness({
      onEnter: () => requireAnalysisState({ active: false }, true),
    });
    controller.setCallRunning(true);
    await expect(controller.toggle()).rejects.toThrow(/recording/);
    expect(controller.getState().active).toBe(false);
    expect(() => requireAnalysisState(undefined, true)).toThrow();
    requireAnalysisState({ active: true }, true);
  });

  test("busy resets in finally even when the callback rejects", async () => {
    const { controller, toggleButton } = createHarness({
      onEnter: () => Promise.reject(new Error("boom")),
    });
    controller.setCallRunning(true);

    await expect(controller.toggle()).rejects.toThrow("boom");
    expect(controller.getState()).toEqual({ active: false, callRunning: true, busy: false });
    expect(toggleButton.disabled).toBe(false);
  });

  test("stale onEnter resolution after a call ends and a new call starts does not activate the new call", async () => {
    let resolveEnter!: () => void;
    const harness = createHarness({
      onEnter: () =>
        new Promise<void>((resolve) => {
          harness.calls.push("enter");
          resolveEnter = resolve;
        }),
    });

    harness.controller.setCallRunning(true);
    const pending = harness.controller.toggle();
    harness.controller.setCallRunning(false);
    harness.controller.setCallRunning(true);

    resolveEnter();
    await pending;
    expect(harness.controller.getState()).toEqual({
      active: false,
      callRunning: true,
      busy: false,
    });
  });

  test("handleKeydown ignores shortcuts when no call is running or busy", async () => {
    let prevented = 0;
    const idle = createHarness();
    expect(
      idle.controller.handleKeydown({
        key: "a",
        shiftKey: true,
        metaKey: true,
        preventDefault: () => {
          prevented += 1;
        },
      }),
    ).toBe(false);
    expect(prevented).toBe(0);
    expect(idle.calls).toEqual([]);

    let resolveEnter!: () => void;
    const busy = createHarness({
      onEnter: () =>
        new Promise<void>((resolve) => {
          busy.calls.push("enter");
          resolveEnter = resolve;
        }),
    });
    busy.controller.setCallRunning(true);
    const pending = busy.controller.toggle();
    expect(
      busy.controller.handleKeydown({
        key: "a",
        shiftKey: true,
        metaKey: true,
        preventDefault: () => {
          prevented += 1;
        },
      }),
    ).toBe(false);
    expect(prevented).toBe(0);
    resolveEnter();
    await pending;
  });

  test("handleKeydown prevents default and toggles for a valid shortcut", async () => {
    const { controller, calls } = createHarness();
    controller.setCallRunning(true);
    let prevented = 0;

    const handled = controller.handleKeydown({
      key: "a",
      shiftKey: true,
      metaKey: true,
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(handled).toBe(true);
    expect(prevented).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["enter"]);
    expect(controller.getState().active).toBe(true);

    // Shortcut inside an editable field is ignored, but Alt variant works.
    const input = { tagName: "INPUT" } as unknown as EventTarget;
    expect(
      controller.handleKeydown({
        key: "a",
        shiftKey: true,
        metaKey: true,
        target: input,
        preventDefault: () => {
          prevented += 1;
        },
      }),
    ).toBe(false);
    expect(prevented).toBe(1);

    const altHandled = controller.handleKeydown({
      key: "A",
      shiftKey: true,
      ctrlKey: true,
      altKey: true,
      target: input,
      preventDefault: () => {
        prevented += 1;
      },
    });
    expect(altHandled).toBe(true);
    expect(prevented).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["enter", "exit"]);
    expect(controller.getState().active).toBe(false);
  });

  test("dispose removes button listeners", async () => {
    const { controller, calls, toggleButton, exitButton, forgetButton } = createHarness();
    controller.setCallRunning(true);
    controller.dispose();

    toggleButton.dispatch("click");
    exitButton.dispatch("click");
    forgetButton.dispatch("click");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([]);
    expect(controller.getState().active).toBe(false);
  });
});

describe("analysis-mode-ui.css theme and accessibility checks", () => {
  test("defines banner, pill, toggle, and root active cue in light and dark themes", async () => {
    const css = await Bun.file(new URL("./analysis-mode-ui.css", import.meta.url)).text();
    const theme = await Bun.file(
      new URL("../../../packages/ui/src/theme.css", import.meta.url),
    ).text();

    expect(css).toContain("#analysis-mode-banner");
    expect(css).toContain(".analysis-mode-pill");
    expect(css).toContain(".analysis-pill");
    expect(css).toContain(".analysis-mode-toggle");
    expect(css).toContain(':root[data-analysis-mode="true"]');
    expect(css).toContain(".analysis-mode-pill__action--forget");
    expect(css).toContain("text-transform: uppercase");
    expect(css).toContain("var(--t3-audio-accent)");
    expect(css).toContain("var(--t3-foreground)");
    expect(css).toContain("var(--t3-focus)");
    expect(css).not.toContain("var(--t3-live)");
    expect(css).not.toContain("var(--t3-primary)");

    // Light and dark rules both reference theme tokens.
    expect(css).toMatch(/:root\s*\{[^}]*var\(--t3-/s);
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{[^}]*var\(--t3-/s);
    expect(theme.match(/--t3-audio-accent:/g)).toHaveLength(2);

    // Every theme variable used exists in packages/ui/src/theme.css.
    const themeTokens = new Set(theme.match(/--t3-[a-z0-9-]+/g) ?? []);
    for (const token of css.match(/--t3-[a-z0-9-]+/g) ?? []) {
      if (token === "--t3-font-mono") continue;
      expect(themeTokens.has(token), `${token} must exist in theme.css`).toBe(true);
    }
  });

  test("respects reduced motion, high contrast, and forced colors", async () => {
    const css = await Bun.file(new URL("./analysis-mode-ui.css", import.meta.url)).text();
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\)[^}]*\{[^{}]*analysis-mode-pill__dot[^}]*\}/s,
    );
    expect(css).toContain("@media (prefers-contrast: more)");
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain(":focus-visible");
  });
});

describe("Desktop control-send analysis-mode.select IPC forwarding (S1)", () => {
  test("validates analysis-mode.select frames and rejects missing identity or malformed payloads", () => {
    const identity = { sessionId: "sess-desktop-1", connectionEpoch: 2 };
    const valid = {
      type: "analysis-mode.select",
      requestId: "req-1",
      analysisEpoch: 3,
      turnId: "turn-4",
      view: "inspector",
    } as const;

    expect(validateDesktopAnalysisSelectMessage(valid, identity)).toEqual({
      ok: true,
      payload: valid,
    });
    expect(validateDesktopAnalysisSelectMessage(valid, undefined)).toEqual({
      ok: false,
      reason: "analysis companion session is not ready",
    });
    expect(validateDesktopAnalysisSelectMessage({ ...valid, analysisEpoch: 0 }, identity).ok).toBe(
      false,
    );
    expect(validateDesktopAnalysisSelectMessage({ ...valid, extra: true }, identity).ok).toBe(
      false,
    );
  });

  test("main-runtime forwards validated analysis-mode.select frames before commandId gating", async () => {
    const main = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();
    const selectIdx = main.indexOf('if (message?.type === "analysis-mode.select")');
    const commandIdIdx = main.indexOf("control command is missing commandId");
    expect(selectIdx).toBeGreaterThan(-1);
    expect(commandIdIdx).toBeGreaterThan(selectIdx);
    expect(main).toContain("validateDesktopAnalysisSelectMessage(message, record.identity)");
    expect(main).toContain("return sendControlFrame(record.socket, validated.payload);");
  });
});
