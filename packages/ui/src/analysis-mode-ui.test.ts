import { describe, expect, test } from "bun:test";
import { createAnalysisModeController, type AnalysisModeElements } from "./analysis-mode-ui.ts";

type Listener = (event?: unknown) => void;

class MockElement {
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

describe("createAnalysisModeController inspect toggle integration", () => {
  test("manages inspectButton disabled/aria-expanded state and routes clicks only while active", () => {
    const root = new MockElement();
    const pill = new MockElement();
    const toggleButton = new MockElement();
    const inspectButton = new MockElement();
    const exitButton = new MockElement();
    const forgetButton = new MockElement();
    let inspectClicks = 0;

    const elements: AnalysisModeElements = {
      root: root as unknown as HTMLElement,
      pill: pill as unknown as HTMLElement,
      toggleButton: toggleButton as unknown as HTMLButtonElement,
      inspectButton: inspectButton as unknown as HTMLButtonElement,
      exitButton: exitButton as unknown as HTMLButtonElement,
      forgetButton: forgetButton as unknown as HTMLButtonElement,
    };

    const controller = createAnalysisModeController(elements, {
      onEnter: () => {},
      onExit: () => {},
      onInspectToggle: () => {
        inspectClicks += 1;
      },
    });

    expect(inspectButton.disabled).toBe(true);
    expect(inspectButton.getAttribute("aria-expanded")).toBe("false");

    // Click while inactive is ignored.
    inspectButton.dispatch("click");
    expect(inspectClicks).toBe(0);

    controller.setCallRunning(true);
    controller.setActive(true);
    expect(inspectButton.disabled).toBe(false);
    expect(inspectButton.getAttribute("aria-expanded")).toBe("false");

    inspectButton.dispatch("click");
    expect(inspectClicks).toBe(1);

    controller.setCompanionExpanded(true);
    expect(inspectButton.getAttribute("aria-expanded")).toBe("true");
    expect(inspectButton.dataset.expanded).toBe("true");

    // Exiting Analysis Mode resets aria-expanded to false and disables inspectButton.
    controller.setActive(false);
    expect(inspectButton.disabled).toBe(true);
    expect(inspectButton.getAttribute("aria-expanded")).toBe("false");
    expect(inspectButton.dataset.expanded).toBe("false");

    // Dispose detaches inspectButton listener.
    controller.setActive(true);
    controller.dispose();
    inspectButton.dispatch("click");
    expect(inspectClicks).toBe(1);
  });
});
