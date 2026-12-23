import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { followAnalysisSelection, type AnalysisSelection } from "./analysis-motion.ts";

type Played = { on: string; frames: Keyframe[]; options: KeyframeAnimationOptions };
type Tab = { offsetLeft: number; offsetWidth: number };

const TRACE: Tab = { offsetLeft: 0, offsetWidth: 60 };
const MEMORY: Tab = { offsetLeft: 90, offsetWidth: 120 };
const LIVE: Tab = { offsetLeft: 240, offsetWidth: 60 };

const FIRST: AnalysisSelection = { turn: "turn-1", lens: "trace", record: "t0" };

let reduced = false;
let onChange: (() => void) | undefined;
const realWindow = globalThis.window;

beforeEach(() => {
  reduced = false;
  onChange = undefined;
  globalThis.window = {
    matchMedia: () => ({
      get matches() {
        return reduced;
      },
      addEventListener: (_type: string, listener: () => void) => (onChange = listener),
      removeEventListener: () => (onChange = undefined),
    }),
  } as unknown as Window & typeof globalThis;
});
afterEach(() => {
  globalThis.window = realWindow;
});

function mockConsole(layout = "wide") {
  const played: Played[] = [];
  let tab = TRACE;
  let progress: number | null = null;
  let cancelled = 0;
  const node = (on: string) => ({
    animate(frames: Keyframe[], options: KeyframeAnimationOptions) {
      played.push({ on, frames, options });
      return { effect: { getComputedTiming: () => ({ progress }) } };
    },
  });
  const shell = {
    dataset: { layout },
    querySelector: (selector: string) =>
      selector.startsWith(".ac-tab") ? { ...tab, ...node("underline") } : node(selector),
    getAnimations: () =>
      ["analysis-selection", "something-else"].map((id) => ({ id, cancel: () => cancelled++ })),
  } as unknown as HTMLElement;
  return {
    motion: followAnalysisSelection(shell),
    open: (next: Tab) => (tab = next),
    at: (next: number | null) => (progress = next),
    cancelled: () => cancelled,
    take: () => played.splice(0),
  };
}

describe("followAnalysisSelection", () => {
  test("plays nothing for the first report or for a refresh of the same selection", () => {
    const { motion, take } = mockConsole();
    motion.update(FIRST);
    motion.update({ ...FIRST });
    motion.update({ ...FIRST });
    expect(take()).toEqual([]);
  });

  test("moves the underline from the previous lens and brings in its evidence", () => {
    const { motion, open, take } = mockConsole();
    motion.update(FIRST);
    open(MEMORY);
    motion.update({ ...FIRST, lens: "memory", record: "m0" });

    const [underline, ...revealed] = take();
    expect(underline!.on).toBe("underline");
    expect(underline!.options).toMatchObject({ duration: 195, pseudoElement: "::after" });
    expect(underline!.frames[0]!.transform).toBe("translateX(-90px) scaleX(0.5)");
    expect(revealed.map(({ on }) => on)).toEqual([".ac-panel > *", ".ac-inspector"]);
    expect(revealed.map(({ options }) => options.duration)).toEqual([205, 205]);
  });

  test("continues from the drawn position when lenses change mid-move", () => {
    const { motion, open, at, take } = mockConsole();
    motion.update(FIRST);
    open(MEMORY);
    motion.update({ ...FIRST, lens: "memory" });
    take();
    at(0.5);
    open(LIVE);
    motion.update({ ...FIRST, lens: "live" });
    // Halfway from 0..60 to 90..210 is 45..135.
    expect(take()[0]!.frames[0]!.transform).toBe("translateX(-195px) scaleX(1.5)");
  });

  test("waits for a selected turn to load, then reveals its words and evidence", () => {
    const { motion, take } = mockConsole();
    motion.update(FIRST);
    motion.update({ turn: null, lens: "trace", record: null });
    expect(take()).toEqual([]);
    motion.update({ turn: "turn-2", lens: "trace", record: "t1" });
    expect(take().map(({ on }) => on)).toEqual([
      ".ac-spoken",
      ".ac-strip",
      ".ac-plot",
      ".ac-inspector",
    ]);
  });

  test("reveals only the inspector for another node, by its contents on a phone", () => {
    const wide = mockConsole();
    wide.motion.update(FIRST);
    wide.motion.update({ ...FIRST, record: "t1" });
    expect(wide.take().map(({ on, frames }) => [on, frames[0]!.translate])).toEqual([
      [".ac-inspector", "7px 0px"],
    ]);

    const phone = mockConsole("phone");
    phone.motion.update(FIRST);
    phone.motion.update({ ...FIRST, record: "t1" });
    expect(phone.take().map(({ on, frames }) => [on, frames[0]!.translate])).toEqual([
      [".ac-grip__text", "0px 3px"],
      [".ac-inspector__content", "0px 3px"],
    ]);
  });

  test("honors reduced motion, including when it turns on partway", () => {
    const { motion, open, take, cancelled } = mockConsole();
    motion.update(FIRST);
    onChange!();
    expect(cancelled()).toBe(1);

    reduced = true;
    open(MEMORY);
    motion.update({ turn: "turn-2", lens: "memory", record: "m0" });
    expect(take()).toEqual([]);

    motion.stop();
    expect(cancelled()).toBe(2);
    expect(onChange).toBeUndefined();
  });
});
