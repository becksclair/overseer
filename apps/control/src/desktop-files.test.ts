import { describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { DesktopAccess } from "./desktop-access.ts";
import {
  createDesktopFiles,
  desktopFileTools,
  isDesktopFileRead,
  type DesktopFiles,
  type DesktopFilesResult,
} from "./desktop-files.ts";
import { openDesktopRoot } from "./desktop-files-native.ts";

const list = "desktop_list_folder";
const find = "desktop_find_entries";
const metadata = "desktop_entry_metadata";
const move = "desktop_move_file";
const rename = "desktop_rename_file";
const owner = {
  sessionId: "mac",
  ownerId: "owner",
  connectionEpoch: 3,
  threadGeneration: 2,
  contextEpoch: 1,
};
type Grant = Parameters<DesktopFiles["invoke"]>[2];

const identity = (path: string) => {
  const { dev, ino } = statSync(path, { bigint: true });
  return { dev: String(dev), ino: String(ino) };
};

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "desktop-files-")));
  const root = join(base, "Work");
  const outside = join(base, "Elsewhere");
  mkdirSync(root);
  mkdirSync(outside);
  mkdirSync(join(root, "Ready"));
  mkdirSync(join(root, "Archive"));
  writeFileSync(join(root, "alpha.txt"), "synthetic-only");
  writeFileSync(join(root, "alpha-copy.txt"), "control");
  const expected = identity(root);
  const service = createDesktopFiles(root, expected)!;
  const stop = new AbortController();
  let next = 0;
  const grant = (): Grant => ({
    signal: stop.signal,
    isCurrent: () => true,
    toolCallId: String(++next),
    input: { ready: async () => true, dispatchable: () => true, speechEpoch: () => 0 },
  });
  const invoke = (name: string, args: unknown = {}, call = grant()) =>
    service.invoke(name, args, call);
  return {
    base,
    root,
    outside,
    expected,
    identity,
    service,
    stop,
    grant,
    invoke,
    [Symbol.dispose]() {
      service?.dispose();
      rmSync(base, { recursive: true });
    },
  };
}

function entries(result: DesktopFilesResult) {
  if (result.kind !== "entries") throw new Error("Expected folder discovery");
  return result;
}
function handle(result: DesktopFilesResult, name: string) {
  const match = entries(result).entries.find((item) => item.name === name);
  if (!match) throw new Error("Missing test handle");
  return match.handle;
}

test("all file tools require strict raw arguments and opaque handles", () => {
  expect(desktopFileTools.filter((t) => isDesktopFileRead(t.name)).map((t) => t.name)).toEqual([
    list,
    find,
    metadata,
  ]);
  for (const tool of desktopFileTools) {
    expect(tool.validateRawArguments).toBe(true);
    expect(tool.inputSchema.safeParse({ path: "outside" }).success).toBe(false);
  }
  const schema = desktopFileTools.find((t) => t.name === rename)!.inputSchema;
  for (const name of [
    "",
    ".",
    "..",
    ".hidden",
    "../outside",
    "a/b",
    "a:b",
    "a\\b",
    "a\0b",
    "a\nb",
    "\ud800",
    "é".repeat(130),
  ])
    expect(schema.safeParse({ source: crypto.randomUUID(), new_name: name }).success).toBe(false);
});

