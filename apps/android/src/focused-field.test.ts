import { afterEach, expect, test } from "bun:test";
import { keepFocusedFieldVisible } from "./focused-field.ts";

const runtime = globalThis as Record<string, any>;
const names = ["document", "addEventListener", "requestAnimationFrame", "cancelAnimationFrame"];
const originals = names.map((name) => [name, runtime[name]] as const);
const now = performance.now;
afterEach(() => {
  for (const [name, value] of originals) runtime[name] = value;
  performance.now = now;
});

/** A 46 px field on a page the keyboard has shortened to 398 px. */
function page() {
  let clock = 0;
  let next: (() => void) | undefined;
  const listeners = new Map<string, (event: { target?: unknown }) => void>();
  const field = {
    top: 700,
    matches: () => true,
    getBoundingClientRect: () => ({ top: field.top }),
    scrollIntoView() {
      field.top = Math.min(Math.max(field.top, 0), 398 - 46);
    },
  };
  runtime.document = { activeElement: field };
  runtime.addEventListener = (type: string, listener: () => void) => listeners.set(type, listener);
  runtime.requestAnimationFrame = (callback: () => void) => {
    next = callback;
    return 1;
  };
  runtime.cancelAnimationFrame = () => (next = undefined);
  performance.now = () => clock;
  keepFocusedFieldVisible();
  return {
    field,
    dispatch: (type: string, target?: unknown) => listeners.get(type)!({ target }),
    run(ms: number) {
      for (const end = clock + ms; clock < end;) {
        clock += 16;
        const callback = next;
        next = undefined;
        callback?.();
      }
    },
  };
}

test("brings the field back when WebKit scrolls the page after the resize", () => {
  const { field, dispatch, run } = page();
  dispatch("resize");
  expect(field.top).toBe(352);
  run(16);
  field.top = -61;
  run(16);
  expect(field.top).toBe(0);
});

test("leaves the page alone once it is still, and as soon as the owner touches it", () => {
  const settled = page();
  settled.dispatch("resize");
  settled.run(400);
  settled.field.top = 900;
  settled.run(400);
  expect(settled.field.top).toBe(900);

  const touched = page();
  touched.dispatch("resize");
  touched.run(16);
  touched.dispatch("pointerdown");
  touched.field.top = 900;
  touched.run(400);
  expect(touched.field.top).toBe(900);
});

test("a hand scroll outlasts later keyboard changes until a field is chosen again", () => {
  for (const [scroll, choose] of [
    ["touchmove", "focusin"],
    ["wheel", "click"],
  ] as const) {
    const { field, dispatch, run } = page();
    dispatch("focusin");
    dispatch("resize");
    run(400);
    dispatch(scroll);
    field.top = 900;
    dispatch("click", "elsewhere");
    dispatch("resize");
    run(400);
    expect(field.top).toBe(900);

    dispatch(choose, field);
    dispatch("resize");
    expect(field.top).toBe(352);
  }
});
