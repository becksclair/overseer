import { afterEach, beforeEach, expect, test } from "bun:test";
import type { OwnWriting, OwnWritingUpdate } from "@overseer/protocol";
import { elementTree, mountComponent } from "../component-fixture.ts";
import { OwnWritingSetting } from "./own-writing.tsx";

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

async function mount(saved: OwnWriting | undefined, put: (update: OwnWritingUpdate) => unknown) {
  const updates: OwnWritingUpdate[] = [];
  const server = { saved };
  const view = mountComponent(
    OwnWritingSetting,
    {
      api: {
        async get() {
          if (!server.saved) throw new Error("No connection");
          return server.saved;
        },
        async put(update) {
          updates.push(update);
          return put(update);
        },
      },
    },
    { effects: true },
  );
  const settle = async () => {
    await view.settle();
    view.render();
  };
  await settle();
  const all = () => [...elementTree(view.tree())];
  const box = () => all().find(({ type }) => type === "input")!;
  return {
    server,
    updates,
    settle,
    box,
    alert: () => all().find(({ props }) => props.role === "alert"),
    async flip(checked: boolean) {
      view.fire(box(), "onChange", { currentTarget: { checked } });
      await settle();
    },
  };
}

test("shows the saved choice and changes it", async () => {
  const { box, flip, updates } = await mount({ revision: 3, enabled: true }, ({ enabled }) => ({
    revision: 4,
    enabled,
  }));
  expect(box().props).toMatchObject({ checked: true, disabled: false });
  await flip(false);
  expect(updates).toEqual([{ expectedRevision: 3, enabled: false }]);
  expect(box().props.checked).toBe(false);
});

test("cannot be used while the choice is unknown", async () => {
  const { box } = await mount(undefined, () => ({}));
  expect(box().props).toMatchObject({ checked: false, disabled: true });
});

test("says that it was not saved, and shows what another device has chosen", async () => {
  const { box, flip, alert, server, settle } = await mount({ revision: 1, enabled: true }, () => {
    throw new Error("409");
  });
  server.saved = { revision: 2, enabled: false };
  await flip(true);
  await settle();
  expect(alert()).toBeDefined();
  expect(box().props.checked).toBe(false);
});
