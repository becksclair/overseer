import { afterEach, expect, test } from "bun:test";
import { GIVE_UP_MS, until } from "@overseer/test-support";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { consumeComputerObservation, FIREWORKS_BRAIN_MODEL } from "@overseer/operator-contract";
import { FIREWORKS_PROVIDER } from "@overseer/brain-operator";
import { OwnersManager } from "@overseer/brain-operator/testing/owners-manager";
import { startCompletionsFixture } from "@overseer/brain-operator/testing/completions";
import { DesktopAccess } from "./desktop-access.ts";
import { bindDesktop } from "./desktop-binding.ts";
import {
  createDesktopFiles,
  desktopFileTools,
  type DesktopFiles,
  type DesktopFilesResult,
} from "./desktop-files.ts";
import type { SkyDesktop, SkyDesktopResult } from "./sky-desktop.ts";
import { skyDesktopTools } from "./sky-desktop-tools.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const end of cleanup.splice(0).toReversed()) await end();
});
const owner = {
  sessionId: "mac",
  ownerId: "operator",
  connectionEpoch: 6,
  threadGeneration: 4,
  contextEpoch: 2,
};
const list = "desktop_list_folder";
const move = "desktop_move_file";
const rename = "desktop_rename_file";
const find = "desktop_find_entries";
const windows = "desktop_list_windows";
const apple = ["desktop_activate_window", { pid: 45, window_id: 57 }] as [string, object];

function fixture(
  mode: "on" | "read" = "on",
  service?: DesktopFiles,
  onlyRead = false,
  context?: { fileContext: NonNullable<SkyDesktop["fileContext"]>; allowed?: boolean },
) {
  const next: SkyDesktopResult[] = [];
  const scopes: string[] = [];
  const receipts: string[] = [];
  const blockers: (string | undefined)[] = [];
  const hooks: { step?: (step: string) => void; allowPriorListing?: true } = {};
  const events: string[] = [],
    notices: string[] = [],
    status: string[] = [];
  const access = new DesktopAccess({
    preview: {
      start() {},
      stop() {},
      latest() {
        return undefined;
      },
    },
    available: () => true,
    invalidate() {},
    interrupt() {},
  });
  access.attach(
    owner,
    () => true,
    () => {},
  );
  if (mode === "on") access.set(owner, true);
  const run = access.begin(owner, "synthetic", mode)!;
  cleanup.push(() => run.finish());
  let held = "before";
  const binding = bindDesktop(
    {
      tools: skyDesktopTools,
      ...context,
      invoke: async (name, _args, live) => {
        events.push(name);
        if (context?.allowed !== undefined) live.input?.onInputCheck?.(context.allowed);
        return next.shift() ?? { kind: "windows", windows: [], omitted: 0 };
      },
      isLatest: (id) => id === held,
      invalidate() {
        events.push("invalidate");
        held = "";
      },
      dispose() {
        events.push("dispose");
      },
    },
    run,
    {
      admitted: Promise.resolve(true),
      current: () => true,
      readOnly: onlyRead,
      references: ["Move the brief to Archive."],
      files: service,
      progress: (text, silent) => {
        if (!silent) status.push(text);
      },
      reportScope: (scope) => scopes.push(scope),
      verifiedChange: (kind) => receipts.push(kind),
      blockedInput: (input) => blockers.push(input),
      onStep: (step) => hooks.step?.(step),
      stopped: (text) => notices.push(text),
    },
  );
  let id = 0;
  function batch(...calls: [string, object][]) {
    return Promise.all(
      calls.map(async ([name, args], index) => {
        const value = await binding.invoke(name, args, {
          signal: run.signal,
          toolCallId: "file-" + ++id,
          desktopBatch: { index, size: calls.length, allowPriorListing: hooks.allowPriorListing },
        });
        return consumeComputerObservation(value, async (lease) => lease.data, "desktop");
      }),
    );
  }
  return {
    events,
    notices,
    status,
    binding,
    access,
    batch,
    run,
    next,
    scopes,
    receipts,
    blockers,
    hooks,
  };
}

function directory() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "overseer-private-folder-"));
  cleanup.push(() => rmSync(root, { recursive: true }));
  const path = (...parts: string[]) => join(root, ...parts);
  for (const folder of ["Inbox", "Archive", "Ready", "Control"]) mkdirSync(path(folder));
  writeFileSync(path("Inbox", "sample.txt"), "synthetic-source");
  writeFileSync(path("Control", "sample.txt"), "control");
  const { dev, ino } = statSync(root, { bigint: true });
  const files = createDesktopFiles(root, { dev: String(dev), ino: String(ino) })!;
  expect(files).toBeDefined();
  cleanup.push(() => files.dispose());
  return { path, files };
}

type Listings = Extract<DesktopFilesResult, { kind: "entries" }>;

test.each([
  [true, "Open a subfolder by its name as child"],
  [false, "not of this one"],
])(
  "a reused listing says how to open its subfolders (original folder: %s)",
  async (isRoot, advice) => {
    const p = fixture("on", {
      tools: desktopFileTools,
      sourceKey: () => undefined,
      reuseListing: () => ({
        kind: "prior_listing",
        historical: true,
        isRoot,
        folderName: "Archive",
        entries: [{ name: "2025", type: "folder" }],
      }),
      async invoke() {
        throw new Error("Not reused");
      },
      dispose() {},
    });
    p.hooks.allowPriorListing = true;
    const [history] = await p.batch([list, {}], [windows, {}]);
    expect(history).toMatchObject({ note: expect.stringContaining(advice) });
  },
);

