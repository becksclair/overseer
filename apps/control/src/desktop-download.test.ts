import { expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDesktopFiles, type DesktopFilesResult } from "./desktop-files.ts";

const mac = test.skipIf(process.platform !== "darwin");
const claim = "desktop_claim_revealed_file";
const move = "desktop_move_file";
const rename = "desktop_rename_file";
const list = "desktop_list_folder";
const origin = "a".repeat(64);

function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-download-")));
  const folder = join(base, "Project");
  const destination = join(folder, "Assets");
  const downloads = join(base, "Downloads");
  const name = "Untitled image.png";
  const file = join(downloads, name);
  mkdirSync(destination, { recursive: true });
  mkdirSync(downloads);
  writeFileSync(join(downloads, "unrelated.txt"), "untouched");
  writeFileSync(file, "test");
  const dir = statSync(downloads, { bigint: true });
  const info = statSync(file, { bigint: true });
  const created = Number(info.birthtimeNs / 1_000_000n);
  const proof = {
    path: downloads,
    dev: String(dir.dev),
    ino: String(dir.ino),
    name,
    fileDev: String(info.dev),
    fileIno: String(info.ino),
    originHash: origin,
    quarantinedAt: Math.floor(created / 1000),
  };
  const stop = new AbortController();
  const scope = {
    origins: new Map([[origin, created - 10]]),
    async read(id: number) {
      return id === 154 ? proof : undefined;
    },
  };
  const service = createDesktopFiles(folder, undefined, {}, scope)!;
  let epoch = 0;
  let shown: { windowId: number; name: string } | undefined = { windowId: 154, name };
  const invoke = (tool: string, args: object = {}) =>
    service.invoke(tool, args, {
      isCurrent: () => true,
      input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => epoch },
      toolCallId: crypto.randomUUID(),
      signal: stop.signal,
      selection: (id: string) => (id === "view" ? shown : undefined),
    });
  async function reveal() {
    await invoke(list);
    const result = await invoke(claim, { observation: "view" });
    if (result.kind !== "metadata") throw Error("No revealed file");
    const target = result.knownFolders?.find((item) => item.name === "Assets");
    if (!target) throw Error("Missing destination");
    return { result, source: result.entry.handle, folder: target.handle };
  }
  return {
    service,
    scope,
    invoke,
    reveal,
    base,
    folder,
    destination,
    downloads,
    name,
    file,
    info,
    proof,
    created,
    stop,
    interrupt() {
      epoch++;
    },
    hide() {
      shown = undefined;
    },
    [Symbol.dispose]() {
      service.dispose();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function refused(result: DesktopFilesResult) {
  expect(result.kind).toBe("refused");
  expect(JSON.stringify(result)).not.toContain("unrelated");
}

mac(
  "claim first and discover the target later without exposing a Downloads folder handle",
  async () => {
    using f = setup();
    const first = await f.invoke(claim, { observation: "view" });
    if (first.kind !== "metadata") throw Error("No revealed file");
    const listing = await f.invoke(list);
    if (listing.kind !== "entries") throw Error("No destination");
    expect(listing.knownSource).toEqual({
      download: true,
      name: f.name,
      type: "file",
      handle: first.entry.handle,
    });
    expect(listing.knownFolders).toBeUndefined();
    expect(JSON.stringify(listing)).not.toContain("unrelated");
    const again = await f.reveal();
    expect(again.source).toBe(first.entry.handle);
    expect(
      await f.invoke(move, { source: first.entry.handle, folder: again.folder }),
    ).toMatchObject({ effect: "verified" });
    expect(await f.invoke(list)).not.toHaveProperty("knownSource");
  },
);

mac.each(["in progress", "replaced", "selection", "origin", "Stop"])(
  "an export is refused if the confirmation disagrees with the initial check after %s",
  async (change) => {
    using f = setup();
    let times = 0;
    f.scope.read = async () => {
      if (++times === 2) {
        if (change === "in progress") writeFileSync(f.file, "still growing");
        if (change === "replaced") {
          renameSync(f.file, f.file + ".orig");
          writeFileSync(f.file, "test");
        }
        if (change === "selection") return { ...f.proof, name: "unrelated.txt" };
        if (change === "origin") return { ...f.proof, originHash: "b".repeat(64) };
        if (change === "Stop") f.stop.abort();
      }
      return { ...f.proof };
    };
    const result = await f.invoke(claim, { observation: "view" });
    expect(times).toBe(2);
    expect(result.kind).toBe(change === "Stop" ? "cancelled" : "refused");
    expect(await f.invoke(list)).not.toHaveProperty("knownSource");
  },
);

mac.each([move, rename])("a confirmed browser download is a single source for %s", async (tool) => {
  using f = setup();
  const { result, source, folder } = await f.reveal();
  expect(result.entry).toMatchObject({ name: f.name, type: "file", sizeBytes: 4 });
  for (const hidden of [f.base, "unrelated", origin, "fileIno", "quarantinedAt", "Downloads"])
    expect(JSON.stringify(result)).not.toContain(hidden);
  refused(await f.invoke(list, { folder: source }));
  const leaf = tool === move ? f.name : "project.png";
  const args = { source, folder, ...(tool === rename ? { new_name: leaf } : {}) };
  const moved = await f.invoke(tool, args);
  expect(moved).toMatchObject({
    kind: "action",
    effect: "verified",
    proof: {
      name: leaf,
      sourceAbsent: true,
      folderName: "Assets",
      sourceOutsideRoot: true,
    },
  });
  // As with its metadata, nothing outside the chosen folder is named.
  expect(JSON.stringify(moved)).not.toContain("Downloads");
  expect(existsSync(f.file)).toBe(false);
  expect(statSync(join(f.destination, leaf), { bigint: true }).ino).toBe(f.info.ino);
  expect(readFileSync(join(f.downloads, "unrelated.txt"), "utf8")).toBe("untouched");
  refused(await f.invoke(tool, args));
  refused(await f.invoke(claim, { observation: "view" }));
});

mac(
  "a claim requires a host-validated current selection, never a path from the model",
  async () => {
    using f = setup();
    expect(f.service.tools.map((t) => t.name)).toContain(claim);
    const bare = createDesktopFiles(f.folder)!;
    try {
      expect(bare.tools.map((t) => t.name)).not.toContain(claim);
    } finally {
      bare.dispose();
    }
    for (const args of [
      {},
      { observation: "stale" },
      { observation: "view", name: f.name },
      { observation: "view", path: f.file },
    ])
      refused(await f.invoke(claim, args));
    f.proof.name = "different.png";
    refused(await f.invoke(claim, { observation: "view" }));
    f.proof.name = f.name;
    f.hide();
    refused(await f.invoke(claim, { observation: "view" }));
  },
);

mac.each([
  "unrelated origin",
  "older",
  "future",
  "wrong file",
  "wrong folder",
  "empty",
  "link",
  "alias",
  "no action",
])("a browser receipt fails closed for %s", async (reason) => {
  using f = setup();
  switch (reason) {
    case "unrelated origin":
      f.proof.originHash = "b".repeat(64);
      break;
    case "older":
      f.scope.origins.set(origin, f.created + 1);
      break;
    case "future":
      f.proof.quarantinedAt += 60;
      break;
    case "wrong file":
      f.proof.fileIno += "1";
      break;
    case "wrong folder":
      f.proof.ino += "1";
      break;
    case "empty":
      writeFileSync(f.file, "");
      break;
    case "link":
      linkSync(f.file, join(f.downloads, "linked.png"));
      break;
    case "alias":
      renameSync(f.file, f.file + ".orig");
      symlinkSync(f.file + ".orig", f.file);
      break;
    case "no action":
      f.scope.origins.clear();
      break;
  }
  refused(await f.invoke(claim, { observation: "view" }));
  expect(existsSync(f.file)).toBe(true);
});

mac(
  "a claimed file cannot be renamed in place, change type or replace an existing item",
  async () => {
    using f = setup();
    const { source, folder } = await f.reveal();
    refused(await f.invoke(rename, { source, new_name: "other.png" }));
    refused(await f.invoke(rename, { source, new_name: "other.command", folder }));
    writeFileSync(join(f.destination, f.name), "existing");
    expect(await f.invoke(move, { source, folder })).toMatchObject({ code: "DestinationExists" });
    expect(readFileSync(f.file, "utf8")).toBe("test");
    expect(readFileSync(join(f.destination, f.name), "utf8")).toBe("existing");
  },
);

mac.each(["source", "directory", "parent", "Stop", "destination"])(
  "a claimed file is rechecked at use after %s changes",
  async (what) => {
    using f = setup();
    const { source, folder } = await f.reveal();
    if (what === "Stop") f.stop.abort();
    if (what === "source") writeFileSync(f.file, "other");
    if (what === "directory") {
      renameSync(f.downloads, f.downloads + "2");
      mkdirSync(f.downloads);
      writeFileSync(f.file, "other");
    }
    if (what === "parent") {
      renameSync(f.folder, f.folder + "2");
      mkdirSync(f.destination, { recursive: true });
    }
    if (what === "destination") {
      renameSync(f.destination, f.destination + "2");
      mkdirSync(f.destination);
    }
    const result = await f.invoke(move, { source, folder });
    expect(result.kind).toBe(what === "Stop" ? "cancelled" : "refused");
    expect(existsSync(f.file)).toBe(true);
    expect(existsSync(join(f.destination, f.name))).toBe(false);
  },
);

mac.each(["hide", "interrupt", "stop"])(
  "no claim on %s while the helper is reading",
  async (change) => {
    using f = setup();
    f.scope.read = async () => {
      if (change === "hide") f.hide();
      if (change === "interrupt") f.interrupt();
      if (change === "stop") f.stop.abort();
      return f.proof;
    };
    const result = await f.invoke(claim, { observation: "view" });
    expect(result.kind).toBe(change === "stop" ? "cancelled" : "refused");
  },
);
