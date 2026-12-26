import { describe, expect, test } from "bun:test";
import { createAnalysisModeController, type AnalysisModeElements } from "./analysis-mode-ui.ts";
import { FakeElement as MockElement } from "@overseer/test-support";

const make = () => new MockElement() as unknown as HTMLButtonElement;

function idleHarness(options: { canStart?: boolean; onEnter?: () => Promise<void> } = {}) {
  const toggleButton = make();
  const calls: string[] = [];
  const controller = createAnalysisModeController(
    { root: make(), pill: make(), toggleButton, showWhenIdle: true },
    {
      onStartCall: () => {
        calls.push("start");
        return options.canStart ?? true;
      },
      onEnter: () => {
        calls.push("enter");
        return options.onEnter?.();
      },
      onExit: () => {
        calls.push("exit");
      },
    },
  );
  return { calls, controller, toggleButton };
}

describe("createAnalysisModeController inspect toggle integration", () => {
  test("a persistent toggle stays visible when the client cannot start calls", async () => {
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

  describe("starting from an idle toggle", () => {
    test("starts one call, shows it is working and enters when the call runs", async () => {
      const { calls, controller, toggleButton } = idleHarness();
      expect(toggleButton.disabled).toBe(false);
      expect(toggleButton.dataset.idle).toBe("true");

      await controller.toggle();
      expect(calls).toEqual(["start"]);
      expect(toggleButton.disabled).toBe(true);
      expect(toggleButton.getAttribute("aria-busy")).toBe("true");
      expect(toggleButton.dataset.idle).toBeUndefined();

      await controller.toggle();
      // The mobile client reports each connecting phase as a call that is not running yet.
      controller.setCallRunning(false);
      expect(calls).toEqual(["start"]);
      expect(controller.getState().busy).toBe(true);

      controller.setCallRunning(true);
      await Bun.sleep(0);
      expect(calls).toEqual(["start", "enter"]);
      expect(controller.getState()).toEqual({ active: true, callRunning: true, busy: false });
      expect(toggleButton.getAttribute("aria-busy")).toBeNull();
    });

    test("a dropped request never opens Analysis in a later call", async () => {
      const { calls, controller, toggleButton } = idleHarness();
      await controller.toggle();
      controller.dropPendingEntry();
      expect(toggleButton.disabled).toBe(false);
      expect(toggleButton.dataset.idle).toBe("true");

      controller.setCallRunning(true);
      await Bun.sleep(0);
      expect(calls).toEqual(["start"]);
      expect(controller.getState().active).toBe(false);
    });

    test("a request ends with the call that used it", async () => {
      const { calls, controller } = idleHarness();
      await controller.toggle();
      controller.setCallRunning(true);
      await Bun.sleep(0);
      controller.setCallRunning(false);
      controller.setCallRunning(true);
      await Bun.sleep(0);
      expect(calls).toEqual(["start", "enter"]);
      expect(controller.getState().active).toBe(false);
    });

    test("a call that cannot start leaves the toggle ready", async () => {
      const { controller, toggleButton } = idleHarness({ canStart: false });
      await controller.toggle();
      expect(toggleButton.disabled).toBe(false);
      controller.setCallRunning(true);
      await Bun.sleep(0);
      expect(controller.getState().active).toBe(false);
    });

    test("a refused entry keeps the call and allows another try", async () => {
      const { controller, toggleButton } = idleHarness({
        onEnter: () => Promise.reject(new Error("refused")),
      });
      await controller.toggle();
      controller.setCallRunning(true);
      await Bun.sleep(0);
      expect(controller.getState()).toEqual({ active: false, callRunning: true, busy: false });
      expect(toggleButton.disabled).toBe(false);
    });

    test("the shortcut still needs a call", () => {
      const { calls, controller } = idleHarness();
      expect(controller.handleKeydown({ key: "a", shiftKey: true, metaKey: true })).toBe(false);
      expect(calls).toEqual([]);
    });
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

  test("the focus comes back after leaving, unless the owner went on elsewhere meanwhile", async () => {
    const realDocument = globalThis.document;
    const body = {} as HTMLElement;
    const composer = {} as HTMLElement;
    const page = { body, activeElement: body };
    globalThis.document = page as unknown as Document;
    try {
      const toggleButton = make();
      toggleButton.focus = () => void (page.activeElement = toggleButton);
      let goOn: (() => void) | undefined;
      const controller = createAnalysisModeController(
        { root: make(), pill: Object.assign(make(), { contains: () => false }), toggleButton },
        { onEnter: () => {}, onExit: () => goOn?.() },
      );
      const leave = async () => {
        page.activeElement = body;
        controller.setActive(true);
        await controller.exit({ forget: false });
        return page.activeElement;
      };
      controller.setCallRunning(true);
      expect(await leave()).toBe(toggleButton);
      goOn = () => void (page.activeElement = composer);
      expect(await leave()).toBe(composer);
    } finally {
      globalThis.document = realDocument;
    }
  });
});