test("an incidental folder check reuses only historical facts, never a tool argument or fresh report", async () => {
  const invoked: string[] = [];
  let valid = true;
  const p = fixture("on", {
    tools: desktopFileTools,
    sourceKey: () => undefined,
    reuseListing() {
      if (!valid) return;
      invoked.push("reuse");
      return {
        kind: "prior_listing",
        historical: true,
        isRoot: false,
        folderName: "Output",
        entries: [{ name: "report.pdf", type: "file" }],
      };
    },
    invalidateListings() {
      valid = false;
    },
    async invoke(name) {
      invoked.push(name);
      return { kind: "refused", code: "StaleEntry", reason: "Test" };
    },
    dispose() {},
  });
  const folder: [string, object] = [list, { child: "Output" }];
  const ui: [string, object] = [windows, {}];
  p.hooks.allowPriorListing = true;
  const [history, sibling] = await p.batch(folder, ui);
  expect(sibling).toMatchObject({ kind: "windows" });
  // The model keeps only its latest results. Without the names it would have to
  // list the folder again and lose any view it holds.
  expect(history).toMatchObject({
    kind: "prior_listing",
    historical: true,
    folderName: "Output",
    entries: [{ name: "report.pdf", type: "file" }],
    note: expect.stringContaining("unchanged since your earlier check"),
  });
  expect(JSON.stringify(history)).not.toMatch(/"handle"|repeatedPage|reportScope/iu);
  expect(p.events).toEqual([windows]);
  expect(p.receipts).toEqual([]);
  p.hooks.allowPriorListing = undefined;
  await p.batch([list, { child: "Output", allowPriorListing: true }], ui);
  expect(invoked).toEqual(["reuse", list]);
  p.hooks.allowPriorListing = true;
  await p.batch(folder);
  expect(invoked).toEqual(["reuse", list, list]);
  p.next.push({
    kind: "action",
    action: "desktop_click",
    completed: true,
    effect: "changed",
    filePanelSubmitted: "save",
  });
  await p.batch(["desktop_click", { observation: "before", element: 1 }], folder);
  expect(invoked).toEqual(["reuse", list, list, list]);
});

test.skipIf(process.platform !== "darwin")(
  "a final check reads the disk, reports unfinished names and stays blocked by an open refusal",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    p.hooks.allowPriorListing = true;
    const ready = p.binding.desktop!.canFinish!;
    const names = { finish_with: ["drawing.svg", "drawing.png"] };
    const final: [string, object] = [list, { child: "Ready", ...names }];
    expect(ready()).toBe(false);
    writeFileSync(path("Ready", "drawing.svg"), "drawing");
    writeFileSync(path("Ready", "drawing.png"), "");
    await p.batch([list, { child: "Ready" }]);
    // Even beside UI work, historical facts cannot answer a final check.
    const [pending] = await p.batch(final, [windows, {}]);
    expect(pending).toMatchObject({ kind: "entries", notReady: ["drawing.png"] });
    writeFileSync(path("Ready", "drawing.png"), "picture");
    expect((await p.batch(final))[0]).toMatchObject({ complete: true, notReady: [] });
    expect(ready()).toBe(true);
    // The expected names don't make an unchanged folder look like a new page.
    expect((await p.batch([list, { child: "Ready" }]))[0]).toMatchObject({ repeatedPage: true });
    expect((await p.batch([list, { folder: "root", ...names }]))[0]).toMatchObject({
      notReady: names.finish_with,
    });

    await p.batch([list, { child: "Missing" }]);
    expect(ready()).toBe(false);
    await p.batch(final);
    expect(ready()).toBe(true);
    for (const args of [
      { finish_with: [] },
      { finish_with: ["drawing.png", "drawing.png"] },
      { finish_with: ["../drawing.png"] },
      { finish_with: ["drawing.png"], cursor: crypto.randomUUID() },
    ])
      expect((await p.batch([list, args]))[0]).toMatchObject({ code: "InvalidArguments" });
    await p.batch(final);
    p.run.finish();
    expect(ready()).toBe(false);
  },
);

test.skipIf(process.platform !== "darwin")(
  "two export sheets keep useful UI steps and skip repeated folder discovery until each Save",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    p.hooks.allowPriorListing = true;
    const root: [string, object] = [list, { folder: "root" }];
    const drawings: [string, object] = [list, { child: "Ready" }];
    const rootByName: [string, object] = [list, { child: basename(path()) }];
    let sequence = 0;
    const ui = (): [string, object] => {
      const app = "Editor";
      p.next.push({
        kind: "windows",
        omitted: 0,
        windows: [
          {
            app,
            bundle_id: "example.editor",
            pid: 45,
            window_id: 57,
            focused: true,
            hidden: false,
            title: "Sheet " + ++sequence,
          },
        ],
      });
      return [windows, {}];
    };
    const prior = { kind: "prior_listing", historical: true };
    const fresh = { kind: "entries", complete: true };
    const change = (action: "desktop_click" | "desktop_set_value", save = false) => {
      p.next.push({
        kind: "action",
        action,
        completed: true,
        effect: "changed",
        ...(save && { filePanelSubmitted: "save" as const }),
      });
      return [action, { observation: "before", element: 7 }] as [string, object];
    };
    const [first] = await p.batch(root, ui());
    expect(first).toMatchObject(fresh);
    const handle = entry(first, "Ready");
    const [empty] = await p.batch(drawings, ui());
    expect(empty).toMatchObject({ ...fresh, entries: [] });
    const [edit, checked] = await p.batch(change("desktop_set_value"), drawings);
    expect(edit).toMatchObject({ kind: "action", completed: true });
    expect(checked).toMatchObject({ ...prior, entries: [] });
    const [view, left, right] = await p.batch(ui(), root, drawings);
    expect(view).toMatchObject({ kind: "windows" });
    expect(left).toMatchObject({ ...prior, isRoot: true });
    expect(right).toMatchObject({ ...prior, isRoot: false });
    const [named, beside] = await p.batch(rootByName, ui());
    expect(named).toMatchObject({ ...fresh, folder: (first as { folder: string }).folder });
    expect(beside).toMatchObject({ kind: "windows" });
    const [bad, other] = await p.batch([list, { child: "Missing" }], ui());
    expect(bad).toMatchObject({ kind: "refused", code: "StaleEntry" });
    expect(other).toMatchObject({ kind: "windows" });
    // A prior result cannot clear a failed lookup. Get a fresh page for
    // recovery before resuming historical reuse.
    const [byId] = await p.batch([list, { folder: handle }], ui());
    expect(byId).toMatchObject(fresh);
    expect(p.events.filter((event) => event !== windows)).toEqual(["desktop_set_value"]);
    expect(p.events).toHaveLength(7);
    // A real external change invalidates that child. Another checked folder
    // can still be reused alongside the changed result and the UI.
    await p.batch([list, { child: "Archive" }], ui());
    writeFileSync(path("Archive", "external.txt"), "arrived");
    const [updated, same] = await p.batch([list, { child: "Archive" }], drawings, ui());
    expect(updated).toMatchObject({ ...fresh, entries: [{ name: "external.txt" }] });
    expect(same).toMatchObject(prior);
    p.next.push({ kind: "action", action: "desktop_draw", completed: true, effect: "changed" });
    await p.batch([
      "desktop_draw",
      {
        observation: "before",
        points: [
          [1, 2],
          [3, 4],
        ],
      },
    ]);
    expect((await p.batch(drawings, ui()))[0]).toMatchObject(fresh);
    for (const ext of ["excalidraw", "png"]) {
      await p.batch(change("desktop_click", true));
      // The write may still be pending. Verify that even the unchanged
      // folder is read afresh, then that an external arrival retires it.
      expect((await p.batch(drawings, ui()))[0]).toMatchObject(fresh);
      writeFileSync(path("Ready", "output." + ext), "export");
      const [saved] = await p.batch(drawings, ui());
      expect(saved).toMatchObject(fresh);
      expect(entry(saved, "output." + ext)).toBeTruthy();
      expect((await p.batch(drawings, ui()))[0]).toMatchObject(prior);
    }
    p.hooks.allowPriorListing = undefined;
    const [confirmed] = await p.batch(drawings, ui());
    expect(confirmed).toMatchObject(fresh);
    expect((confirmed as Listings).entries.map(({ name }) => name)).toEqual([
      "output.excalidraw",
      "output.png",
    ]);
    expect(p.receipts).toEqual([]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "an earlier refusal requires a fresh mixed read before reporting verified work",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    const folder: [string, object] = [list, { child: "Control" }];
    const ui: [string, object] = [windows, {}];
    const [root] = await p.batch([list, {}]);
    const [inbox] = await p.batch([list, { child: "Inbox" }]);
    await p.batch([move, { source: entry(inbox, "sample.txt"), folder: entry(root, "Ready") }]);
    await p.batch(folder);
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    p.hooks.allowPriorListing = true;
    expect((await p.batch([list, { child: "Unknown" }], ui))[0]).toMatchObject({ kind: "refused" });
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    const [checked] = await p.batch(folder, ui);
    expect(checked).toMatchObject({ kind: "entries", complete: true });
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    const [previous] = await p.batch(folder, ui);
    expect(previous).toMatchObject({ kind: "prior_listing" });
    expect(p.receipts).toEqual(["file_moved"]);
  },
);

