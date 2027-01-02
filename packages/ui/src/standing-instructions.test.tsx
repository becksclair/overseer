import { afterEach, beforeEach, expect, test } from "bun:test";
import type { StandingInstructionChange } from "@overseer/protocol";
import { elementTree, mountComponent, type RenderedElement } from "./component-fixture.ts";
import { StandingInstructionsPanel } from "./standing-instructions.tsx";

const rule = {
  id: "00000000-0000-4000-8000-000000000001",
  revision: 2,
  text: "Keep replies short when I am walking.",
  createdBy: "owner",
  updatedAt: "2026-12-20T10:30:00.000Z",
};
const realDocument = globalThis.document;
const realSetInterval = globalThis.setInterval;

beforeEach(() => {
  globalThis.document = Object.assign(new EventTarget(), { hidden: false }) as Document;
  globalThis.setInterval = (() => 0) as unknown as typeof setInterval;
});
afterEach(() => {
  globalThis.document = realDocument;
  globalThis.setInterval = realSetInterval;
});

async function mount(
  change: (request: StandingInstructionChange) => Promise<unknown>,
  listed: object = rule,
) {
  const changes: StandingInstructionChange[] = [];
  const panel = mountComponent(
    StandingInstructionsPanel,
    {
      className: "sheet",
      onBack() {},
      api: {
        list: async () => ({ instructions: [listed] }),
        change(request) {
          changes.push(request);
          return change(request);
        },
      },
    },
    { effects: true },
  );
  await panel.settle();
  panel.render();

  const button = (label: string): RenderedElement | undefined =>
    [...elementTree(panel.element("standing-panel"))].find(({ props }) =>
      [props.children].flat().some((child) => typeof child === "string" && child.trim() === label),
    );
  return {
    panel,
    changes,
    button,
    press: (label: string) => panel.fire(button(label)!, "onClick"),
    escape(isComposing = false) {
      let handled = false;
      panel.fire("standing-panel", "onKeyDown", {
        key: "Escape",
        nativeEvent: { isComposing },
        preventDefault: () => (handled = true),
      });
      return handled;
    },
  };
}

test("Escape leaves the editor first and settings second", async () => {
  const { panel, press, escape } = await mount(async () => ({}));
  expect(escape()).toBe(false);

  press("Add instruction");
  expect(panel.markup()).toContain("New instruction");
  expect(escape(true)).toBe(false);
  expect(panel.markup()).toContain("New instruction");

  expect(escape()).toBe(true);
  expect(panel.markup()).not.toContain("New instruction");
  expect(escape()).toBe(false);
});

test("deleting starts on Cancel and sends nothing until confirmed", async () => {
  const { panel, changes, button, press } = await mount(async () => ({ instructions: [] }));
  press("Delete");
  expect(button("Cancel")!.props.autoFocus).toBe(true);
  expect(button("Confirm deletion")!.props.autoFocus).toBeUndefined();
  expect(changes).toEqual([]);

  press("Confirm deletion");
  await panel.settle();
  panel.render();
  expect(changes).toEqual([{ action: "delete", id: rule.id, revision: rule.revision }]);
  expect(panel.markup()).toContain("No standing instructions yet.");
});

test("Escape cannot drop a change that is still being saved", async () => {
  const answer = Promise.withResolvers<unknown>();
  const { panel, button, press, escape } = await mount(() => answer.promise);
  press("Delete");
  press("Confirm deletion");
  expect(escape()).toBe(true);
  expect(button("Confirm deletion")).toBeDefined();

  answer.reject(new Error("denied"));
  await panel.settle();
  panel.render();
  expect(panel.markup()).toContain("Could not confirm the change.");
  expect(panel.markup()).toContain(rule.text);
});

test.each([
  [{}, "Added by you ·"],
  [{ createdBy: "assistant" }, "Added by your assistant ·"],
  [
    { createdBy: "assistant", sources: [{ kind: "mail", name: "Nora" }, { kind: "web" }] },
    "Added by your assistant after reading mail (Nora) and web pages ·",
  ],
  [
    { sources: [{ kind: "whatsapp" }] },
    "Added by you, changed by your assistant after reading WhatsApp ·",
  ],
])("the list says where a rule came from: %j", async (from, shown) => {
  const { panel } = await mount(async () => ({}), { ...rule, ...from });
  expect(panel.markup().replaceAll("<!-- -->", "")).toContain(shown);
});
