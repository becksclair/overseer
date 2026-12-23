import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { VoiceWorkStatus } from "@overseer/protocol";
import { mountWorkStatus, renderWorkLabel } from "./chat-events";
import { paintHaloWave, type HaloWaveTrail } from "./halo-wave.ts";

interface Animated {
  target: FakeElement;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  finish?: () => void;
}

let animations: Animated[] = [];
let reducedMotion = false;
let frames = new Map<number, (time: number) => void>();
let nextFrame = 0;
let paints = 0;
const storage = new Map<string, string>();
const listeners = new Map<string, Set<(event: unknown) => void>>();
const events = {
  addEventListener(type: string, listener: (event: unknown) => void) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(listener);
  },
  removeEventListener(type: string, listener: (event: unknown) => void) {
    listeners.get(type)?.delete(listener);
  },
};
const fire = (type: string, event: unknown = {}) => {
  for (const listener of listeners.get(type) ?? []) listener(event);
};
const listening = () => [...listeners.values()].reduce((total, set) => total + set.size, 0);

const context = {
  clearRect: () => paints++,
  beginPath() {},
  arc() {},
  fill() {},
  setTransform() {},
} as unknown as CanvasRenderingContext2D;

/** Matches the class and `aria-hidden` selectors the label renderer uses. */
function matches(element: FakeElement, selector: string) {
  const hidden = element.attributes.has("aria-hidden");
  if (selector.endsWith(":not([aria-hidden])") && hidden) return false;
  if (selector.endsWith("[aria-hidden]") && !selector.includes(":not(") && !hidden) return false;
  return element.classList.contains(/^\.([\w-]+)/.exec(selector)![1]!);
}