test("a stopped task cannot answer a paired listing from history", async () => {
  let calls = 0;
  const p = fixture("on", {
    tools: desktopFileTools,
    sourceKey: () => undefined,
    reuseListing() {
      calls++;
      return undefined;
    },
    async invoke() {
      calls++;
      throw new Error("No read expected");
    },
    dispose() {},
  });
  p.hooks.allowPriorListing = true;
  p.run.finish();
  await expect(p.batch([list, {}], [windows, {}])).rejects.toThrow("outside the live grant");
  expect(calls).toBe(0);
});

test("each step is declared before Mac or file work starts, and a skipped one never is", async () => {
  const service: DesktopFiles = {
    tools: desktopFileTools,
    sourceKey: (value) => value,
    async invoke(name) {
      p.events.push(name);
      return { kind: "refused", code: "StaleEntry", reason: "Check again." };
    },
    dispose() {},
  };
  const p = fixture("on", service);
  p.hooks.step = (step) => void p.events.push(step);
  await p.batch([windows, {}]);
  await p.batch([list, {}]);
  // The refused move was still declared. The input after it never started.
  await p.batch([move, { source: "file", folder: "folder" }], apple);
  expect(p.events).toEqual(["read", windows, "read", list, "action", move]);

  p.access.set(owner, false);
  await expect(p.batch(apple)).rejects.toThrow("live grant");
  expect(p.events.slice(6)).toEqual(["dispose"]);
});

test.skipIf(process.platform !== "darwin")(
  "direct Save and Open are available without the Safari download route",
  () => {
    const { files } = directory();
    const instructions = (mode: "on" | "read") =>
      fixture(mode, files).binding.tools.find(({ name }) => name === "desktop_observe")!
        .description;
    expect(instructions("read")).not.toContain("Save As");
    const text = instructions("on");
    expect(text).toContain("Save As");
    expect(text).toContain("destination");
    expect(text).toContain("Open");
    expect(text).toContain("selection-only");
    expect(text).toContain("current canvas");
    expect(text).toContain("child");
    expect(text).not.toContain("claim it");
  },
);

