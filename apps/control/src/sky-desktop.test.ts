import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stoppedClock } from "@overseer/test-support/clock";
import { arrival, until } from "@overseer/test-support";
import { createSkyDesktop, type SkyDesktopElement } from "./sky-desktop.ts";
import {
  type Action,
  type Json,
  attempt,
  box,
  byId,
  click,
  copies,
  desktop,
  displays,
  driver,
  editor,
  element,
  entry,
  expectAction,
  flags,
  inspect,
  inspectAll,
  invoke,
  manyWindows,
  nativeDriver,
  observe,
  offscreen,
  publishDisplaysIn,
  replaceDesktop,
  restartService,
  root,
  screens,
  service,
  stale,
  textSize,
  tinyCell,
  twinRows,
  useSkyDesktop,
} from "./sky-desktop-fixture.ts";

useSkyDesktop();

test("only the current Finder view can identify a single visible selected file", async () => {
  service.windows[0]!.app_id = "com.apple.finder";
  const file = element(0, "text", "ax_role=AXTextField", {
    value: "Report.png",
    state_flags: ["ax", "selected"],
  });
  service.elements = [file];
  const first = await observe();
  expect(desktop.fileContext?.(first.id, 0)).toEqual({
    kind: "finder",
    windowId: 7,
    name: "Report.png",
  });
  expect(desktop.fileContext?.(first.id, 1)).toBeUndefined();
  for (const other of [
    [file, { ...file, element_index: 1, value: "second.png" }],
    [{ ...file, state_flags: ["selected", "password"] }],
    [{ ...file, state_flags: ["selected", "hidden"] }],
    [{ ...file, state_flags: ["selected", "offscreen"] }],
    [{ ...file, text: { content_suppressed: true } }],
    [{ ...file, ...offscreen }],
    [{ ...file, state_flags: [] }],
  ]) {
    service.elements = other;
    expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
  }
  expect(desktop.fileContext?.(first.id, 0)).toBeUndefined();
  service.elements = [file];
  service.windows[0]!.app_id = "com.example.Finder";
  desktop.invalidate?.();
  expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
});

test("only Safari's visible HTTPS address can supply the private browser origin", async () => {
  service.windows[0]!.app_id = "com.apple.Safari";
  const chrome = [element(0, "window", ""), element(1, "tool_bar", "", { parent_index: 0 })];
  const field = element(2, "text", "Smart Search field in a private window", {
    parent_index: 1,
    value: "https://Example.org:443/doc?q=private",
  });
  service.elements = [...chrome, field];
  const result = await observe();
  expect(desktop.fileContext?.(result.id, 0)).toEqual({
    kind: "safari",
    originHash: createHash("sha256").update("https://example.org").digest("hex"),
  });
  expect(desktop.fileContext?.(result.id, 1)).toBeUndefined();
  for (const elements of [
    [field, { ...field, element_index: 3 }],
    [{ ...field, parent_index: 0 }],
    [{ ...field, parent_index: 4 }],
    [{ ...field, parent_index: 2 }],
    [
      element(2, "document", "", { parent_index: 1 }),
      { ...field, element_index: 3, parent_index: 2 },
    ],
    [
      element(2, "document", "", { parent_index: 0 }),
      element(3, "tool_bar", "", { parent_index: 2 }),
      { ...field, element_index: 4, parent_index: 3 },
    ],
    [{ ...field, value: "http://example.org" }],
    [{ ...field, value: "https://other@example.org" }],
    [{ ...field, state_flags: ["password"] }],
    [{ ...field, text: { truncated: true } }],
    [{ ...field, name: "Address" }],
    [{ ...field, ...offscreen }],
  ]) {
    service.elements = [...chrome, ...elements];
    expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
  }
  service.elements = [...chrome, field];
  service.windows[0]!.app_id = "com.example.Safari";
  desktop.invalidate?.();
  expect(desktop.fileContext?.((await observe()).id, 0)).toBeUndefined();
});

describe("parallel Mac reads", () => {
  test("window discovery overlaps, captures share the newest service snapshot, input waits", async () => {
    const native = nativeDriver();
    const paused = Promise.withResolvers<void>();
    let pending = 0,
      peak = 0,
      captures = 0,
      frames = 0,
      inputs = 0;
    const windows = native.listWindows;
    const capture = native.capture;
    desktop.dispose();
    replaceDesktop(
      driver({
        ...native,
        async listWindows(live) {
          pending++;
          peak = Math.max(peak, pending);
          try {
            await paused.promise;
            return await windows(live);
          } finally {
            pending--;
          }
        },
        async capture(window, live) {
          expect(captures++).toBe(0);
          frames++;
          try {
            return await capture(window, live);
          } finally {
            captures--;
          }
        },
      }),
    );
    service.act = () => {
      inputs++;
    };
    const reads = [
      observe({ app: "Notes" }),
      invoke("desktop_list_windows", {}),
      invoke("desktop_list_windows", { app: "Notes" }),
      observe({ app: "Notes" }),
    ];
    const action = invoke("desktop_launch_app", { bundle_id: "com.example.Notes" });
    await Bun.sleep(15);
    const first = [peak, frames, inputs];
    paused.resolve();
    const [before, list, scoped, after] = await Promise.all(reads);
    await action;
    expect(first).toEqual([4, 0, 0]);
    expect(list).toMatchObject({ kind: "windows" });
    expect(scoped).toMatchObject({ kind: "windows" });
    expect(before).toHaveProperty("id");
    expect(after).toHaveProperty("id");
    expect(frames).toBeGreaterThanOrEqual(2);
  });

  test("a focus change is a barrier for the next read, even if an earlier read is slow", async () => {
    const order: string[] = [];
    const pending = Promise.withResolvers<void>();
    const native = nativeDriver();
    desktop.dispose();
    replaceDesktop(
      driver({
        ...native,
        async listWindows(live) {
          order.push("list");
          if (order.length === 1) await pending.promise;
          return native.listWindows(live);
        },
        async launch() {
          order.push("launch");
          return { kind: "refused", code: "MacosAppLaunchDisabled" } as const;
        },
      }),
    );
    const batch = [
      invoke("desktop_list_windows", {}),
      invoke("desktop_launch_app", { bundle_id: "com.example.Notes" }),
      invoke("desktop_list_windows", {}),
    ];
    await Bun.sleep(10);
    expect(order).toEqual(["list"]);
    pending.resolve();
    await Promise.all(batch);
    expect(order).toEqual(["list", "launch", "list"]);
  });
});

describe("tools", () => {
  test("every tool has a closed object schema and reaches the driver", async () => {
    for (const { name, inputSchema } of desktop.tools) {
      const schema = inputSchema.toJSONSchema({ io: "input" });
      expect(schema).toMatchObject({ type: "object", additionalProperties: false });
      expect(await invoke(name, { command: "ls" })).toMatchObject({ code: "InvalidArguments" });
    }
    expect(await invoke("toString", {})).toMatchObject({ code: "InvalidArguments" });
    expect(service.requests).toEqual([]);
  });

  test("refuses an aim that is missing, partial or doubled", async () => {
    const { id } = await observe();
    for (const aim of [{}, { x: 1 }, { x: 1, y: 1, element: 0 }])
      expect(await invoke("desktop_click", { observation: id, ...aim })).toMatchObject({
        kind: "refused",
        code: "InvalidArguments",
      });
    expect(desktop.isLatest(id)).toBe(true);
  });
});

