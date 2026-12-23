import { afterAll, beforeEach, expect, test } from "bun:test";
import { moveSelection, revealPane, selectionTop, WORKSPACE_MOTION } from "./workspace-motion.ts";

type Played = { id: string; frames: Keyframe[]; cancelled: boolean; cancel(): void };
let page: Played[] = [];

class FakeElement {
  playing: Played[] = [];
  constructor(
    readonly top = 0,
    readonly drawn = "none",
  ) {}
  getBoundingClientRect() {
    return { top: this.top };
  }
  getAnimations() {
    return this.playing.filter(({ cancelled }) => !cancelled);
  }
  animate(frames: Keyframe[], { id = "" }: KeyframeAnimationOptions) {
    const animation: Played = {
      id,
      frames,
      cancelled: false,
      cancel: () => (animation.cancelled = true),
    };
    this.playing.push(animation);
    page.push(animation);
    return animation;
  }
}
const real = (element: FakeElement) => element as unknown as HTMLElement;

const media = {
  matches: false,
  changed: (_event: { matches: boolean }) => {},
  addEventListener(_type: string, listener: (event: { matches: boolean }) => void) {
    this.changed = listener;
  },
};
const runtime = globalThis as unknown as Record<string, unknown>;
const saved = ["matchMedia", "document", "getComputedStyle"].map((name) => [name, runtime[name]]);
runtime.matchMedia = () => media;
runtime.document = { getAnimations: () => page.filter(({ cancelled }) => !cancelled) };
runtime.getComputedStyle = (element: FakeElement) => ({ translate: element.drawn });
afterAll(() => {
  for (const [name, value] of saved) runtime[name as string] = value;
});
beforeEach(() => {
  page = [];
  media.matches = false;
});

test("a new reveal replaces the one still running and leaves other motion alone", () => {
  const element = new FakeElement();
  const other = element.animate([], { id: "other" });
  revealPane(real(element), 0, 9);
  revealPane(real(element), 0, -9);
  expect(other.cancelled).toBe(false);
  expect(element.getAnimations().filter(({ id }) => id === WORKSPACE_MOTION)).toHaveLength(1);
  expect(element.getAnimations().at(-1)?.frames[0]?.translate).toBe("0px -9px");
});

test("an interrupted selection continues from where its background was drawn", () => {
  const from = selectionTop(real(new FakeElement(400, "0px -120px")));
  const next = new FakeElement(100);
  moveSelection(real(next), from);
  expect(next.playing[0]?.frames[0]?.translate).toBe("0px 180px");
});

test("reduced motion stops what is running and starts nothing more", () => {
  const element = new FakeElement();
  revealPane(real(element), 14, 0);
  media.matches = true;
  media.changed({ matches: true });
  revealPane(real(element), 14, 0);
  expect(element.playing).toHaveLength(1);
  expect(element.getAnimations()).toHaveLength(0);
});