test.skipIf(process.platform !== "darwin")(
  "only delivered browser inputs followed by current Finder proof can claim an exported file",
  async () => {
    const { path } = directory();
    const download = path("Inbox", "sample.png");
    const originHash = "c".repeat(64);
    const origins = new Map<string, number>();
    let checks = 0;
    const files = createDesktopFiles(
      path("Ready"),
      undefined,
      {},
      {
        origins,
        async read(windowId) {
          expect(windowId).toBe(52);
          checks++;
          const parent = statSync(path("Inbox"), { bigint: true });
          const info = statSync(download, { bigint: true });
          return {
            path: path("Inbox"),
            dev: String(parent.dev),
            ino: String(parent.ino),
            name: "sample.png",
            fileDev: String(info.dev),
            fileIno: String(info.ino),
            quarantinedAt: Number(info.birthtimeNs / 1_000_000_000n),
            originHash,
          };
        },
      },
    )!;
    cleanup.push(() => files.dispose());
    const context = {
      allowed: true,
      fileContext(id: string) {
        if (id === "browser") return { kind: "safari" as const, originHash };
        if (id === "finder") return { kind: "finder" as const, windowId: 52, name: "sample.png" };
      },
    };
    const p = fixture("on", files, false, context);
    const instructions = p.binding.tools.find(
      ({ name }) => name === "desktop_observe",
    )!.description;
    expect(instructions).toContain("Save As");
    expect(instructions).toContain("Safari");
    expect(instructions).toContain("claim it");
    const claim: [string, object] = ["desktop_claim_revealed_file", { observation: "finder" }];
    const click: [string, object] = ["desktop_click", { observation: "browser", x: 30, y: 31 }];
    const done = {
      kind: "action",
      action: "desktop_click",
      completed: true,
      effect: "changed",
    } as const;
    p.next.push({ kind: "refused", code: "SnapshotStale", reason: "Check again." });
    await p.batch(click);
    p.next.push({ ...done, completed: false, effect: "unknown" });
    await p.batch(click);
    context.allowed = false;
    p.next.push(done);
    await p.batch(click);
    expect(origins.size).toBe(0);
    expect((await p.batch(claim))[0]).toMatchObject({ code: "DownloadUnavailable" });
    expect(checks).toBe(0);
    context.allowed = true;
    p.next.push(done);
    await p.batch(click);
    expect(origins.has(originHash)).toBe(true);
    writeFileSync(download, "synthetic");
    const [revealed] = await p.batch(claim);
    expect(revealed).toMatchObject({
      kind: "metadata",
      entry: { name: "sample.png", type: "file" },
    });
    expect(checks).toBe(2);
    expect(JSON.stringify(revealed)).not.toContain(originHash);
    expect(JSON.stringify(revealed)).not.toContain(path("Inbox"));
    expect(p.receipts).toHaveLength(0);
  },
);
function entry(result: unknown, name: string) {
  const found = (result as Listings).entries.find((x) => x.name === name);
  if (!found) throw new Error("Missing synthetic entry");
  return found.handle;
}

test.skipIf(process.platform !== "darwin")(
  "a repeated root listing after a Finder check guides the next lookup without spending a move",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const observe = (binding: typeof p.binding) =>
      binding.tools.find((t) => t.name === "desktop_observe")!.description;
    const [root] = await p.batch([list, { folder: "root" }]);
    expect(root).not.toHaveProperty("repetition");
    await p.batch([windows, { app: "Finder" }]);
    const [again] = await p.batch([list, {}]);
    const { repetition } = again as { repetition: string };
    expect(repetition).toContain("remaining step");
    expect(repetition).not.toMatch(/download|another location/iu);
    expect(again).not.toHaveProperty("reviewVerifiedChange");
    expect(again).toHaveProperty("repeatedPage", true);
    expect(again).toMatchObject({ entries: (root as Listings).entries });
    expect(p.status).toEqual([]);
    const [child] = await p.batch([list, { folder: entry(again, "Inbox") }]);
    expect(child).not.toHaveProperty("repetition");
    const [another] = await p.batch([find, { folder: "root", name: "Ready" }]);
    expect(another).not.toHaveProperty("repetition");
    writeFileSync(path("fresh.txt"), "new");
    const [changed] = await p.batch([list, {}]);
    expect(changed).not.toHaveProperty("repetition");
    const [moved] = await p.batch([
      move,
      { folder: entry(changed, "Ready"), source: entry(child, "sample.txt") },
    ]);
    expect(moved).toMatchObject({ effect: "verified" });
    expect(p.binding.tools[0]!.name).toBe(list);
    expect(observe(p.binding)).toContain("desktop_list_folder");
    expect(observe(fixture("on").binding)).not.toContain("desktop_list_folder");
    expect(observe(fixture("on", files, true).binding)).not.toContain("desktop_list_folder");
  },
);