describe("selection", () => {
  test("lists every window without exclusions", async () => {
    const result = await invoke("desktop_list_windows", {});
    expect(result).toMatchObject({
      kind: "windows",
      omitted: 0,
      windows: [
        { pid: 42, window_id: 7, app: "Notes", bundle_id: "com.example.Notes", focused: true },
        { pid: 43, window_id: 8, app: "Paint" },
      ],
    });
    expect(await invoke("desktop_list_windows", { app: "paint" })).toMatchObject({
      windows: [{ window_id: 8 }],
    });
  });

  test("observes the focused window, then keeps the selected one", async () => {
    expect((await observe()).window.window_id).toBe(7);
    expect((await observe({ app: "Paint" })).window.window_id).toBe(8);
    expect((await observe()).window.window_id).toBe(8);
  });

  test("never substitutes another window for a wrong or reused identity", async () => {
    expect(await invoke("desktop_observe", { pid: 43, window_id: 7 })).toMatchObject({
      kind: "refused",
      code: "WindowNotFound",
    });
    await observe({ pid: 42, window_id: 7 });
    service.windows[0]!.pid = 99;
    expect(await invoke("desktop_observe", {})).toMatchObject({ code: "WindowNotFound" });
  });

  test("asks which window when an app has several", async () => {
    service.windows.push({ ...service.windows[1], window_id: "9", title: "Second" });
    expect(await invoke("desktop_observe", { app: "Paint" })).toMatchObject({
      kind: "refused",
      code: "AmbiguousApp",
      windows: [{ window_id: 8 }, { window_id: 9 }],
    });
  });

  test("a private image needs the complete request and copy identity", async () => {
    let foreign = "";
    service.copy = (prefix) => {
      foreign = `${prefix}-sample.webp`;
      writeFileSync(join(copies, foreign), service.screen, { mode: 0o600 });
      return foreign;
    };
    const result = await invoke("desktop_observe", {});
    expect(result.kind).toBe("refused");
    expect(readdirSync(copies)).toEqual([foreign]);
    expect(service.actions()).toEqual([]);
  });

  test("returns a transient image and bounded labels, without secure text", async () => {
    const observation = await observe();
    expect(Buffer.from(observation.png.subarray(1, 4)).toString()).toBe("PNG");
    expect(observation).toMatchObject({ width: 200, height: 100, accessibility: "complete" });
    expect(observation.elements.map(({ id }) => id)).toEqual([0, 1, 2, 3, 4]);
    expect(observation.elements[0]).toEqual({
      id: 0,
      role: "button",
      label: "Send",
      actions: ["click", "activate"],
      box: [10, 10, 40, 10],
    });
    expect(JSON.stringify(observation.elements)).not.toContain("hunter2");
    expect(readdirSync(copies)).toEqual([]);

    service.elements = Array.from({ length: 900 }, (_, i) =>
      element(i, "text", `${i} ${"x".repeat(i === 899 ? 5000 : 5)}`),
    );
    const dense = await observe();
    expect(JSON.stringify(dense.elements).length).toBeLessThanOrEqual(16_000);
    expect(dense.elements.length + dense.omitted).toBe(900);
    const found = await observe({ find: "899 " });
    expect(found.elements).toHaveLength(1);
    expect(found.elements[0]!.label!.length).toBeLessThan(210);
  });

  describe("a window with more elements than fit", () => {
    test("lists every row of a long list, the selected one in full", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, i === 158 ? { ...flags("selected"), ...offscreen } : {}),
      );
      const { elements, omitted, note } = await observe();
      expect(omitted).toBe(0);
      expect(elements.map(({ id }) => id)).toEqual(Array.from({ length: 160 }, (_, i) => i));
      expect(elements[158]).toMatchObject({ states: ["selected"], box: [0, 500, 9, 9] });
      expect(elements[158]!.brief).toBeUndefined();

      const brief = elements.filter((item) => item.brief);
      expect(brief.length).toBeGreaterThan(0);
      expect(brief.every((item) => item.label && !item.box && !item.actions)).toBe(true);
      expect(note).toContain("marked brief");
      expect(note).not.toContain("not listed");
      expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    });

    test("a briefly listed element keeps its id and can be used without another look", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) => entry(i));
      const { id, elements } = await observe();
      const captures = service.requests.filter(({ type }) => type === "mac_appshot").length;
      const brief = elements.findLast((item) => item.brief)!;
      expect(captures).toBe(1);
      await invoke("desktop_element", {
        observation: id,
        element: brief.id,
        operation: "activate",
      });
      const sent = service.requests.find(({ type }) => type === "execute_action")!.request;
      expect(sent.element_index).toBe(brief.id);
      expect(service.elements[sent.element_index]!.name).toBe(brief.label);
    });

    test.each(["selected", "focused"])(
      "keeps the %s element and dialogs, and counts what is left out",
      async (state) => {
        service.elements = Array.from({ length: 2000 }, (_, i) => entry(i));
        service.elements[1998] = entry(1998, { ...flags(state), ...offscreen });
        service.elements[1999] = element(1999, "dialog", "Save", offscreen);
        const { elements, omitted, note } = await observe();
        expect(elements.find(({ id }) => id === 1998)).toMatchObject({ states: [state] });
        expect(elements.find(({ id }) => id === 1999)).toMatchObject({ role: "dialog" });
        expect(omitted).toBe(2000 - elements.length);
        expect(omitted).toBeGreaterThan(0);
        expect(note).toContain(`${omitted} more elements are not listed`);
        expect(service.requests.filter(({ type }) => type === "mac_appshot")).toHaveLength(1);

        const found = await observe({ find: "Entry 1500 " });
        expect(found).toMatchObject({ omitted: 0, elements: [{ id: 1500 }] });
        expect(found.note).toBeUndefined();
      },
    );

    test("selecting everything leaves room for the visible controls", async () => {
      service.elements = [
        ...Array.from({ length: 2000 }, (_, i) => entry(i, { ...flags("selected"), ...offscreen })),
        element(2000, "button", "Move", { semantic_actions: ["click"] }),
      ];
      service.elements[2000]!.bounds = { x: 1, y: 1, width: 9, height: 9, space: "stream_pixels" };
      const { elements } = await observe();
      expect(elements.at(-1)).toMatchObject({ id: 2000, label: "Move" });
      expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    });

    test("the count alone leaves nothing out, and one large element does not hide the rest", async () => {
      service.elements = Array.from({ length: 300 }, (_, i) => tinyCell(i));
      const all = await observe();
      expect(all).toMatchObject({ omitted: 0 });
      expect(all.elements).toHaveLength(300);
      expect(all.note).toBeUndefined();

      // Full budget but for a little space: the long labels do not fit, the short ones still do.
      service.elements = Array.from({ length: 400 }, (_, i) =>
        i < 390 ? element(i, "text", "y".repeat(180), { bounds: null }) : tinyCell(i),
      );
      const { elements, omitted } = await observe();
      expect(elements.some(({ label }) => label === "a")).toBe(true);
      expect(elements.length + omitted).toBe(400);
    });

    describe("with an open dialog", () => {
      const inWindow = { x: 5, y: 5, width: 50, height: 9, space: "stream_pixels" };
      const at = (parent: number | null, extra: Json = {}) => ({
        parent_index: parent,
        bounds: inWindow,
        ...extra,
      });
      /** A page that fills the budget, then a sheet with a file list before its last buttons. */
      function sheet({ page = 400, rows = 8, focus = true, extra = {} as Json } = {}) {
        const first = page + 1;
        const last = first + 5 + rows;
        service.elements = [
          element(0, "window", "Page"),
          ...Array.from({ length: page - 1 }, (_, i) => entry(i + 1, { parent_index: 0 })),
          element(page, "dialog", "", at(0)),
          element(first, "text", "Save As", {
            ...at(page),
            ...(focus && flags("focused")),
            value: "drawing.png",
            semantic_actions: ["focus", "set_value"],
          }),
          element(first + 1, "combo_box", "Where", {
            ...at(page),
            value: "Downloads",
            semantic_actions: ["click", "showmenu"],
          }),
          element(first + 2, "pane", "", at(page)),
          element(first + 3, "tree", "Files", at(first + 2)),
          ...Array.from({ length: rows }, (_, i) =>
            entry(first + 4 + i, { ...at(first + 3), role: "tree_item", ...extra }),
          ),
          element(last - 1, "button", "Cancel", { ...at(page), semantic_actions: ["click"] }),
          element(last, "button", "Save", { ...at(page), semantic_actions: ["click"] }),
        ];
        return { saveAs: first, where: first + 1, row: first + 4, cancel: last - 1, save: last };
      }
      const shown: SkyDesktopElement["box"] = [5, 5, 50, 9];

      async function expectControls(ids: ReturnType<typeof sheet>) {
        const view = await observe();
        expect(byId(view.elements, ids.saveAs)).toMatchObject({ value: "drawing.png", box: shown });
        expect(byId(view.elements, ids.where)).toMatchObject({
          value: "Downloads",
          actions: ["click", "showmenu"],
          box: shown,
        });
        for (const id of [ids.cancel, ids.save])
          expect(byId(view.elements, id)).toMatchObject({ actions: ["click"], box: shown });
        expect(textSize(view.elements)).toBeLessThanOrEqual(16_000);
        expect(view.elements.length + view.omitted).toBe(
          (await inspectAll(view.id)).flatMap(({ elements }) => elements).length,
        );
        const order = view.elements.map(({ id }) => id);
        expect(order).toEqual(order.toSorted((a, b) => a - b));
        return view;
      }

      test.each([
        ["a page of 164 elements", { page: 164, rows: 29 }],
        ["a page that fills the budget alone", {}],
        ["no focus in the dialog", { focus: false }],
        ["a very long file list", { rows: 1500 }],
        ["a whole file list selected", { rows: 1500, extra: flags("selected") }],
      ])("its controls come first and in full: %s", async (_, shape) => {
        await expectControls(sheet(shape));
      });

      test("the window behind it is still listed", async () => {
        const ids = sheet();
        const { elements } = await expectControls(ids);
        expect(elements.filter(({ id }) => id < 400).length).toBeGreaterThan(50);

        // Even when the dialog alone has more controls than fit in full.
        for (let i = 0; i < 80; i++)
          service.elements.push(
            element(ids.save + 1 + i, "button", `Choice ${i} ${"x".repeat(40)}`, {
              ...at(400),
              semantic_actions: ["click", "activate", "showmenu"],
            }),
          );
        const crowded = (await observe()).elements;
        expect(crowded.filter(({ id }) => id > ids.save)).toHaveLength(80);
        expect(crowded.some(({ id }) => id < 400)).toBe(true);
        expect(textSize(crowded)).toBeLessThanOrEqual(16_000);
      });

      test("a large selection behind it keeps its share", async () => {
        const ids = sheet();
        for (let i = 1; i < 400; i++)
          service.elements[i]!.state_flags = ["ax", "enabled", "selected"];
        const { elements } = await expectControls(ids);
        const held = elements.filter(({ states }) => states?.includes("selected"));
        expect(textSize(held)).toBeGreaterThan(7_000);
      });

      test("focus decides between two dialogs", async () => {
        const ids = sheet();
        const next = ids.save + 1;
        service.elements.push(
          element(next, "dialog", "Replace?", at(400)),
          ...Array.from({ length: 150 }, (_, i) =>
            element(next + 1 + i, "button", `Answer ${i} ${"x".repeat(60)}`, {
              ...at(next),
              semantic_actions: ["click"],
            }),
          ),
        );
        expect(byId((await observe()).elements, ids.save)?.box).toEqual(shown);
        service.elements[ids.saveAs]!.state_flags = ["ax", "enabled"];
        service.elements[next + 1]!.state_flags = ["ax", "enabled", "focused"];
        expect(byId((await observe()).elements, next + 1)?.box).toEqual(shown);
        expect(byId((await observe()).elements, next + 2)?.box).toEqual(shown);
        expect(byId((await observe()).elements, ids.save)?.box).toBeUndefined();
      });

      test.each<[string, (ids: ReturnType<typeof sheet>) => unknown]>([
        ["none", () => null],
        ["itself", ({ save }) => save],
        ["a later element", ({ save }) => save + 1],
        ["one that does not exist", () => 99_999],
      ])("a control whose parent is %s is treated as part of the window", async (_, parent) => {
        const ids = sheet();
        service.elements.push(element(ids.save + 1, "dialog", "Later", at(ids.save)));
        service.elements[ids.save]!.parent_index = parent(ids) as null;
        const { elements } = await observe();
        expect(byId(elements, ids.cancel)).toMatchObject({ box: shown });
        expect(byId(elements, ids.save)?.box).toBeUndefined();
      });

      test("hidden controls gain nothing, and protected text stays withheld", async () => {
        const ids = sheet();
        service.elements[ids.cancel]!.state_flags = ["ax", "enabled", "offscreen"];
        Object.assign(service.elements[ids.where]!, { ...flags("password"), value: "hunter2" });
        const view = await observe();
        expect(byId(view.elements, ids.cancel)?.box).toBeUndefined();
        expect(byId(view.elements, ids.save)).toMatchObject({ box: shown });
        expect(JSON.stringify({ ...view, png: undefined })).not.toContain("hunter2");
      });

      test("every element can still be reached by page, and the last control used", async () => {
        const ids = sheet();
        const { id } = await observe();
        const read = (await inspectAll(id)).flatMap(({ elements }) => elements);
        const labelled = service.elements.filter(({ name }) => name).map((e) => e.element_index);
        expect(read.map((item) => item.id)).toEqual(labelled);
        await invoke("desktop_element", {
          observation: id,
          element: ids.save,
          operation: "activate",
        });
        const sent = service.requests.find(({ type }) => type === "execute_action")!.request;
        expect(sent.element_index).toBe(ids.save);
      });
    });

    describe("with an open menu or popover", () => {
      const inWindow = { x: 5, y: 5, width: 50, height: 9, space: "stream_pixels" };
      const emptyBox = { x: 5, y: 5, width: 0, height: 0, space: "stream_pixels" };
      const shown: SkyDesktopElement["box"] = [5, 5, 50, 9];
      const at = (parent: number | null, extra: Json = {}) => ({
        parent_index: parent,
        bounds: inWindow,
        ...extra,
      });

      function crowdedWindow(page = 400) {
        return [
          element(0, "window", "Page"),
          ...Array.from({ length: page - 1 }, (_, i) =>
            i === 4
              ? element(5, "button", "Delete", { ...at(0), semantic_actions: ["click"] })
              : entry(i + 1, { parent_index: 0 }),
          ),
        ];
      }

      test.each<[string, boolean]>([
        ["with an explicit menu container", true],
        ["when an unnamed menu container was pruned", false],
      ])(
        "an open context menu ranks first in full and marks its layer (%s)",
        async (_, wrapped) => {
          const base = crowdedWindow();
          const start = base.length;
          const parent = wrapped ? start : 0;
          const first = wrapped ? start + 1 : start;
          service.elements = [
            ...base,
            ...(wrapped ? [element(start, "menu", "", at(0))] : []),
            element(first, "menu_item", "Rename", { ...at(parent), semantic_actions: ["click"] }),
            element(first + 1, "menu_item", "Delete", {
              ...at(parent),
              semantic_actions: ["click"],
            }),
            element(first + 2, "menu_item", "Move", { ...at(parent), semantic_actions: ["click"] }),
          ];

          const view = await observe();
          for (const id of [first, first + 1, first + 2])
            expect(byId(view.elements, id)).toMatchObject({
              actions: ["click"],
              box: shown,
              layer: "menu",
            });
          expect(byId(view.elements, 5)?.layer).toBeUndefined();
          expect(view.elements.filter(({ id }) => id < start).length).toBeGreaterThan(50);
          expect(textSize(view.elements)).toBeLessThanOrEqual(16_000);
          const inspected = (await inspectAll(view.id)).flatMap(({ elements }) => elements);
          expect(view.elements.length + view.omitted).toBe(inspected.length);
          expect(byId(inspected, first + 1)).toMatchObject({ label: "Delete", layer: "menu" });
          expect(byId(inspected, 5)?.layer).toBeUndefined();
        },
      );

      test.each<[string, Json, Json]>([
        ["offscreen container", flags("offscreen"), {}],
        ["hidden container", flags("hidden"), {}],
        ["collapsed container", flags("collapsed"), {}],
        ["zero-size container", { bounds: emptyBox }, {}],
        ["container with no visible items", { bounds: null }, flags("offscreen")],
      ])("a closed context menu is ignored (%s)", async (_, menuExtra, itemExtra) => {
        const base = crowdedWindow();
        const menu = base.length;
        service.elements = [
          ...base,
          element(menu, "menu", "Context", at(0, menuExtra)),
          element(menu + 1, "menu_item", "Delete", {
            ...at(menu, itemExtra),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, menu + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test.each<[string, boolean]>([
        ["with a menu container", true],
        ["with pruned menu container", false],
      ])("an open pop-up button menu ranks first and marks its items (%s)", async (_, wrapped) => {
        const base = crowdedWindow();
        const popup = base.length;
        const menu = popup + 1;
        const first = wrapped ? menu + 1 : menu;
        const itemParent = wrapped ? menu : popup;
        service.elements = [
          ...base,
          element(popup, "combo_box", "Format", {
            ...at(0),
            ...flags("expanded"),
            value: "PNG",
            semantic_actions: ["click", "collapse", "showmenu"],
          }),
          ...(wrapped ? [element(menu, "menu", "", at(popup))] : []),
          element(first, "menu_item", "PNG", { ...at(itemParent), semantic_actions: ["click"] }),
          element(first + 1, "menu_item", "JPEG", {
            ...at(itemParent),
            semantic_actions: ["click"],
          }),
          element(first + 2, "menu_item", "Delete", {
            ...at(itemParent),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        for (const id of [first, first + 1, first + 2])
          expect(byId(elements, id)).toMatchObject({
            actions: ["click"],
            box: shown,
            layer: "menu",
          });
        expect(byId(elements, popup)?.layer).toBeUndefined();
        expect(byId(elements, 5)?.layer).toBeUndefined();
      });

      test.each<[string, boolean, Json, Json]>([
        ["collapsed trigger with menu container", true, flags("collapsed"), {}],
        ["collapsed trigger with pruned menu", false, flags("collapsed"), {}],
        ["unexpanded trigger with offscreen menu", true, {}, flags("offscreen")],
        ["unexpanded trigger with zero-size menu", true, {}, { bounds: emptyBox }],
      ])(
        "a closed pop-up button menu is ignored (%s)",
        async (_, wrapped, triggerExtra, menuExtra) => {
          const base = crowdedWindow();
          const popup = base.length;
          const menu = popup + 1;
          const first = wrapped ? menu + 1 : menu;
          const itemParent = wrapped ? menu : popup;
          service.elements = [
            ...base,
            element(popup, "combo_box", "Format", {
              ...at(0, triggerExtra),
              value: "PNG",
              semantic_actions: ["click", "expand", "showmenu"],
            }),
            ...(wrapped ? [element(menu, "menu", "", at(popup, menuExtra))] : []),
            element(first, "menu_item", "PNG", { ...at(itemParent), semantic_actions: ["click"] }),
            element(first + 1, "menu_item", "JPEG", {
              ...at(itemParent),
              semantic_actions: ["click"],
            }),
          ];

          const { elements } = await observe();
          expect(byId(elements, first)?.box).toBeUndefined();
          expect(byId(elements, first + 1)?.box).toBeUndefined();
          expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
        },
      );

      test("an open popover ranks its own controls first, marks them, and ignores closed submenus inside it", async () => {
        const base = crowdedWindow();
        const pop = base.length;
        const list = pop + 1;
        const rowCount = 400;
        const after = list + 1 + rowCount;
        service.elements = [
          ...base,
          element(pop, "popover", "Inspector", at(0)),
          element(list, "list", "Presets", at(pop)),
          ...Array.from({ length: rowCount }, (_, i) =>
            entry(list + 1 + i, { ...at(list), role: "list_item" }),
          ),
          element(after, "combo_box", "Format", {
            ...at(pop),
            ...flags("collapsed"),
            value: "PNG",
            semantic_actions: ["click", "expand"],
          }),
          element(after + 1, "menu", "", at(after)),
          element(after + 2, "menu_item", "TIFF", {
            ...at(after + 1),
            semantic_actions: ["click"],
          }),
          element(after + 3, "text", "Secret", {
            ...at(pop),
            ...flags("password"),
            value: "hunter2",
            semantic_actions: ["focus", "set_value"],
          }),
          element(after + 4, "button", "Hidden", {
            ...at(pop),
            ...flags("hidden"),
            semantic_actions: ["click"],
          }),
          element(after + 5, "button", "Delete", { ...at(pop), semantic_actions: ["click"] }),
        ];

        const view = await observe();
        expect(byId(view.elements, after)).toMatchObject({
          label: "Format",
          box: shown,
          layer: "popover",
        });
        expect(byId(view.elements, after + 5)).toMatchObject({
          label: "Delete",
          actions: ["click"],
          box: shown,
          layer: "popover",
        });
        expect(byId(view.elements, after + 2)?.box).toBeUndefined();
        expect(byId(view.elements, after + 2)?.layer).toBeUndefined();
        expect(byId(view.elements, after + 4)?.box).toBeUndefined();
        expect(byId(view.elements, 5)?.layer).toBeUndefined();
        expect(JSON.stringify({ ...view, png: undefined })).not.toContain("hunter2");
      });

      test.each<[string, Json, Json, Json]>([
        ["hidden popover", {}, flags("hidden"), {}],
        ["offscreen popover", {}, flags("offscreen"), {}],
        ["collapsed popover", {}, flags("collapsed"), {}],
        ["collapsed anchor button", flags("collapsed"), {}, {}],
        ["zero-size popover", {}, { bounds: emptyBox }, {}],
        ["popover with only offscreen controls", {}, { bounds: null }, flags("offscreen")],
      ])("a closed popover is ignored (%s)", async (_, anchorExtra, popExtra, buttonExtra) => {
        const base = crowdedWindow();
        const anchor = base.length;
        const pop = anchor + 1;
        service.elements = [
          ...base,
          element(anchor, "button", "Info", {
            ...at(0, anchorExtra),
            semantic_actions: ["click"],
          }),
          element(pop, "popover", "Inspector", at(anchor, popExtra)),
          element(pop + 1, "button", "Apply", {
            ...at(pop, buttonExtra),
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, pop + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("a popover containing only a collapsed menu is not treated as open", async () => {
        const base = crowdedWindow();
        const pop = base.length;
        service.elements = [
          ...base,
          element(pop, "popover", `Inspector ${"x".repeat(40)}`, {
            ...at(0),
            semantic_actions: ["click"],
          }),
          element(pop + 1, "menu", "Format", at(pop, flags("collapsed"))),
          element(pop + 2, "menu_item", "PNG", { ...at(pop + 1), semantic_actions: ["click"] }),
        ];

        const { elements } = await observe();
        expect(byId(elements, pop)?.box).toBeUndefined();
        expect(byId(elements, pop + 2)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("the permanent menu bar and its menus are ignored", async () => {
        const base = crowdedWindow();
        const bar = base.length;
        service.elements = [
          ...base,
          element(bar, "menu_bar", "", at(0)),
          element(bar + 1, "menu_item", "File", {
            ...at(bar),
            ...flags("selected"),
            semantic_actions: ["click"],
          }),
          element(bar + 2, "menu", "", at(bar + 1)),
          element(bar + 3, "menu_item", "Export", {
            ...at(bar + 2),
            semantic_actions: ["click"],
          }),
          element(bar + 4, "menu_item", "Edit", { ...at(bar), semantic_actions: ["click"] }),
        ];

        const { elements } = await observe();
        expect(byId(elements, bar + 3)?.box).toBeUndefined();
        expect(byId(elements, bar + 4)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });

      test("when several overlays are open, the topmost goes first", async () => {
        // Nested submenu beats a crowded parent menu even when the parent item is selected.
        const base = crowdedWindow();
        const menu = base.length;
        const parentCount = 150;
        const sub = menu + 1 + parentCount;
        service.elements = [
          ...base,
          element(menu, "menu", "", at(0)),
          ...Array.from({ length: parentCount }, (_, i) =>
            element(menu + 1 + i, "menu_item", `Parent ${i} ${"x".repeat(60)}`, {
              ...at(menu),
              ...(i === parentCount - 1 && flags("selected")),
              semantic_actions: ["click"],
            }),
          ),
          element(sub, "menu", "", at(sub - 1)),
          element(sub + 1, "menu_item", "Copy Link", { ...at(sub), semantic_actions: ["click"] }),
          element(sub + 2, "menu_item", "AirDrop", { ...at(sub), semantic_actions: ["click"] }),
        ];
        const nested = (await observe()).elements;
        expect(byId(nested, sub + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(nested, sub + 2)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(nested, menu + 1)?.box).toBeUndefined();

        // An open menu beats a crowded popover even while a field inside the popover holds focus.
        const pop = base.length;
        const popCount = 150;
        const ctx = pop + 1 + popCount;
        service.elements = [
          ...base,
          element(pop, "popover", "Options", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(pop + 1 + i, i === 0 ? "text" : "button", `Option ${i} ${"x".repeat(60)}`, {
              ...at(pop),
              ...(i === 0 && flags("focused")),
              semantic_actions: ["click"],
            }),
          ),
          element(ctx, "menu", "", at(0)),
          element(ctx + 1, "menu_item", "Duplicate", { ...at(ctx), semantic_actions: ["click"] }),
          element(ctx + 2, "menu_item", "Delete", { ...at(ctx), semantic_actions: ["click"] }),
        ];
        const menuOverPop = (await observe()).elements;
        expect(byId(menuOverPop, ctx + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuOverPop, ctx + 2)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuOverPop, pop + 1)?.layer).toBe("popover");
        expect(byId(menuOverPop, pop + 2)?.box).toBeUndefined();

        // Among two sibling popovers, focus wins; without focus, the later (topmost) one wins.
        const popA = base.length;
        const popB = popA + 1 + popCount;
        service.elements = [
          ...base,
          element(popA, "popover", "First", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(popA + 1 + i, "button", `First ${i} ${"x".repeat(60)}`, {
              ...at(popA),
              semantic_actions: ["click"],
            }),
          ),
          element(popB, "popover", "Second", at(0)),
          element(popB + 1, "button", "Top Choice", { ...at(popB), semantic_actions: ["click"] }),
        ];
        const laterPop = (await observe()).elements;
        expect(byId(laterPop, popB + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(laterPop, popA + 1)?.box).toBeUndefined();

        service.elements[popA + 1]!.state_flags = ["ax", "enabled", "focused"];
        const focusedPop = (await observe()).elements;
        expect(byId(focusedPop, popA + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(focusedPop, popA + 2)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(focusedPop, popB + 1)?.box).toBeUndefined();

        // A nested popover beats its focused parent popover.
        service.elements[popB]!.parent_index = popA;
        const nestedPop = (await observe()).elements;
        expect(byId(nestedPop, popB + 1)).toMatchObject({ box: shown, layer: "popover" });
        expect(byId(nestedPop, popA + 2)?.box).toBeUndefined();

        // An open pop-up menu inside a dialog beats the dialog while leaving dialog controls unmarked.
        const dlg = base.length;
        const dlgMenu = dlg + 1 + popCount;
        service.elements = [
          ...base,
          element(dlg, "dialog", "Save", at(0)),
          ...Array.from({ length: popCount }, (_, i) =>
            element(dlg + 1 + i, i === 0 ? "text" : "button", `Field ${i} ${"x".repeat(60)}`, {
              ...at(dlg),
              ...(i === 0 && flags("focused")),
              semantic_actions: ["click"],
            }),
          ),
          element(dlgMenu, "menu", "", at(dlg)),
          element(dlgMenu + 1, "menu_item", "Downloads", {
            ...at(dlgMenu),
            semantic_actions: ["click"],
          }),
        ];
        const menuInDialog = (await observe()).elements;
        expect(byId(menuInDialog, dlgMenu + 1)).toMatchObject({ box: shown, layer: "menu" });
        expect(byId(menuInDialog, dlg + 1)?.layer).toBeUndefined();
        expect(byId(menuInDialog, dlg + 2)?.box).toBeUndefined();
      });

      test("label text never makes a plain control count as a menu or popover", async () => {
        const base = crowdedWindow();
        const decoy = base.length;
        service.elements = [
          ...base,
          element(decoy, "group", "menu", {
            ...at(0),
            description: "ax_role=AXPopover open menu popover",
          }),
          element(decoy + 1, "button", "open popover menu_item", {
            ...at(decoy),
            description: "ax_role=AXMenuItem",
            semantic_actions: ["click"],
          }),
        ];

        const { elements } = await observe();
        expect(byId(elements, decoy + 1)?.box).toBeUndefined();
        expect(elements.some(({ layer }) => layer !== undefined)).toBe(false);
      });
    });

    test("an unlabelled field is still told apart by its value when listed briefly", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, { name: null, value: `Value ${i} ${"v".repeat(24)}` }),
      );
      const { elements } = await observe();
      const brief = elements.find((item) => item.brief)!;
      expect(brief.value).toStartWith(`Value ${brief.id} `);
    });

    test("a brief entry never carries a secure value", async () => {
      service.elements = Array.from({ length: 160 }, (_, i) =>
        entry(i, { ...flags("password"), value: "hunter2" }),
      );
      const observation = await observe();
      expect(observation.elements.some(({ brief }) => brief)).toBe(true);
      expect(JSON.stringify({ ...observation, png: undefined })).not.toContain("hunter2");
    });
  });

  describe("reading on in the same capture", () => {
    test("reaches every element a large selection crowded out, without asking the service", async () => {
      service.elements = Array.from({ length: 2000 }, (_, i) =>
        entry(i, i < 1500 ? { ...flags("selected"), ...offscreen } : {}),
      );
      const { id, omitted, note } = await observe();
      expect(omitted).toBeGreaterThan(0);
      expect(note).toContain("desktop_inspect_elements");
      const before = service.requests.length;

      const pages = await inspectAll(id);
      const read = pages.flatMap(({ elements }) => elements);
      expect(read.map((item) => item.id)).toEqual(Array.from({ length: 2000 }, (_, i) => i));
      expect(read.every((item) => item.label && item.actions && item.box && !item.brief)).toBe(
        true,
      );
      expect(pages.every(({ elements }) => textSize(elements) <= 16_000)).toBe(true);
      expect(pages.at(-1)).toMatchObject({ remaining: 0 });
      let seen = 0;
      for (const { elements, remaining } of pages) {
        seen += elements.length;
        expect(remaining).toBe(2000 - seen);
      }
      expect(service.requests).toHaveLength(before);

      // Nothing was spent, so an element found this way can be used at once.
      expectAction(
        await invoke("desktop_element", { observation: id, element: 1999, operation: "activate" }),
      );
    });

    test("find narrows the pages, and its cursor keeps that filter", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) =>
        entry(i, i % 2 ? { role: "cell" } : {}),
      );
      const { id } = await observe();
      const pages = await inspectAll(id, "CELL");
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.flatMap(({ elements }) => elements).map((item) => item.id)).toEqual(
        Array.from({ length: 300 }, (_, i) => i * 2 + 1),
      );
      const cursor = pages[0]!.next;
      expect(await inspect({ observation: id, find: "CELL", cursor })).toEqual(pages[1]!);
      expect(
        await invoke("desktop_inspect_elements", { observation: id, find: "row", cursor }),
      ).toMatchObject({ kind: "refused", code: "UnknownCursor" });
    });

    test("gives a long filename whole where the observation shortens it", async () => {
      const name = `${"Quarterly report ".repeat(14)}final.pdf`;
      service.elements = [element(0, "list_item", name)];
      const { id, elements, note } = await observe();
      expect(elements[0]!.label).toEndWith("…");
      expect(note).toContain("Longer labels and values are cut");
      expect((await inspect({ observation: id })).elements[0]!.label).toBe(name);
    });

    test("an element larger than a page continues until its text and actions are complete", async () => {
      const value = `${'"quoted"\n😀'.repeat(4000)}end`;
      const actions = ["set_value", "focus"];
      service.elements = [
        element(0, "button", "Before"),
        element(1, "text", "Body", {
          text: { content: value, truncated: true },
          semantic_actions: actions,
        }),
        element(2, "button", "After"),
      ];
      const { id } = await observe();
      const pages = await inspectAll(id);
      const body = pages.flatMap(({ elements }) => elements).filter((item) => item.id === 1);
      expect(pages.every(({ elements }) => textSize(elements) <= 16_000)).toBe(true);
      expect(body.length).toBeGreaterThan(2);
      expect(body.every((item) => item.truncated)).toBe(true);
      expect(body.map((item) => item.value ?? "").join("")).toBe(value);
      expect(
        body.every((item) => !/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(item.value ?? "")),
      ).toBe(true);
      expect(body.flatMap((item) => item.actions ?? [])).toEqual(actions);
      expect(body.map((item) => !!item.partial)).toEqual(body.map((_, i) => i < body.length - 1));
      expect(body.map((item) => !!item.continued)).toEqual(body.map((_, i) => i > 0));
      expect(pages.at(-1)!.elements.at(-1)).toMatchObject({ id: 2, label: "After" });
    });

    test("never shows or matches a secure value", async () => {
      service.elements = [
        element(0, "text", "Passphrase", {
          ...flags("password"),
          value: "hunter2",
          text: { truncated: true },
        }),
        element(1, "text", "Token", {
          text: { content: "hunter2", content_suppressed: true, truncated: true },
        }),
      ];
      const { id } = await observe();
      const { elements } = await inspect({ observation: id });
      expect(elements.map(({ label }) => label)).toEqual(["Passphrase", "Token"]);
      expect(JSON.stringify(elements)).not.toContain("hunter2");
      expect(elements.some((item) => item.truncated)).toBe(false);
      expect(await inspect({ observation: id, find: "hunter2" })).toMatchObject({
        elements: [],
        remaining: 0,
      });
    });

    test("a repeated cursor gives the same page, and one from another observation is refused", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) => entry(i));
      const old = await observe();
      const { next: cursor } = await inspect({ observation: old.id });
      const page = await inspect({ observation: old.id, cursor });
      expect(await inspect({ observation: old.id, cursor })).toEqual(page);

      const { id } = await observe();
      for (const foreign of [cursor, "made-up"])
        expect(
          await invoke("desktop_inspect_elements", { observation: id, cursor: foreign }),
        ).toMatchObject({ kind: "refused", code: "UnknownCursor" });
      for (const observation of [old.id, "made-up"])
        expect(await invoke("desktop_inspect_elements", { observation, cursor })).toMatchObject({
          kind: "refused",
          code: "StaleObservation",
        });
    });

    test("an action before it in the same batch retires the observation", async () => {
      const { id } = await observe();
      const [, read] = await Promise.all([
        click(id),
        invoke("desktop_inspect_elements", { observation: id }),
      ]);
      expect(read).toMatchObject({ kind: "refused", code: "StaleObservation" });
    });

    test("cursors survive an action the service refused before input", async () => {
      service.elements = Array.from({ length: 600 }, (_, i) => entry(i));
      const { id } = await observe();
      const { next: cursor } = await inspect({ observation: id });
      service.act = () => ({ type: "error", code: "InvalidRequest", message: "Private" });
      expect(await invoke("desktop_press_key", { observation: id, key: "Nope" })).toMatchObject({
        kind: "refused",
      });
      expect((await inspect({ observation: id, cursor })).elements.length).toBeGreaterThan(0);
    });

    test("waits while the caller speaks, then answers from the same capture", async () => {
      const { id } = await observe();
      const before = service.requests.length;
      const quiet = Promise.withResolvers<boolean>();
      let answered = false;
      const reading = inspect(
        { observation: id },
        { ready: () => quiet.promise, dispatchable: () => true, speechEpoch: () => 1 },
      ).finally(() => (answered = true));
      await Bun.sleep(15);
      expect(answered).toBe(false);
      quiet.resolve(true);
      expect((await reading).elements).toHaveLength(5);
      expect(service.requests).toHaveLength(before);
    });

    test("gives nothing once the grant ends, even during a hold, and a retry can succeed", async () => {
      const { id } = await observe();
      const before = service.requests.length;
      let current = true;
      const quiet = Promise.withResolvers<boolean>();
      const held = desktop.invoke(
        "desktop_inspect_elements",
        { observation: id },
        {
          isCurrent: () => current,
          input: { ready: () => quiet.promise, dispatchable: () => true, speechEpoch: () => 0 },
        },
      );
      await Bun.sleep(5);
      current = false;
      quiet.resolve(true);
      expect(await held).toEqual({ kind: "cancelled", dispatched: false });
      expect(
        await invoke("desktop_inspect_elements", { observation: id }, AbortSignal.abort()),
      ).toEqual({ kind: "cancelled", dispatched: false });
      expect((await inspect({ observation: id })).elements).toHaveLength(5);
      expect(service.requests).toHaveLength(before);

      desktop.dispose();
      expect(await invoke("desktop_inspect_elements", { observation: id })).toEqual({
        kind: "cancelled",
        dispatched: false,
      });
    });
  });

  test("a long window list says what it leaves out and can be continued", async () => {
    service.windows = manyWindows(230);
    const refused = await invoke("desktop_observe", { app: "Paint" });
    expect(refused).toMatchObject({ code: "AmbiguousApp", windowsOmitted: 130 });

    const ids: number[] = [];
    const counts: number[] = [];
    for (let skip: number | undefined = 0; skip !== undefined;) {
      const page = await invoke("desktop_list_windows", { app: "Paint", skip });
      if (page.kind !== "windows") throw new Error(JSON.stringify(page));
      ids.push(...page.windows.map(({ window_id }) => window_id));
      counts.push(page.omitted);
      skip = page.next;
    }
    expect(ids).toEqual(Array.from({ length: 230 }, (_, i) => 100 + i));
    // The last page alone does not show every window, so it must not read as a complete list.
    expect(counts).toEqual([130, 130, 200]);
  });

  test("refuses an image of another window", async () => {
    service.capture = async () => {
      service.capture = () => undefined;
      const { pid, window_id } = service.windows[1]!;
      service.windows[0]!.window_id = window_id;
      service.windows[0]!.pid = pid;
      return undefined;
    };
    const result = await invoke("desktop_observe", {});
    expect(result).toMatchObject({ kind: "refused" });
    expect(JSON.stringify(result)).not.toContain("Private");
  });
});

const sends = () =>
  service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action");
const drag = (observation: string, x: number) =>
  invoke("desktop_drag", { observation, from_x: x, from_y: 10, to_x: x + 10, to_y: 30 });

describe("input", () => {
  test("sends each native operation to the exact observed window", async () => {
    service.elements[0]!.bounds = { x: -20, y: 80, width: 60, height: 60, space: "stream_pixels" };
    const calls: [string, object, Action[]][] = [
      [
        "desktop_click",
        { x: 5, y: 6, button: "right" },
        [{ kind: "click", x: 5, y: 6, mouse_button: "right", click_count: 1 }],
      ],
      [
        "desktop_click",
        { element: 0, clicks: 2 },
        [{ kind: "click", x: 20, y: 90, mouse_button: "left", click_count: 2 }],
      ],
      ["desktop_move", { x: 1, y: 2 }, [{ kind: "move", x: 1, y: 2 }]],
      [
        "desktop_drag",
        { from_x: 1, from_y: 2, to_x: 3, to_y: 4 },
        [{ kind: "drag", from_x: 1, from_y: 2, to_x: 3, to_y: 4 }],
      ],
      [
        "desktop_draw",
        {
          points: [
            { x: 1, y: 1 },
            { x: 9, y: 1 },
            { x: 9, y: 9 },
          ],
        },
        [
          { kind: "drag", from_x: 1, from_y: 1, to_x: 9, to_y: 1 },
          { kind: "drag", from_x: 9, from_y: 1, to_x: 9, to_y: 9 },
        ],
      ],
      [
        "desktop_scroll",
        { x: 4, y: 4, direction: "down", notches: 2 },
        Array.from({ length: 2 }, () => ({ kind: "scroll", x: 4, y: 4, direction: "down" })),
      ],
      ["desktop_press_key", { key: "Cmd+S" }, [{ kind: "press_key", key: "Cmd+S" }]],
      ["desktop_type_text", { text: "hi" }, [{ kind: "type_text", text: "hi" }]],
      [
        "desktop_set_value",
        { element: 1, value: "x" },
        [{ kind: "set_value", element_index: 1, value: "x" }],
      ],
    ];
    let { id } = await observe();
    for (const [name, args, operations] of calls) {
      const before = service.actions().length;
      const result = expectAction(await invoke(name, { observation: id, ...args }));
      expect(service.actions().slice(before)).toEqual(operations);
      expect(result).toMatchObject({ action: name, completed: true, effect: "unchanged" });
      id = result.observation!.id;
    }
    const sent = service.requests.filter(({ type }) => type === "mac_action");
    expect(sent.every(({ window }) => window.window_id === "7" && window.pid === 42)).toBe(true);
    expect(new Set(sent.map(({ context }) => context.session_id)).size).toBe(1);
    expect(new Set(sent.map(({ context }) => context.turn_id)).size).toBe(sent.length);
  });

  test("tells an attempt from a visible change and from a verified result", async () => {
    const first = await observe();
    const unchanged = expectAction(
      await invoke("desktop_click", { observation: first.id, x: 1, y: 1 }),
    );
    expect(unchanged).toMatchObject({ completed: true, effect: "unchanged" });
    expect(unchanged.proof).toBeUndefined();

    service.act = () => void (service.screen = screens[1]);
    const changed = expectAction(
      await invoke("desktop_click", { observation: unchanged.observation!.id, x: 1, y: 1 }),
    );
    expect(changed).toMatchObject({ completed: true, effect: "changed" });
    expect(changed.proof).toBeUndefined();

    service.act = ({ value }) => void (service.elements[1]!.value = value);
    const verified = expectAction(
      await invoke("desktop_set_value", {
        observation: changed.observation!.id,
        element: 1,
        value: "Bye",
      }),
    );
    expect(verified).toMatchObject({
      effect: "verified",
      proof: { kind: "value", observed: "Bye" },
    });
    expect(JSON.stringify({ ...verified, observation: undefined })).not.toContain("Private");
  });

  test("a value that reads back exactly settles a write the service lost sight of", async () => {
    const lost = { type: "error", code: "SKY_CUA_ACTION_OUTCOME_UNKNOWN", message: "Private" };
    service.act = ({ value }) => {
      service.elements[1]!.value = value;
      return lost;
    };
    const settled = expectAction(
      await invoke("desktop_set_value", {
        observation: (await observe()).id,
        element: 1,
        value: "Olá 🎉",
      }),
    );
    expect(settled).toMatchObject({
      completed: true,
      effect: "verified",
      proof: { kind: "value", observed: "Olá 🎉" },
    });
    expect(settled).not.toHaveProperty("code");

    service.act = () => {
      service.elements[1]!.value = "Olá";
      return lost;
    };
    const { id } = settled.observation!;
    expect(
      await invoke("desktop_set_value", { observation: id, element: 1, value: "Olá 🎊" }),
    ).toMatchObject({
      completed: false,
      effect: "unknown",
      code: lost.code,
    });
  });

  test("a value that differs from the requested one is not verified", async () => {
    service.act = () => void (service.elements[1]!.value = "Other");
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 1, value: "Bye" }),
    ).toMatchObject({ completed: true, effect: "changed" });
  });

  test("compares numeric values as numbers", async () => {
    const slider: Json = element(0, "slider", "Volume", { numeric_value: { current: 20 } });
    service.elements = [slider];
    service.act = () => void (slider.numeric_value.current = 35);
    const { id } = await observe();
    expect(
      await invoke("desktop_set_value", { observation: id, element: 0, value: "35.0" }),
    ).toMatchObject({ effect: "verified", proof: { kind: "value", observed: "35" } });
  });

  test("verifies typed text only in the focused field that gained it", async () => {
    service.act = ({ text }) => void (service.elements[1]!.value += text);
    const { id } = await observe();
    const typed = expectAction(
      await invoke("desktop_type_text", { observation: id, text: " there" }),
    );
    expect(typed.proof).toEqual({ kind: "text", observed: "Hello there" });

    service.act = () => void (service.elements[0]!.name = "Sent there");
    expect(
      await invoke("desktop_type_text", { observation: typed.observation!.id, text: " there" }),
    ).toMatchObject({ effect: "changed" });
  });

  test("a list that slides its next row into place proves nothing about the changed row", async () => {
    // The app ignores the input while the list moves down by one row.
    service.act = () => {
      const loaded = [element(0, "image", "New", box(0)), element(1, "text", "Loaded", box(0))];
      service.elements = [...loaded, ...twinRows(2, 20)];
    };
    for (const [tool, args] of [
      ["desktop_element", { element: 1, operation: "toggle" }],
      ["desktop_set_value", { element: 3, value: "Paid" }],
    ] as const) {
      service.elements = twinRows(0, 0);
      const { id } = await observe();
      const { proof } = expectAction(await invoke(tool, { observation: id, ...args }));
      expect(proof).toBeUndefined();
    }
  });

  test("operates controls through Accessibility and verifies their state", async () => {
    service.act = ({ kind }) =>
      void (kind === "toggle_element" && (service.elements[2]!.state_flags = ["ax", "toggle_on"]));
    const { id } = await observe();
    const toggled = expectAction(
      await invoke("desktop_element", { observation: id, element: 2, operation: "toggle" }),
    );
    expect(toggled).toMatchObject({
      effect: "verified",
      proof: { kind: "state", observed: "toggle_on" },
    });
    await invoke("desktop_element", {
      observation: toggled.observation!.id,
      element: 0,
      operation: "perform",
      action: "increment",
    });
    const sent = service.requests.filter(({ type }) => type === "execute_action");
    expect(sent.map(({ request }) => request)).toMatchObject([
      { action: "toggle_element", element_index: 2, arguments: {} },
      { action: "perform_action", element_index: 0, arguments: { action_name: "increment" } },
    ]);
  });

  describe("selection evidence", () => {
    const plainFlags = ["ax", "enabled"];
    /** Two rows with the same label, a button in the first and a sidebar selection. */
    const rows = () => [
      element(0, "list_item", "sample.txt", { ...box(10), semantic_actions: ["select"] }),
      element(1, "text", "sample.txt", box(11, 12, 60, 8)),
      element(2, "button", "Remove", { ...box(10, 90, 20), semantic_actions: ["click"] }),
      element(3, "list_item", "sample.txt", { ...box(30), semantic_actions: ["select"] }),
      element(4, "list_item", "Sidebar", {
        ...box(60),
        state_flags: [...plainFlags, "selected"],
      }),
    ];
    const select = (...indexes: number[]): undefined => {
      service.screen = screens[1];
      for (const index of indexes)
        service.elements[index]!.state_flags = [...plainFlags, "selected"];
    };
    beforeEach(() => void (service.elements = rows()));

    const proven = { effect: "verified", proof: { kind: "state", observed: "selected" } };

    test.each<[string, string, object]>([
      ["the select operation", "desktop_element", { element: 0, operation: "select" }],
      ["the activate operation", "desktop_element", { element: 0, operation: "activate" }],
      ["a click on the row", "desktop_click", { element: 0 }],
      ["a click on its label", "desktop_click", { element: 1 }],
      ["a click at a point", "desktop_click", { x: 80, y: 15 }],
    ])("%s is verified by the same readback", async (_name, tool, args) => {
      service.act = () => select(0);
      const result = await attempt(tool, args);
      expect(result).toMatchObject(proven);
      expect(JSON.stringify(result.proof)).not.toContain("sample");
    });

    test("a selection that replaces another, or also marks the cell, is verified", async () => {
      service.act = () => {
        service.elements[4]!.state_flags = plainFlags;
        select(0, 1);
      };
      expect(await attempt("desktop_click", { element: 0 })).toMatchObject(proven);
    });

    test("the row is still recognized when selecting it adds other elements", async () => {
      service.act = () => {
        select(0);
        service.elements.unshift(element(0, "button", "Share", box(90)));
        for (const [index, item] of service.elements.entries()) item.element_index = index;
      };
      expect(await attempt("desktop_click", { element: 0 })).toMatchObject(proven);
    });

    test("an activation names its row, whatever control sits at the row's center", async () => {
      service.elements[2]!.bounds = box(10, 50, 20).bounds;
      service.act = () => select(0);
      expect(await attempt("desktop_element", { element: 0, operation: "activate" })).toMatchObject(
        proven,
      );

      // The same geometry stays ambiguous for a click, which would reach that control.
      service.elements = rows();
      service.elements[2]!.bounds = box(10, 50, 20).bounds;
      service.screen = screens[0];
      const clicked = await attempt("desktop_click", { element: 0 });
      expect(clicked.effect).toBe("changed");
      expect(clicked.proof).toBeUndefined();
    });

    test.each<[string, number, () => undefined]>([
      ["the control inside the row", 2, () => select(0)],
      ["another row", 0, () => select(3)],
      ["more rows than the one named", 0, () => select(0, 3)],
      ["a row that was already selected", 4, () => select()],
    ])("an activation proves nothing for %s", async (_name, target, change) => {
      service.act = change;
      const result = await attempt("desktop_element", { element: target, operation: "activate" });
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test.each<[string, object, () => undefined]>([
      ["only the pixels changed", { element: 0 }, () => select()],
      ["another row with the same label was selected", { element: 0 }, () => select(3)],
      ["more than the target was selected", { element: 0 }, () => select(0, 3)],
      ["the target was already selected", { element: 4 }, () => select()],
      ["a button in the row was the target", { element: 2 }, () => select(0)],
      ["the click asked to open it", { element: 0, clicks: 2 }, () => select(0)],
      ["the click asked for its menu", { element: 0, button: "right" }, () => select(0)],
      [
        "the row moved",
        { element: 0 },
        () => {
          select(0);
          service.elements[0]!.bounds = box(20).bounds;
        },
      ],
      [
        "another item took the row's place",
        { element: 0 },
        () => {
          select(0);
          service.elements[1]!.name = "other.txt";
        },
      ],
      [
        "the selected element was not there before",
        { x: 80, y: 80 },
        () => {
          select();
          service.elements.push(
            element(5, "list_item", "New", { ...box(75), state_flags: ["ax", "selected"] }),
          );
        },
      ],
    ])("a click proves nothing when %s", async (_name, args, change) => {
      service.act = change;
      const result = await attempt("desktop_click", args);
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test("a click that changes nothing is not a selection", async () => {
      const result = await attempt("desktop_click", { element: 0 });
      expect(result.effect).toBe("unchanged");
      expect(result.proof).toBeUndefined();
    });

    test("a key has no target, so a selection after it is only a change", async () => {
      service.act = () => select(0);
      const result = await attempt("desktop_press_key", { key: "Down" });
      expect(result.effect).toBe("changed");
      expect(result.proof).toBeUndefined();
    });

    test("a spent observation cannot claim the selection it caused", async () => {
      service.act = () => select(0);
      const { id } = await observe();
      expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
      expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
        kind: "refused",
        code: "StaleObservation",
      });
      expect(service.actions()).toHaveLength(1);
    });
  });

  test("reports a window the action closed", async () => {
    service.act = () => void service.windows.shift();
    const { id } = await observe();
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Cmd+W" }),
    );
    expect(result).toMatchObject({
      effect: "changed",
      proof: { kind: "window_closed" },
      windows: [],
    });
    expect(result.observation).toBeUndefined();
  });

  test("reports a window the action opened", async () => {
    service.act = () =>
      void service.windows.push({ ...service.windows[0], window_id: "11", title: "Save" });
    const { id } = await observe();
    expect(await invoke("desktop_press_key", { observation: id, key: "Cmd+S" })).toMatchObject({
      effect: "unchanged",
      windows: [{ window_id: 7 }, { window_id: 11 }],
    });
  });

  test.each(["Cmd+Up", "Cmd+[", "Cmd+C", "Option+Cmd+V", "Cmd+Shift+G", "Backspace"])(
    "passes %s to the service unchanged, once per press",
    async (key) => {
      const { id } = await observe();
      expectAction(await invoke("desktop_press_key", { observation: id, key, times: 2 }));
      expect(service.actions()).toEqual([
        { kind: "press_key", key },
        { kind: "press_key", key },
      ]);
    },
  );

  test("says that a delivered key may have an effect the window does not show", async () => {
    const first = await observe();
    const quiet = expectAction(
      await invoke("desktop_press_key", { observation: first.id, key: "Cmd+C" }),
    );
    expect(quiet).toMatchObject({ completed: true, effect: "unchanged" });
    expect(quiet.note).toContain("was delivered");
    expect(quiet.proof).toBeUndefined();

    // A click that changes nothing, and a key that visibly did something, need no such note.
    const clicked = expectAction(await click(quiet.observation!.id));
    expect(clicked).toMatchObject({ effect: "unchanged" });
    expect(clicked.note).toBeUndefined();
    service.act = () => void (service.screen = screens[1]);
    const changed = expectAction(
      await invoke("desktop_press_key", { observation: clicked.observation!.id, key: "Down" }),
    );
    expect(changed.effect).toBe("changed");
    expect(changed.note).toBeUndefined();
  });

  test.each<[string, object, boolean]>([
    ["desktop_click", { element: 0 }, false],
    ["desktop_click", { x: 30, y: 15 }, true],
    ["desktop_element", { element: 0, operation: "activate" }, true],
  ])(
    "a button still present after %s can have an external effect (%j)",
    async (name, args, animated) => {
      const { id } = await observe();
      if (animated)
        service.act = () => {
          service.screen = screens[1];
          service.elements[0]!.state_flags = ["ax", "focused", "enabled"];
        };
      const sent = expectAction(await invoke(name, { observation: id, ...args }));
      expect(sent.effect).toBe(animated ? "changed" : "unchanged");
      expect(sent.proof).toBeUndefined();
      expect(sent.buttonStillVisible).toBe(true);
      expect(sent.note).toContain("download");
      expect(sent.note).not.toContain("Send");
      expect(sends()).toHaveLength(1);
      expect(await invoke(name, { observation: id, ...args })).toMatchObject({
        kind: "refused",
        code: "StaleObservation",
      });
      expect(sends()).toHaveLength(1);
    },
  );

  test.each([
    "different",
    "menu",
    "occluded",
    "offscreen",
    "hidden",
    "removed",
    "right",
    "other title",
  ])("no remaining-button hint with %s controls", async (change) => {
    if (change === "menu") service.elements[0]!.role = "menu_item";
    if (change === "occluded")
      service.elements.push(
        element(5, "button", "Other", {
          bounds: service.elements[0]!.bounds,
          semantic_actions: ["click"],
        }),
      );
    const { id } = await observe();
    service.act = () => {
      service.screen = screens[1];
      if (change === "different") service.elements[0]!.name = "Continue";
      if (change === "offscreen" || change === "hidden")
        service.elements[0]!.state_flags = [change];
      if (change === "removed") service.elements = [];
      if (change === "other title") service.windows[0]!.title = "Receipt";
    };
    const result = expectAction(
      await invoke("desktop_click", {
        observation: id,
        element: 0,
        ...(change === "right" && { button: "right" }),
      }),
    );
    expect(result.buttonStillVisible).toBeUndefined();
    expect(result.note).toBeUndefined();
  });

  test.each(["point", "element", "activation", "perform", "double"])(
    "an animated button cannot be pressed again by %s to check the outcome",
    async (kind) => {
      service.elements[0]!.name = "private-action";
      service.elements[1]!.value = "private-name";
      service.act = () => {
        service.screen = screens[1];
      };
      const sent = await attempt("desktop_click", { element: 0 });
      expect(sent.buttonStillVisible).toBe(true);
      await invoke("desktop_list_windows", {});
      const { id: other } = await observe({ app: "Paint" });
      expect(other).not.toEqual(sent.observation!.id);
      service.elements[0]!.state_flags = ["enabled", "focused"];
      service.screen = screens[0];
      const { id } = await observe({ app: "Notes" });
      const call =
        kind === "activation" || kind === "perform" ? "desktop_element" : "desktop_click";
      const args =
        kind === "activation"
          ? { element: 0, operation: "activate" }
          : kind === "perform"
            ? { element: 0, operation: "perform", action: "AXPress" }
            : kind === "element"
              ? { element: 0 }
              : { x: 29, y: 14, clicks: kind === "double" ? 2 : 1 };
      const blocked = await invoke(call, { observation: id, ...args });
      expect(blocked).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
      expect(JSON.stringify(blocked)).not.toMatch(/private-|proof|success/iu);
      expect(
        service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
      ).toHaveLength(1);
      expect(desktop.isLatest(id)).toBe(true);
      const stalePress = await invoke(call, {
        observation: sent.observation!.id,
        ...args,
        repeat_for: "requested_repeat",
      });
      expect(stalePress).toMatchObject({ kind: "refused", code: "StaleObservation" });
      const denied = await invoke(
        call,
        { observation: id, ...args, repeat_for: "requested_repeat" },
        undefined,
        () => false,
      );
      expect(denied).toMatchObject({ kind: "cancelled", dispatched: false });
      expect(
        service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
      ).toHaveLength(1);
    },
  );

  test("button recognition survives renumbering and ignores changes to suppressed values", async () => {
    service.act = () => {
      service.screen = screens[1];
    };
    const sent = await attempt("desktop_click", { element: 0 });
    expect(sent.buttonStillVisible).toBe(true);
    service.elements[3]!.value = "do not trust this";
    service.elements[3]!.semantic_actions = ["set_value"];
    service.elements.unshift(tinyCell(0));
    for (const [index, item] of service.elements.entries()) item.element_index = index;
    const { id } = await observe();
    const result = await invoke("desktop_element", {
      element: 1,
      operation: "activate",
      observation: id,
    });
    expect(result).toMatchObject({ kind: "refused", code: "ButtonAlreadyPressed" });
    expect(JSON.stringify(result)).not.toContain("do not trust");
    expect(
      service.requests.filter(({ type }) => type === "mac_action" || type === "execute_action"),
    ).toHaveLength(1);
  });

  test("an uncertain button delivery stays uncertain after a new observation, with no silent retry", async () => {
    service.act = () => "hang_up";
    const uncertain = await attempt("desktop_click", { element: 0 });
    expect(uncertain).toMatchObject({ completed: false, effect: "unknown" });
    service.act = () => undefined;
    const { id } = await observe();
    const result = await invoke("desktop_click", { observation: id, x: 29, y: 14 });
    expect(result).toMatchObject({ kind: "refused", code: "ButtonDeliveryUncertain" });
    expect(JSON.stringify(result)).not.toContain("was already pressed");
    for (const repeat_for of ["requested_repeat", "verified_no_effect"]) {
      expect(
        await invoke("desktop_element", {
          observation: id,
          element: 0,
          operation: "activate",
          repeat_for,
        }),
      ).toMatchObject({ kind: "refused", code: "ButtonDeliveryUncertain" });
    }
    expect(service.actions()).toHaveLength(1);
  });

  test("an intentional button repeat must be distinct from another attempt to see what happened", async () => {
    const activated = await attempt("desktop_element", { element: 0, operation: "activate" });
    expect(activated.buttonStillVisible).toBe(true);
    const observation = activated.observation!.id;
    const press = (repeat_for?: string) =>
      invoke("desktop_click", { observation, element: 0, ...(repeat_for && { repeat_for }) });
    expect(await press()).toMatchObject({ code: "ButtonAlreadyPressed" });
    expect(await press("check_again")).toMatchObject({ code: "InvalidArguments" });
    expect(await press("requested_repeat")).toMatchObject({ kind: "action", completed: true });
    const id = (await observe()).id;
    expect(
      await invoke("desktop_element", {
        observation: id,
        element: 0,
        operation: "activate",
        repeat_for: "verified_no_effect",
      }),
    ).toMatchObject({ kind: "action", completed: true });
    const requests = service.requests.filter(
      ({ type }) => type === "mac_action" || type === "execute_action",
    );
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests)).not.toContain("repeat_for");
  });

  test("a verified checkbox change makes a new button operation, and switching back restores the guard", async () => {
    await attempt("desktop_click", { element: 0 });
    for (const setting of ["toggle_on", "toggle_off"]) {
      service.act = ({ kind }) => {
        if (kind === "toggle_element") service.elements[2]!.state_flags = ["ax", setting];
      };
      expect(await attempt("desktop_element", { element: 2, operation: "toggle" })).toMatchObject({
        effect: "verified",
        proof: { kind: "state", observed: setting },
      });
      const { id } = await observe();
      const sent = await invoke("desktop_click", { observation: id, element: 0 });
      expect(sent).toMatchObject(
        setting === "toggle_on"
          ? { kind: "action", completed: true }
          : { kind: "refused", code: "ButtonAlreadyPressed" },
      );
    }
    expect(service.actions()).toHaveLength(2);
    expect(service.requests.filter(({ type }) => type === "execute_action")).toHaveLength(2);
  });

  test("a new selected row changes a button operation, while focus and the button's own selection do not", async () => {
    const row = element(4, "row", "Second source", { semantic_actions: ["select"] });
    service.elements[4] = row;
    await attempt("desktop_click", { element: 0 });
    row.state_flags = ["ax", "focused"];
    service.elements[0]!.state_flags = ["enabled", "selected", "focused"];
    service.elements[3]!.state_flags = ["ax", "password", "selected", "toggle_on"];
    const { id } = await observe();
    expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
      kind: "refused",
      code: "ButtonAlreadyPressed",
    });
    row.state_flags = ["ax", "selected"];
    expect(await attempt("desktop_click", { element: 0 })).toMatchObject({ completed: true });
    expect(service.actions()).toHaveLength(2);
  });

  test("a changed field, title or window identifies a different button operation, even with identical pixels", async () => {
    await attempt("desktop_click", { element: 0 });
    service.elements[1]!.value = "new-name";
    await attempt("desktop_click", { element: 0 });
    service.windows[0]!.title = "other form";
    await attempt("desktop_click", { element: 0 });
    const { id } = await observe({ app: "Paint" });
    expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
    expect(service.actions()).toHaveLength(4);
  });

  test("a refusal before delivery does not spend the button, and a fresh run has no old presses", async () => {
    const { id } = await observe();
    service.act = () => ({ type: "error", code: "PermissionRequired", message: "private" });
    expect(await invoke("desktop_click", { observation: id, element: 0 })).toMatchObject({
      code: "PermissionRequired",
    });
    service.act = () => undefined;
    expectAction(await invoke("desktop_click", { observation: id, element: 0 }));
    desktop.dispose();
    replaceDesktop(driver(nativeDriver()));
    await attempt("desktop_click", { element: 0 });
    expect(service.actions()).toHaveLength(3);
  });

  test("a window that changed its title is read again before its contents are offered", async () => {
    const { id } = await observe();
    let reads = 0;
    service.act = () => {
      service.windows[0]!.title = "Parent";
      service.capture = () => {
        // The title arrives first. The old contents are still drawn under it.
        if (++reads === 2) service.elements = [element(0, "row", "Sibling")];
        return undefined;
      };
    };
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Cmd+Up" }),
    );
    expect(result).toMatchObject({
      effect: "changed",
      observation: { window: { window_id: 7, title: "Parent" }, elements: [{ label: "Sibling" }] },
    });
    expect(reads).toBe(2);
    expect(desktop.isLatest(result.observation!.id)).toBe(true);
    expect(await click(id)).toMatchObject({ code: "StaleObservation" });
    expectAction(await click(result.observation!.id));
  });

  test("a refused gesture can replan after a fresh view and changed coordinates without claiming a dialog", async () => {
    const denial = {
      type: "error",
      code: "ActionRequiresPhysicalInput",
      message: "private diagnostic",
    };
    service.act = () => denial;
    const first = await observe();
    const result = await drag(first.id, 3);
    expect(result).toMatchObject({ kind: "refused", code: "ActionRequiresPhysicalInput" });
    expect(result).not.toHaveProperty("repeatedGesture");

    const next = await observe();
    const repeated = await invoke("desktop_draw", {
      observation: next.id,
      points: [
        { x: 12, y: 15 },
        { x: 39, y: 19 },
      ],
    });
    expect(repeated).toMatchObject({ kind: "refused", repeatedGesture: true });
    expect(JSON.stringify(repeated)).not.toContain("private diagnostic");
    expect(desktop.isLatest(next.id)).toBe(true);
    service.act = () => undefined;
    expectAction(await drag(next.id, 11));
    service.act = () => denial;
    expect(await drag((await observe()).id, 5)).not.toHaveProperty("repeatedGesture");
    desktop.invalidate?.();
    expect(await drag((await observe()).id, 5)).not.toHaveProperty("repeatedGesture");
    expect(service.actions()).toHaveLength(5);

    const other = await observe({ app: "Paint" });
    expect(await drag(other.id, 5)).not.toHaveProperty("repeatedGesture");
    service.act = () => ({ ...denial, code: "PermissionRequired" });
    expect(await drag(other.id, 5)).not.toHaveProperty("repeatedGesture");
    expect(await drag(other.id, 11)).toMatchObject({
      kind: "refused",
      code: "PermissionRequired",
      repeatedGesture: true,
    });
  });

  test("keeps the observation when the choice or the service refuses before input", async () => {
    const { id } = await observe();
    for (const [args, code] of [
      [{ x: 200, y: 1 }, "PointOutsideImage"],
      [{ element: 4 }, "ElementNotVisible"],
      [{ element: 5 }, "UnknownElement"],
    ] as const)
      expect(await invoke("desktop_click", { observation: id, ...args })).toMatchObject({ code });
    expect(service.actions()).toEqual([]);

    service.act = () => ({
      type: "error",
      code: "ActionRequiresPhysicalInput",
      message: "Private",
    });
    const blocked = await invoke("desktop_click", { observation: id, x: 1, y: 1 });
    expect(blocked).toMatchObject({
      kind: "refused",
      code: "ActionRequiresPhysicalInput",
      reason: expect.stringContaining("That input was refused"),
    });
    expect(JSON.stringify(blocked)).not.toContain("answer any dialog");
    service.act = () => ({ type: "error", code: "InvalidRequest", message: "Private" });
    const refusal = await invoke("desktop_press_key", { observation: id, key: "Nope" });
    expect(refusal).toMatchObject({
      kind: "refused",
      code: "InvalidRequest",
      reason: expect.stringContaining("key or chord"),
    });
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      code: "InvalidRequest",
      reason: expect.not.stringContaining("key"),
    });
    expect(JSON.stringify(refusal)).not.toContain("Private");
    service.act = () => undefined;
    expectAction(await invoke("desktop_press_key", { observation: id, key: "Tab" }));
  });
});