class FakeElement {
  className = "";
  children: FakeElement[] = [];
  parent?: FakeElement;
  root = false;
  hidden = false;
  text = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  height = 20;
  top = 0;
  classList = {
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    add: (name: string) => this.classList.toggle(name, true),
    toggle: (name: string, on: boolean) => {
      const names = new Set(this.className.split(/\s+/).filter(Boolean));
      if (on) names.add(name);
      else names.delete(name);
      this.className = [...names].join(" ");
    },
  };
  get isConnected(): boolean {
    return this.root || !!this.parent?.isConnected;
  }
  get clientWidth() {
    return this.hidden ? 0 : 75;
  }
  get clientHeight() {
    return this.hidden ? 0 : 33;
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get parentNode() {
    return this.parent;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  private adopt(child: FakeElement) {
    child.parent = this;
    if (child.isConnected) (child as { connectedCallback?: () => void }).connectedCallback?.();
  }
  append(child: FakeElement) {
    this.children.push(child);
    this.adopt(child);
  }
  prepend(child: FakeElement) {
    this.children.unshift(child);
    this.adopt(child);
  }
  remove() {
    const wasConnected = this.isConnected;
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = undefined;
    if (wasConnected) (this as { disconnectedCallback?: () => void }).disconnectedCallback?.();
  }
  replaceChildren() {
    for (const child of this.children.slice()) child.remove();
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (matches(child, selector)) return child;
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }
  getBoundingClientRect() {
    return { left: 0, top: this.top, width: 100, height: this.height };
  }
  getContext() {
    return context;
  }
  animate(keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    const animation: Animated = { target: this, frames: keyframes, options };
    animations.push(animation);
    return {
      addEventListener(type: string, listener: () => void) {
        if (type === "finish") animation.finish = listener;
      },
    };
  }
}

const registry = new Map<string, new () => FakeElement>();
const globals: Record<string, unknown> = {
  HTMLElement: FakeElement,
  customElements: {
    get: (name: string) => registry.get(name),
    define: (name: string, type: new () => FakeElement) => registry.set(name, type),
  },
  document: {
    hidden: false,
    createElement: (tag: string) => new (registry.get(tag) ?? FakeElement)(),
    ...events,
  },
  window: {
    ...events,
    localStorage: { getItem: (key: string) => storage.get(key) ?? null },
    matchMedia: matchMediaFake,
  },
  matchMedia: matchMediaFake,
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
  requestAnimationFrame: (callback: (time: number) => void) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  },
  cancelAnimationFrame: (id: number) => frames.delete(id),
  getComputedStyle: () => ({ opacity: "1", color: "pink", getPropertyValue: () => "" }),
  devicePixelRatio: 2,
};

function matchMediaFake(query: string) {
  return { matches: query.includes("reduced-motion") && reducedMotion, ...events };
}

const runtime = globalThis as unknown as Record<string, unknown>;
const original = new Map<string, unknown>();
beforeAll(() => {
  for (const [name, value] of Object.entries(globals)) {
    original.set(name, runtime[name]);
    runtime[name] = value;
  }
});
afterAll(() => {
  for (const [name, value] of original) runtime[name] = value;
});
beforeEach(() => {
  animations = [];
  reducedMotion = false;
  frames = new Map();
  storage.clear();
  listeners.clear();
});

function surface(className = "work-status") {
  const element = new FakeElement();
  element.root = true;
  element.className = className;
  const render = (text: string, busy: boolean) =>
    renderWorkLabel(element as unknown as HTMLElement, text, busy);
  const find = (selector: string) => element.querySelector(selector);
  const current = () => find(".work-caption:not([aria-hidden])")?.textContent;
  return { element, render, find, current };
}

test("one wave stays put while the old words lift away and the next roll in", () => {
  const { element, render, find, current } = surface();
  render("Thinking", true);
  const wave = find(".halo-wave")!;
  expect(element.children[0]).toBe(wave);
  expect(frames.size).toBe(1);

  animations = [];
  render("Checking ferry times", true);
  expect(find(".halo-wave")).toBe(wave);
  expect(frames.size).toBe(1);
  expect(current()).toBe("Checking ferry times");
  const leaving = find(".work-caption[aria-hidden]")!;
  expect(leaving.textContent).toBe("Thinking");

  const [exit, enter] = animations;
  expect(animations).toHaveLength(2);
  expect(exit!.options).toMatchObject({ duration: 210 });
  expect(exit!.frames.at(-1)).toMatchObject({
    opacity: 0,
    transform: "perspective(180px) translateY(-11px) rotateX(26deg)",
  });
  expect(enter!.options).toMatchObject({ duration: 300, delay: 165, fill: "backwards" });
  expect(enter!.frames[0]).toMatchObject({
    opacity: 0,
    transform: "perspective(180px) translateY(9px) rotateX(-29deg)",
  });
  exit!.finish!();
  expect(find(".work-caption[aria-hidden]")).toBeNull();
});

test("a burst keeps one leaving label, and wrapped lines travel less", () => {
  const { element, render, find } = surface();
  render("A long label that wraps", true);
  find(".work-label")!.height = 40;
  render("Second", true);
  expect(animations.at(-2)!.frames.at(-1)!.transform).toContain("translateY(-7px)");
  render("Third", true);
  expect(element.children.filter((child) => child.attributes.has("aria-hidden"))).toHaveLength(2);
  expect(find(".work-caption[aria-hidden]")!.textContent).toBe("Second");
  expect(render("Third", true)).toBe(false);
});

test("running work settles into a still answer, and later messages swap in place", () => {
  const { render, find, current } = surface();
  render("Working", true);
  animations = [];
  render("Waiting for your answer", false);
  expect(find(".halo-wave")).toBeNull();
  expect(frames.size).toBe(0);
  expect(listening()).toBe(0);
  expect(animations.at(-1)!.options.duration).toBe(235);

  animations = [];
  render("Failed", false);
  expect(current()).toBe("Failed");
  expect(find(".work-caption[aria-hidden]")).toBeNull();
  expect(animations).toEqual([]);
});

test("reduced motion shows one still wave and swaps words immediately", () => {
  reducedMotion = true;
  const { render, find, current } = surface();
  const before = paints;
  render("Thinking", true);
  render("Comparing sailings", true);
  expect(find(".halo-wave")).not.toBeNull();
  expect(paints).toBeGreaterThan(before);
  expect(frames.size).toBe(0);
  expect(animations).toEqual([]);
  expect(current()).toBe("Comparing sailings");
  expect(find(".work-caption[aria-hidden]")).toBeNull();
});

test("the thinking preference hides and restores a live wave without losing the words", () => {
  const { render, find, current } = surface();
  render("Thinking", true);
  const wave = find(".halo-wave")!;

  storage.set("overseer.chatPreferences", JSON.stringify({ thinking: false }));
  fire("overseer.chatPreferences");
  expect(wave.hidden).toBe(true);
  expect(frames.size).toBe(0);
  animations = [];
  render("Checking availability", true);
  expect(current()).toBe("Checking availability");
  expect(animations).toEqual([]);

  storage.delete("overseer.chatPreferences");
  fire("storage", { key: null });
  expect(wave.hidden).toBe(false);
  expect(frames.size).toBe(1);
});

test("a hidden page stops the wave and a visible one resumes it", () => {
  const { render } = surface("chat-thinking");
  render("Thinking", true);
  const page = runtime.document as { hidden: boolean };
  page.hidden = true;
  fire("visibilitychange");
  expect(frames.size).toBe(0);
  page.hidden = false;
  fire("visibilitychange");
  expect(frames.size).toBe(1);
});

test("the floating bubble keeps its bars", () => {
  const { render, find } = surface("");
  render("Working", true);
  expect(find(".work-bars")).not.toBeNull();
  expect(find(".halo-wave")).toBeNull();
  expect(animations).toEqual([]);
});

test("questions and failures carry their state, and running work does not", () => {
  const element = new FakeElement();
  element.root = true;
  element.className = "work-status";
  const status = mountWorkStatus(element as unknown as HTMLElement);
  const report = (kind: VoiceWorkStatus["kind"]) =>
    status.onStatus({ kind, taskId: "task" } as VoiceWorkStatus);

  status.setTask("task", "Working");
  expect(element.dataset.kind).toBeUndefined();
  report("waiting_for_question");
  expect(element.dataset.kind).toBe("waiting_for_question");
  report("failed");
  expect(element.dataset.kind).toBe("failed");
  status.clear();
  expect(element.dataset.kind).toBeUndefined();
  expect(element.hidden).toBe(true);
});

test("the wave draws 24 by 9 dots and its afterglow fades over about 220 ms", () => {
  let dots = 0;
  const recorder = {
    clearRect: () => (dots = 0),
    beginPath: () => dots++,
    arc() {},
    fill() {},
  } as unknown as CanvasRenderingContext2D;
  const trail: HaloWaveTrail = {};
  const paint = (t: number) =>
    paintHaloWave(recorder, trail, { width: 75, height: 33, tint: "pink", core: "white" }, t);

  paint(1);
  expect(dots).toBe(24 * 9);
  const first = Float32Array.from(trail.afterglow!);
  paint(1 + 0.22);
  // No dot can fall below what is left of its previous peak.
  for (const [index, peak] of first.entries())
    expect(trail.afterglow![index]!).toBeGreaterThanOrEqual(peak * Math.exp(-1) - 1e-6);
});
