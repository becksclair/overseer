import { afterEach, expect, test } from "bun:test";
import { mountChatDrawer, snapDrawer } from "./chat-drawer";

const heights = { closed: 44, open: 608, maximized: 730 };

const originalGlobals = new Map<string, unknown>();
const runtime = globalThis as unknown as Record<string, unknown>;

afterEach(() => {
  for (const [key, value] of originalGlobals) {
    if (value === undefined) delete runtime[key];
    else runtime[key] = value;
  }
  originalGlobals.clear();
});

test("a deliberate upward pull advances, including all the way from closed", () => {
  expect(snapDrawer("closed", 30, heights)).toBe("open");
  expect(snapDrawer("open", 45, heights)).toBe("maximized");
  expect(snapDrawer("closed", 690, heights)).toBe("maximized");
});

test("a downward pull returns through either detent and small movements stay put", () => {
  expect(snapDrawer("maximized", -50, heights)).toBe("open");
  expect(snapDrawer("maximized", -670, heights)).toBe("closed");
  expect(snapDrawer("open", -10, heights)).toBe("open");
  expect(snapDrawer("open", -75, heights)).toBe("closed");
});

test("mountChatDrawer ignores mid-transition closing heights when measuring closed bounds", () => {
  class FakeEventTarget {
    listeners = new Map<string, Array<(event: Record<string, unknown>) => void>>();
    addEventListener(type: string, fn: (event: Record<string, unknown>) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    dispatch(type: string, event: Record<string, unknown> = {}) {
      event.type = type;
      for (const fn of this.listeners.get(type) ?? []) fn(event);
    }
  }
  class FakeStyle {
    height = "";
    props = new Map<string, string>();
    setProperty(key: string, value: string) {
      this.props.set(key, value);
    }
    removeProperty(key: string) {
      if (key === "height") this.height = "";
      this.props.delete(key);
    }
  }
  class FakeElement extends FakeEventTarget {
    dataset: Record<string, string> = {};
    style = new FakeStyle();
    attrs = new Map<string, string>();
    inert = false;
    offsetHeight = 92;
    clientHeight = 800;
    animations: Array<{ playState: string }> = [];
    setAttribute(key: string, value: string) {
      this.attrs.set(key, value);
    }
    getAttribute(key: string) {
      return this.attrs.get(key) ?? null;
    }
    toggleAttribute(key: string, force?: boolean) {
      if (force) this.attrs.set(key, "");
      else this.attrs.delete(key);
    }
    getBoundingClientRect() {
      return { bottom: 60, height: this.offsetHeight };
    }
    querySelector() {
      return { offsetHeight: 56 };
    }
    setPointerCapture() {}
    getAnimations() {
      return this.animations;
    }
  }

  for (const key of ["ResizeObserver", "document", "window"])
    originalGlobals.set(key, runtime[key]);
  const observers: Array<{ callback: () => void; target: unknown }> = [];
  runtime.ResizeObserver = class {
    constructor(private readonly callback: () => void) {}
    observe(target: unknown) {
      observers.push({ callback: this.callback, target });
    }
  };
  const root = new FakeElement();
  runtime.document = { documentElement: root };
  runtime.window = new FakeEventTarget();

  const panel = new FakeElement();
  const grip = new FakeElement();
  grip.offsetHeight = 28;
  const feed = new FakeElement();
  const header = new FakeElement();

  const drawer = mountChatDrawer(
    panel as unknown as HTMLElement,
    grip as unknown as HTMLButtonElement,
    feed as unknown as HTMLElement,
    header as unknown as HTMLElement,
    () => {},
  );
  const panelObserver = observers.find((observer) => observer.target === panel)!;

  // Initial resting closed layout.
  panel.offsetHeight = 92;
  panelObserver.callback();
  expect(feed.inert).toBe(true);
  expect(feed.getAttribute("aria-hidden")).toBe("true");

  // Open, then cycle to closed while CSS height transition is still running.
  drawer.open();
  expect(feed.inert).toBe(false);
  expect(feed.getAttribute("aria-hidden")).toBe("false");
  grip.dispatch("click", { detail: 0 }); // open -> maximized
  grip.dispatch("click", { detail: 0 }); // maximized -> closed
  panel.animations = [{ playState: "running" }];
  panel.offsetHeight = 420;
  panelObserver.callback();

  // Interrupt close mid-transition by re-opening, then drag down from open.
  drawer.open();
  panel.animations = [];
  panel.offsetHeight = 608;
  grip.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 200 });
  grip.dispatch("pointermove", { pointerId: 1, clientY: 750 });
  expect(panel.style.height).toBe("92px");
});