describe("uncertain outcomes and cancellation", () => {
  test.each(["hang_up", "SKY_CUA_ACTION_OUTCOME_UNKNOWN", "AccessibilityUnavailable"])(
    "%s after dispatch is unknown and never repeated",
    async (failure) => {
      service.act = () =>
        failure === "hang_up" ? "hang_up" : { type: "error", code: failure, message: "Private" };
      const { id } = await observe();
      const result = expectAction(await invoke("desktop_click", { observation: id, x: 1, y: 1 }));
      expect(result).toMatchObject({ completed: false, effect: "unknown" });
      expect(result.observation).toBeDefined();
      expect(service.actions()).toHaveLength(1);
    },
  );

  test.each([true, false])(
    "the final native write check is dated independently from starting a tool (allowed %p)",
    async (allowed) => {
      const { id } = await observe();
      const checks: boolean[] = [];
      await desktop.invoke(
        "desktop_press_key",
        { observation: id, key: "return" },
        {
          signal: new AbortController().signal,
          isCurrent: () => true,
          input: {
            ready: async () => true,
            speechEpoch: () => 0,
            dispatchable: () => allowed,
            onInputCheck(ok) {
              checks.push(ok);
            },
          },
        },
      );
      expect(checks).toEqual([allowed]);
      expect(service.actions()).toHaveLength(allowed ? 1 : 0);
    },
  );

  test.each(["resume", "stop", "changed", "failed refresh"])(
    "speech pauses a multi-stroke input at the next stroke (%s)",
    async (choice) => {
      const { id } = await observe();
      const paused = Promise.withResolvers<void>();
      const heard = Promise.withResolvers<boolean>();
      let holding = false;
      const abort = new AbortController();
      service.act = () => {
        if (service.actions().length === 1) holding = true;
      };
      const pending = desktop.invoke(
        "desktop_draw",
        { observation: id, points: [1, 2, 3, 4].map((x) => ({ x, y: x })) },
        {
          signal: abort.signal,
          isCurrent: () => true,
          input: {
            ready: async () => {
              if (!holding) return true;
              paused.resolve();
              return heard.promise;
            },
            dispatchable: () => !holding,
            speechEpoch: () => (service.actions().length > 0 ? 1 : 0),
          },
        },
      );
      try {
        expect(
          await Promise.race([paused.promise.then(() => "held"), pending.then(() => "ended")]),
        ).toBe("held");
        expect(service.actions()).toHaveLength(1);
        if (choice === "stop") abort.abort();
        holding = false;
        if (choice === "changed") service.elements[0]!.name = "Delete";
        if (choice === "failed refresh")
          service.capture = () => ({
            type: "error",
            code: "PermissionRequired",
            message: "private",
          });
        heard.resolve(choice !== "stop");
        expect(await pending).toMatchObject(
          choice === "stop"
            ? { kind: "cancelled", dispatched: true }
            : choice !== "resume"
              ? { kind: "action", completed: false, effect: "unknown" }
              : { kind: "action", completed: true },
        );
        expect(service.actions()).toHaveLength(choice === "resume" ? 3 : 1);
      } finally {
        abort.abort();
        heard.resolve(false);
      }
    },
  );

  test("a partial sequence is not completed", async () => {
    let strokes = 0;
    service.act = () => (++strokes === 2 ? stale : undefined);
    const { id } = await observe();
    const points = [1, 2, 3, 4].map((x) => ({ x, y: x }));
    expect(await invoke("desktop_draw", { observation: id, points })).toMatchObject({
      kind: "action",
      completed: false,
      effect: "unknown",
    });
    expect(strokes).toBe(2);
  });

  test("a lost grant at dispatch sends nothing", async () => {
    const { id } = await observe();
    const listed = service.requests.length;
    // Current when the call starts, withdrawn as the request would be written.
    let asked = 0;
    const result = await invoke(
      "desktop_click",
      { observation: id, x: 1, y: 1 },
      undefined,
      () => ++asked === 1,
    );
    expect(result).toEqual({ kind: "cancelled", dispatched: false });
    expect(asked).toBeGreaterThan(1);
    expect(service.requests).toHaveLength(listed);
    expect(await invoke("desktop_click", { observation: id, x: 1, y: 1 })).toMatchObject({
      code: "StaleObservation",
    });
  });

  test.each(["abort", "dispose"])("%s during input closes the native request", async (how) => {
    const stop = new AbortController();
    const withdrawn = Promise.withResolvers<void>();
    service.act = async (_, peer) => {
      peer.once("close", () => withdrawn.resolve());
      if (how === "abort") stop.abort();
      else desktop.dispose();
      await withdrawn.promise;
      return "hang_up";
    };
    const { id } = await observe();
    const captures = service.requests.filter(({ type }) => type === "mac_appshot").length;
    const points = [1, 2, 3].map((x) => ({ x, y: x }));
    expect(await invoke("desktop_draw", { observation: id, points }, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    await withdrawn.promise;
    expect(service.actions()).toHaveLength(1);
    expect(service.requests.filter(({ type }) => type === "mac_appshot")).toHaveLength(captures);
    if (how === "dispose")
      expect(await invoke("desktop_list_windows", {})).toEqual({
        kind: "cancelled",
        dispatched: false,
      });
  });

  test("aborting an Accessibility operation returns at once and reports it as dispatched", async () => {
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    service.act = async () => {
      stop.abort();
      await release.promise;
      return undefined;
    };
    const { id } = await observe();
    const args = { observation: id, element: 0, operation: "activate" };
    expect(await invoke("desktop_element", args, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: true,
    });
    release.resolve();
  });

  test("a copy published after an aborted observation is removed and never current", async () => {
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    service.capture = async () => {
      stop.abort();
      await release.promise;
      return undefined;
    };
    expect(await invoke("desktop_observe", {}, stop.signal)).toEqual({
      kind: "cancelled",
      dispatched: false,
    });
    release.resolve();
    await until(() => service.newest !== "" && readdirSync(copies).length === 0);
    service.capture = () => undefined;
    expect((await observe()).id).toEndWith("-1");
  });

  test("waits before it looks, and stops waiting once the owner speaks or calls it off", async () => {
    using timers = stoppedClock();
    let epoch = 0;
    let dispatchable = true;
    const input = {
      ready: async () => true,
      dispatchable: () => dispatchable,
      speechEpoch: () => epoch,
    };
    /** Starts a look that is still waiting after `ms`. */
    const waiting = async (wait_seconds: number, ms: number, live: object = { input }) => {
      let over = false;
      const look = desktop
        .invoke("desktop_observe", { wait_seconds }, { isCurrent: () => true, ...live })
        .finally(() => (over = true));
      await timers.pass(ms);
      expect(over).toBe(false);
      return { look };
    };
    /** The wait looks up every 100 ms. */
    const ends = async ({ look }: Awaited<ReturnType<typeof waiting>>) => {
      await timers.pass(100);
      return (await arrival(look, "the end of the wait")).kind;
    };

    expect(await ends(await waiting(1, 990))).toBe("observation");

    const spoken = await waiting(30, 300);
    epoch = 1;
    expect(await ends(spoken)).toBe("observation");

    const held = await waiting(30, 20);
    dispatchable = false;
    expect(await ends(held)).toBe("observation");

    const stop = new AbortController();
    const called = await waiting(30, 20, { signal: stop.signal });
    stop.abort();
    expect(await ends(called)).toBe("cancelled");
    expect(await invoke("desktop_observe", { wait_seconds: 31 })).toMatchObject({
      code: "InvalidArguments",
    });
  });

  test("a refused capture keeps the code and drops the message", async () => {
    service.capture = () => ({
      type: "error",
      code: "PermissionRequired",
      message: "Private title",
    });
    const result = await invoke("desktop_observe", {});
    expect(result).toMatchObject({ kind: "refused", code: "PermissionRequired" });
    expect(JSON.stringify(result)).not.toContain("Private");
  });
});

describe("app control", () => {
  test("activation is verified by the window list and leaves no copy", async () => {
    const result = expectAction(await invoke("desktop_activate_window", { pid: 43, window_id: 8 }));
    expect(result).toMatchObject({
      effect: "verified",
      proof: { kind: "window_focused", observed: "Canvas" },
      observation: { window: { window_id: 8 } },
    });
    expect(readdirSync(copies)).toEqual([]);
    expect(await invoke("desktop_activate_window", { pid: 42, window_id: 8 })).toMatchObject({
      code: "WindowNotFound",
    });
  });

  test("opens a Linux app by its desktop entry, whatever ID its window reports", async () => {
    const asked: unknown[] = [];
    const native = nativeDriver();
    const now = { signal: new AbortController().signal, isCurrent: () => true };
    const opened = { ...(await native.listWindows(now))[0]!, pid: 50, appId: "Window-Class" };
    desktop.dispose();
    replaceDesktop(
      driver({
        ...native,
        listWindows: async () => [opened],
        async launch(id) {
          asked.push(id);
          return { kind: "confirmed", codes: [], pid: 50 } as const;
        },
      }),
    );
    expect(
      await invoke("desktop_launch_app", { bundle_id: "example-browser-nightly" }),
    ).toMatchObject({ effect: "verified", proof: { kind: "app_window" } });
    expect(asked).toEqual(["example-browser-nightly"]);
  });

  test("a browser's own window counts, not a focused web app of the same process", async () => {
    const native = nativeDriver();
    const now = { signal: new AbortController().signal, isCurrent: () => true };
    const base = { ...(await native.listWindows(now))[0]!, pid: 50, focused: false };
    const page = { ...base, windowId: 1, appId: "example-browser", title: "Shop" };
    const webApp = { ...base, windowId: 2, appId: "example-app-1", title: "Music", focused: true };
    let windows = [webApp, page];
    desktop.dispose();
    replaceDesktop(
      driver({
        ...native,
        listWindows: async () => windows,
        launch: async () => ({ kind: "confirmed", codes: [], pid: 50 }) as const,
      }),
    );
    const call = { bundle_id: "example-browser.desktop" };
    expect(await invoke("desktop_launch_app", call)).toMatchObject({ proof: { observed: "Shop" } });

    windows = [webApp, { ...page, appId: "example-app-2" }];
    const unclear = expectAction(await invoke("desktop_launch_app", call));
    expect(unclear).toMatchObject({
      effect: "verified",
      proof: { observed: "The app has 2 windows open." },
      windows: [{ title: "Music" }, { title: "Shop" }],
    });
    expect(unclear.observation).toBeUndefined();
  });

  test("launches by bundle ID and observes the app's window", async () => {
    service.act = () => {
      service.windows.unshift({
        window_id: "20",
        pid: 50,
        app_id: "com.example.Clock",
        wm_class: "Clock",
        title: "World",
        focused: false,
        hidden: false,
      });
      return { type: "launch_application", pid: 50, frontmost: true };
    };
    expect(await invoke("desktop_launch_app", { bundle_id: "com.example.Clock" })).toMatchObject({
      effect: "verified",
      proof: { kind: "app_window" },
      observation: { window: { pid: 50 } },
    });
    service.act = () => ({ type: "error", code: "MacosAppLaunchDisabled", message: "Private" });
    expect(await invoke("desktop_launch_app", { bundle_id: "com.example.Clock" })).toMatchObject({
      kind: "refused",
      code: "MacosAppLaunchDisabled",
    });
    service.act = () => ({ type: "error", code: "ApplicationNotFound", message: "Private" });
    expect(await invoke("desktop_launch_app", { bundle_id: "missing-app" })).toMatchObject({
      kind: "refused",
      code: "ApplicationNotFound",
    });
    service.act = () => ({ type: "error", code: "ApplicationWindowMissing", message: "Private" });
    expect(await invoke("desktop_launch_app", { bundle_id: "slow-app" })).toMatchObject({
      effect: "unknown",
      code: "ApplicationWindowMissing",
      note: expect.stringContaining("was started"),
    });
    for (const bundle_id of ["/bin/ls", "-x", "a b"])
      expect(await invoke("desktop_launch_app", { bundle_id })).toMatchObject({
        code: "InvalidArguments",
      });
  });
});

describe("installation", () => {
  test("parallel discovery shares a cold start and keeps each caller's own cancellation", async () => {
    let waking = 0;
    const gate = Promise.withResolvers<void>();
    const socketPath = join(root, "parallel.sock");
    const cold = driver(
      nativeDriver(socketPath, async (signal) => {
        waking++;
        await gate.promise;
        if (waking !== 1) throw new Error("duplicate service start");
        await restartService(socketPath);
        signal.throwIfAborted();
      }),
    );
    const cancel = new AbortController();
    const asked = [0, 0, 0];
    const steps = [cancel.signal, undefined, undefined].map((signal, caller) =>
      cold.invoke("desktop_list_windows", {}, { isCurrent: () => ++asked[caller]! > 0, signal }),
    );
    // Each asks a last time as it joins the start. One that nobody else has joined ends with its caller.
    await until(() => waking > 0 && new Set(asked).size === 1);
    cancel.abort();
    gate.resolve();
    expect((await Promise.all(steps)).map((result) => result.kind)).toEqual([
      "cancelled",
      "windows",
      "windows",
    ]);
    expect(waking).toBe(1);
    cold.dispose();
  });

  test("is absent without the client, and starts an idle service through it once", async () => {
    expect(createSkyDesktop({ HOME: root })).toBeUndefined();
    let woken = 0;
    const socketPath = join(root, "later.sock");
    const idle = driver(
      nativeDriver(socketPath, async () => {
        woken++;
        await restartService(socketPath);
      }),
    );
    const listed = await idle.invoke("desktop_list_windows", {}, { isCurrent: () => true });
    expect(listed.kind).toBe("windows");
    expect(woken).toBe(1);
    expect(existsSync(socketPath)).toBe(true);
    idle.dispose();
  });
});

const place = (window: Json, index: number, x: number) =>
  Object.assign(window, {
    bounds: { x, y: 20, width: 200, height: 100, space: "desktop_logical" },
    display: { index },
  });

const neighbors = async (pid: unknown, window_id: number) => {
  const result = await invoke("desktop_observe", { pid, window_id });
  if (result.kind !== "observation") throw new Error(result.kind);
  return [result.inFront, result.behind].map((part) => part?.map((window) => window.window_id));
};

describe("a look at the whole display", () => {
  test("shows every window, front to back, and where it is in the picture", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 1, 500);
    place(paint!, 0, 40);
    const result = await invoke("desktop_look", {});
    if (result.kind !== "screen") throw new Error(result.kind);
    // Without a choice, it is the display that the front window is on.
    expect(result.screen).toMatchObject({
      display: 1,
      width: 200,
      height: 100,
      displays: [
        { index: 0, primary: true },
        { index: 1, name: "Side", primary: false },
      ],
      windows: [
        { app: "Notes", title: "Draft", display: 1, box: [50, 10, 100, 50] },
        { app: "Paint", title: "Canvas", display: 0 },
      ],
    });
    expect(result.screen.windows[0]!.covered_by).toEqual([]);
    expect(result.screen.windows[1]!.box).toBeUndefined();
    expect((await new Bun.Image(result.screen.png).metadata()).format).toBe("png");
    expect(readdirSync(displays)).toEqual([]);

    const other = await invoke("desktop_look", { display: 0 });
    expect(other).toMatchObject({
      screen: { display: 0, windows: [{ app: "Notes" }, { app: "Paint", box: [20, 10, 100, 50] }] },
    });
    expect(await invoke("desktop_look", { display: 4 })).toMatchObject({
      kind: "refused",
      code: "DisplayNotFound",
    });
  });

  test("says which windows are in front of another one", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 0, 0);
    place(paint!, 0, 150);
    service.windows.push(
      place({ ...paint, window_id: "9" }, 0, 250),
      place({ ...notes, window_id: "10", hidden: true }, 1, 400),
    );
    const result = await invoke("desktop_look", { display: 0 });
    if (result.kind !== "screen") throw new Error(result.kind);
    expect(result.screen.windows.map((window) => window.covered_by)).toEqual([
      [],
      [7],
      [8],
      undefined,
    ]);
  });

  test("tells what is in front of an observed window and behind it, nearest first", async () => {
    const [notes, paint] = service.windows;
    place(notes!, 0, 0);
    place(paint!, 0, 150);
    service.windows.push(
      place({ ...notes, window_id: "9" }, 0, 100),
      place({ ...notes, window_id: "10", hidden: true }, 0, 100),
      place({ ...notes, window_id: "11" }, 0, 900),
      place({ ...notes, window_id: "12" }, 0, 160),
    );
    expect(await neighbors(notes!.pid, 9)).toEqual([[8, 7], [12]]);
    expect(await neighbors(notes!.pid, 11)).toEqual([[], []]);
  });

  test("passes over this app's own window to choose the display", async () => {
    const [own, paint] = service.windows;
    place(own!, 0, 0).app_id = "com.heliasar.overseer";
    place(paint!, 1, 500);
    expect(await invoke("desktop_look", {})).toMatchObject({ screen: { display: 1 } });
  });

  test("retires the observation before it, and leaves the one after it usable", async () => {
    const before = await observe();
    await invoke("desktop_look", {});
    expect(desktop.isLatest(before.id)).toBe(false);
    expect(await click(before.id)).toMatchObject({ code: "StaleObservation" });
    const [, after] = await Promise.all([invoke("desktop_look", {}), observe()]);
    expect(desktop.isLatest(after.id)).toBe(true);
    expect(await click(after.id)).toMatchObject({ kind: "action", completed: true });
  });

  test("takes the picture with the service's own pointer on it, and leaves no copy", async () => {
    service.pointer = true;
    expect(await invoke("desktop_look", {})).toMatchObject({ kind: "screen" });
    expect(readdirSync(displays)).toEqual([]);
  });

  test("makes a picture smaller if it is too large to send, and the boxes with it", async () => {
    const [width, height] = [2200, 1400];
    const noise = Buffer.alloc(54 + width * height * 4);
    noise.write("BM");
    noise.writeUInt32LE(noise.length, 2);
    noise.writeUInt32LE(54, 10);
    noise.writeUInt32LE(40, 14);
    noise.writeInt32LE(width, 18);
    noise.writeInt32LE(height, 22);
    noise.writeUInt16LE(1, 26);
    noise.writeUInt16LE(32, 28);
    for (let at = 54; at < noise.length; at += 65_536)
      crypto.getRandomValues(noise.subarray(at, Math.min(at + 65_536, noise.length)));
    service.screen = Buffer.from(await new Bun.Image(noise).webp({ quality: 90 }).bytes());
    service.size = { width, height };
    place(service.windows[0]!, 0, 0);

    const result = await invoke("desktop_look", {});
    if (result.kind !== "screen") throw new Error(JSON.stringify(result));
    const { png, width: smaller, height: lower, windows } = result.screen;
    expect(png.byteLength).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(smaller).toBeLessThan(width);
    expect(await new Bun.Image(png).metadata()).toMatchObject({ width: smaller, height: lower });
    // Half as wide as the display.
    expect(Math.abs(windows[0]!.box![2] - smaller / 2)).toBeLessThanOrEqual(1);
  });

  test("removes a picture that arrives after the caller has gone", async () => {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    service.beforeDisplay = () => {
      asked.resolve();
      return gate.promise;
    };
    const stop = new AbortController();
    const result = invoke("desktop_look", {}, stop.signal);
    await asked.promise;
    stop.abort();
    expect(await result).toEqual({ kind: "cancelled", dispatched: false });
    gate.resolve();
    await until(() => service.newest !== "" && readdirSync(displays).length === 0);
  });

  test("never reads a file outside the service's own folder", async () => {
    publishDisplaysIn(root);
    expect(await invoke("desktop_look", {})).toMatchObject({ code: "ServiceUnavailable" });
    expect(readdirSync(root).some((name) => name.endsWith(".webp"))).toBe(true);
  });
});