test.skipIf(process.platform !== "darwin")(
  "a named child and its handle return the same page without repeating the search elsewhere",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [initial] = await p.batch([list, { child: "Inbox" }]);
    const folder = (initial as { folder: string }).folder;
    expect(initial).not.toHaveProperty("repeatedPage");
    const [checked] = await p.batch([list, { folder }]);
    expect(checked).toMatchObject({
      repeatedPage: true,
      repetition: expect.stringContaining("remaining step"),
      entries: (initial as Listings).entries,
    });
    const [search] = await p.batch([find, { folder, name: "sample" }]);
    expect(search).not.toHaveProperty("repeatedPage");
    const [other] = await p.batch([list, { child: "Control" }]);
    expect(other).not.toHaveProperty("repeatedPage");
    writeFileSync(path("Inbox", "changed.txt"), "new");
    const [changed] = await p.batch([list, { folder }]);
    expect(changed).not.toHaveProperty("repeatedPage");
    const [rechecked] = await p.batch([list, { folder: "root", child: "Inbox" }]);
    expect(rechecked).toHaveProperty("repeatedPage", true);
    expect(entry(rechecked, "changed.txt")).toBe(entry(changed, "changed.txt"));
    expect(p.status).toEqual([]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a verified file move retires an earlier drag refusal while a simple read keeps it",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    p.next.push({ kind: "refused", code: "ActionRequiresPhysicalInput", reason: "Drag refused." });
    await p.batch([
      "desktop_drag",
      { observation: "before", from_x: 5, from_y: 5, to_x: 35, to_y: 42 },
    ]);
    const [root] = await p.batch([list, {}]);
    const [current] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    expect(p.blockers).toEqual(["drag"]);
    await p.batch([move, { source: entry(current, "sample.txt"), folder: entry(root, "Ready") }]);
    expect(p.receipts).toEqual(["file_moved"]);
    expect(p.blockers).toStrictEqual(["drag", undefined]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a verified native move describes the immediate source and leaves earlier changes unclaimed",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const archive = entry(root, "Archive");
    const ready = entry(root, "Ready");
    const [current] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const [first] = await p.batch([
      move,
      { source: entry(current, "sample.txt"), folder: archive },
    ]);
    expect(first).toMatchObject({
      proof: { sourceFolderName: "Inbox", folderName: "Archive", sourceAbsent: true },
    });
    const [later] = await p.batch([list, { folder: archive }]);
    const [last] = await p.batch([move, { source: entry(later, "sample.txt"), folder: ready }]);
    expect(last).toMatchObject({
      proof: { sourceFolderName: "Archive", folderName: "Ready", sourceAbsent: true },
      reportScope: expect.stringContaining("Do not infer"),
    });
    expect(JSON.stringify(last)).not.toContain("Inbox");
    expect(p.receipts).toEqual(["file_moved", "file_moved"]);
    expect(readFileSync(path("Control", "sample.txt"), "utf8")).toBe("control");
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe("synthetic-source");
  },
);

test.skipIf(process.platform !== "darwin")(
  "rotating folder checks remember each page and empty search independently, including parallel lookups",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, { folder: "root" }]);
    const inbox = entry(root, "Inbox");
    const archive = entry(root, "Archive");
    const ready = entry(root, "Ready");
    const look = (folder: string): [string, object] => [list, { folder }];
    const search = (name: string): [string, object] => [find, { folder: ready, name }];
    const [a, b] = await p.batch(look(inbox), look(archive));
    expect(a).toMatchObject({ folderName: "Inbox" });
    expect(b).toMatchObject({ folderName: "Archive" });
    expect(a).not.toHaveProperty("repetition");
    expect(b).not.toHaveProperty("repetition");
    const [firstMiss] = await p.batch(search("missing.txt"));
    expect(firstMiss).not.toHaveProperty("repetition");
    await p.batch([windows, { app: "Finder" }]);
    const [empty, listed, otherMiss] = await p.batch(
      look(archive),
      look(inbox),
      search("different.txt"),
    );
    expect(empty).toHaveProperty("repetition");
    expect(listed).toHaveProperty("repetition");
    expect(otherMiss).not.toHaveProperty("repetition");
    const [sameMiss] = await p.batch(search("missing.txt"));
    expect(sameMiss).toHaveProperty("repetition");
    expect(JSON.stringify(sameMiss)).not.toContain("missing.txt");
    writeFileSync(path("Inbox", "added.txt"), "added");
    const [fresh, prior] = await p.batch(look(inbox), look(archive));
    expect(fresh).not.toHaveProperty("repetition");
    expect(prior).toHaveProperty("repetition");
    const [moved] = await p.batch([move, { source: entry(fresh, "sample.txt"), folder: ready }]);
    expect(moved).toMatchObject({
      effect: "verified",
      proof: { sourceFolderName: "Inbox", folderName: "Ready" },
    });
    const [after] = await p.batch(look(archive));
    expect(after).not.toHaveProperty("repetition");
    expect(p.status).toEqual([]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a verified move and a refused sibling retain distinct outcomes and progress",
  async () => {
    const { files, path } = directory();
    writeFileSync(path("Inbox", "other.txt"), "second");
    writeFileSync(path("Ready", "other.txt"), "untouched");
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const [source] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const folder = entry(root, "Ready");
    const [ok, blocked, skipped] = await p.batch(
      [move, { source: entry(source, "sample.txt"), folder }],
      [move, { source: entry(source, "other.txt"), folder }],
      apple,
    );
    expect(ok).toMatchObject({ effect: "verified", proof: { sourceAbsent: true } });
    expect(blocked).toMatchObject({ code: "DestinationExists" });
    expect(skipped).toMatchObject({ code: "PriorStepIncomplete" });
    expect(await p.binding.desktop!.beforeSend()).toBe(true);
    expect(p.status.join(" ")).toContain("reached its destination");
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("partial");
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.at(-1)).toContain("Nothing was replaced");
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe("synthetic-source");
    expect(readFileSync(path("Inbox", "other.txt"), "utf8")).toBe("second");
    expect(readFileSync(path("Ready", "other.txt"), "utf8")).toBe("untouched");
    await p.batch([list, { folder }]);
    const [remaining] = await p.batch([list, { folder }]);
    expect(remaining).toHaveProperty("repetition");
    expect(remaining).not.toHaveProperty("reviewVerifiedChange");
    expect(p.receipts).toEqual(["file_moved"]);
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
  },
);

test.skipIf(process.platform !== "darwin")(
  "a successful new read settles a stale file lookup without hiding a later verified change",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    const [denied] = await p.batch([list, { folder: crypto.randomUUID() }]);
    expect(denied).toMatchObject({ kind: "refused", code: "StaleEntry" });
    const [root] = await p.batch([list, {}]);
    expect(root).toMatchObject({ kind: "entries" });
    expect(p.binding.desktop!.canReport!()).toBe(true);
    expect(p.scopes.at(-1)).toBe("observed");
    expect(p.notices).toEqual([]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "repairing one collision leaves a skipped file pending until it also moves",
  async () => {
    const { files, path } = directory();
    writeFileSync(path("Inbox", "other.txt"), "second");
    writeFileSync(path("Inbox", "third.txt"), "third");
    writeFileSync(path("Ready", "other.txt"), "control");
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const [inbox] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const folder = entry(root, "Ready");
    const a = entry(inbox, "sample.txt"),
      b = entry(inbox, "other.txt"),
      c = entry(inbox, "third.txt");
    const [first, collision, skipped] = await p.batch(
      [move, { source: a, folder }],
      [move, { source: b, folder }],
      [move, { source: c, folder }],
    );
    expect(first).toMatchObject({ effect: "verified" });
    expect(collision).toMatchObject({ code: "DestinationExists" });
    expect(skipped).toMatchObject({ code: "PriorStepIncomplete" });
    const [repaired] = await p.batch([rename, { source: b, folder, new_name: "another.txt" }]);
    expect(repaired).toMatchObject({
      effect: "verified",
      reportScope: expect.stringContaining("[observed]"),
    });
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("partial");
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.at(-1)).toContain("didn't run");
    expect(readFileSync(path("Inbox", "third.txt"), "utf8")).toBe("third");
    expect(readFileSync(path("Ready", "other.txt"), "utf8")).toBe("control");
    expect((await p.batch([move, { source: c, folder }]))[0]).toMatchObject({ effect: "verified" });
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    expect(p.scopes.at(-1)).toBe("verified");
    expect(readFileSync(path("Ready", "third.txt"), "utf8")).toBe("third");
  },
);

