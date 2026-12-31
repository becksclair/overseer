import { afterEach, beforeEach, expect, test } from "bun:test";
import type { OwnWriting, OwnWritingUpdate } from "@overseer/protocol";
import { elementTree, mountComponent } from "../component-fixture.ts";
import { OwnWritingSetting } from "./own-writing.tsx";

const realDocument = globalThis.document;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realObserver = globalThis.MutationObserver;
let changed: () => void;
let tick: (() => void) | undefined;
beforeEach(() => {
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    documentElement: { dataset: { settingsPage: "chat" } },
  }) as unknown as Document;
  globalThis.MutationObserver = class {
    constructor(callback: () => void) {
      changed = callback;
    }
    observe() {}
    disconnect() {}
  } as unknown as typeof MutationObserver;
  tick = undefined;
  globalThis.setInterval = ((callback: () => void) => {
    tick = callback;
    return 1;
  }) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {
    tick = undefined;
  }) as typeof clearInterval;
});
afterEach(() => {
  globalThis.document = realDocument;
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
  globalThis.MutationObserver = realObserver;
});

async function mount(saved: OwnWriting | undefined, put: (update: OwnWritingUpdate) => unknown) {
  const updates: OwnWritingUpdate[] = [];
  const server = { reads: 0, saved, answer: undefined as Promise<OwnWriting> | undefined };
  const view = mountComponent(
    OwnWritingSetting,
    {
      api: {
        async get() {
          server.reads++;
          if (server.answer) return server.answer;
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
  const shows = () => all().length > 0;
  const box = () => all().find(({ type }) => type === "input")!;
  return {
    server,
    updates,
    settle,
    shows,
    box,
    alert: () => all().find(({ props }) => props.role === "alert"),
    /** The owner comes back to the app, which reads the choice again. */
    async look() {
      document.dispatchEvent(new Event("visibilitychange"));
      await settle();
    },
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
  expect(box().props).toMatchObject({ checked: true, "aria-disabled": false });
  await flip(false);
  expect(updates).toEqual([{ expectedRevision: 3, enabled: false }]);
  expect(box().props.checked).toBe(false);
});

test("is not shown as off while the choice is unknown, as on an older daemon", async () => {
  const { box, server, shows, look } = await mount(undefined, () => ({}));
  expect(shows()).toBe(false);
  server.saved = { revision: 1, enabled: true };
  await look();
  expect(box().props).toMatchObject({ checked: true, "aria-disabled": false });
  // One that was read once stays while there is no connection.
  server.saved = undefined;
  await look();
  expect(box().props.checked).toBe(true);
});

const refused = () => {
  throw new Error("409");
};

test("says that it was not saved, and shows what another device has chosen", async () => {
  const { box, flip, alert, server } = await mount({ revision: 1, enabled: true }, refused);
  server.saved = { revision: 3, enabled: true };
  await flip(false);
  expect(alert()).toBeDefined();
  expect(box().props.checked).toBe(true);
});

test("says nothing if another device has just made the same choice", async () => {
  const { box, flip, alert, server } = await mount({ revision: 1, enabled: true }, refused);
  server.saved = { revision: 2, enabled: false };
  await flip(false);
  expect(alert()).toBeUndefined();
  expect(box().props).toMatchObject({ checked: false, "aria-disabled": false });
});

test("says that it was not saved if nothing can be read then either", async () => {
  const { box, flip, alert, server } = await mount({ revision: 1, enabled: true }, refused);
  server.saved = undefined;
  await flip(false);
  expect(alert()).toBeDefined();
  expect(box().props).toMatchObject({ checked: true, "aria-disabled": false });
});

test("stops saying that it was not saved once a read shows that it was", async () => {
  const { flip, alert, server, look } = await mount({ revision: 1, enabled: true }, refused);
  server.saved = undefined;
  await flip(false);
  expect(alert()).toBeDefined();
  server.saved = { revision: 1, enabled: true };
  await look();
  expect(alert()).toBeDefined();
  server.saved = { revision: 2, enabled: false };
  await look();
  expect(alert()).toBeUndefined();
  // Whatever another device chooses after that is not a failure here.
  server.saved = { revision: 3, enabled: true };
  await look();
  expect(alert()).toBeUndefined();
});

test("keeps the keyboard on the switch during a save, and ignores a second tap", async () => {
  const answer = Promise.withResolvers<OwnWriting>();
  const { box, flip, updates, settle } = await mount(
    { revision: 1, enabled: true },
    () => answer.promise,
  );
  await flip(false);
  expect(box().props["aria-disabled"]).toBe(true);
  expect(box().props.disabled).toBeUndefined();
  await flip(false);
  expect(updates).toHaveLength(1);
  answer.resolve({ revision: 2, enabled: false });
  await settle();
  expect(box().props).toMatchObject({ checked: false, "aria-disabled": false });
});

test("a slow read does not bring back what a later one has replaced", async () => {
  const { box, server, look, settle } = await mount({ revision: 1, enabled: true }, refused);
  const slow = Promise.withResolvers<OwnWriting>();
  server.answer = slow.promise;
  await look();
  server.answer = undefined;
  server.saved = { revision: 2, enabled: false };
  await look();
  expect(box().props.checked).toBe(false);
  slow.resolve({ revision: 1, enabled: true });
  await settle();
  expect(box().props.checked).toBe(false);
});

test("only the visible Chat settings page reads the shared switch", async () => {
  const page = document.documentElement.dataset;
  delete page.settingsPage;
  const { server, look, box, settle } = await mount({ revision: 1, enabled: true }, refused);
  await look();
  expect(server.reads).toBe(0);
  expect(tick).toBeUndefined();

  page.settingsPage = "chat";
  changed();
  await settle();
  expect(box().props.checked).toBe(true);
  server.saved = { revision: 2, enabled: false };
  tick!();
  await settle();
  expect(box().props.checked).toBe(false);
  expect(server.reads).toBe(2);

  Object.assign(document, { hidden: true });
  await look();
  expect(tick).toBeUndefined();
  page.settingsPage = "voice";
  changed();
  Object.assign(document, { hidden: false });
  await look();
  expect(server.reads).toBe(2);
  expect(tick).toBeUndefined();
  page.settingsPage = "chat";
  changed();
  expect(server.reads).toBe(3);
  delete page.settingsPage;
  changed();
  expect(tick).toBeUndefined();
});
