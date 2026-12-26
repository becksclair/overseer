import { afterEach, expect, test } from "bun:test";
import { leavesNoFocus } from "./leaving-focus.ts";

const realDocument = globalThis.document;
afterEach(() => {
  globalThis.document = realDocument;
});

test("the focus is lost with an area that has it, or once WebKit took it from a tapped button", () => {
  const body = {} as HTMLElement;
  const inside = {} as Element;
  const composer = {} as Element;
  const area = { contains: (element: unknown) => element === inside } as Element;
  const leaves = (activeElement: Element | null) => {
    globalThis.document = { body, activeElement } as Document;
    return leavesNoFocus(area);
  };
  expect(leaves(inside)).toBe(true);
  expect(leaves(body)).toBe(true);
  expect(leaves(null)).toBe(true);
  expect(leaves(composer)).toBe(false);
});
