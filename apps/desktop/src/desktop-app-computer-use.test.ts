import { describe, expect, test } from "bun:test";
import type { ComputerUseControl } from "@overseer/protocol";
import {
  bindComputerUseButton,
  createComputerUseController,
  parseComputerUseStateMessage,
  type ComputerUseIdentity,
  type ComputerUseView,
} from "./desktop-app-computer-use.ts";
import ambientCss from "./ambient-app.css" with { type: "text" };

type Listener = (event?: { key?: string }) => void;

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

  dispatch(type: string, event?: { key?: string }) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, () => void>();
  return {
    setTimer(callback: () => void, _ms: number) {
      const id = nextId++;
      scheduled.set(id, callback);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer(timer: ReturnType<typeof setTimeout>) {
      scheduled.delete(timer as unknown as number);
    },
    fireAll() {
      const callbacks = [...scheduled.values()];
      scheduled.clear();
      for (const callback of callbacks) callback();
    },
    pendingCount() {
      return scheduled.size;
    },
  };
}

describe("parseComputerUseStateMessage", () => {
  test("parses valid server state messages and rejects malformed shapes", () => {
    expect(
      parseComputerUseStateMessage({
        type: "computer-use.state",
        enabled: true,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 2,
        reason: "active",
      }),
    ).toEqual({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 2,
      reason: "active",
    });

    for (const invalid of [
      null,
      { type: "other", enabled: true, available: true, sessionId: "s-1", connectionEpoch: 1 },
      {
        type: "computer-use.state",
        enabled: "yes",
        available: true,
        sessionId: "s-1",
        connectionEpoch: 1,
      },
      {
        type: "computer-use.state",
        enabled: false,
        available: true,
        sessionId: "",
        connectionEpoch: 1,
      },
      {
        type: "computer-use.state",
        enabled: false,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 0,
      },
      {
        type: "computer-use.state",
        enabled: false,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 1.5,
      },
      {
        type: "computer-use.state",
        enabled: false,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 1,
        reason: 42,
      },
      {
        type: "computer-use.state",
        enabled: false,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 1,
        reason: "x".repeat(201),
      },
      {
        type: "computer-use.state",
        enabled: true,
        available: true,
        sessionId: "s-1",
        connectionEpoch: 1,
        extra: "strict-object-rejects-unknown-keys",
      },
    ]) {
      expect(parseComputerUseStateMessage(invalid)).toBeNull();
    }
  });
});