test.skipIf(process.platform !== "darwin").each(["metadata", "replacement", "unissued"] as const)(
  "a later verified move settles only a refusal for the same file or a missed lookup (%s)",
  async (change) => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const parent = entry(root, "Inbox"),
      folder = entry(root, "Ready");
    const [original] = await p.batch([list, { folder: parent }]);
    const source = change === "unissued" ? crypto.randomUUID() : entry(original, "sample.txt");
    const before = path("Inbox", "sample.txt");
    if (change === "metadata") chmodSync(before, 0o400);
    if (change === "replacement") {
      renameSync(before, path("Inbox", "old.txt"));
      writeFileSync(before, "new file");
    }
    const [stale] = await p.batch([move, { source, folder }]);
    expect(stale).toMatchObject({ code: "StaleEntry" });
    expect(existsSync(path("Ready", "sample.txt"))).toBe(false);
    const [refreshed] = await p.batch([list, { folder: parent }]);
    const fresh = entry(refreshed, "sample.txt");
    expect(fresh).not.toBe(source);
    expect((await p.batch([move, { source: fresh, folder }]))[0]).toMatchObject({
      effect: "verified",
    });
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe(change === "replacement" ? "partial" : "verified");
    expect(p.binding.desktop!.canReport!("effect")).toBe(change !== "replacement");
    if (change === "replacement")
      expect(readFileSync(path("Inbox", "old.txt"), "utf8")).toBe("synthetic-source");
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe(
      change === "replacement" ? "new file" : "synthetic-source",
    );
  },
);

test.skipIf(process.platform !== "darwin")(
  "only resolving the blocked source clears a collision, even across intervening reads and writes",
  async () => {
    const { files, path } = directory();
    writeFileSync(path("Inbox", "other.txt"), "second");
    writeFileSync(path("Ready", "other.txt"), "control");
    writeFileSync(path("Inbox", "third.txt"), "third");
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const [input] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const folder = entry(root, "Ready");
    const change = (name: string, new_name?: string) =>
      p.batch([
        new_name ? rename : move,
        { source: entry(input, name), folder, ...(new_name && { new_name }) },
      ]);
    expect((await change("sample.txt"))[0]).toMatchObject({ effect: "verified" });
    expect((await change("other.txt"))[0]).toMatchObject({ code: "DestinationExists" });
    await p.batch([list, {}]);
    expect((await change("third.txt"))[0]).toMatchObject({
      effect: "verified",
      reportScope: expect.stringContaining("[observed]"),
    });
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("partial");
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.at(-1)).toContain("Nothing was replaced");
    expect((await change("other.txt", "second copy.txt"))[0]).toMatchObject({ effect: "verified" });
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    expect(p.scopes.at(-1)).toBe("verified");
    expect(readFileSync(path("Ready", "other.txt"), "utf8")).toBe("control");
    expect(readFileSync(path("Ready", "second copy.txt"), "utf8")).toBe("second");
  },
);

test.skipIf(process.platform !== "darwin")(
  "a GUI refusal leaves file proof available for a partial report",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const [source] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    p.next.push({ kind: "refused", code: "PermissionRequired", reason: "private" });
    await p.batch(
      [move, { source: entry(source, "sample.txt"), folder: entry(root, "Ready") }],
      apple,
    );
    expect(await p.binding.desktop!.beforeSend()).toBe(true);
    expect(p.status.join(" ")).toContain("reached its destination");
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("partial");
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.join(" ")).not.toContain("private");
  },
);

test.skipIf(process.platform !== "darwin")(
  "a refused file lookup and a fresh GUI check can support a partial answer",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    const [denied] = await p.batch([list, { folder: crypto.randomUUID() }]);
    expect(denied).toMatchObject({ kind: "refused" });
    expect(p.binding.desktop!.canReport!("observed")).toBe(false);
    await p.batch([windows, {}]);
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("partial");
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
  },
);

test
  .skipIf(process.platform !== "darwin")
  .each(["ButtonAlreadyPressed", "ButtonDeliveryUncertain"] as const)(
  "a verified file move after %s preserves the actual button outcome",
  async (code) => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const confirmed = code === "ButtonAlreadyPressed";
    p.next.push(
      {
        kind: "action",
        action: "desktop_click",
        completed: confirmed,
        effect: confirmed ? "unchanged" : "unknown",
        ...(confirmed && { buttonStillVisible: true as const }),
        observation: {
          id: "before",
          window: {
            app: "Safari",
            bundle_id: "com.apple.Safari",
            pid: 1,
            window_id: 42,
            focused: true,
            hidden: false,
            title: "Drawing",
          },
          width: 3,
          height: 2,
          accessibility: "complete",
          omitted: 0,
          elements: [],
          png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      },
      { kind: "refused", code, reason: "private" },
    );
    const click: [string, object] = ["desktop_click", { observation: "before", element: 0 }];
    await p.batch(click);
    expect((await p.batch(click))[0]).toMatchObject({ kind: "refused", code });
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    const [root] = await p.batch([list, {}]);
    const [input] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const [change] = await p.batch([
      move,
      { source: entry(input, "sample.txt"), folder: entry(root, "Ready") },
    ]);
    expect(change).toMatchObject({ effect: "verified" });
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe("synthetic-source");
    expect(p.binding.desktop!.canReport!("effect")).toBe(confirmed);
    if (confirmed) {
      expect(p.scopes.at(-1)).toBe("verified");
      await p.batch([list, {}]);
      expect((await p.batch([list, {}]))[0]).toMatchObject({ reviewVerifiedChange: true });
    }
  },
);

test.skipIf(process.platform !== "darwin")(
  "file discovery cannot settle or mask an unconfirmed GUI input",
  async () => {
    const { files } = directory();
    const p = fixture("on", files);
    p.next.push({
      kind: "action",
      action: "desktop_press_key",
      completed: false,
      effect: "unknown",
    });
    await p.batch(["desktop_press_key", { observation: "before", key: "cmd+v" }]);
    expect(p.binding.desktop!.canReport!("observed")).toBe(false);
    await p.batch([list, {}]);
    expect(p.binding.desktop!.canReport!("observed")).toBe(false);
    expect(p.scopes).toEqual([]);
  },
);

test("a read or an unanchored action never acquires file tools", async () => {
  const files: DesktopFiles = {
    tools: [],
    sourceKey: () => undefined,
    invoke: async () => {
      throw Error("unexpected file access");
    },
    dispose() {},
  };
  for (const p of [fixture("read", files), fixture("on", files, true), fixture()]) {
    expect(p.binding.tools.some((tool) => tool.name === list)).toBe(false);
    await expect(p.batch([list, {}])).rejects.toThrow("outside the live grant");
  }
});