describe.skipIf(process.platform !== "darwin")("native Mac files", () => {
  test("the host pins a physical directory and matches the Finder identity", () => {
    using f = fixture();
    expect(f.service).toBeDefined();
    for (const field of ["dev", "ino"])
      expect(createDesktopFiles(f.root, { ...f.expected, [field]: "0" })).toBeUndefined();
    symlinkSync(f.root, join(f.base, "shortcut"));
    for (const path of [
      "",
      "/",
      "relative",
      join(f.base, "shortcut"),
      join(f.base, "shortcut", "Ready"),
      f.root + "/..",
      f.root + "\0suffix",
    ])
      expect(createDesktopFiles(path)).toBeUndefined();
  });

  test("the enumeration descriptor must still name the confirmed directory", () => {
    using f = fixture();
    const native = openDesktopRoot(f.root)!;
    try {
      const original = native.inspect("Ready");
      if (!original || original === "absent") throw new Error("Missing test folder");
      const stream = native.names("Ready", original);
      renameSync(join(f.root, "Ready"), join(f.outside, "old"));
      mkdirSync(join(f.root, "Ready"));
      expect(() => stream.next()).toThrow();
    } finally {
      native.close();
    }
  });

  test("the rename syscall itself refuses path escape and symlink substitution", () => {
    using f = fixture();
    const native = openDesktopRoot(f.root)!;
    try {
      symlinkSync(f.outside, join(f.root, "link"));
      for (const to of ["../Elsewhere/result", "link/result", join(f.outside, "result")])
        expect(native.rename("alpha.txt", to)).not.toBe(0);
      expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
      expect(readdirSync(f.outside)).toEqual([]);
    } finally {
      native.close();
    }
  });

  test("discovery is bounded, nonrecursive and returns every ambiguous match without selecting one", async () => {
    using f = fixture();
    writeFileSync(join(f.root, "Ready", "alpha.txt"), "nested");
    writeFileSync(join(f.root, "Résumé"), "synthetic");
    const result = entries(await f.invoke(find, { name: "ALPHA" }));
    expect(result.entries.map((e) => e.name).toSorted()).toEqual(["alpha-copy.txt", "alpha.txt"]);
    expect(result.root).toMatchObject({ name: "Work", type: "folder", handle: result.folder });
    expect(result.truncated).toBe(false);
    expect(JSON.stringify(result)).not.toContain(f.root);
    expect(JSON.stringify(result)).not.toContain("synthetic-only");
    expect(entries(await f.invoke(find, { name: "re\u0301sume\u0301" })).entries).toHaveLength(1);
    const entry = handle(result, "alpha.txt");
    expect(await f.invoke(metadata, { entry })).toMatchObject({
      kind: "metadata",
      entry: { name: "alpha.txt", type: "file", sizeBytes: 14 },
    });
    for (let i = 0; i < 80; i++) writeFileSync(join(f.root, "item-" + i), "");
    const page = entries(await f.invoke(list));
    expect(page.truncated).toBe(true);
    expect(page.entries.length).toBeLessThanOrEqual(64);
  });

  test("move and rename verify a fresh destination identity and absence at the source", async () => {
    using f = fixture();
    const original = f.identity(join(f.root, "alpha.txt"));
    const control = f.identity(join(f.root, "alpha-copy.txt"));
    const initial = await f.invoke(list);
    const folder = handle(initial, "Ready");
    const source = handle(initial, "alpha.txt");
    expect(await f.invoke(move, { source, folder })).toMatchObject({
      kind: "action",
      completed: true,
      effect: "verified",
      proof: { kind: "file_moved", folder, name: "alpha.txt", sourceAbsent: true },
    });
    expect(await f.invoke(metadata, { entry: source })).toMatchObject({ code: "StaleEntry" });
    const nested = await f.invoke(list, { folder });
    const again = handle(nested, "alpha.txt");
    expect(await f.invoke(rename, { source: again, new_name: "résumé.txt" })).toMatchObject({
      kind: "action",
      effect: "verified",
      proof: { kind: "file_renamed", sourceAbsent: true },
    });
    expect(f.identity(join(f.root, "Ready", "résumé.txt"))).toEqual(original);
    expect(f.identity(join(f.root, "alpha-copy.txt"))).toEqual(control);
    expect(readdirSync(join(f.root, "Archive"))).toEqual([]);
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(false);
    expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(false);
  });

  test("existing names, folded aliases, and a late collision cannot be overwritten", async () => {
    using f = fixture();
    const destination = join(f.root, "Ready", "Résumé");
    writeFileSync(destination, "unchanged");
    const original = f.identity(destination);
    const initial = await f.invoke(list);
    const source = handle(initial, "alpha.txt");
    const folder = handle(initial, "Ready");
    for (const new_name of ["Résumé", "Re\u0301sume\u0301", "résumé"]) {
      // On a case-sensitive volume the latter may really be a different name.
      if (existsSync(join(f.root, "Ready", new_name)))
        expect(await f.invoke(move, { source, folder, new_name })).toMatchObject({
          kind: "refused",
          code: "DestinationExists",
        });
    }
    const native = openDesktopRoot(f.root)!;
    try {
      expect(native.inspect("late")).toBe("absent");
      writeFileSync(join(f.root, "late"), "control");
      expect(native.rename("alpha.txt", "late")).toBe(17);
    } finally {
      native.close();
    }
    expect(f.identity(destination)).toEqual(original);
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
  });

  test("no path arguments, unlisted source names, foreign handles, aliases, links or directory moves", async () => {
    using f = fixture();
    using other = fixture();
    symlinkSync(f.outside, join(f.root, "external"));
    symlinkSync(join(f.root, "Ready"), join(f.root, "internal"));
    writeFileSync(join(f.outside, "control"), "control");
    linkSync(join(f.outside, "control"), join(f.root, "linked"));
    writeFileSync(join(f.root, ".hidden"), "hidden");
    // Finder aliases are regular files with kIsAlias in the Finder flags.
    const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      setxattr: { args: ["ptr", "ptr", "ptr", "u64", "u32", "i32"], returns: "i32" },
    });
    const alias = join(f.root, "Alias");
    writeFileSync(alias, "");
    const info = Buffer.alloc(32);
    info.writeUInt16BE(0x8000, 8);
    expect(
      lib.symbols.setxattr(
        Buffer.from(alias + "\0"),
        Buffer.from("com.apple.FinderInfo\0"),
        info,
        32,
        0,
        0,
      ),
    ).toBe(0);
    lib.close();
    const initial = entries(await f.invoke(list));
    expect(initial.entries.map((e) => e.name).toSorted()).toEqual([
      "Archive",
      "Ready",
      "alpha-copy.txt",
      "alpha.txt",
    ]);
    const source = handle(initial, "alpha.txt");
    const folder = handle(initial, "Ready");
    const foreign = handle(await other.invoke(list), "Ready");
    for (const args of [
      { source, folder: foreign },
      { source: folder, folder },
      { source, folder: source },
      { source: "alpha.txt", folder },
      { source, folder: f.outside },
      { source, folder, new_name: "../out" },
    ]) {
      const result = await f.invoke(move, args);
      expect(result.kind).toBe("refused");
      expect(JSON.stringify(result)).not.toContain(f.base);
    }
    expect(readdirSync(f.outside)).toEqual(["control"]);
  });

  for (const swap of ["root", "folder", "link", "source", "modified", "case"] as const) {
    test("rejects stale handles after changing " + swap + " during readiness", async () => {
      using f = fixture();
      const initial = await f.invoke(list);
      const source = handle(initial, "alpha.txt");
      const folder = handle(initial, "Ready");
      const grant = f.grant();
      grant.input.ready = async () => {
        const path = join(f.root, "alpha.txt");
        const ready = join(f.root, "Ready");
        if (swap === "root") {
          renameSync(f.root, join(f.outside, "old"));
          mkdirSync(f.root);
        } else if (swap === "source") {
          renameSync(path, join(f.outside, "old"));
          writeFileSync(path, "replacement");
        } else if (swap === "modified") writeFileSync(path, "changed");
        else if (swap === "case") renameSync(ready, join(f.root, "READY"));
        else {
          renameSync(ready, join(f.outside, "old"));
          if (swap === "folder") mkdirSync(ready);
          else symlinkSync(f.outside, ready);
        }
        return true;
      };
      expect(await f.invoke(move, { source, folder }, grant)).toMatchObject({
        kind: "refused",
        code: "StaleEntry",
      });
      expect(existsSync(join(f.outside, "alpha.txt"))).toBe(false);
      expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(false);
    });
  }

  test("a correction during a speech hold revokes Archive and the next run chooses Ready", async () => {
    using f = fixture();
    const access = new DesktopAccess({
      preview: { start() {}, stop() {}, latest: () => undefined },
      available: () => true,
      invalidate() {},
      interrupt() {},
    });
    access.attach(
      owner,
      () => true,
      () => {},
    );
    access.set(owner, true);
    const run = access.begin(owner, "first", "on")!;
    const grant: Grant = {
      signal: run.signal,
      isCurrent: run.current,
      input: run,
      toolCallId: "before",
    };
    const first = await f.invoke(list, {}, grant);
    const source = handle(first, "alpha.txt");
    access.speech(owner, "start");
    const pending = f.invoke(move, { source, folder: handle(first, "Archive") }, grant);
    await setImmediate();
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
    access.speech(owner, "replace");
    expect(await pending).toEqual({ kind: "cancelled", dispatched: false });
    f.service.dispose();
    const next = access.begin(owner, "correction", "on")!;
    const service = createDesktopFiles(f.root, f.expected)!;
    try {
      const current: Grant = {
        signal: next.signal,
        isCurrent: next.current,
        input: next,
        toolCallId: "after",
      };
      const second = await service.invoke(list, {}, current);
      expect(await service.invoke(metadata, { entry: source }, current)).toMatchObject({
        code: "StaleEntry",
      });
      const result = await service.invoke(
        move,
        { source: handle(second, "alpha.txt"), folder: handle(second, "Ready") },
        current,
      );
      expect(result).toMatchObject({ effect: "verified" });
      expect(readdirSync(join(f.root, "Ready"))).toEqual(["alpha.txt"]);
      expect(readdirSync(join(f.root, "Archive"))).toEqual([]);
    } finally {
      service.dispose();
      next.finish();
    }
  });

  for (const reason of ["Stop", "revoke", "epoch", "hold", "disconnect"] as const) {
    test("checks " + reason + " at the final dispatch boundary", async () => {
      using f = fixture();
      const source = handle(await f.invoke(list), "alpha.txt");
      let checks = 0;
      const grant = f.grant();
      grant.isCurrent = () => {
        if (checks < 2) return true;
        if (reason === "disconnect") throw new Error("disconnected");
        return reason !== "revoke";
      };
      grant.input.dispatchable = () => {
        if (++checks === 2) {
          if (reason === "Stop") f.stop.abort();
          if (reason === "epoch") grant.input.speechEpoch = () => 1;
          if (reason === "hold") return false;
        }
        return true;
      };
      const result = await f.invoke(rename, { source, new_name: "changed" }, grant);
      expect(checks).toBe(2);
      expect(result.kind).toBe(reason === "epoch" || reason === "hold" ? "refused" : "cancelled");
      expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
    });
  }

  test("Stop releases a hold even if readiness never resolves", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const grant = f.grant();
    grant.input.ready = () => new Promise(() => {});
    const pending = f.invoke(rename, { source, new_name: "changed" }, grant);
    await setImmediate();
    f.stop.abort();
    expect(await pending).toEqual({ kind: "cancelled", dispatched: false });
    expect(existsSync(join(f.root, "alpha.txt"))).toBe(true);
  });

  test("independent reads overlap and a queued input waits for both", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const gate = Promise.withResolvers<boolean>();
    const slow = f.grant();
    slow.input.ready = () => gate.promise;
    const first = f.invoke(list, {}, slow);
    const second = f.invoke(find, { name: "alpha" });
    const write = f.invoke(rename, { source, new_name: "changed" });
    const later = f.invoke(list);
    expect(entries(await second).entries).toHaveLength(2);
    expect(existsSync(join(f.root, "changed"))).toBe(false);
    gate.resolve(true);
    expect(handle(await first, "alpha.txt")).toBeTruthy();
    expect(await write).toMatchObject({ effect: "verified" });
    expect(handle(await later, "changed")).toBeTruthy();
  });

  test("concurrent duplicate attempts and earlier handles cannot repeat a completed input", async () => {
    using f = fixture();
    const source = handle(await f.invoke(list), "alpha.txt");
    const alias = handle(await f.invoke(list), "alpha.txt");
    const grant = f.grant();
    const args = { source, new_name: "changed" };
    const [first, duplicate, another] = await Promise.all([
      f.invoke(rename, args, grant),
      f.invoke(rename, args, grant),
      f.invoke(rename, { source: alias, new_name: "again" }),
    ]);
    expect(first).toMatchObject({ effect: "verified" });
    expect(duplicate).toMatchObject({ code: "DuplicateAction" });
    expect(another).toMatchObject({ code: "StaleEntry" });
    expect(existsSync(join(f.root, "changed"))).toBe(true);
  });

  for (const failure of ["destination", "parent", "source", "stop"] as const) {
    test(
      "no replay after an unverified effect when " + failure + " changes during readback",
      async () => {
        using f = fixture();
        const initial = await f.invoke(list);
        const source = handle(initial, "alpha.txt");
        const folder = handle(initial, "Ready");
        const grant = f.grant();
        let dispatched = 0;
        grant.input.onInputCheck = (allowed) => {
          if (!allowed) return;
          dispatched++;
          const ready = join(f.root, "Ready");
          const destination = join(ready, "alpha.txt");
          if (failure === "parent") {
            renameSync(ready, join(f.root, "Previous"));
            mkdirSync(ready);
            renameSync(join(f.root, "Previous", "alpha.txt"), destination);
          } else if (failure === "destination") {
            renameSync(destination, join(f.root, "Previous"));
            writeFileSync(destination, "synthetic-only");
          } else if (failure === "source") writeFileSync(join(f.root, "alpha.txt"), "replacement");
          else f.stop.abort();
        };
        const result = await f.invoke(move, { source, folder }, grant);
        expect(dispatched).toBe(1);
        if (failure === "stop") expect(result).toEqual({ kind: "cancelled", dispatched: true });
        else {
          expect(result).toMatchObject({ kind: "action", completed: true, effect: "unknown" });
          expect(await f.invoke(move, { source, folder }, grant)).toMatchObject({
            code: "UncertainChange",
          });
          const refreshed = handle(await f.invoke(list), "Ready");
          const fresh = handle(await f.invoke(list, { folder: refreshed }), "alpha.txt");
          expect(await f.invoke(rename, { source: fresh, new_name: "again" })).toMatchObject({
            code: "UncertainChange",
          });
        }
        expect(dispatched).toBe(1);
        expect(existsSync(join(f.root, "Ready", "alpha.txt"))).toBe(true);
      },
    );
  }
});
