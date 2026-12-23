import { describe, expect, test } from "bun:test";
import { createAnalysisModeController, type AnalysisModeElements } from "./analysis-mode-ui.ts";
import { FakeElement as MockElement } from "@overseer/test-support";

const make = () => new MockElement() as unknown as HTMLButtonElement;

describe("createAnalysisModeController inspect toggle integration", () => {
  test("a persistent toggle stays visible without allowing analysis between calls", async () => {
    const toggleButton = make();
    let entries = 0;
    const controller = createAnalysisModeController(
      { root: make(), pill: make(), toggleButton, showWhenIdle: true },
      {
        onEnter: () => {
          entries++;
        },
        onExit: () => {},
      },
    );
    expect(toggleButton.hidden).toBe(false);
    expect(toggleButton.disabled).toBe(true);
    await controller.toggle();
    expect(entries).toBe(0);
    controller.setCallRunning(true);
    expect(toggleButton.disabled).toBe(false);
    await controller.toggle();
    expect(entries).toBe(1);
    controller.setCallRunning(false);
    expect(toggleButton.hidden).toBe(false);
    expect(toggleButton.disabled).toBe(true);
    controller.dispose();
  });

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

    controller.setActive(false);
    expect(inspectButton.disabled).toBe(true);
    expect(inspectButton.getAttribute("aria-expanded")).toBe("false");
    expect(inspectButton.dataset.expanded).toBe("false");

    controller.setActive(true);
    controller.dispose();
    inspectButton.dispatch("click");
    expect(inspectClicks).toBe(1);
  });

  test("exits for another control, and reports a refusal instead of leaving", async () => {
    const exits: boolean[] = [];
    let refuse = true;
    const controller = createAnalysisModeController(
      { root: make(), pill: make(), toggleButton: make() },
      {
        onEnter: () => {},
        onExit: ({ forget }) => {
          exits.push(forget);
          if (refuse) throw new Error("refused");
        },
      },
    );
    await controller.exit({ forget: true });
    expect(exits).toEqual([]);

    controller.setCallRunning(true);
    controller.setActive(true);
    expect(controller.exit({ forget: true })).rejects.toThrow("refused");
    await Promise.resolve();
    expect(controller.getState().active).toBeTrue();
    refuse = false;
    await controller.exit({ forget: false });
    expect(exits).toEqual([true, false]);
    expect(controller.getState().active).toBeFalse();
  });
});