test.skipIf(process.platform !== "darwin")(
  "file tools prove the move into Ready, discard stale screen evidence and protect other folders",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const dest = entry(root, "Ready");
    const [inbox] = await p.batch([find, { folder: entry(root, "Inbox"), name: "sample" }]);
    expect(JSON.stringify(inbox)).toContain(dest);
    expect(JSON.stringify(inbox)).not.toContain(path());
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    const source = entry(inbox, "sample.txt");
    const [proof] = await p.batch([move, { source, folder: dest }]);
    expect(proof).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: {
        kind: "file_moved",
        sourceAbsent: true,
        folder: dest,
        name: "sample.txt",
        folderName: "Ready",
      },
      reportScope: expect.stringContaining("independently verified"),
    });
    expect(p.events).toEqual(["invalidate"]);
    expect(await p.binding.desktop!.beforeSend()).toBe(true);
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("verified");
    const [lookedAgain] = await p.batch([list, { folder: dest }]);
    expect(lookedAgain).not.toHaveProperty("reportScope");
    expect(lookedAgain).not.toHaveProperty("reviewVerifiedChange");
    const [repeated] = await p.batch([list, { folder: dest }]);
    expect(repeated).toMatchObject({
      reviewVerifiedChange: true,
      repetition: expect.stringContaining("verified file changes"),
    });
    expect(JSON.stringify((repeated as { repetition: string }).repetition)).not.toContain(
      "sample.txt",
    );
    expect(p.binding.desktop!.canReport!("observed")).toBe(true);
    expect(p.scopes.at(-1)).toBe("verified");
    expect(existsSync(path("Inbox", "sample.txt"))).toBe(false);
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe("synthetic-source");
    expect(existsSync(path("Archive", "sample.txt"))).toBe(false);
    expect(readFileSync(path("Control", "sample.txt"), "utf8")).toBe("control");
    const [stale] = await p.batch([move, { source, folder: dest }]);
    expect(stale).toMatchObject({ kind: "refused", code: "StaleEntry" });
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    // A retired handle is a failed lookup. Reading afresh settles that lookup.
    const [found] = await p.batch([list, { folder: dest }]);
    expect(found).toHaveProperty("reviewVerifiedChange", true);
    expect(p.binding.desktop!.canReport!("effect")).toBe(true);
    p.access.set(owner, false);
    await expect(p.batch([list, {}])).rejects.toThrow();
  },
);

test.skipIf(process.platform !== "darwin")(
  "a collision stops later siblings and cannot silently turn into a GUI move",
  async () => {
    const { files, path } = directory();
    const p = fixture("on", files);
    const [root] = await p.batch([list, {}]);
    const [inbox] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const source = entry(inbox, "sample.txt");
    const [first, skipped] = await p.batch(
      [move, { source, folder: entry(root, "Control") }],
      apple,
      [windows, {}],
    );
    expect(first).toMatchObject({ kind: "refused", code: "DestinationExists" });
    expect(skipped).toMatchObject({ kind: "refused", code: "PriorStepIncomplete" });
    expect(p.events).toEqual([windows]);
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.join("")).toContain("Nothing was replaced");
    expect(readFileSync(path("Control", "sample.txt"), "utf8")).toBe("control");
    expect(readFileSync(path("Inbox", "sample.txt"), "utf8")).toBe("synthetic-source");
  },
);

test.skipIf(process.platform !== "darwin")(
  "file calls and window lookups overlap before a write, and a Stop withdraws it",
  async () => {
    const { files, path } = directory();
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const p = fixture("on", {
      ...files,
      async invoke(name, args, grant) {
        if (name === find) {
          started.resolve();
          await gate.promise;
        }
        return files.invoke(name, args, grant);
      },
    });
    const [root] = await p.batch([list, {}]);
    const [inbox] = await p.batch([list, { folder: entry(root, "Inbox") }]);
    const source = entry(inbox, "sample.txt");
    const work = p.batch(
      [find, { name: "Ready" }],
      [windows, {}],
      [move, { source, folder: entry(root, "Archive") }],
    );
    await Promise.race([started.promise, work]);
    await until(() => p.events.length > 0, "the window lookup");
    expect(p.events).toEqual([windows]);
    p.access.speech(owner, "start");
    gate.resolve();
    p.access.speech(owner, "cancel");
    await expect(work).rejects.toThrow();
    expect(existsSync(path("Archive", "sample.txt"))).toBe(false);
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.status).toEqual([]);
  },
);

test.skipIf(process.platform !== "darwin")(
  "uncertain native change stops every driver and cannot be replayed",
  async () => {
    const { files } = directory();
    let attempts = 0;
    const p = fixture("on", {
      ...files,
      async invoke() {
        attempts++;
        return { kind: "action", action: "desktop_move_file", effect: "unknown", completed: false };
      },
    });
    const args = { source: crypto.randomUUID(), folder: crypto.randomUUID() };
    await expect(p.batch([move, args], apple)).rejects.toThrow();
    await expect(p.batch(apple)).rejects.toThrow();
    expect(p.events.filter((x) => x === apple[0])).toEqual([]);
    expect(attempts).toBe(1);
    expect(p.receipts).toEqual([]);
    expect(p.binding.desktop!.canReport!("effect")).toBe(false);
    expect(p.notices.join("")).toContain("couldn't verify");
  },
);

