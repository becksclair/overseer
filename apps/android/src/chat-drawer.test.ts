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
  contained: unknown[] = [];
  contains(element: unknown) {
    return this.contained.includes(element);
  }
  focus() {
    (runtime.document as { activeElement?: unknown }).activeElement = this;
  }
  setPointerCapture() {}
  getAnimations() {
    return this.animations;
  }
}

type DrawerOptions = NonNullable<Parameters<typeof mountChatDrawer>[5]>;

function mountFixture(options?: DrawerOptions) {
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
  const document: { documentElement: FakeElement; activeElement?: unknown } = {
    documentElement: root,
  };
  runtime.document = document;
  runtime.window = new FakeEventTarget();

  const panel = new FakeElement();
  const grip = new FakeElement();
  grip.offsetHeight = 28;
  const feed = new FakeElement();
  const composer = new FakeElement();
  panel.contained = [feed, composer, grip];
  const opened: boolean[] = [];

  const drawer = mountChatDrawer(
    panel as unknown as HTMLElement,
    grip as unknown as HTMLButtonElement,
    feed as unknown as HTMLElement,
    new FakeElement() as unknown as HTMLElement,
    (open) => opened.push(open),
    options,
  );
  const panelObserver = observers.find((observer) => observer.target === panel)!;
  return { root, document, panel, grip, feed, composer, opened, drawer, panelObserver };
}

test("mountChatDrawer ignores mid-transition closing heights when measuring closed bounds", () => {
  const { panel, grip, feed, drawer, panelObserver } = mountFixture();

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

test("a call has two resting places and starts closed whatever the reader left open", () => {
  const { root, panel, grip, feed, drawer } = mountFixture();
  drawer.open();
  grip.dispatch("click", { detail: 0 });
  expect(root.dataset.drawer).toBe("maximized");

  drawer.setMode("call", true);
  expect(root.dataset.drawer).toBe("closed");
  expect(panel.dataset.mode).toBe("call");
  expect(feed.inert).toBe(true);
  expect(grip.getAttribute("aria-label")).toBe("Open conversation");

  grip.dispatch("click", { detail: 0 });
  expect(root.dataset.drawer).toBe("open");
  expect(grip.getAttribute("aria-label")).toBe("Close conversation");
  grip.dispatch("click", { detail: 0 });
  expect(root.dataset.drawer).toBe("closed");
});

test("arrivals open the idle drawer but never cover a live call", () => {
  const { root, drawer } = mountFixture();
  drawer.reveal();
  expect(root.dataset.drawer).toBe("open");

  drawer.setMode("call", true);
  drawer.reveal();
  expect(root.dataset.drawer).toBe("closed");
  drawer.open();
  expect(root.dataset.drawer).toBe("open");
});

test("the closed call grip names what is waiting", () => {
  const label = { textContent: "" };
  const { panel, grip, drawer } = mountFixture({ label: label as HTMLElement });
  drawer.setMode("call", true);
  expect(label.textContent).toBe("Conversation");

  drawer.setAttention("question");
  expect(label.textContent).toBe("Answer question");
  expect(grip.getAttribute("aria-label")).toBe("Answer question, open conversation");
  expect(panel.dataset.attention).toBe("question");

  drawer.setAttention("review");
  expect(label.textContent).toBe("Review request");
  drawer.setAttention(undefined);
  expect(label.textContent).toBe("Conversation");
  expect(panel.dataset.attention).toBeUndefined();
});

test("a call drag stops under the compact header and settles open or closed", () => {
  const { root, panel, grip, drawer } = mountFixture({ callHeadHeight: () => 108 });
  drawer.setMode("call", true);
  panel.offsetHeight = 58;
  grip.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 790 });
  grip.dispatch("pointermove", { pointerId: 1, clientY: 10 });
  // 800 viewport, less 60 of page header and 108 of call header.
  expect(panel.style.height).toBe("632px");
  grip.dispatch("pointerup", { pointerId: 1, clientY: 10 });
  expect(root.dataset.drawer).toBe("open");
  expect(panel.style.height).toBe("");
});

test("closing a call drawer moves focus from the hidden composer to the grip", () => {
  const { document, composer, grip, drawer } = mountFixture();
  drawer.setMode("call", true);
  drawer.open();
  document.activeElement = composer;
  drawer.close();
  expect(document.activeElement).toBe(grip);
});

test("a split keeps the conversation usable and ignores the grip", () => {
  const { root, document, panel, grip, feed, composer, drawer } = mountFixture();
  drawer.setMode("split", true);
  expect(root.dataset.drawer).toBe("split");
  expect(feed.inert).toBe(false);

  drawer.close();
  grip.dispatch("pointerdown", { button: 0, pointerId: 1, clientY: 500 });
  grip.dispatch("pointermove", { pointerId: 1, clientY: 100 });
  expect(panel.style.height).toBe("");
  expect(root.dataset.drawer).toBe("split");

  // Someone typing when the window narrows keeps the composer on screen.
  document.activeElement = composer;
  drawer.setMode("call");
  expect(root.dataset.drawer).toBe("open");
  expect(document.activeElement).toBe(composer);
});

test("ending a call returns to the idle drawer", () => {
  const { root, panel, grip, drawer } = mountFixture();
  drawer.setMode("call", true);
  drawer.setMode("sheet");
  expect(panel.dataset.mode).toBe("sheet");
  expect(root.dataset.drawer).toBe("closed");
  expect(grip.getAttribute("aria-label")).toBe("Open chat");
});