/** A terminal's text, cut to its tail as the service reports it. */
const terminal = (output: string) => {
  const content = [...output].slice(-4096).join("");
  return element(1, "text", "Terminal", {
    parent_index: 0,
    ...flags("focused", "readonly"),
    value: content,
    text: { content, truncated: true, character_count: output.length },
  });
};

describe("multi-window observation, terminal tail truncation, and browser address bar", () => {
  test("observing window B does not invalidate window A's observation for inspect or unchanged actions", async () => {
    const [notes, paint] = service.windows;
    const [obsA, obsB] = await Promise.all([
      observe({ pid: notes!.pid, window_id: Number(notes!.window_id) }),
      observe({ pid: paint!.pid, window_id: Number(paint!.window_id) }),
    ]);
    expect(desktop.isLatest(obsA.id)).toBe(true);
    expect(desktop.isLatest(obsB.id)).toBe(true);

    // Inspecting elements of window A still works after window B was observed.
    expect(await inspect({ observation: obsA.id })).toMatchObject({
      kind: "elements",
      observationId: obsA.id,
    });

    // Acting on window A seamlessly re-captures A if unchanged instead of StaleObservation.
    const acted = await invoke("desktop_type_text", { observation: obsA.id, text: "yt-dlp" });
    expect(acted).toMatchObject({ kind: "action", completed: true });
    expect(desktop.isLatest(obsA.id)).toBe(false);
    expect(desktop.isLatest(obsB.id)).toBe(false);

    // If window A changed after window B was observed, acting on A returns SnapshotStale + fresh observation.
    const [obsA2] = await Promise.all([
      observe({ pid: notes!.pid, window_id: Number(notes!.window_id) }),
      observe({ pid: paint!.pid, window_id: Number(paint!.window_id) }),
    ]);
    service.elements[0]!.name = "Changed";
    const changed = await invoke("desktop_type_text", { observation: obsA2.id, text: "yt-dlp" });
    expect(changed).toMatchObject({ kind: "refused", code: "SnapshotStale" });
    if (changed.kind !== "refused") throw new Error(changed.kind);
    expect(changed.observation?.elements[0]?.label).toBe("Changed");
  });

  test("one terminal download leaves its completion and prompt visible beyond 4096 characters", async () => {
    Object.assign(service.windows[0]!, { app_id: "com.apple.Terminal", wm_class: "Terminal" });
    const history = "old listing\n".repeat(500);
    const command = "fetch-fixture";
    const prompt = "fixture-219 ➜ ";
    const tail = "[download] 100% fixture.txt\n" + prompt;
    const artifact = join(root, "fixture.txt");
    const before = history + prompt + command;
    service.elements = [element(0, "window", "zsh"), terminal(before)];
    let starts = 0;
    service.act = ({ kind, key }) => {
      if (kind !== "press_key" || key !== "Return") return;
      starts++;
      writeFileSync(artifact, "fixture payload");
      service.elements[1] = terminal(before + "\n" + tail);
    };

    const { id } = await observe();
    const result = expectAction(
      await invoke("desktop_press_key", { observation: id, key: "Return" }),
    );
    const observation = result.observation!;
    const pane = observation.elements.find((el) => el.label === "Terminal")!;
    expect(pane.value).toStartWith("…");
    expect(pane.value).toEndWith(tail);
    expect(observation.note).toContain("Longer labels and values are cut");
    const page = await inspect({ observation: observation.id, find: "100%" });
    expect(page.elements[0]?.value).toBe((before + "\n" + tail).slice(-4096));
    expect(page.next).toBeUndefined();
    expect(starts).toBe(1);
    expect(await Bun.file(artifact).text()).toBe("fixture payload");
    expect(pane.truncated).toBe(true);
    expect(page.elements[0]?.truncated).toBe(true);
    expect(observation.note).not.toContain("gives the rest");
  });

  test("a short visible terminal excerpt stays truncated on the last inspect page", async () => {
    const content = "✓ complete\nfixture-219 ➜ ";
    service.elements = [
      element(0, "text", "Terminal", {
        ...flags("focused", "readonly"),
        value: content,
        text: { content, truncated: true, character_count: 6000 },
      }),
    ];
    const { id, elements, note } = await observe();
    const page = await inspect({ observation: id });
    expect(page.elements[0]).toMatchObject({ value: content, truncated: true });
    expect(page.elements[0]?.partial).toBeUndefined();
    expect(page.remaining).toBe(0);
    expect(page.next).toBeUndefined();
    expect(elements[0]).toMatchObject({ value: content, truncated: true });
    expect(note).toContain("truncated");
    expect(note).not.toContain("desktop_inspect_elements");
  });

  test("a brief terminal element keeps the prompt without splitting a surrogate pair", async () => {
    Object.assign(service.windows[0]!, { app_id: "com.superlogical.rex", wm_class: "Rex" });
    const content = "earlier😀" + "x".repeat(797) + "% ";
    service.elements = [
      element(0, "text", "Session", {
        ...flags("focused", "readonly"),
        semantic_actions: ["focus", "click"],
        text: { content, truncated: true },
      }),
      ...Array.from({ length: 600 }, (_, i) => tinyCell(i + 1)),
    ];
    const { elements } = await observe();
    expect(textSize(elements)).toBeLessThanOrEqual(16_000);
    expect(elements[0]).toMatchObject({
      brief: true,
      value: "…" + content.slice(-799),
      truncated: true,
    });
  });

  test("non-terminal multi-line readonly text keeps head truncation and 200-char bound, while iTerm2 uses tail truncation", async () => {
    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.apple.mail",
      wm_class: "Mail",
      title: "Inbox",
    };
    const body = `Opening line of email\n${"m".repeat(500)}\nClosing signature`;
    service.elements = [
      element(0, "window", "Inbox"),
      element(1, "text", "Message Body", {
        parent_index: 0,
        state_flags: ["ax", "enabled", "readonly"],
        value: body,
      }),
    ];
    const mailObs = await observe();
    const message = mailObs.elements.find((el) => el.label === "Message Body")!;
    expect(message.truncated).toBeUndefined();
    expect(message.value).toStartWith("Opening line of email");
    expect(message.value).toEndWith("…");
    expect(message.value!.length).toBeLessThanOrEqual(201);

    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.googlecode.iterm2",
      wm_class: "iTerm2",
      title: "zsh",
    };
    const scrollback = `${"o".repeat(900)}\n~/Downloads % `;
    service.elements = [
      element(0, "window", "zsh"),
      element(1, "text_area", "Session", {
        parent_index: 0,
        state_flags: ["ax", "enabled", "focused"],
        value: scrollback,
      }),
    ];
    const itermObs = await observe({ app: "iTerm2" });
    const pane = itermObs.elements.find((el) => el.label === "Session")!;
    expect(pane.value).toStartWith("…");
    expect(pane.value).toEndWith("~/Downloads % ");

    editor().text = { content: scrollback.replace("\n", " "), truncated: true };
    const line = await observe({ app: "iTerm2" });
    expect(byId(line.elements, 1)?.value).toEndWith("~/Downloads % ");
  });

  test("dense browser observation preserves the address bar URL even when elements are brief", async () => {
    service.windows[0] = {
      ...service.windows[0],
      app_id: "com.brave.Browser.nightly",
      wm_class: "Brave Browser Nightly",
      title: "YouTube - Brave",
    };
    service.elements = [
      element(0, "window", "YouTube - Brave"),
      element(1, "tool_bar", "ax_role=AXToolbar", { parent_index: 0 }),
      element(2, "text", "Address and search bar", {
        parent_index: 1,
        value: "youtube.com/watch?v=8wvDmeVVdVY",
        semantic_actions: ["click", "focus", "activate", "set_value"],
      }),
      element(3, "document", "YouTube", { parent_index: 0 }),
      element(4, "text", "Address", {
        parent_index: 3,
        value: "123 Page Street",
        semantic_actions: ["click", "set_value"],
      }),
      ...Array.from({ length: 400 }, (_, i) =>
        entry(i + 5, { parent_index: 3, name: `Video item ${i} ${"a".repeat(30)}` }),
      ),
    ];
    const observation = await observe();
    const addr = observation.elements.find((el) => el.id === 2)!;
    expect(addr).toBeDefined();
    expect(addr.label).toBe("Address and search bar");
    expect(addr.value).toBe("youtube.com/watch?v=8wvDmeVVdVY");
    // In-page Address field inside document must not be promoted with its value in brief mode.
    const pageField = observation.elements.find((el) => el.id === 4);
    if (pageField?.brief) expect(pageField.value).toBeUndefined();
  });
});