test.skipIf(process.platform !== "darwin").each(["destination-first", "source-first"] as const)(
  "Brain can use separate finds in one folder and remember the verified action after relisting (%s)",
  async (order) => {
    const { path, files } = directory();
    const key = path(".test-key");
    writeFileSync(key, "fw_synthetic\n", { mode: 0o600 });
    writeFileSync(path("Brief 350.txt"), "synthetic-only");
    const p = fixture("on", files);
    const model = startCompletionsFixture();
    cleanup.push(() => model.stop());
    let source = "",
      target = "",
      confirmed = false,
      privateHandle = false;
    const steps =
      order === "source-first" ? ["Brief 350.txt", "Ready"] : ["Ready", "Brief 350.txt"];
    model.inspect((messages, tools) => {
      const step = model.requests.length;
      // The host may append advice after the current tool results.
      const last = messages.findLast(({ role }) => role === "tool")?.content;
      const current = typeof last === "string" ? last : "";
      const call = (toolCall: string, args: object) => {
        expect(tools.some((t) => t.function.name === toolCall)).toBe(true);
        model.end({ toolCall, toolArguments: JSON.stringify(args) });
        model.answer(() => "");
      };
      if (step <= 2) return call(find, { name: steps[step - 1] });
      if (step === 3) {
        source = current.match(/"handle":"([a-f0-9-]+)","name":"Brief 350\.txt"/u)?.[1] ?? "";
        target = current.match(/"handle":"([a-f0-9-]+)","name":"Ready"/u)?.[1] ?? "";
        if (source && target) return call(move, { source, folder: target });
      }
      if (step === 4 && current.includes('"sourceAbsent":true')) return call(list, {});
      if (step === 5) {
        confirmed =
          current.includes('"proofKind":"file_moved"') && current.includes('"effect":"verified"');
        privateHandle = current.includes(source);
      }
      model.end({});
      model.answer(() => (confirmed ? "The brief reached Ready." : "I couldn't confirm the move."));
    });
    const manager = new OwnersManager({
      systemPrompt: "File fixture",
      fireworksKeyFile: key,
      fireworksTestBaseUrl: model.baseUrl,
    });
    cleanup.push(() => manager.close());
    const operator = await manager.create("same-root", 1, {
      instanceId: FIREWORKS_PROVIDER,
      model: FIREWORKS_BRAIN_MODEL,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const stream = await operator.events(AbortSignal.timeout(GIVE_UP_MS));
    const result = await operator.dispatch(
      { kind: "prompt", commandId: "place", text: "Put Brief 350.txt in Ready." },
      { tools: p.binding },
    );
    expect(result.kind).toBe("accepted");
    const events = [];
    for await (const e of stream) {
      events.push(e);
      if (["completed", "failed", "cancelled"].includes(e.kind)) break;
    }
    expect(model.requests).toHaveLength(5);
    expect(confirmed).toBe(true);
    expect(privateHandle).toBe(false);
    expect(events.at(-1)?.kind).toBe("completed");
    expect(p.events).toEqual(["invalidate"]);
    expect(existsSync(path("Brief 350.txt"))).toBe(false);
    expect(readFileSync(path("Ready", "Brief 350.txt"), "utf8")).toBe("synthetic-only");
    for (const secret of [source, target, path(), "synthetic-only"])
      expect(JSON.stringify(events)).not.toContain(secret);
  },
);

test.skipIf(process.platform !== "darwin").each(["report", "echo"] as const)(
  "Brain file dispatch keeps references private, checks the corrected destination (%s)",
  async (mode) => {
    const { path, files } = directory();
    const key = path(".test-key");
    writeFileSync(key, "fw_synthetic\n", { mode: 0o600 });
    const p = fixture("on", files);
    const model = startCompletionsFixture();
    cleanup.push(() => model.stop());
    let target = "",
      source = "",
      from = "",
      proof = false,
      corrected = false;
    model.inspect((messages, tools) => {
      const wire = JSON.stringify(messages);
      if (wire.includes("Move the brief to Archive.") && wire.includes("Use Ready instead"))
        corrected = true;
      const final = messages.findLast(({ role }) => role === "tool")?.content;
      const text = typeof final === "string" ? final : "";
      // Use only arguments actually offered on the private wire. This fixture
      // has no direct access to file handles or the tool adapter's state.
      function get(name: string) {
        const match = text.match(new RegExp('"handle":"([a-f0-9-]+)","name":"' + name + '"'));
        if (!match?.[1]) throw new Error("Missing file reference");
        return match[1];
      }
      const call = (toolCall: string, args: object) => {
        if (!tools.some((t) => t.function.name === toolCall)) throw Error("Tool missing");
        model.end({ toolCall, toolArguments: JSON.stringify(args) });
        model.answer(() => "");
      };
      if (model.requests.length === 1) return call(list, {});
      if (model.requests.length === 2) {
        from = get("Inbox");
        return call(find, { folder: from, name: "sample.txt" });
      }
      if (model.requests.length === 3) {
        target = get("Ready");
        source = get("sample.txt");
        return call(move, { source, folder: target });
      }
      proof =
        text.includes('"file_moved"') &&
        text.includes('"sourceAbsent":true') &&
        text.includes(target);
      model.end({});
      model.answer(() =>
        mode === "report" ? "Moved the file into Ready." : "The source was " + source,
      );
    });
    const manager = new OwnersManager({
      systemPrompt: "File fixture",
      fireworksKeyFile: key,
      fireworksTestBaseUrl: model.baseUrl,
    });
    cleanup.push(() => manager.close());
    const operator = await manager.create("session", 1, {
      instanceId: FIREWORKS_PROVIDER,
      model: FIREWORKS_BRAIN_MODEL,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const stream = await operator.events(AbortSignal.timeout(GIVE_UP_MS));
    const result = await operator.dispatch(
      { kind: "prompt", commandId: "replace", text: "Use Ready instead for sample.txt." },
      { tools: p.binding },
    );
    expect(result.kind).toBe("accepted");
    const events = [];
    for await (const event of stream) {
      events.push(event);
      if (["completed", "failed", "cancelled"].includes(event.kind)) break;
    }
    expect(corrected).toBe(true);
    expect(model.requests).toHaveLength(4);
    expect(proof).toBe(true);
    expect(p.events).toEqual(["invalidate"]);
    expect(existsSync(path("Inbox", "sample.txt"))).toBe(false);
    expect(existsSync(path("Archive", "sample.txt"))).toBe(false);
    expect(readFileSync(path("Ready", "sample.txt"), "utf8")).toBe("synthetic-source");
    expect(readFileSync(path("Control", "sample.txt"), "utf8")).toBe("control");
    for (const secret of [source, target, from, path(), "synthetic-source"])
      expect(JSON.stringify(events)).not.toContain(secret);
    expect(events.at(-1)?.kind).toBe(mode === "report" ? "completed" : "failed");
  },
);