describe("createComputerUseController", () => {
  test("hides and disables the button when unsupported (non-local or non-Mac)", async () => {
    const views: ComputerUseView[] = [];
    const sent: ComputerUseControl[] = [];
    const controller = createComputerUseController({
      supported: () => false,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: (view) => views.push(view),
    });

    expect(controller.view().visible).toBe(false);
    expect(controller.view().disabled).toBe(true);
    expect(controller.view().pressed).toBe(false);

    await controller.toggle();
    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });

    expect(sent).toEqual([]);
    expect(controller.view().visible).toBe(false);
    expect(controller.view().pressed).toBe(false);
  });

  test("shows the button once a new connection says that the daemon is here", () => {
    let isDaemonHere = false;
    const controller = createComputerUseController({
      supported: () => isDaemonHere,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async () => ({ sent: true }),
      onRender: () => {},
    });
    expect(controller.view().visible).toBe(false);

    // The service started after the window.
    isDaemonHere = true;
    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    expect(controller.view()).toMatchObject({ visible: true, disabled: false });
  });

  test("starts off by default with authoritative server state and complete authority copy", async () => {
    const sent: ComputerUseControl[] = [];
    const timers = createFakeTimers();
    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: () => {},
      ...timers,
    });

    const initial = controller.view();
    expect(initial.visible).toBe(true);
    expect(initial.pressed).toBe(false);
    expect(initial.disabled).toBe(false);
    expect(initial.label).toBe("Computer Use: Off");
    expect(initial.description).toContain("ambient screen observation");
    expect(initial.description).toContain("without per-action prompts");
    expect(initial.description).toContain("direct voice request can still allow one scoped look");

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    await controller.toggle();

    // Must remain aria-pressed=false until server confirms computer-use.state.
    expect(sent).toEqual([
      { type: "client.computer-use", enabled: true, sessionId: "s-1", connectionEpoch: 1 },
    ]);
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().pending).toBe(true);
    expect(controller.view().disabled).toBe(false);

    // Stale epoch / session state must be ignored.
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 99,
    });
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-other",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().pending).toBe(true);

    // Matching server confirmation flips pressed to true.
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    const active = controller.view();
    expect(active.pressed).toBe(true);
    expect(active.pending).toBe(false);
    expect(active.label).toBe("Computer Use: On");
    expect(active.description).toContain("observe your screen ambiently");
    expect(active.description).toContain("native Mac actions without per-action prompts");
    expect(active.description).toContain("direct voice request can still allow one scoped look");
    expect(timers.pendingCount()).toBe(0);
  });

  test("establishes composer control when toggled on while idle and preserves explicit enable", async () => {
    const sent: ComputerUseControl[] = [];
    const timers = createFakeTimers();
    let controller!: ReturnType<typeof createComputerUseController>;

    controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => {
        controller.prepareConnect();
        // Simulate server sending session + initial off snapshot upon connect.
        controller.bindConnection({ sessionId: "s-idle", connectionEpoch: 1 });
        controller.receiveState({
          type: "computer-use.state",
          enabled: false,
          available: true,
          sessionId: "s-idle",
          connectionEpoch: 1,
        });
        return { sessionId: "s-idle", connectionEpoch: 1 };
      },
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: () => {},
      ...timers,
    });

    await controller.toggle();
    expect(sent).toEqual([
      { type: "client.computer-use", enabled: true, sessionId: "s-idle", connectionEpoch: 1 },
    ]);
    expect(controller.view().pending).toBe(true);
    expect(controller.view().pressed).toBe(false);

    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-idle",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(true);
    expect(controller.view().pending).toBe(false);
  });

  test("a failed enable after reset clears pending even when ensureControl returns a fresh identity", async () => {
    const errors: string[] = [];
    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-new", connectionEpoch: 2 }),
      send: async () => ({ sent: false, reason: "connection lost" }),
      onRender: () => {},
      onError: (message) => errors.push(message),
      ...createFakeTimers(),
    });
    controller.bindConnection({ sessionId: "s-before", connectionEpoch: 1 });
    controller.reset();
    await controller.toggle();
    expect(controller.view().pending).toBe(false);
    expect(controller.view().pressed).toBe(false);
    expect(errors).toEqual(["connection lost"]);
  });

  test("never silently restores ON after reconnect, reset, owner change, or session switch", async () => {
    const sent: ComputerUseControl[] = [];
    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 2 }),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: () => {},
    });

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    await controller.toggle();
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(true);

    // Reconnect on a new epoch must default back to OFF and send nothing automatically.
    controller.reset(true);
    controller.prepareConnect();
    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 2 });
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().pending).toBe(false);
    expect(sent).toHaveLength(1);

    // Even a late state message from the prior epoch cannot re-enable.
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(false);
  });

  test("keeps Off always accessible even when unavailable, blocked by session, or pending on", async () => {
    const sent: ComputerUseControl[] = [];
    const timers = createFakeTimers();
    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: () => {},
      ...timers,
    });

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });

    // Click ON, then immediately click again to cancel/turn OFF while pending.
    await controller.toggle();
    expect(controller.view().pending).toBe(true);
    expect(controller.view().disabled).toBe(false);
    await controller.toggle();
    expect(sent).toEqual([
      { type: "client.computer-use", enabled: true, sessionId: "s-1", connectionEpoch: 1 },
      { type: "client.computer-use", enabled: false, sessionId: "s-1", connectionEpoch: 1 },
    ]);

    // Concurrent enabled=true snapshot during pending OFF keeps waiting for OFF confirmation.
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(true);
    expect(controller.view().pending).toBe(true);
    expect(controller.view().disabled).toBe(false);

    // Server confirms OFF.
    controller.receiveState({
      type: "computer-use.state",
      enabled: false,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().pending).toBe(false);

    // Turn ON, confirm, then mark both unavailable and session-deleting: OFF must STILL stay enabled.
    await controller.toggle();
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: false,
      sessionId: "s-1",
      connectionEpoch: 1,
      reason: "Screen Recording permission revoked",
    });
    controller.setSessionBlocked(true);
    expect(controller.view().pressed).toBe(true);
    expect(controller.view().disabled).toBe(false);

    // Turning OFF sends enabled=false cleanly.
    await controller.toggle();
    expect(sent.at(-1)).toEqual({
      type: "client.computer-use",
      enabled: false,
      sessionId: "s-1",
      connectionEpoch: 1,
    });

    // Once OFF and unavailable, turning ON is disabled and reason is shown.
    controller.receiveState({
      type: "computer-use.state",
      enabled: false,
      available: false,
      sessionId: "s-1",
      connectionEpoch: 1,
      reason: "Screen Recording permission required",
    });
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().disabled).toBe(true);
    expect(controller.view().label).toBe("Computer Use: Unavailable");
    expect(controller.view().description).toContain("Screen Recording permission required");
    expect(controller.view().description).toContain(
      "direct voice request can still allow one scoped look",
    );
  });

  test("handles failed send and confirmation timeout without losing authoritative state", async () => {
    const errors: string[] = [];
    const timers = createFakeTimers();
    let sendResult: { sent: boolean; reason?: string } = {
      sent: false,
      reason: "control is disconnected",
    };

    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async () => sendResult,
      onRender: () => {},
      onError: (message) => errors.push(message),
      ...timers,
    });

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    await controller.toggle();
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().pending).toBe(false);
    expect(controller.view().state).toBe("error");
    expect(errors).toEqual(["control is disconnected"]);

    // Now send succeeds, but server never confirms -> timeout keeps pressed=false and reports error.
    sendResult = { sent: true };
    await controller.toggle();
    expect(controller.view().pending).toBe(true);
    timers.fireAll();
    expect(controller.view().pending).toBe(false);
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().state).toBe("error");
    expect(errors.at(-1)).toContain("didn't confirm turning on");

    // Confirm ON, then simulate failed OFF -> stays pressed=true and clickable to retry OFF.
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    sendResult = { sent: false, reason: "socket write failed" };
    await controller.toggle();
    expect(controller.view().pressed).toBe(true);
    expect(controller.view().disabled).toBe(false);
    expect(controller.view().state).toBe("error");
    expect(controller.view().description).toContain("try turning it off again");
  });

  test("applies staged pre-session computer-use.state only when matching the bound identity", () => {
    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async () => ({ sent: true }),
      onRender: () => {},
    });

    // Staged message for s-1 epoch 1 before session arrives.
    controller.receiveState({
      type: "computer-use.state",
      enabled: false,
      available: false,
      sessionId: "s-1",
      connectionEpoch: 1,
      reason: "Accessibility permission needed",
    });
    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    expect(controller.view().available).toBe(false);
    expect(controller.view().disabled).toBe(true);
    expect(controller.view().description).toContain("Accessibility permission needed");

    // Staged message for another session is discarded on bind.
    controller.reset();
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-old",
      connectionEpoch: 1,
    });
    controller.bindConnection({ sessionId: "s-new", connectionEpoch: 1 });
    expect(controller.view().pressed).toBe(false);
    expect(controller.view().available).toBe(true);
  });

  test("cancels pending connect when user clicks off before ensureControl resolves", async () => {
    const sent: ComputerUseControl[] = [];
    let resolveConnect!: (identity: ComputerUseIdentity) => void;
    let controller!: ReturnType<typeof createComputerUseController>;

    controller = createComputerUseController({
      supported: () => true,
      ensureControl: () =>
        new Promise<ComputerUseIdentity>((resolve) => {
          controller.prepareConnect();
          resolveConnect = resolve;
        }),
      send: async (message) => {
        sent.push(message);
        return { sent: true };
      },
      onRender: () => {},
    });

    const pendingEnable = controller.toggle();
    expect(controller.view().pending).toBe(true);

    // User clicks again to cancel before control finishes connecting.
    await controller.toggle();
    expect(controller.view().pending).toBe(false);
    expect(controller.view().pressed).toBe(false);

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    resolveConnect({ sessionId: "s-1", connectionEpoch: 1 });
    await pendingEnable;

    expect(sent).toEqual([]);
    expect(controller.view().pressed).toBe(false);
  });
});

describe("DOM binding, markup, keyboard, and theme checks", () => {
  test("updates button ARIA attributes, tooltip, live region, and Escape dismissal", () => {
    const button = new FakeElement();
    const description = new FakeElement();
    const live = new FakeElement();
    let clicks = 0;

    const binding = bindComputerUseButton(
      {
        button: button as unknown as HTMLButtonElement,
        description: description as unknown as HTMLElement,
        live: live as unknown as HTMLElement,
      },
      () => {
        clicks += 1;
      },
    );

    const controller = createComputerUseController({
      supported: () => true,
      ensureControl: async () => ({ sessionId: "s-1", connectionEpoch: 1 }),
      send: async () => ({ sent: true }),
      onRender: (view) => binding.render(view),
    });

    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Computer Use: Off");
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(button.title).toContain("ambient screen observation");
    expect(description.hidden).toBe(false);
    expect(description.textContent).toBe(button.title);

    button.dispatch("keydown", { key: "Escape" });
    expect(description.dataset.dismissed).toBe("true");
    button.dispatch("blur");
    expect(description.dataset.dismissed).toBeUndefined();

    button.dispatch("click");
    expect(clicks).toBe(1);

    controller.bindConnection({ sessionId: "s-1", connectionEpoch: 1 });
    controller.receiveState({
      type: "computer-use.state",
      enabled: true,
      available: true,
      sessionId: "s-1",
      connectionEpoch: 1,
    });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Computer Use: On");
    expect(button.dataset.state).toBe("on");
    expect(live.textContent).toBe("Computer Use is on.");

    binding.destroy();
  });

  test("keeps desktop composer markup, /look shortcut, themes, high contrast, and narrow viewport intact", async () => {
    const html = await Bun.file(new URL("../renderer.html", import.meta.url)).text();
    const desktopApp = await Bun.file(new URL("./desktop-app.ts", import.meta.url)).text();
    const preload = await Bun.file(new URL("./preload.ts", import.meta.url)).text();
    const mainRuntime = await Bun.file(new URL("./main-runtime.ts", import.meta.url)).text();

    // Composer control exists inside composer-actions with explicit ARIA & tooltip wiring.
    expect(html).toContain('id="computer-use-toggle"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-describedby="computer-use-description"');
    expect(html).toContain('id="computer-use-description"');
    expect(html).toContain('role="tooltip"');

    // Preserves existing /look dialog and shortcut flow.
    expect(html).toContain('id="look-dialog"');
    expect(desktopApp).toContain('if (lookup === "/look")');

    // Only on the macOS or Linux computer of the daemon, which can also run as a service.
    expect(preload).toContain(
      '(process.platform === "darwin" || process.platform === "linux") && isDaemonHere',
    );
    expect(desktopApp).toContain("window.overseer.localComputerUse");
    expect(mainRuntime).toContain("validateClientComputerUseMessage");
    expect(mainRuntime).toContain("validateClientDesktopSpeechMessage");

    // Theme tokens, high contrast, forced colors, focus-visible, reduced motion, narrow viewport,
    // and pane layering (.chat-drawer z-index: 30 < panes 60/61).
    expect(ambientCss).toContain(".icon-button--computer-use:focus-visible");
    expect(ambientCss).toContain('.icon-button--computer-use[aria-pressed="true"]');
    expect(ambientCss).toContain("@media (prefers-contrast: more)");
    expect(ambientCss).toContain("@media (forced-colors: active)");
    expect(ambientCss).toContain("@media (prefers-reduced-motion: reduce)");
    expect(ambientCss).toContain("@media (max-width: 460px)");
    expect(ambientCss).toMatch(/\.computer-use-tooltip\s*\{[^}]*z-index:\s*25;/s);
  });
});
